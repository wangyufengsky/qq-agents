// @ts-check
import { sleepWindow, sleepWindows } from "./rhythm.mjs";

const HOUR = 3600000;
export const ENTRY = 8;
const rates = { relaxed: 4, balanced: 10, energetic: 14 };
const boost = 2.5;

/** @typedef {{at:number, kind:string, delta:number}} Change */
/** @typedef {{amount:number, lastRefillAt:number, changes?:Change[], pending?:string}} Stamina */
/** @typedef {{name:string, ok?:boolean}} Call */

/** @param {Call[]} calls */
export function actionCount(calls) {
  return new Set(
    calls
      .filter((c) => c.ok !== false && c.name !== "subject_log")
      .map((c) => c.name),
  ).size;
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

/** @param {Stamina} s @param {string} kind */
export function reserve(s, kind) {
  if (s.amount < ENTRY || s.pending) return false;
  s.pending = kind;
  record(s, "reserved", -ENTRY);
  return true;
}

/** @param {Stamina} s @param {Call[] | undefined} calls */
export function settle(s, calls) {
  const kind = s.pending;
  if (!kind) return;
  delete s.pending;
  if (!calls) return record(s, "refund", ENTRY);
  const count = actionCount(calls);
  const cost = !count ? 4 : count >= 6 ? 12 : ENTRY;
  const held = s.changes?.findLast((c) => c.kind === "reserved");
  if (held) held.kind = kind;
  const before = s.amount;
  s.amount = Math.max(0, Math.min(100, before + ENTRY - cost));
  if (held) held.delta += s.amount - before;
}

/** Merge rest and sleep before applying the multiplier. World rest is checkpointed
 * before it changes, so its current end covers the start of this interval.
 * @param {any} agent @param {any} memory @param {any} state @param {number} now */
export function recovery(agent, memory, state, now) {
  const rate =
    rates[/** @type {keyof typeof rates} */ (agent.subject.staminaTier)];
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
      yield { end: cursor, rate: rate * boost, kind: "rest" };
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
      ratePerHour: rate * (recoveryMode === "awake" ? 1 : boost),
      restUntil: Math.max(resting, sleeping, now),
      readyAt: readyAt(ENTRY),
      fullAt: readyAt(100),
    };
  }
  return { stamina, status };
}
