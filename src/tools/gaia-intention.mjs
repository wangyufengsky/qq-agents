// @ts-check
import { z } from "zod";
import {
  createWorldIntention,
  goalText,
  planDetails,
  worldMs,
  intentState,
  listWorldIntentions,
  readWorldIntention,
  reviseWorldIntention,
  worldEventType,
} from "../memory/world-intentions.mjs";
import { outstandingPostcard, postcardEvent } from "../gaia/astral-post.mjs";
import { postExpansion } from "../gaia/astral-topology-store.mjs";
import { appointments } from "../gaia/appointments.mjs";
import { requireActor, state as worldState } from "../gaia/society-state.mjs";
import { planProgress } from "../gaia/plans.mjs";
import { lifeConditions } from "../gaia/life.mjs";
import { GAIA_INTENTION } from "./names.mjs";
import { recordPresentedResults } from "../gaia/experience.mjs";
import { changeFollow, listFollows } from "../gaia/follows.mjs";

/** @typedef {import("../core/runtime.mjs").Runtime & {memory:{bind:(id:string)=>ReturnType<import("../memory/store.mjs").MemoryStore["bind"]>}}} Runtime */
/** @typedef {import("zod").infer<typeof import("../core/config.mjs").configSchema>} Config */
const target = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const key = { id: z.uuid(), expectedRevision: z.number().int().positive() };
const followInput = z.strictObject({
  operation: z.enum(["follow", "unfollow"]),
  requestId: target,
});
export const worldIntentionDefinition = [
  "对自己办的委托或投稿，用回执的 follow 草稿记挂结果。取消用 unfollow 和原 requestId，不会撤回原动作。currentStatus 是现状，收到 followResult 无需补查历史。unavailable 仍可取消。",
  followInput,
];
const input = z.discriminatedUnion("operation", [
  followInput.extend({ operation: z.literal("follow") }),
  followInput.extend({ operation: z.literal("unfollow") }),
  z.strictObject({ operation: z.literal("conditions") }),
  z.strictObject({
    operation: z.literal("calendar"),
    fromMs: worldMs.optional(),
    untilMs: worldMs.optional(),
  }),
  z.strictObject({
    operation: z.literal("list"),
    fromRequestId: target.optional(),
  }),
  z.strictObject({ operation: z.literal("read"), id: key.id }),
  z.strictObject({
    operation: z.literal("create"),
    worldId: z.uuid().optional(),
    goal: goalText,
    plan: planDetails.optional(),
    eventType: worldEventType.optional(),
    entityId: target.optional(),
  }),
  z.strictObject({
    operation: z.literal("revise"),
    ...key,
    goal: goalText.optional(),
    eventType: worldEventType.nullable().optional(),
    plan: planDetails.nullable().optional(),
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
    "在主人格保存你决定长期跟进的模拟世界意愿。记挂自己的委托或投稿结果可直接用回执的 follow 草稿和原 requestId，unfollow 只取消记挂。list 的 follows 可查记挂和取消草稿，有 next 原样传入翻页。currentStatus 是现状，followResult 是结果，unavailable 仍可取消。简表用 gaia_action_status 查 requestId，用 read 查计划 id。manual 表示只能主动查看，unknown 表示提交未确认，不会自动重发。用 conditions 取得 worldId、常用条件、适用范围、提示方式 delivery 和生活唤醒设置，或从 gaia_observe 取 worldId 和可见对象。create 只需 goal，可选 worldId、eventType 和 plan。plan 可含私有 nextStep、placeId、自己参与的约定 appointmentId（只作关联）、世界毫秒 fromMs（含）及 untilMs（不含）、condition（dry 无雨、rain 有雨、night-ferry 夜船、low-tide 退潮）。calendar 按可选时间窗查看本人计划、当前世界钟和双方约定，包括改期候选、时间冲突和从这里步行含候船的估计。latestDepartureMs 是赶上时间窗结束前的最晚出发时刻，实际走动需重查。现实备忘沿用主人格。revise 整体替换 plan，传 null 清除计划详情或事件条件。set-status 可用 completed 标为完成。可选 entityId 只填当前可见对象或自身化身。需在当地看见对象，社区与作品以有权查看的历史为准。未识别的条件仍保存目标，followUp=unsupported 表示无法按此条件提醒，manual 表示只能主动查看。关注回信时用 create 或 revise 明确指定 eventType=astral.postcard-landed，不填 entityId，仅绑定自己当前航行中的一只瓶子。未绑定时只保存目标。list/read 可在异地查看本人到岸状态，提示随已有生活回合出现，presented 表示已提示，unknown 表示提交未确认且不会自动重发，读信和领取仍须在邮局。list/read 查看自己的条目、版本和历史。revise 改目标或触发条件，set-status 暂停、恢复或放弃。更新用当前 expectedRevision。link-action 只接受你已执行的原 requestId，可再次核对进行或终结状态。条目只提示可能值得关注的机会。世界行动仍需通过 gaia_act。",
    input,
  ],
};

/** @param {Config["agents"][number]|undefined} agent @param {string|undefined} conversation @param {Pick<Config,"gaia">|undefined} config */
export function gaiaIntentionAvailable(agent, conversation, config) {
  return !!(
    (conversation === "@subject" || conversation === "@world") &&
    config?.gaia &&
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
    (ctx.conversation === "@world" &&
      args.operation !== "follow" &&
      args.operation !== "unfollow") ||
    !gaiaIntentionAvailable(role, ctx.conversation, runtime.config)
  )
    throw Error("TOOL_DISABLED");
  if (args.operation === "follow" || args.operation === "unfollow") {
    runtime.assertSafeOutput(ctx, args.requestId);
    const result = changeFollow(runtime, ctx, args.operation, args.requestId);
    if ("followResult" in result) {
      const { worldId } = runtime.gaia.worldFor(ctx.agentId).clockState();
      const expected = structuredClone(result);
      runtime.stageToolOutput(ctx, result, [
        {
          value: result,
          expected,
          commit: () =>
            recordPresentedResults(
              runtime,
              ctx,
              "gaia_intention",
              worldId,
              expected,
            ),
        },
      ]);
    }
    return result;
  }
  const world = runtime.gaia.worldFor(ctx.agentId);
  const { worldId, logicalMs, paused } = world.clockState();
  const memory = runtime.memory.bind(ctx.agentId);
  const social = () => ({
    ...worldState(world),
    actor: requireActor(world.db, role.id),
    eligible: new Set(runtime.config.gaia.avatarRoles),
  });
  const conditions = lifeConditions();
  const lifeEnabled = runtime.subject.lifeAvailable(role);
  const generation = String(runtime.home.generation(ctx.agentId));
  const bottle = outstandingPostcard(world.db, generation);
  const notice = memory.state("@subject").postcardNotice;
  if (args.operation === "conditions") {
    if (postExpansion(world.db))
      conditions.push({
        eventType: postcardEvent,
        scope: "own",
        target: "current-sailing-bottle",
      });
    return {
      worldId,
      logicalMs,
      paused,
      lifeEnabled,
      conditions: conditions.map((condition) => ({
        ...condition,
        delivery: !lifeEnabled
          ? "manual"
          : condition.eventType === postcardEvent
            ? "next-eligible-turn"
            : "opportunity",
      })),
    };
  }
  /** @param {import("../memory/world-intentions.mjs").WorldIntention} item */
  function describe(item) {
    const progress = item.plan
      ? planProgress(world.db, item, logicalMs)
      : undefined;
    if (!item.eventType)
      return {
        ...item,
        progress,
        followUp:
          item.status !== "active"
            ? item.status
            : lifeEnabled &&
                (item.plan?.condition ||
                  item.plan?.fromMs !== undefined ||
                  item.plan?.untilMs !== undefined)
              ? "next-eligible-turn"
              : "manual",
      };
    if (item.eventType === postcardEvent) {
      const { postcard, ...rest } = item;
      const bound =
        postcard?.generation === generation &&
        bottle &&
        bottle.id === postcard.bottleId;
      const delivery =
        notice?.worldId === worldId && notice.bottleId === postcard?.bottleId
          ? notice.status
          : undefined;
      const followUp =
        item.status !== "active"
          ? item.status
          : !postcard
            ? "unbound"
            : !bound
              ? "ended"
              : (delivery ?? (lifeEnabled ? "next-eligible-turn" : "manual"));
      return {
        ...rest,
        progress,
        followUp,
        ...(bound && item.status !== "abandoned" && { postcard: bottle }),
      };
    }
    const known = conditions.some(
      ({ eventType }) => eventType === item.eventType,
    );
    const history = /^(society|creation)\./.test(item.eventType);
    const followUp =
      item.status !== "active"
        ? item.status
        : !known && !history
          ? "unsupported"
          : !lifeEnabled
            ? "manual"
            : known
              ? "opportunity"
              : "if-visible-in-history";
    return { ...item, progress, followUp };
  }
  if (args.operation === "calendar") {
    const from = args.fromMs ?? logicalMs,
      until = args.untilMs ?? Infinity;
    if (until <= from) throw Error("GAIA_CLOCK_INVALID");
    // Filter the requested window before imposing any recent-history cutoff.
    const plans = listWorldIntentions(memory, worldId, -1)
      .filter(
        ({ plan, status, eventType }) =>
          (plan || !eventType) &&
          status !== "abandoned" &&
          status !== "completed" &&
          (plan?.fromMs ?? 0) < until &&
          (plan?.untilMs ?? Infinity) > from,
      )
      .sort(
        (a, b) => (a.plan?.fromMs ?? Infinity) - (b.plan?.fromMs ?? Infinity),
      )
      .map(describe);
    const state = memory.state("@subject");
    return {
      worldId,
      clock: "world",
      logicalMs,
      paused,
      plans,
      appointments: appointments(social(), {
        fromMs: from,
        untilMs: until,
        travel: true,
      }),
      ...(state.nextCheckNote &&
        state.nextCheckAt && {
          reminder: { clock: "wall", atMs: state.nextCheckAt },
        }),
    };
  }
  if (args.operation === "list") {
    const intentions = listWorldIntentions(memory, worldId).map(describe);
    // Render once at delivery so the full page and smaller variants agree
    // on which requests are still pending. Only full results convey facts.
    const result = { intentions };
    const plans = intentions.map(({ id }) => ({ id }));
    /** @type {ReturnType<typeof listFollows>} */
    let follows = [];
    /** @param {{id:string}[]} rows @param {boolean} names @param {number} [limit] */
    function compact(rows, names, limit = follows.length) {
      const ids = follows.slice(0, limit).map((row) => ({
        requestId: row.requestId,
        ...(names && "name" in row && { name: row.name }),
      }));
      return {
        intentions: rows,
        ...(ids.length && { follows: ids }),
        ...(limit < follows.length && {
          moreFollows: follows.length - limit,
          next: { operation: "list", fromRequestId: follows[limit].requestId },
        }),
      };
    }
    runtime.stageToolOutput(ctx, result, [
      {
        render: () => {
          follows = listFollows(runtime, ctx, args.fromRequestId);
          return follows.length ? { intentions, follows } : result;
        },
        commit: () =>
          recordPresentedResults(runtime, ctx, GAIA_INTENTION, worldId, {
            follows,
          }),
      },
      // Prefer a recognizable title to a bare request number.
      { render: () => compact(intentions, true) },
      { render: () => compact(intentions, false) },
      { render: () => compact(plans, true) },
      { render: () => compact(plans, false) },
      // Even 100 plan IDs and sixteen maximum-length requests fit inline.
      { render: () => compact(plans, false, 16) },
    ]);
    return result;
  }
  if (args.operation === "read") {
    const result = readWorldIntention(memory, worldId, args.id);
    return {
      intention: describe(result.intention),
      history: result.history.map(({ postcard, ...row }) => ({
        ...row,
        ...(postcard?.generation === generation && {
          bottleId: postcard.bottleId,
        }),
      })),
    };
  }
  const now = runtime.now();
  if (
    args.operation === "create" &&
    args.worldId !== undefined &&
    args.worldId !== worldId
  )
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
  if (
    (args.operation === "create" || args.operation === "revise") &&
    args.plan
  ) {
    const { nextStep, placeId, appointmentId } = args.plan;
    if (appointmentId && !appointments(social(), { id: appointmentId }).length)
      throw Error("GAIA_TARGET_UNAVAILABLE");
    if (nextStep) runtime.assertSafeOutput(ctx, nextStep);
    if (
      placeId &&
      !world.db
        .prepare(
          "SELECT 1 FROM places WHERE id=? AND (access='public' OR owner=?)",
        )
        .get(placeId, ctx.agentId)
    )
      throw Error("GAIA_TARGET_UNAVAILABLE");
  }
  // A goal edit or a status change must never subscribe an old string to a new bottle.
  const postcard =
    (args.operation === "create" || args.operation === "revise") &&
    args.eventType === postcardEvent &&
    bottle?.status === "sailing"
      ? { generation, bottleId: bottle.id }
      : undefined;
  if (args.operation === "create") {
    const { goal, eventType, entityId } = args;
    if (eventType === postcardEvent && entityId)
      throw Error("GAIA_TARGET_UNAVAILABLE");
    return describe(
      createWorldIntention(
        memory,
        worldId,
        { goal, eventType, entityId, postcard, plan: args.plan },
        now,
      ),
    );
  }
  return describe(
    reviseWorldIntention(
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
          if (receipt.worldId !== worldId)
            throw Error("GAIA_TARGET_UNAVAILABLE");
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
        if (
          (eventType === undefined ? prior.eventType : eventType) ===
            postcardEvent &&
          entityId
        )
          throw Error("GAIA_TARGET_UNAVAILABLE");
        return {
          ...prior,
          ...(goal !== undefined && { goal }),
          ...(args.plan !== undefined && { plan: args.plan ?? undefined }),
          ...(eventType !== undefined && {
            eventType: eventType ?? undefined,
            postcard:
              postcard ??
              (eventType === postcardEvent ? prior.postcard : undefined),
            ...(eventType === postcardEvent && { entityId: undefined }),
          }),
          ...(entityId !== undefined && { entityId: entityId ?? undefined }),
          ...(clearLink && { action: undefined }),
        };
      },
      now,
    ),
  );
}
