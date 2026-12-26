// @ts-check
import { astralAtmosphere } from "./astral-npcs.mjs";
import { astralRain } from "./astral-town.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {import("../memory/world-intentions.mjs").WorldIntention} Intention */

/** Only report conditions at the settled world clock, never a forecast
 * or a retrospective claim about the resident's whereabouts.
 * @param {Db} db @param {Intention} item @param {number} now */
export function planProgress(db, item, now) {
  if (item.status !== "active") return { state: item.status };
  const p = item.plan;
  if (!p) return { state: "unscheduled" };
  if (p.untilMs !== undefined && now >= p.untilMs) return { state: "expired" };
  if (p.fromMs !== undefined && now < p.fromMs)
    return { state: "waiting", reason: "early" };
  if (
    p.placeId &&
    !db.prepare("SELECT 1 FROM places WHERE id=?").get(p.placeId)
  )
    return { state: "unavailable", reason: "place" };
  if (!p.condition) return { state: "available" };
  const { weather, nightFerryOpen, tide } = astralAtmosphere(db, now);
  const current = {
    source: "current-world",
    atMs: now,
    weather,
    nightFerryOpen,
    tide,
  };
  if (
    p.condition !== "night-ferry" &&
    p.condition !== "low-tide" &&
    weather === null
  )
    return { state: "waiting", reason: "weather-unknown", current };
  const open =
    p.condition === "night-ferry"
      ? nightFerryOpen
      : p.condition === "low-tide"
        ? tide === "low"
        : astralRain(weather) === (p.condition === "rain");
  return {
    state: open ? "available" : "waiting",
    ...(!open && { reason: p.condition }),
    current,
  };
}

/** @param {Intention[]} plans @param {Db} db @param {number} now @param {Record<string,number>} [seen] */
export function duePlans(plans, db, now, seen = {}) {
  return plans
    .filter(
      (item) =>
        item.plan &&
        !item.eventType &&
        (item.plan.condition ||
          item.plan.fromMs !== undefined ||
          item.plan.untilMs !== undefined) &&
        seen[item.id] !== item.revision &&
        planProgress(db, item, now).state === "available",
    )
    .sort(
      (a, b) => (a.plan?.untilMs ?? Infinity) - (b.plan?.untilMs ?? Infinity),
    )
    .slice(0, 2)
    .map(({ id, revision, plan }) => ({
      id,
      revision,
      untilMs: plan?.untilMs,
      condition: plan?.condition,
      logicalMs: now,
    }));
}
