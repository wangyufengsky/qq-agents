// @ts-check
import { sleepWindow, sleepWindows } from "./rhythm.mjs";

const HOUR = 3600000;
const lightReads = new Set([
  "gaia_observe",
  "gaia_action_status",
  "garden_read",
  "board_read",
  "workspace_list",
  "workspace_read",
  "workspace_history",
  "workspace_git_read",
  "memory_search",
  "memory_read",
  "room_read",
  "room_scene_read",
  "mood_read",
  "self_read",
  "subject_inbox_list",
  "intent_list",
]);
const presets = {
  relaxed: { awake: 4, rest: 10 },
  balanced: { awake: 10, rest: 25 },
  energetic: { awake: 14, rest: 35 },
};
/** @typedef {import("zod").infer<typeof import("./mind-policy.mjs").staminaRules>} Rules */
/** @param {{staminaTier:keyof typeof presets,staminaRules:Rules}} subject */
function recoveryRates(subject) {
  return subject.staminaRules.rates ?? presets[subject.staminaTier];
}

/** @typedef {{at:number, kind:string, delta:number}} Change */
/** @typedef {{amount:number, lastRefillAt:number, changes?:Change[], pending?:string}} Stamina */
/** @typedef {{name:string, ok?:boolean}} Call */

/** @param {Call[]} calls */
function actions(calls) {
  return new Set(
    calls
      .filter((c) => c.ok !== false && c.name !== "subject_log")
      .map((c) => c.name),
  );
}

/** @param {Call[]} calls */
export function actionCount(calls) {
  return actions(calls).size;
}

/** Rest is free, but never clears the cost of earlier actions.
 * @param {Call[]} calls @param {Rules} rules */
function turnCost(calls, rules) {
  const names = actions(calls);
  if (!names.size) return rules.lightCost;
  names.delete("subject_rest");
  names.delete("gaia_rest");
  if (!names.size) return 0;
  if ([...names].every((name) => lightReads.has(name))) return rules.lightCost;
  return names.size >= 6 ? rules.heavyCost : rules.normalCost;
}

/** @param {any} agent @param {Stamina} stamina @param {string[]} allowed */
export function staminaFacts(agent, stamina, allowed) {
  const reads = allowed.filter((name) => lightReads.has(name));
  const { awake, rest } = recoveryRates(agent.subject);
  const { normalCost, lightCost, heavyCost, idleEntry } =
    agent.subject.staminaRules;
  const amount =
    Math.floor(Math.min(100, stamina.amount + normalCost) * 10) / 10;
  const last = stamina.changes?.findLast(
    (c) =>
      c.kind === "subject" || c.kind === "world" || c.kind === "rest-choice",
  );
  return [
    `当前体力 ${amount.toFixed(1)}/100（含本轮预扣 ${normalCost} 点）。清醒每小时恢复 ${awake} 点，休息或睡眠每小时恢复 ${rest} 点。`,
    last && `上次自主活动消耗 ${+Math.abs(last.delta).toFixed(2)} 点。`,
    `例行检查需 ${idleEntry} 点，有来信、到期备忘等事项时需 ${normalCost} 点。只决定休息消耗 0 点，附带日志也免费。无行动、只记日志或只做轻量查看消耗 ${lightCost} 点，其他行动 ${normalCost} 点，含非轻量行动且成功使用至少 6 种工具时 ${heavyCost} 点，日志与休息不计种数。休息不抵扣其他行动。`,
    reads.length && "本轮轻量查看工具：" + reads.join("、") + "。",
  ]
    .filter(Boolean)
    .join("");
}

/** @param {Stamina} s @param {string} kind @param {number} change */
function record(s, kind, change) {
  // All rates are integral points per hour. Keep millisecond precision so
  // polling the console cannot shift an exact admission boundary.
  const amount = Math.max(
    0,
    Math.min(100, Math.round((s.amount + change) * HOUR) / HOUR),
  );
  const delta = amount - s.amount;
  if (!delta) return;
  s.amount = amount;
  const changes = (s.changes ??= []);
  const last = changes.at(-1);
  if (last?.kind === kind && (kind === "rest" || kind === "awake")) {
    last.delta += delta;
    last.at = s.lastRefillAt;
  } else {
    changes.push({ at: s.lastRefillAt, kind, delta });
    s.changes = changes.slice(-16);
  }
}

/** @param {Stamina} s @param {string} kind @param {number} minimum @param {number} hold */
export function reserve(s, kind, minimum, hold) {
  if (s.amount < minimum || s.pending) return false;
  s.pending = kind;
  record(s, "reserved", -hold);
  return true;
}

/** @param {Stamina} s @param {number} normalCost */
function reservation(s, normalCost) {
  const held = s.changes?.findLast((c) => c.kind === "reserved");
  // An interrupted turn may have started under a different configuration.
  return { held, hold: held ? Math.round(-held.delta) : normalCost };
}

/** @param {Stamina} s @param {Call[] | undefined} calls @param {Rules} rules */
export function settle(s, calls, rules) {
  const kind = s.pending;
  if (!kind) return;
  delete s.pending;
  const { held, hold } = reservation(s, rules.normalCost);
  if (!calls) return record(s, "refund", hold);
  const cost = turnCost(calls, rules);
  const before = s.amount;
  s.amount = Math.max(0, Math.min(100, before + hold - cost));
  if (!held) return;
  held.kind = cost === 0 ? "rest-choice" : kind;
  held.delta = cost === 0 ? 0 : -Math.min(cost, before + hold);
  // At the cap, part of a provisional refill disappears when the hold is
  // released. Trim that refill so the ledger still shows the actual cost.
  let overflow = before + hold - cost - 100;
  while (overflow > 0 && s.changes?.length) {
    const gain = s.changes.at(-1);
    if (!gain || gain.delta <= 0) break;
    const excess = Math.min(gain.delta, overflow);
    gain.delta -= excess;
    overflow -= excess;
    if (!gain.delta) s.changes.pop();
  }
}

/** Merge rest and sleep before applying the multiplier. World rest is checkpointed
 * before it changes, so its current end covers the start of this interval.
 * @param {any} agent @param {any} memory @param {any} state @param {number} now */
export function recovery(agent, memory, state, now) {
  const { awake: rate, rest: restRate } = recoveryRates(agent.subject);
  const { idleEntry, normalCost } = agent.subject.staminaRules;
  const rest = memory.state("@subject-rest").rest;
  const worldEnd = memory.state("@world").worldRestUntil ?? 0;
  const sleep = state.rhythmSleep;
  const extraSleep =
    agent.behavior.rhythm?.enabled &&
    sleep?.key ===
      JSON.stringify([agent.behavior.rhythm, agent.behavior.proactive.timezone])
      ? sleep
      : undefined;
  const resting = Math.max(rest?.until ?? 0, worldEnd);
  /** @param {number} from @param {number} to */
  function* segments(from, to) {
    /** @type {{start:number,end:number}[]} */
    const windows = [...sleepWindows(agent.behavior, from, to)];
    if (rest?.until) windows.push({ start: rest.start, end: rest.until });
    if (worldEnd > from) windows.push({ start: from, end: worldEnd });
    if (extraSleep) windows.push({ ...extraSleep, end: extraSleep.until });
    let cursor = from;
    for (const w of windows.sort((a, b) => a.start - b.start)) {
      if (w.end <= cursor || w.start >= to) continue;
      if (cursor < w.start) yield { end: w.start, rate, kind: "awake" };
      cursor = Math.min(to, w.end);
      yield { end: cursor, rate: restRate, kind: "rest" };
    }
    if (cursor < to) yield { end: to, rate, kind: "awake" };
  }
  /** @type {Stamina} */
  const stamina = (state.stamina ??= { amount: 100, lastRefillAt: now });
  if (now > stamina.lastRefillAt) {
    if (stamina.amount < 100) {
      // A longer gap already fills even an empty bar at the slowest applicable rate.
      let start = Math.max(
        stamina.lastRefillAt,
        now - Math.ceil((100 * HOUR) / rate),
      );
      for (const segment of segments(start, now)) {
        stamina.lastRefillAt = segment.end;
        record(
          stamina,
          segment.kind,
          ((segment.end - start) * segment.rate) / HOUR,
        );
        start = segment.end;
        if (stamina.amount >= 100) break;
      }
    }
    stamina.lastRefillAt = now;
  }
  /** @param {number} target */
  function readyAt(target) {
    let need = Math.round((target - stamina.amount) * HOUR),
      start = now;
    if (need <= 0) return now;
    const end = now + Math.ceil(need / rate);
    for (const s of segments(now, end)) {
      const gain = (s.end - start) * s.rate;
      if (need <= gain) return start + Math.ceil(need / s.rate);
      need -= gain;
      start = s.end;
    }
    return end;
  }
  function status() {
    const sleeping = Math.max(
      sleepWindow(agent.behavior, now)?.end ?? 0,
      extraSleep?.until ?? 0,
    );
    const recoveryMode =
      resting > now ? "resting" : sleeping > now ? "sleeping" : "awake";
    return {
      ...stamina,
      max: 100,
      recoveryMode,
      ratePerHour: recoveryMode === "awake" ? rate : restRate,
      idleEntry,
      normalCost,
      ...(stamina.pending && {
        held: reservation(stamina, normalCost).hold,
      }),
      restUntil: Math.max(resting, sleeping, now),
      readyAt: readyAt(normalCost),
      idleReadyAt: readyAt(idleEntry),
      fullAt: readyAt(100),
    };
  }
  return { stamina, status };
}
