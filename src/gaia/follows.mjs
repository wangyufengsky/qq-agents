// @ts-check
import { GAIA_INTENTION } from "../tools/names.mjs";
import { commissionOutcome } from "./commissions.mjs";
import { submissionOutcome } from "./exhibitions.mjs";
import { societyReceipt } from "./society.mjs";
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
/** @param {any} runtime @param {string} agentId @param {any} [ctx] */
function scopeFor(runtime, agentId, ctx) {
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
  const canObserve =
    ctx &&
    (
      ctx.allowedTools ?? runtime.toolsForContext(runtime.agent(agentId), ctx)
    ).includes("gaia_observe");
  return {
    runtime,
    world,
    agentId,
    memory,
    state,
    all,
    refs,
    social,
    generation,
    canObserve,
  };
}

/** @param {Scope} scope @param {Ref[]} [all] */
function save(scope, all = scope.all) {
  if (all.length) scope.state.worldFollows = all;
  else delete scope.state.worldFollows;
  scope.memory.setState("@subject", scope.state);
}

// Apply the same location check as societyStatus once per snapshot. The
// audience of each original receipt is still checked independently.
/** @template T @param {Scope} scope @param {(get:(requestId:string)=>any)=>T} read @returns {T} */
function readReceipts({ world, agentId, social }, read) {
  return world.readSnapshot(() => {
    try {
      world.observe(agentId);
    } catch {
      return read(() => undefined);
    }
    return read((requestId) => {
      try {
        return societyReceipt(social.db, social.actor.avatar, requestId);
      } catch {
        // One lost audience must not hide unrelated receipts.
      }
    });
  });
}

/** @param {Scope} scope @param {any} receipt
 * @returns {{name:string,currentStatus:string,peer?:string,entryId?:string,slot?:number,result?:string}|undefined} */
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

/** @param {string} requestId @param {boolean} following @param {string} label */
function draft(requestId, following, label) {
  return {
    label,
    tool: GAIA_INTENTION,
    arguments: { operation: following ? "unfollow" : "follow", requestId },
  };
}

// The private reference belongs to the resident even when its source has gone away.
/** @param {Ref} ref */
function unavailable(ref) {
  return {
    following: true,
    followUp: "unavailable",
    follow: draft(ref.requestId, true, "暂时看不到原单，仍可取消这次记挂。"),
  };
}

/** @param {Scope} scope @param {any} receipt @param {Ref|undefined} ref
 * @param {NonNullable<ReturnType<typeof outcome>>} detail */
function choice({ runtime, agentId, canObserve }, receipt, ref, detail) {
  const { result, ...info } = detail;
  const following = !!ref;
  const followUp = ref?.turnId
    ? "unknown"
    : runtime.subject.lifeAvailable(runtime.agent(agentId))
      ? following
        ? "next-eligible-turn"
        : undefined
      : "manual";
  const label = following
    ? "不想再记挂了，可以取消，不影响原来的事。"
    : receipt.action === "commission.create"
      ? "想知道这份委托最后有没有办完，可以记挂一下。"
      : "想知道这件作品开场时有没有展出，可以记挂一下。";
  return {
    ...info,
    target: receipt.target,
    ...(canObserve && {
      observe:
        receipt.action === "commission.create"
          ? { commissionId: receipt.target }
          : { section: "exhibitions" },
    }),
    following,
    ...(result && { followResult: result }),
    ...((following || !result) && {
      ...(followUp && { followUp }),
      follow: draft(
        receipt.requestId,
        following,
        label +
          (followUp === "manual"
            ? "生活提示已关闭，目前只能主动查看。"
            : followUp === "unknown"
              ? "上次提交未确认，不会再自动提示。"
              : ""),
      ),
    }),
  };
}

// Advice is part of the wire, never of the immutable action receipt.
/** @param {any} runtime @param {any} ctx @param {any} receipt */
export function receiptChoice(runtime, ctx, receipt) {
  if (!canFollow(runtime, ctx)) return;
  const scope = scopeFor(runtime, ctx.agentId, ctx);
  const detail = outcome(scope, receipt);
  const ref = scope.refs.find((r) => r.requestId === receipt.requestId);
  return detail ? choice(scope, receipt, ref, detail) : ref && unavailable(ref);
}

/** @param {any} runtime @param {any} ctx @param {"follow"|"unfollow"} operation @param {string} requestId */
export function changeFollow(runtime, ctx, operation, requestId) {
  const scope = scopeFor(runtime, ctx.agentId, ctx);
  let ref = scope.refs.find((r) => r.requestId === requestId);
  if (operation === "unfollow") {
    if (ref)
      save(
        scope,
        scope.all.filter((r) => r !== ref),
      );
    return { requestId, following: false };
  }
  const receipt = readReceipts(scope, (get) => get(requestId));
  const detail = outcome(scope, receipt);
  if (!detail) {
    if (ref) return { requestId, ...unavailable(ref) };
    throw Error("GAIA_TARGET_UNAVAILABLE");
  }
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

/** @param {any} runtime @param {any} ctx @param {string} [fromRequestId] */
export function listFollows(runtime, ctx, fromRequestId) {
  const scope = scopeFor(runtime, ctx.agentId, ctx);
  if (!scope.refs.length) return [];
  const start = fromRequestId
    ? Math.max(
        0,
        scope.refs.findIndex((r) => r.requestId === fromRequestId),
      )
    : 0;
  return readReceipts(scope, (get) =>
    scope.refs.slice(start).map((ref) => {
      const { requestId } = ref;
      const receipt = get(requestId);
      const detail = outcome(scope, receipt);
      return {
        requestId,
        ...(detail ? choice(scope, receipt, ref, detail) : unavailable(ref)),
      };
    }),
  );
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
  if (!scope.refs.length) return;
  const removed = readReceipts(scope, (get) =>
    scope.refs.filter((ref) => {
      const receipt = get(ref.requestId);
      return (
        receipt?.action === "exhibition.contribute" &&
        receipt.target === result.target &&
        receipt.eventSeq < result.eventSeq &&
        (!command.contributionId || receipt.entryId === command.contributionId)
      );
    }),
  );
  if (removed.length)
    save(
      scope,
      scope.all.filter((r) => !removed.includes(r)),
    );
}

/** @param {any} runtime @param {any} ctx */
export function followNotice(runtime, ctx) {
  const scope = scopeFor(runtime, ctx.agentId);
  if (!scope.refs.length) return;
  return readReceipts(scope, (get) => {
    for (const ref of scope.refs) {
      if (ctx.followNotice ? ref.turnId !== ctx.turnId : ref.turnId) continue;
      const receipt = get(ref.requestId);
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
  });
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
