// @ts-check
import { donationTerms } from "./pavilion-tea.mjs";
import { createHash } from "node:crypto";
import { areaKind } from "../../public/home-space/area-kinds.mjs";
import { offerGardenCareExperience } from "./experience.mjs";
import { habitatGardenProjection } from "./habitat-garden.mjs";
import {
  gardenActionInput,
  gardenManagementTurn,
  validateGardenActionInput,
} from "../tools/garden.mjs";
import {
  allowsGardenPropertyRole,
  gardenPauseReason,
  performGardenAction,
} from "../home/garden-console.mjs";
import { WORLD } from "../core/world-scope.mjs";
import { toolSpecs } from "../tools/specs.mjs";
import { definitions } from "../tools/definitions.mjs";
import {
  boardOperations,
  gameOperations,
  gardenOperations,
  sceneOperations,
} from "./habitat-operations.mjs";
import { gameDefinitions } from "../games/framework/tools.mjs";
import {
  authoritativeHabitatReceipt,
  currentGardenReceipt,
  habitatSourceRequest,
  reserveHabitatSource,
} from "./habitat-requests.mjs";
import { desktopSessionToolAuthorized } from "../tools/catalog.mjs";
import { localAstralView } from "./observe-compact.mjs";

/** @typedef {import("../core/runtime.mjs").Runtime} Runtime */
/** @typedef {ReturnType<import("./embodiment.mjs").Embodiment["observe"]>} LocalView */
/** @typedef {NonNullable<ReturnType<typeof service>>} Service */
/** @typedef {{worldId:string,place:{id:string},entities:{id:string}[],exits:{id:string}[],services:Service[],pastryDonation?:unknown,roomKnocks?:{guestAgentId:string,knockId:string}[]}} HabitatView */
/** @type {Record<string,string>} */
const labels = {
  garden: "花园",
  hall: "门廊",

  living: "客厅",
  study: "公共书房",
};
/** @param {string} id */
const placeLabel = (id) =>
  id === "admin-room" ? areaKind(id).label : labels[id] || "自己的房间";
/** @param {{kind:string}} entity */
const nativeLabel = ({ kind }) =>
  kind === "potted-plant"
    ? "旧花盆里的植物"
    : kind === "plant"
      ? "测试植物"
      : "测试花盆";

/** @param {Runtime} runtime @param {any} ctx @param {string} agentId @param {string} tool */
function hasTool(runtime, ctx, agentId, tool) {
  if (
    tool === "garden_act" &&
    (!ctx ||
      !gardenManagementTurn(runtime, ctx, agentId) ||
      !allowsGardenPropertyRole(runtime, agentId))
  )
    return false;
  if (!ctx) return true;
  const agent = runtime.agent(agentId);
  /** @type {string[]} */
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

/** @param {string} tool */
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

/** @param {string} id @param {string} kind @param {string} label @param {number} revision @param {Record<string,string>} available @param {Runtime} runtime @param {string} agentId @param {any} ctx */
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

/** @param {Runtime} runtime @param {string} agentId @param {LocalView} view @param {any} [ctx] */
export function projectHabitat(runtime, agentId, view, ctx) {
  const placeId = view.place.id;
  const privateOwner = view.place.ownerAgentId;
  const guest = privateOwner !== undefined && !view.place.isOwner;
  /** @param {{kind:string,state:{plot:string|number}}} entity */
  const entityLabel = (entity) =>
    entity.kind === "garden-plot"
      ? "地块 " + entity.state.plot
      : "花园植物 " + entity.state.plot;
  /** @type {{id:string,kind:string,label:string,version:number,revision:number,state:Record<string,unknown>}[]} */
  let entities = view.entities.map((entry) => ({
    ...entry,
    label: nativeLabel(entry),
    revision: entry.version,
  }));
  /** @type {Service[]} */
  const services = [];
  let availableActions = view.availableActions;
  let facts = view.facts;
  /** @param {string} id @param {string} kind @param {string} label @param {number} revision @param {Record<string,string>} operations */
  const add = (id, kind, label, revision, operations) => {
    const card = service(
      id,
      kind,
      label,
      revision,
      operations,
      runtime,
      agentId,
      ctx,
    );
    if (card) services.push(card);
  };

  if (placeId === "garden") {
    // Scene observations are public. Management stock is read via the service.
    const garden = habitatGardenProjection(runtime);
    if (garden.initialized) {
      const potted = new Set(
        entities
          .filter(({ kind }) => kind === "potted-plant")
          .map(({ id }) => id),
      );
      entities = entities.filter(({ id }) => potted.has(id));
      availableActions = availableActions.filter(
        ({ action, target }) =>
          (target !== undefined && potted.has(target)) ||
          (action !== "start-care" && action !== "set-moisture"),
      );
      if (!potted.size)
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
  } else if (["hall", "living", "study"].includes(placeId) || privateOwner) {
    const type = privateOwner ? "room" : placeId;
    /** @type {{layoutRevision:number,objects:{id:string,name:string,hidden?:boolean,asset:string,instanceId:string}[]}|undefined} */
    const scene = runtime.home.habitatScene(type, {
      ownerAgentId: privateOwner,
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
      if (!guest)
        add(
          "service:layout",
          "layout",
          "场景布局",
          scene.layoutRevision,
          type === "room" && view.place.isOwner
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
  const astral = localAstralView(runtime.gaia.layoutDatabase(), view, agentId);
  const npcPaused =
    runtime.gaia.hostState()?.paused ||
    gardenPauseReason(runtime) ||
    !runtime.writable(runtime.agent(agentId), WORLD);
  const canManage = allowsGardenPropertyRole(runtime, agentId);
  /** @type {ReturnType<typeof donationTerms>} */
  let pastryDonation;
  for (const npc of astral.npcs) {
    entities.push({
      id: npc.id,
      kind: "npc",
      label: npc.label,
      version: 1,
      revision: 1,
      state: { activity: npc.state },
    });
    const ownsHold = npc.holds?.some(({ status }) => status === "held");
    const waits = npc.holds?.some(({ status }) => status === "waiting");
    const open = ["trade", "resting"].includes(npc.state);
    const trade = open && npc.offer?.sellable && canManage;
    const donation =
      canManage &&
      npc.nearby &&
      !view.journey &&
      !npcPaused &&
      npc.id === "pastry-chef" &&
      npc.anchor === "pastry-shop" &&
      npc.state === "trade"
        ? donationTerms(runtime.gaia.layoutDatabase(), view.logicalMs)
        : undefined;
    const operations =
      npcPaused || !npc.nearby || view.journey
        ? []
        : [
            ...(npc.talkable ? ["talk"] : []),
            ...(trade && !npc.visitId && !waits && !ownsHold
              ? ["reserve"]
              : []),
            ...(trade && npc.offer?.quantity ? ["buy"] : []),
            ...(ownsHold && canManage && (open || npc.state === "settling")
              ? ["collect"]
              : []),
            ...(donation ? ["donate"] : []),
            ...(npc.feedable && canManage ? ["feed"] : []),
            ...(npc.snack?.available && canManage ? ["taste"] : []),
            ...(npc.soak?.available ? ["soak"] : []),
            ...(npc.browse?.available ? ["browse"] : []),
            ...(npc.listen?.available ? ["listen"] : []),
          ];
    if (donation) pastryDonation = donation;
    if (npc.bubble?.suggestedAction && !operations.includes("reserve"))
      delete npc.bubble.suggestedAction;
    availableActions = [
      ...availableActions,
      ...operations.map(
        (operation) =>
          /** @type {const} */ ({
            action: "npc.interact",
            target: npc.id,
            operation,
            ...(operation === "buy" &&
              npc.visitId && { vendorVisitId: npc.visitId }),
          }),
      ),
    ];
  }
  const result = {
    ...view,
    place: {
      id: placeId,
      label: privateOwner
        ? runtime.agent(privateOwner).name + "的房间"
        : (view.place.label ?? placeLabel(placeId)),
      ...(privateOwner && { ownerAgentId: privateOwner }),
      ...(privateOwner && {
        doorMode: view.place.doorMode,
        isOwner: view.place.isOwner,
      }),
      ...(guest && { visited: true }),
    },
    exits: view.exits.map((exit) => ({
      ...exit,
      label: exit.ownerAgentId
        ? runtime.agent(exit.ownerAgentId).name + "的房间"
        : (exit.label ?? placeLabel(exit.id)),
    })),
    entities,
    availableActions,
    facts,
    services,
    ...(pastryDonation && { pastryDonation }),
    astral,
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

/** @param {Runtime} runtime @param {any} ctx @param {Parameters<typeof reserveHabitatSource>[2]} args */
export function useHabitatService(runtime, ctx, args) {
  runtime.assertActive(ctx);
  /** @type {ReturnType<typeof projectHabitat>} */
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
    const { roomId } =
      /** @type {import("zod").ZodObject<{roomId:import("zod").ZodUUID}>} */ (
        gameDefinitions.game_view[1]
      ).parse(parameters);
    return runtime.gaia.readGame(ctx, args.requestId, roomId);
  }
  if (name === "room_scene_read") {
    if (Object.hasOwn(parameters, "type")) throw Error("GAIA_ACTION_INVALID");
    parameters.type = labels[snapshot.place.id] ? snapshot.place.id : "room";
  }
  if (name === "garden_read") {
    if (Object.keys(parameters).length) throw Error("GAIA_ACTION_INVALID");
    if (service.version !== args.expectedVersion)
      throw Error("GAIA_VERSION_CONFLICT");
    return habitatGardenProjection(
      runtime,
      gardenManagementTurn(runtime, ctx, ctx.agentId) ? ctx.agentId : undefined,
    );
  }
  if (name.endsWith("_read")) {
    if (service.version !== args.expectedVersion)
      throw Error("GAIA_VERSION_CONFLICT");
  } else {
    if (service.kind === "layout") {
      if (Object.hasOwn(parameters, "expectedLayoutRevision"))
        throw Error("GAIA_ACTION_INVALID");
      parameters.expectedLayoutRevision = args.expectedVersion - 1;
    } else if (
      name !== "garden_act" &&
      service.version !== args.expectedVersion
    ) {
      throw Error("GAIA_VERSION_CONFLICT");
    }
    if (
      name === "garden_act" &&
      typeof parameters.kind === "string" &&
      parameters.kind.startsWith("delegate_")
    )
      throw Error("GAIA_ACTION_INVALID");
    // Validate the source shape before claiming an action ID. Dispatch still
    // validates the actual request key and enforces the source tool's policy.
    const schema = /** @type {import("zod").ZodType<any>} */ (
      definitions[/** @type {keyof typeof definitions} */ (name)][1]
    );
    const parsed = schema.parse({ ...parameters, requestId: "gaia_preview" });
    if (name === "garden_act") validateGardenActionInput(parsed, runtime, ctx);
    const world = runtime.gaia.worldFor(ctx.agentId);
    if (name === "garden_act") {
      if (
        !gardenManagementTurn(runtime, ctx, ctx.agentId) ||
        !allowsGardenPropertyRole(runtime, ctx.agentId)
      )
        throw Error("GARDEN_ROLE_UNAVAILABLE");
      const generation = runtime.home.generation(ctx.agentId);
      const existing = habitatSourceRequest(world, ctx.agentId, args.requestId);
      const committedDirectly =
        !existing &&
        currentGardenReceipt(world.db, ctx.agentId, args.requestId, generation);
      if (
        service.version !== args.expectedVersion &&
        !existing &&
        !committedDirectly
      )
        throw Error("GAIA_VERSION_CONFLICT");
      const perform = (/** @type {string} */ requestId) =>
        performGardenAction(
          runtime,
          { kind: "agent", id: ctx.agentId, turnId: ctx.turnId },
          gardenActionInput({ ...parsed, requestId }, runtime, ctx),
        );
      // Validate the digest of a committed direct action before claiming its
      // service alias. A mismatched retry must not poison the valid request.
      const previousReceipt = committedDirectly
        ? perform(args.requestId)
        : undefined;
      const requestId = reserveHabitatSource(
        world,
        snapshot,
        args,
        ctx.agentId,
        generation,
        args.requestId,
      );
      const receipt = previousReceipt ?? perform(requestId);
      return offerGardenCareExperience(
        runtime,
        ctx,
        receipt,
        () =>
          gardenManagementTurn(runtime, ctx, ctx.agentId) &&
          allowsGardenPropertyRole(runtime, ctx.agentId),
      );
    }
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

/** @param {Runtime} runtime @param {any} ctx @param {string} requestId */
export function habitatActionStatus(runtime, ctx, requestId) {
  const world = runtime.gaia.worldFor(ctx.agentId);
  const request = habitatSourceRequest(world, ctx.agentId, requestId);
  if (!request) return undefined;
  /** @type {ReturnType<typeof projectHabitat>} */
  const view = runtime.gaia.observeFor(ctx.agentId, ctx);
  const service = view.services.find(({ id }) => id === request.target);
  if (
    view.place.id !== request.place_id ||
    !service ||
    !service.operations.some(({ tool }) => tool === request.operation) ||
    request.generation !== runtime.home.generation(ctx.agentId)
  )
    throw Error("GAIA_ACTION_NOT_FOUND");
  const source = authoritativeHabitatReceipt(runtime, request, ctx.agentId);
  return {
    worldId: view.worldId,
    requestId,
    action: "use-service",
    operation: request.operation,
    status: source ? "succeeded" : "unknown",
    ...(source && { source }),
  };
}

/** @param {HabitatView} current @param {HabitatView} prior */
export function habitatStillVisible(current, prior) {
  if (current.worldId !== prior.worldId || current.place.id !== prior.place.id)
    return false;
  if (prior.pastryDonation && !current.pastryDonation) return false;
  const knocks = new Map(
    current.roomKnocks?.map((knock) => [knock.guestAgentId, knock.knockId]),
  );
  if (
    prior.roomKnocks?.some(
      (knock) => knocks.get(knock.guestAgentId) !== knock.knockId,
    )
  )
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
