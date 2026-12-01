// @ts-check
import { z } from "zod";
import {
  createWorldIntention,
  goalText,
  intentState,
  listWorldIntentions,
  readWorldIntention,
  reviseWorldIntention,
  worldEventType,
} from "../memory/world-intentions.mjs";
import { GAIA_INTENTION } from "./names.mjs";

/** @typedef {import("../core/runtime.mjs").Runtime & {memory:{bind:(id:string)=>import("../memory/world-intentions.mjs").BoundMemory}}} Runtime */
/** @typedef {import("zod").infer<typeof import("../core/config.mjs").configSchema>} Config */
const target = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const key = { id: z.uuid(), expectedRevision: z.number().int().positive() };
const input = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("list") }),
  z.strictObject({ operation: z.literal("read"), id: key.id }),
  z.strictObject({
    operation: z.literal("create"),
    worldId: z.uuid(),
    goal: goalText,
    eventType: worldEventType,
    entityId: target.optional(),
  }),
  z.strictObject({
    operation: z.literal("revise"),
    ...key,
    goal: goalText.optional(),
    eventType: worldEventType.optional(),
    entityId: target.nullable().optional(),
    clearLink: z.literal(true).optional(),
  }),
  z.strictObject({
    operation: z.literal("set-status"),
    ...key,
    status: intentState,
  }),
  z.strictObject({
    operation: z.literal("link-action"),
    ...key,
    requestId: target,
  }),
]);
export const gaiaIntentionDefinitions = {
  [GAIA_INTENTION]: [
    "在主人格保存你决定长期跟进的模拟世界意愿。先用 gaia_observe 确定 worldId 和可见对象，再 create，填自己的目标和一个世界事件类型。list/read 查看自己的条目、版本和历史。revise 改目标或触发条件，set-status 暂停、恢复或放弃。更新用当前 expectedRevision。link-action 只接受你已执行的原 requestId，可再次核对进行或终结状态。条目只提示可能值得关注的机会。世界行动仍需通过 gaia_act。",
    input,
  ],
};

/** @param {Config["agents"][number]|undefined} agent @param {string|undefined} conversation @param {Pick<Config,"gaia">|undefined} config */
export function gaiaIntentionAvailable(agent, conversation, config) {
  return !!(
    conversation === "@subject" &&
    config?.gaia.enabled &&
    agent &&
    config.gaia.avatarRoles.includes(agent.id) &&
    agent.tools.includes(GAIA_INTENTION)
  );
}

/** @param {Runtime} runtime @param {{agentId:string,conversation:string,intentOnly?:boolean,scheduleRunId?:string}} ctx @param {string} _name @param {z.infer<typeof input>} args */
export function gaiaIntentionTool(runtime, ctx, _name, args) {
  const role = runtime.assertActive(ctx);
  if (
    ctx.intentOnly ||
    ctx.scheduleRunId ||
    !gaiaIntentionAvailable(role, ctx.conversation, runtime.config)
  )
    throw Error("TOOL_DISABLED");
  const world = runtime.gaia.worldFor(ctx.agentId);
  const { worldId } = world.status();
  const memory = runtime.memory.bind(ctx.agentId);
  if (args.operation === "list")
    return { intentions: listWorldIntentions(memory, worldId) };
  if (args.operation === "read")
    return readWorldIntention(memory, worldId, args.id);
  const now = runtime.now();
  if (args.operation === "create" && args.worldId !== worldId)
    throw Error("GAIA_TARGET_UNAVAILABLE");
  if (
    (args.operation === "create" || args.operation === "revise") &&
    args.entityId
  ) {
    const view = runtime.gaia.observeFor(ctx.agentId, ctx);
    if (
      !view.entities.some(
        (/** @type {{id:string}} */ entity) => entity.id === args.entityId,
      ) &&
      view.avatar.id !== args.entityId
    )
      throw Error("GAIA_TARGET_UNAVAILABLE");
  }
  if ((args.operation === "create" || args.operation === "revise") && args.goal)
    runtime.assertSafeOutput(ctx, args.goal);
  if (args.operation === "create") {
    const { goal, eventType, entityId } = args;
    return createWorldIntention(
      memory,
      worldId,
      { goal, eventType, entityId },
      now,
    );
  }
  return reviseWorldIntention(
    memory,
    worldId,
    args.id,
    args.expectedRevision,
    (prior) => {
      if (args.operation === "set-status")
        return { ...prior, status: args.status };
      if (args.operation === "link-action") {
        runtime.assertSafeOutput(ctx, args.requestId);
        const receipt =
          runtime.gaia.creationStatus(ctx.agentId, args.requestId) ??
          runtime.gaia.societyStatus(ctx.agentId, args.requestId) ??
          world.actionStatus(ctx.agentId, args.requestId);
        if (receipt.worldId !== worldId) throw Error("GAIA_TARGET_UNAVAILABLE");
        const { requestId, status, activityId, eventSeq } = receipt;
        return {
          ...prior,
          action: {
            requestId,
            status,
            ...(activityId && { activityId }),
            ...(eventSeq && { eventSeq }),
          },
        };
      }
      const { goal, eventType, entityId, clearLink } = args;
      return {
        ...prior,
        ...(goal !== undefined && { goal }),
        ...(eventType !== undefined && { eventType }),
        ...(entityId !== undefined && { entityId: entityId ?? undefined }),
        ...(clearLink && { action: undefined }),
      };
    },
    now,
  );
}
