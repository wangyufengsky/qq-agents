import { createHash } from "node:crypto";
import { habitatGardenProjection } from "./habitat-garden.mjs";
import { toolSpecs } from "../tools/specs.mjs";
import { gameDefinitions } from "../games/framework/tools.mjs";
import {
  authoritativeHabitatReceipt,
  habitatSourceRequest,
  reserveHabitatSource,
} from "./habitat-requests.mjs";
import { desktopSessionToolAuthorized } from "../tools/catalog.mjs";

const labels = {
  garden: "花园",
  hall: "走廊",
  living: "客厅",
};
const sceneOperations = {
  room_scene_read: "查看场景布局",
  room_scene_patch: "布置自己的房间",
  room_scene_undo: "恢复自己的房间布局",
};
const gardenOperations = { garden_read: "查看花园", garden_act: "经营花园" };
const boardOperations = {
  board_read: "读取客厅留言板",
  board_post: "发帖",
  board_comment: "回复留言",
};
const gameOperations = { game_view: "查看当前 QQ 会话关联的棋局" };

export const HABITAT_OPERATIONS = Object.freeze([
  ...Object.keys(sceneOperations),
  ...Object.keys(gardenOperations),
  ...Object.keys(boardOperations),
  ...Object.keys(gameOperations),
]);

const placeLabel = (id) => labels[id] || "自己的房间";
const nativeLabel = ({ kind }) => (kind === "plant" ? "测试植物" : "测试花盆");

function hasTool(runtime, ctx, agentId, tool) {
  if (
    tool === "garden_act" &&
    !runtime.home.garden.allowsRole(agentId, runtime.home.generation(agentId))
  )
    return false;
  if (!ctx) return true;
  const agent = runtime.agent(agentId);
  const current = runtime.toolsForContext(agent, ctx);
  if (tool === "game_view") {
    return current.some(
      (name) =>
        ["game_create", "game_close"].includes(name) &&
        (!ctx.allowedTools || ctx.allowedTools.includes(name)),
    );
  }
  return (
    current.includes(tool) &&
    (!ctx.allowedTools || ctx.allowedTools.includes(tool)) &&
    (!ctx.desktopUnified ||
      desktopSessionToolAuthorized(agent, tool, runtime.config))
  );
}

function operationSchema(tool) {
  const schema = toolSpecs([tool])[0].inputSchema;
  const supplied = ["requestId", "expectedLayoutRevision"];
  if (tool === "room_scene_read") supplied.push("type");
  if (tool === "garden_read")
    return { type: "object", properties: {}, additionalProperties: false };
  if (schema.properties) {
    for (const key of supplied) delete schema.properties[key];
    schema.required = (schema.required || []).filter(
      (key) => !supplied.includes(key),
    );
  }
  return schema;
}

function service(id, kind, label, revision, available, runtime, agentId, ctx) {
  const operations = Object.entries(available).flatMap(([tool, label]) => {
    if (!hasTool(runtime, ctx, agentId, tool)) return [];
    return [
      { tool, label, ...(ctx && { inputSchema: operationSchema(tool) }) },
    ];
  });
  if (!operations.length) return null;
  return {
    id,
    kind,
    label,
    revision,
    operations,
    // Only the layout service owns a source CAS at its entry point. The
    // garden's command validates plant and price revisions in its own schema.
    version: kind === "layout" ? revision + 1 : 1,
  };
}

export function projectHabitat(runtime, agentId, view, ctx) {
  const placeId = view.place.id;
  const privateOwner =
    placeId === "garden" || placeId === "hall" || placeId === "living"
      ? undefined
      : (view.place.visit?.ownerAgentId ?? agentId);
  const entityLabel = (entity) =>
    entity.kind === "garden-plot"
      ? "地块 " + entity.state.plot
      : "花园植物 " + entity.state.plot;
  let entities = view.entities.map((entry) => ({
    ...entry,
    label: nativeLabel(entry),
    revision: entry.version,
  }));
  const services = [];
  let availableActions = view.availableActions;
  let facts = view.facts;
  const add = (...args) => {
    const card = service(...args, runtime, agentId, ctx);
    if (card) services.push(card);
  };

  if (placeId === "garden") {
    const garden = habitatGardenProjection(runtime);
    if (garden.initialized) {
      // The validation plant is a separate fixture, not a second garden plot.
      entities = [];
      availableActions = availableActions.filter(
        ({ action }) => action !== "start-care" && action !== "set-moisture",
      );
      facts = facts.filter(({ type }) => !type.startsWith("plant."));
      entities.push(
        ...garden.entities.map((entry) => ({
          ...entry,
          label: entityLabel(entry),
          revision: entry.version,
        })),
      );
      add(
        "service:garden",
        "garden",
        "园艺",
        garden.revision,
        gardenOperations,
      );
    }
  } else {
    const type = placeId === "hall" || placeId === "living" ? placeId : "room";
    const scene = runtime.home.habitatScene(type, {
      ...(type === "room" && {
        ownerAgentId: view.place.visit?.ownerAgentId ?? agentId,
      }),
      ...(view.place.visit && { visitId: view.place.visit.id }),
      viewerAgentId: agentId,
    });
    if (scene) {
      entities.push(
        ...scene.objects
          .filter(({ hidden }) => !hidden)
          .map((entry) => ({
            id: entry.id,
            kind: "furniture",
            label: entry.name,
            version: scene.layoutRevision + 1,
            revision: scene.layoutRevision,
            state: { asset: entry.asset, instanceId: entry.instanceId },
          })),
      );
      if (!view.place.visit)
        add(
          "service:layout",
          "layout",
          "场景布局",
          scene.layoutRevision,
          type === "room" && !view.place.visit
            ? sceneOperations
            : { room_scene_read: sceneOperations.room_scene_read },
        );
    }
  }
  if (placeId === "living") {
    if (runtime.config.board.enabled)
      add("service:board", "board", "客厅留言板", 0, boardOperations);
    if (runtime.config.games.enabled && runtime.agent(agentId).games.enabled)
      add("service:games", "games", "五子棋", 0, gameOperations);
  }
  const result = {
    ...view,
    place: {
      id: placeId,
      label: privateOwner
        ? runtime.agent(privateOwner).name + "的房间"
        : placeLabel(placeId),
      ...(privateOwner && { ownerAgentId: privateOwner }),
      ...(view.place.visit && { visited: true }),
    },
    exits: view.exits.map((exit) => ({ ...exit, label: placeLabel(exit.id) })),
    entities,
    availableActions,
    facts,
    services,
  };
  return {
    ...result,
    observationId: createHash("sha256")
      .update(
        JSON.stringify([
          view.observationId,
          entities,
          services.map(({ id, version, operations }) => [
            id,
            version,
            operations.map(({ tool }) => tool),
          ]),
        ]),
      )
      .digest("hex"),
  };
}

export function useHabitatService(runtime, ctx, args) {
  runtime.assertActive(ctx);
  const snapshot = runtime.gaia.observeFor(ctx.agentId, ctx);
  const service = snapshot.services.find(({ id }) => id === args.target);
  if (
    !service ||
    !service.operations.some(({ tool }) => tool === args.operation)
  )
    throw Error("GAIA_TARGET_UNAVAILABLE");
  const parameters = { ...args.parameters };
  if (Object.hasOwn(parameters, "requestId"))
    throw Error("GAIA_ACTION_INVALID");

  const name = args.operation;
  if (name === "game_view") {
    if (service.version !== args.expectedVersion)
      throw Error("GAIA_VERSION_CONFLICT");
    return runtime.games.view(
      ctx,
      gameDefinitions.game_view[1].parse(parameters),
    );
  }
  if (name === "room_scene_read") {
    if (Object.hasOwn(parameters, "type")) throw Error("GAIA_ACTION_INVALID");
    parameters.type = labels[snapshot.place.id] ? snapshot.place.id : "room";
  }
  if (name === "garden_read") {
    if (Object.keys(parameters).length) throw Error("GAIA_ACTION_INVALID");
    if (service.version !== args.expectedVersion)
      throw Error("GAIA_VERSION_CONFLICT");
    return habitatGardenProjection(runtime);
  }
  if (name.endsWith("_read")) {
    if (service.version !== args.expectedVersion)
      throw Error("GAIA_VERSION_CONFLICT");
  } else {
    if (service.kind === "layout") {
      if (Object.hasOwn(parameters, "expectedLayoutRevision"))
        throw Error("GAIA_ACTION_INVALID");
      parameters.expectedLayoutRevision = args.expectedVersion - 1;
    } else if (service.version !== args.expectedVersion) {
      throw Error("GAIA_VERSION_CONFLICT");
    }
    if (
      name === "garden_act" &&
      typeof parameters.kind === "string" &&
      parameters.kind.startsWith("delegate_")
    )
      throw Error("GAIA_ACTION_INVALID");
    const world = runtime.gaia.boundWorld(ctx.agentId);
    parameters.requestId =
      parameters.dryRun === true && name === "room_scene_patch"
        ? "gaia_preview"
        : reserveHabitatSource(
            world,
            snapshot,
            args,
            ctx.agentId,
            runtime.home.generation(ctx.agentId),
          );
  }
  return runtime.executeTool(ctx, name, parameters);
}

export function habitatActionStatus(runtime, ctx, requestId) {
  const world = runtime.gaia.boundWorld(ctx.agentId);
  const request = habitatSourceRequest(world, ctx.agentId, requestId);
  if (!request) return undefined;
  const view = runtime.gaia.observeFor(ctx.agentId, ctx);
  const service = view.services.find(({ id }) => id === request.target);
  if (
    view.place.id !== request.place_id ||
    !service ||
    !service.operations.some(({ tool }) => tool === request.operation) ||
    request.generation !== runtime.home.generation(ctx.agentId)
  )
    throw Error("GAIA_ACTION_NOT_FOUND");
  return {
    worldId: view.worldId,
    requestId,
    action: "use-service",
    operation: request.operation,
    status: authoritativeHabitatReceipt(runtime, request, ctx.agentId)
      ? "succeeded"
      : "unknown",
  };
}

export function habitatStillVisible(current, prior) {
  if (current.worldId !== prior.worldId || current.place.id !== prior.place.id)
    return false;
  const entities = new Set(current.entities.map(({ id }) => id));
  const exits = new Set(current.exits.map(({ id }) => id));
  const services = new Map(
    current.services.map(({ id, operations }) => [
      id,
      new Set(operations.map(({ tool }) => tool)),
    ]),
  );
  return (
    prior.entities.every(({ id }) => entities.has(id)) &&
    prior.exits.every(({ id }) => exits.has(id)) &&
    prior.services.every(({ id, operations }) =>
      operations.every(({ tool }) => services.get(id)?.has(tool)),
    )
  );
}
