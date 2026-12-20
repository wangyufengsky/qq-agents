// @ts-check
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  gaiaDefinitions,
  gaiaToolAvailable,
} from "../tools/gaia-definitions.mjs";
import { homeDesignPatch, homeRevision } from "../home/policy.mjs";
import {
  hasWorldProposalGeometry,
  projectWorldProposalGeometry,
  withWorldProposalGeometry,
} from "../home/world-proposal-geometry.mjs";
import { capacityProposal } from "../gaia/society-protocol.mjs";
import { gardenActionSchema } from "../home/garden-service.mjs";
import {
  authoritativeHabitatReceipt,
  habitatSourceRequest,
} from "../gaia/habitat-requests.mjs";
import { contextProtection } from "./protected-mind.mjs";
import { knownErrorCodes } from "./error-codes.mjs";
import { subjectInboxEnabled } from "./role-rest.mjs";

const actions = [
  "move",
  "start-care",
  "set-moisture",
  "cancel",
  "activity.create",
  "activity.join",
  "activity.leave",
  "activity.start",
  "activity.end",
  "activity.contribute",
  "item.claim",
  "item.release",
  "item.place",
  "proposal.create",
  "proposal.vote",
  "proposal.withdraw",
  "materials.claim",
  "item.craft",
  "item.plant",
  "item.water",
  "item.harvest",
  "item.display",
  "construct.propose",
  "construct.vote",
  "construct.withdraw",
  "construct.activity",
];
const gardenKinds = [
  "plant",
  "water",
  "fertilize",
  "harvest",
  "clear",
  "pop_seed_pod",
  "buy_seed",
  "buy_fertilizer",
  "sell",
  "shelter",
  "unshelter",
  "build_facility",
  "choose_event",
  "chase_thief",
  "resolve_event",
  "buy_mystery_seed",
  "merchant_buy_fertilizer",
  "plant_mystery_seed",
  "merchant_buy",
  "merchant_sell",
  "craft_gift",
  "buy_gift",
  "display_gift",
  "withdraw_gift",
  "use_gift",
];
const roomPatch = z.strictObject({
  expectedLayoutRevision: homeRevision,
  operations: homeDesignPatch,
});

const invalid = () => Error("INVALID_REQUEST");
const gardenFieldsWithAudience = new Set([
  "kind",
  "recipient",
  "note",
  "description",
  "publishNote",
  "text",
]);
const [firstGardenCommand, ...otherGardenCommands] = gardenKinds.map((kind) => {
  const definition = gardenActionSchema.options.find(
    (option) => option.shape.kind.safeParse(kind).success,
  );
  if (!definition) throw Error("WORLD_PROPOSAL_MISSING_DEFINITION");
  const args = z.strictObject(
    Object.fromEntries(
      Object.entries(definition.shape).filter(
        ([name]) => !gardenFieldsWithAudience.has(name),
      ),
    ),
  );
  return z.strictObject({ kind: z.literal(kind), args });
});
const gardenCommand = z.discriminatedUnion("kind", [
  firstGardenCommand,
  ...otherGardenCommands,
]);

const localService = (
  /** @type {string} */ target,
  /** @type {string} */ operation,
  /** @type {z.ZodType} */ parameters,
) =>
  z.strictObject({
    action: z.literal("use-service"),
    target: z.literal(target),
    operation: z.literal(operation),
    expectedVersion: z.number().int().positive(),
    parameters,
  });
const gaiaServiceGarden = localService(
  "service:garden",
  "garden_act",
  gardenCommand,
);
const gaiaServiceLayout = localService(
  "service:layout",
  "room_scene_patch",
  roomPatch.omit({ expectedLayoutRevision: true }),
);

const gaiaDefinition = gaiaDefinitions.gaia_act[1];
if (typeof gaiaDefinition === "string")
  throw Error("WORLD_PROPOSAL_MISSING_DEFINITION");
/** @type {z.ZodObject[]} */
const originalActions = gaiaDefinition.options.flatMap(
  (/** @type {any} */ entry) => entry.options ?? [entry],
);
const gaiaActions = actions.map((name) => {
  const definition = originalActions.find(
    (entry) => entry.shape.action.safeParse(name).success,
  );
  if (!definition) throw Error("WORLD_PROPOSAL_MISSING_DEFINITION");
  // The inbox can hand off a capacity change, but not new public prose.
  if (name === "proposal.create")
    return capacityProposal.omit({ requestId: true });
  return name === "item.craft"
    ? definition.omit({ requestId: true, name: true, description: true })
    : definition.omit({ requestId: true });
});
const gaiaCommand = z.union([
  gaiaServiceGarden,
  gaiaServiceLayout,
  ...gaiaActions,
]);
const proposalFields = {
  kind: z.literal("world-action"),
  note: z.string().trim().min(1).max(240).optional(),
};

export const worldProposalSchema = z.discriminatedUnion("tool", [
  z.strictObject({
    ...proposalFields,
    tool: z.literal("gaia_act"),
    parameters: gaiaCommand,
  }),
  z.strictObject({
    ...proposalFields,
    tool: z.literal("garden_act"),
    parameters: gardenCommand,
  }),
  z.strictObject({
    ...proposalFields,
    tool: z.literal("room_scene_patch"),
    parameters: roomPatch,
  }),
]);

/** @typedef {z.infer<typeof worldProposalSchema>} Proposal */
/** @typedef {{id:string,identityGeneration:string,worldId:string,agentId?:string,executionNonce:string}} ExecutionIdentity */
/** @typedef {ExecutionIdentity & {proposal:unknown}} Item */

/** @param {Proposal} proposal */
function sourceOperation(proposal) {
  if (proposal.tool !== "gaia_act") return proposal.tool;
  const args = /** @type {any} */ (proposal.parameters);
  return args.action === "use-service" ? args.operation : proposal.tool;
}

/** @param {any} runtime @param {any} actor @param {Proposal} proposal @param {any} [ctx] */
function assertToolPermission(runtime, actor, proposal, ctx) {
  const scope =
    ctx?.worldTurn || ctx?.recipient === "@world" ? "@world" : "@subject";
  const tools = runtime.toolsFor(actor, scope);
  const current = ctx?.conversation === scope ? ctx.allowedTools : undefined;
  const operation = sourceOperation(proposal);
  const required = [proposal.tool, operation];
  if (operation === "room_scene_patch") required.push("room_scene_read");
  if (
    required.some(
      (tool) => !tools.includes(tool) || (current && !current.includes(tool)),
    )
  )
    throw Error("TOOL_DISABLED");
}

/** @param {any} runtime @param {any} ctx @param {any} actor */
function assertSource(runtime, ctx, actor) {
  if (
    runtime.protectedWork.context(ctx) ||
    !runtime.subject.canAutoDisclose(actor, contextProtection(runtime, ctx))
  )
    throw Error("SUBJECT_INBOX_SOURCE_DENIED");
  runtime.home.rooms.assertNoProtectedSource(ctx);
}

/** @param {any} runtime @param {any} ctx @param {unknown} input */
export function validateWorldProposal(runtime, ctx, input) {
  const actor = runtime.assertActive(ctx);
  let proposal = parseProposal(input);
  assertSource(runtime, ctx, actor);
  if (
    ctx.conversation === "@subject" &&
    !runtime.worldResidents?.presence(actor.id)
  )
    throw Error("GAIA_AVATAR_UNBOUND");
  assertToolPermission(
    runtime,
    actor,
    proposal,
    ctx.conversation === "@subject" ? { recipient: "@world" } : undefined,
  );
  runtime.assertSafeOutput(ctx, JSON.stringify(proposal));
  const operations = roomOperations(proposal);
  if (hasWorldProposalGeometry(operations)) {
    if (proposal.note !== undefined) throw invalid();
    const projected = projectWorldProposalGeometry(operations);
    const params = /** @type {any} */ (proposal.parameters);
    proposal = parseProposal({
      ...proposal,
      parameters:
        proposal.tool === "gaia_act"
          ? {
              ...params,
              parameters: { ...params.parameters, operations: projected },
            }
          : { ...params, operations: projected },
    });
  }
  return proposal;
}

/** @param {Proposal} proposal @returns {z.infer<typeof homeDesignPatch>} */
function roomOperations(proposal) {
  if (sourceOperation(proposal) !== "room_scene_patch") return [];
  const params = /** @type {any} */ (proposal.parameters);
  return (proposal.tool === "gaia_act" ? params.parameters : params).operations;
}

/** @param {unknown} input @returns {Proposal} */
function parseProposal(input) {
  const parsed = worldProposalSchema.safeParse(input);
  if (!parsed.success) throw invalid();
  return parsed.data;
}

/** @param {any} runtime @param {any} actor @param {Item} item */
function authority(runtime, actor, item) {
  if (
    !item ||
    typeof item.id !== "string" ||
    !item.id ||
    !z.uuid().safeParse(item.executionNonce).success ||
    (item.agentId !== undefined && item.agentId !== actor.id) ||
    runtime.home.generation(actor.id) !== item.identityGeneration
  )
    throw Error("HOME_IDENTITY_CHANGED");
  const world = runtime.gaia.publicWorld();
  if (world.clockState().worldId !== item.worldId)
    throw Error("GAIA_TARGET_UNAVAILABLE");
  return world;
}

/** @param {ExecutionIdentity} item @param {string} agentId */
function executionKey(item, agentId) {
  return (
    "world_" +
    createHash("sha256")
      .update(
        JSON.stringify([
          agentId,
          item.worldId,
          item.identityGeneration,
          item.id,
          item.executionNonce,
        ]),
      )
      .digest("hex")
  );
}

/** @param {any} world @param {string} actor @param {unknown} id */
function safePlace(world, actor, id) {
  if (typeof id !== "string") return undefined;
  const place = world.db
    .prepare("SELECT access,owner FROM places WHERE id=?")
    .get(id);
  if (place?.access === "public")
    return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id)
      ? { kind: "public", placeId: id }
      : { kind: "public" };
  return place?.owner === actor ? { kind: "own-room" } : undefined;
}

/** @param {any} runtime @param {any} actor @param {any} world @param {Proposal} proposal */
function readCurrentState(runtime, actor, world, proposal) {
  const operation = sourceOperation(proposal);
  const params = /** @type {any} */ (proposal.parameters);
  if (operation === "room_scene_patch") {
    const { layoutRevision } = runtime.home.rooms.store.layout(
      runtime.home.generation(actor.id),
    );
    return { domain: "layout", layoutRevision };
  }
  if (operation === "garden_act") {
    const garden = runtime.home.garden;
    if (!garden.initialized()) return { domain: "garden", initialized: false };
    const state = garden.observe(runtime.now());
    const plotNumber = (
      proposal.tool === "gaia_act" ? params.parameters : params
    ).args.plot;
    const plot = state.plots.find(
      (/** @type {any} */ entry) => entry.id === plotNumber,
    );
    return {
      domain: "garden",
      revision: state.revision,
      ...(plot && {
        plot: plot.id,
        planted: Boolean(plot.plant),
        sheltered: Boolean(plot.sheltered),
        ...(plot.plant && {
          cropId: plot.plant.cropId,
          plantStatus: plot.plant.status,
        }),
      }),
    };
  }
  return readAvatarState(actor, world, runtime.home.generation(actor.id));
}

/** @param {any} actor @param {any} world @param {string} generation */
function readAvatarState(actor, world, generation) {
  const avatar = world.db
    .prepare(
      `
    SELECT e.place_id,e.version FROM avatars a JOIN entities e ON e.id=a.entity_id
    WHERE a.agent_id=? AND a.generation=?
  `,
    )
    .get(actor.id, generation);
  return {
    domain: "gaia",
    ...(avatar && {
      place: safePlace(world, actor.id, avatar.place_id),
      avatarVersion: avatar.version,
    }),
  };
}

/** @param {any} runtime @param {any} ctx @param {Item} item */
export function currentWorldProposalState(runtime, ctx, item) {
  try {
    const actor = runtime.assertActive(ctx);
    const proposal = parseProposal(item.proposal);
    assertSource(runtime, ctx, actor);
    assertToolPermission(runtime, actor, proposal, ctx);
    return readCurrentState(
      runtime,
      actor,
      authority(runtime, actor, item),
      proposal,
    );
  } catch {
    return undefined;
  }
}

/** @param {any} runtime @param {any} ctx @param {any} world @param {Item} item @param {string} requestId @param {any} params */
function previousGaiaReceipt(runtime, ctx, world, item, requestId, params) {
  if (params.action === "use-service") {
    const prior = habitatSourceRequest(world, ctx.agentId, requestId);
    if (
      !prior ||
      prior.generation !== item.identityGeneration ||
      prior.operation !== params.operation ||
      prior.target !== params.target
    )
      return undefined;
    const receipt = authoritativeHabitatReceipt(runtime, prior, ctx.agentId);
    return receipt && { status: "succeeded", source: receipt };
  }
  const receipt = storedGaiaReceipt(
    world,
    ctx.agentId,
    item.identityGeneration,
    requestId,
  );
  if (!receipt) return undefined;
  if (receipt.action !== params.action) throw Error("GAIA_REQUEST_CONFLICT");
  return receipt.domain === undefined
    ? world.actionStatus(ctx.agentId, requestId)
    : receipt;
}

/** @param {any} world @param {string} agentId @param {string} generation @param {string} requestId */
function storedGaiaReceipt(world, agentId, generation, requestId) {
  const row = world.db
    .prepare(
      `
    SELECT r.result FROM avatar_receipts r JOIN avatars a ON a.entity_id=r.avatar_id
    WHERE a.agent_id=? AND a.generation=? AND r.request_id=?
  `,
    )
    .get(agentId, generation, requestId);
  return row && JSON.parse(row.result);
}

/** @typedef {ExecutionIdentity & {source:string,desktopUnified?:boolean}} ReceiptIdentity */

/** @param {any} runtime @param {any} actor @param {ReceiptIdentity} item @param {any} cached */
function readTerminalCare(runtime, actor, item, cached) {
  if (
    cached?.status !== "running" ||
    cached.action !== "start-care" ||
    !Number.isSafeInteger(cached.worldEventSeq) ||
    actor.id !== item.agentId ||
    !z.uuid().safeParse(item.executionNonce).success
  )
    return undefined;
  const world = runtime.gaia.gardenPropertyWorld();
  if (!world || world.clockState().worldId !== item.worldId) return undefined;
  const requestId = executionKey(item, actor.id);
  return world.readSnapshot(() => {
    const currentIdentity = world.db
      .prepare(
        "SELECT 1 FROM habitat_residents WHERE agent_id=? AND generation=? AND active=1",
      )
      .get(actor.id, item.identityGeneration);
    if (!currentIdentity) return undefined;
    const start = storedGaiaReceipt(
      world,
      actor.id,
      item.identityGeneration,
      requestId,
    );
    if (
      start?.action !== "start-care" ||
      start.status !== "running" ||
      start.eventSeq !== cached.worldEventSeq
    )
      return undefined;
    const result = world.actionStatus(actor.id, requestId);
    if (result.status === "running") return undefined;
    const output = {
      action: "start-care",
      worldEventSeq: result.eventSeq,
      currentState: readAvatarState(actor, world, item.identityGeneration),
    };
    if (result.status === "completed") return { status: "executed", ...output };
    if (result.status === "canceled" || result.status === "interrupted")
      return {
        status: "failed",
        error: "GAIA_COMMAND_DENIED",
        outcome: result.status,
        ...output,
      };
    return undefined;
  });
}

/** Tick checks only an approved native receipt. The caller bounds its pending rows.
 * @param {any} runtime @param {{id:string}} actor @param {ReceiptIdentity} item @param {any} cached */
export function pollWorldProposalReceipt(runtime, actor, item, cached) {
  if (cached?.status !== "running" || cached.action !== "start-care")
    return undefined;
  try {
    const current = runtime.agent(actor.id);
    if (
      !subjectInboxEnabled(current) ||
      !runtime.writable(current, "@subject") ||
      !runtime.writable(current, item.source) ||
      !runtime.subjectInbox.sourceAllowed(
        current,
        item.source,
        item.desktopUnified,
      ) ||
      !["@subject", item.source].every((scope) =>
        gaiaToolAvailable(
          current,
          "gaia_action_status",
          scope,
          runtime.config,
          item.desktopUnified,
        ),
      )
    )
      return undefined;
    return readTerminalCare(runtime, current, item, cached);
  } catch {
    return undefined;
  }
}

/** Refresh for a live authorized model turn with its actual source restrictions.
 * @param {any} runtime @param {any} ctx @param {ReceiptIdentity} item @param {any} cached */
export function refreshWorldProposalReceipt(runtime, ctx, item, cached) {
  if (cached?.status !== "running" || cached.action !== "start-care")
    return undefined;
  try {
    const actor = runtime.assertActive(ctx);
    if (
      (ctx.conversation !== "@subject" && ctx.conversation !== item.source) ||
      ctx.intentOnly ||
      ctx.scheduleRunId ||
      !gaiaToolAvailable(
        actor,
        "gaia_action_status",
        ctx.conversation,
        runtime.config,
        ctx.desktopUnified,
      )
    )
      return undefined;
    assertSource(runtime, ctx, actor);
    return pollWorldProposalReceipt(runtime, actor, item, cached);
  } catch {
    return undefined;
  }
}

const retryErrors = new Set([
  "GAIA_BACKLOG_PENDING",
  "UPDATE_IN_PROGRESS",
  "RUNTIME_CLOSING",
]);
/** @param {unknown} candidate @param {string} fallback */
const safeError = (candidate, fallback) =>
  typeof candidate === "string" && knownErrorCodes.has(candidate)
    ? candidate
    : fallback;

/** @param {any} runtime @param {any} ctx @param {Item} item */
export async function executeWorldProposal(runtime, ctx, item) {
  try {
    const actor = runtime.assertActive(ctx);
    if (
      (ctx.conversation !== "@subject" && !ctx.worldTurn) ||
      ctx.runtimeKind ||
      ctx.intentOnly ||
      ctx.scheduleRunId
    )
      throw Error("TOOL_DISABLED");
    const proposal = parseProposal(item.proposal);
    assertSource(runtime, ctx, actor);
    assertToolPermission(runtime, actor, proposal, ctx);
    const world = authority(runtime, actor, item);
    const requestId = executionKey(item, actor.id);
    const operation = sourceOperation(proposal);
    const params = /** @type {any} */ (proposal.parameters);
    let result =
      proposal.tool === "gaia_act"
        ? previousGaiaReceipt(runtime, ctx, world, item, requestId, params)
        : undefined;
    if (!result) {
      let args = { ...params, requestId };
      if (operation === "room_scene_patch") {
        await runtime.executeTool(ctx, "room_scene_read", { type: "room" });
        // Reading layout refreshes proof, but must never substitute a new optimistic revision.
        runtime.assertActive(ctx);
        authority(runtime, actor, item);
        args =
          proposal.tool === "gaia_act"
            ? {
                ...args,
                parameters: {
                  ...args.parameters,
                  identityGeneration: item.identityGeneration,
                },
              }
            : { ...args, identityGeneration: item.identityGeneration };
      }
      const perform = () => runtime.executeTool(ctx, proposal.tool, args);
      const operations = roomOperations(proposal);
      if (hasWorldProposalGeometry(operations)) {
        // Habitat routes derive the underlying layout key from the outer request.
        const layoutRequest =
          proposal.tool === "gaia_act"
            ? createHash("sha256")
                .update(
                  JSON.stringify([
                    item.worldId,
                    actor.id,
                    item.identityGeneration,
                    requestId,
                  ]),
                )
                .digest("hex")
            : requestId;
        result = await withWorldProposalGeometry(
          ctx,
          layoutRequest,
          operations,
          perform,
        );
      } else result = await perform();
    }
    const currentState = currentWorldProposalState(runtime, ctx, item);
    const output = {
      ...(currentState && { currentState }),
      ...(Number.isSafeInteger(result?.eventSeq) && {
        worldEventSeq: result.eventSeq,
      }),
      ...(Number.isSafeInteger(result?.source?.revision) && {
        committedRevision: result.source.revision,
      }),
    };
    if (proposal.tool !== "gaia_act") {
      const revision =
        operation === "room_scene_patch"
          ? result?.layoutRevision
          : result?.revision;
      if (!Number.isSafeInteger(revision))
        throw Error("GAIA_RULE_STATE_INVALID");
      return { status: "executed", ...output, committedRevision: revision };
    }
    if (result?.status === "running")
      return {
        status: "running",
        ...(params.action === "start-care" && { action: "start-care" }),
        ...output,
      };
    // use-service returns real tool receipts instead of native action status.
    const revision =
      operation === "room_scene_patch"
        ? result?.layoutRevision
        : result?.revision;
    if (
      result?.status === "succeeded" ||
      result?.status === "completed" ||
      (params.action === "cancel" && result?.status === "canceled") ||
      (operation !== "gaia_act" && Number.isSafeInteger(revision))
    ) {
      let committedPlace;
      if (params.action === "move" && Number.isSafeInteger(result.eventSeq)) {
        const event = world.db
          .prepare(
            "SELECT json_extract(payload,'$.to') AS dest FROM events WHERE seq=? AND type='avatar.moved'",
          )
          .get(result.eventSeq);
        committedPlace = safePlace(world, actor.id, event?.dest);
      }
      return {
        status: "executed",
        ...output,
        ...(Number.isSafeInteger(revision) && { committedRevision: revision }),
        ...(committedPlace && { committedPlace }),
      };
    }
    return {
      status: "failed",
      error: safeError(result?.reason, "GAIA_COMMAND_DENIED"),
      ...output,
    };
  } catch (cause) {
    const error = safeError(
      /** @type {Error} */ (cause)?.message,
      "INVALID_REQUEST",
    );
    const currentState = currentWorldProposalState(runtime, ctx, item);
    return {
      status: retryErrors.has(error) ? "running" : "failed",
      error,
      ...(currentState && { currentState }),
    };
  }
}
