// @ts-check
import { GAIA_INTENTION } from "../tools/names.mjs";
import { commissionOutcome } from "./commissions.mjs";
import { submissionOutcome } from "./exhibitions.mjs";
import { requireActor, state as worldState } from "./society-state.mjs";

/** @typedef {{worldId:string,generation:string,requestId:string,turnId?:string}} Ref */
/** @typedef {ReturnType<typeof scopeFor>} Scope */

/** @param {any} runtime @param {any} ctx */
export function canFollow(runtime, ctx) {
  return (
    !ctx.worldRestrictedRead &&
    !ctx.intentOnly &&
    !ctx.scheduleRunId &&
    (!ctx.allowedTools || ctx.allowedTools.includes(GAIA_INTENTION)) &&
    runtime
      .toolsForContext(runtime.agent(ctx.agentId), ctx)
      .includes(GAIA_INTENTION)
  );
}

// Keep only the original request reference. Neither the order nor the work
// becomes a copy of a private plan, and a new avatar can't inherit a notice.
/** @param {any} runtime @param {string} agentId */
function scopeFor(runtime, agentId) {
  const world = runtime.gaia.boundWorld(agentId);
  if (!world) throw Error("GAIA_TARGET_UNAVAILABLE");
  const clock = worldState(world);
  const generation = runtime.home.generation(agentId);
  const memory = runtime.memory.bind(agentId);
  const state = memory.state("@subject");
  /** @type {Ref[]} */
  const all = Array.isArray(state.worldFollows) ? state.worldFollows : [];
  const refs = all.filter(
    (r) => r?.worldId === clock.worldId && r.generation === generation,
  );
  const social = {
    ...clock,
    actor: requireActor(world.db, agentId),
    exhibit: { runtime, bookAccess: true },
  };
  return { runtime, agentId, memory, state, all, refs, social, generation };
}

/** @param {Scope} scope @param {Ref[]} [all] */
function save(scope, all = scope.all) {
  if (all.length) scope.state.worldFollows = all;
  else delete scope.state.worldFollows;
  scope.memory.setState("@subject", scope.state);
}

/** @param {Scope} scope @param {string} requestId */
function receiptFor({ runtime, agentId }, requestId) {
  try {
    return runtime.gaia.societyStatus(agentId, requestId);
  } catch {
    // One lost audience must not hide unrelated receipts.
  }
}

/** @param {Scope} scope @param {any} receipt */
function outcome({ social }, receipt) {
  if (
    receipt?.status !== "succeeded" ||
    receipt.worldId !== social.worldId ||
    !receipt.target
  )
    return;
  try {
    if (receipt.action === "commission.create")
      return commissionOutcome(social, receipt.target);
    if (receipt.action === "exhibition.contribute" && receipt.entryId)
      return submissionOutcome(social, receipt.target, receipt.entryId);
  } catch {
    // An unavailable piece isn't proof it missed the opening.
  }
}

/** @param {Scope} scope @param {any} receipt @param {Ref|undefined} ref @param {{name:string,result?:string}} detail */
function choice({ runtime, agentId }, receipt, ref, { result }) {
  const following = !!ref;
  const followUp = ref?.turnId
    ? "unknown"
    : runtime.subject.lifeAvailable(runtime.agent(agentId))
      ? "next-eligible-turn"
      : "manual";
  const label = following
    ? "不想再记挂了，可以取消，不影响原来的事。"
    : receipt.action === "commission.create"
      ? "想知道这份委托最后有没有办完，可以记挂一下。"
      : "想知道这件作品开场时有没有展出，可以记挂一下。";
  return {
    following,
    ...(result && { followResult: result, target: receipt.target }),
    ...((following || !result) && {
      followUp,
      follow: {
        label:
          label +
          (followUp === "manual"
            ? "生活提示已关闭，目前只能主动查看。"
            : followUp === "unknown"
              ? "上次提交未确认，不会再自动提示。"
              : ""),
        tool: GAIA_INTENTION,
        arguments: {
          operation: following ? "unfollow" : "follow",
          requestId: receipt.requestId,
        },
      },
    }),
  };
}

// Advice is part of the wire, never of the immutable action receipt.
/** @param {any} runtime @param {any} ctx @param {any} receipt */
export function receiptChoice(runtime, ctx, receipt) {
  if (!canFollow(runtime, ctx)) return;
  const scope = scopeFor(runtime, ctx.agentId);
  const detail = outcome(scope, receipt);
  if (detail)
    return choice(
      scope,
      receipt,
      scope.refs.find((r) => r.requestId === receipt.requestId),
      detail,
    );
}

/** @param {any} runtime @param {string} agentId @param {"follow"|"unfollow"} operation @param {string} requestId */
export function changeFollow(runtime, agentId, operation, requestId) {
  const scope = scopeFor(runtime, agentId);
  let ref = scope.refs.find((r) => r.requestId === requestId);
  if (operation === "unfollow") {
    if (ref)
      save(
        scope,
        scope.all.filter((r) => r !== ref),
      );
    return { requestId, following: false };
  }
  const receipt = receiptFor(scope, requestId);
  const detail = outcome(scope, receipt);
  if (!detail) throw Error("GAIA_TARGET_UNAVAILABLE");
  if (!ref && !detail.result) {
    ref = {
      worldId: scope.social.worldId,
      generation: scope.generation,
      requestId,
    };
    scope.all.push(ref);
    save(scope);
  }
  return { requestId, ...choice(scope, receipt, ref, detail) };
}

/** @param {any} runtime @param {string} agentId */
export function listFollows(runtime, agentId) {
  const scope = scopeFor(runtime, agentId);
  return scope.refs.map((ref) => {
    const { requestId } = ref;
    const receipt = receiptFor(scope, requestId);
    const detail = outcome(scope, receipt);
    return detail
      ? { requestId, name: detail.name, ...choice(scope, receipt, ref, detail) }
      : { requestId, followUp: "unavailable" };
  });
}

/** @param {any} runtime @param {string} agentId @param {any} command @param {any} result */
export function forgetSubmission(runtime, agentId, command, result) {
  if (
    result.status !== "succeeded" ||
    !(
      command.action === "exhibition.withdraw" ||
      (command.action === "exhibition.leave" && !command.keepContributions)
    )
  )
    return;
  const scope = scopeFor(runtime, agentId);
  // Replaying a departure must not remove a newer submission after rejoining.
  const removed = scope.refs.filter((ref) => {
    const receipt = receiptFor(scope, ref.requestId);
    return (
      receipt?.action === "exhibition.contribute" &&
      receipt.target === result.target &&
      receipt.eventSeq < result.eventSeq &&
      (!command.contributionId || receipt.entryId === command.contributionId)
    );
  });
  if (removed.length)
    save(
      scope,
      scope.all.filter((r) => !removed.includes(r)),
    );
}

/** @param {any} runtime @param {any} ctx */
export function followNotice(runtime, ctx) {
  const scope = scopeFor(runtime, ctx.agentId);
  for (const ref of scope.refs) {
    if (ctx.followNotice ? ref.turnId !== ctx.turnId : ref.turnId) continue;
    const receipt = receiptFor(scope, ref.requestId);
    const detail = outcome(scope, receipt);
    if (!detail?.result) continue;
    // Persist before dispatch. A crash can leave an uncertain presentation,
    // which remains available for a manual read or cancellation.
    if (!ref.turnId) {
      ref.turnId = ctx.turnId;
      save(scope);
    }
    ctx.followNotice = {
      included: true,
      worldId: receipt.worldId,
      target: receipt.target,
      followResult: detail.result,
    };
    const read = (
      ctx.allowedTools ?? runtime.agent(ctx.agentId).tools
    ).includes("gaia_action_status")
      ? "用 gaia_action_status 回看"
      : "原操作";
    return {
      target: receipt.target,
      text:
        "你记挂的" +
        detail.result.replace(/\s+/gu, " ") +
        read +
        " " +
        JSON.stringify({ requestId: ref.requestId }),
    };
  }
}

/** @param {any} runtime @param {any} ctx @param {"presented"|"not-submitted"} result */
export function settleFollow(runtime, ctx, result) {
  const memory = runtime.memory.bind(ctx.agentId);
  const state = memory.state("@subject");
  /** @type {Ref[]} */
  const refs = state.worldFollows ?? [];
  const index = refs.findIndex((ref) => ref.turnId === ctx.turnId);
  if (index === -1) return;
  const presented = result === "presented" && ctx.followNotice.included;
  if (presented) refs.splice(index, 1);
  else delete refs[index].turnId;
  if (!refs.length) delete state.worldFollows;
  memory.setState("@subject", state);
  if (presented) return ctx.followNotice;
}
