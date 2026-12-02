// @ts-check
import { completeGrowth } from "./ecology-growth.mjs";
import { projectPlant } from "./ecology-cultivated.mjs";
import { fact } from "./society-state.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {import("./society-state.mjs").State} State */
/** @typedef {import("../home/garden-rules.mjs").Plant} Plant */
/** @typedef {import("../home/garden-weather.mjs").WeatherEntry} Weather */
/** @typedef {{expectedVersion:number, until:number, weather:Weather, sheltered:boolean, growthMultiplier:number, guarded:boolean}} GrowthSegment */

/**
 * Persist a segment already bounded by the domain calendar. Weather flips,
 * day changes, shelter actions and neighbor transitions delimit segments.
 * Due time is in world time; the segment endpoint is in garden-active time.
 * @param {Db} db
 * @param {{entityId:string,dueMs:number,causeSeq:number,segment:GrowthSegment}} job
 */
export function scheduleCultivatedGrowth(
  db,
  { entityId, dueMs, causeSeq, segment },
) {
  if (
    !db.isTransaction ||
    !Number.isSafeInteger(dueMs) ||
    dueMs < 0 ||
    !Number.isFinite(segment.until) ||
    segment.until < 0 ||
    !Number.isFinite(segment.growthMultiplier) ||
    segment.growthMultiplier < 0
  )
    throw Error("GAIA_RULE_STATE_INVALID");
  const clock = db
    .prepare(
      `
    SELECT g.elapsed,g.world_target,g.speed,g.enabled,w.logical_ms
    FROM ecology_garden g CROSS JOIN world w WHERE g.id=1
  `,
    )
    .get();
  if (!clock || !clock.enabled || dueMs < Number(clock.logical_ms))
    throw Error("GAIA_RULE_STATE_INVALID");
  const maximum =
    Number(clock.elapsed) +
    Math.max(0, dueMs - Number(clock.world_target)) * Number(clock.speed);
  if (segment.until > maximum) throw Error("GAIA_RULE_STATE_INVALID");
  const entity = cultivatedPlant(db, entityId);
  if (
    entity.version !== segment.expectedVersion ||
    entity.plant.status !== "growing" ||
    segment.until <= entity.plant.settledAt
  )
    throw Error("GAIA_RULE_STATE_INVALID");
  db.prepare(
    `
    INSERT INTO scheduled_rules(id,rule,due_ms,entity_id,cause_seq,growth_source,growth_context)
    VALUES(?, 'plant.cultivated@1', ?, ?, ?, 'cultivated', ?)
  `,
  ).run(
    "cultivated-growth:" + entityId,
    dueMs,
    entityId,
    causeSeq,
    JSON.stringify(segment),
  );
}

/** @param {Db} db @param {string} id */
function cultivatedPlant(db, id) {
  const row = db
    .prepare(
      "SELECT version,state FROM entities WHERE id=? AND kind='cultivated-plant' AND place_id='garden' AND container_id IS NOT NULL",
    )
    .get(id);
  if (!row) throw Error("GAIA_RULE_STATE_INVALID");
  return {
    version: Number(row.version),
    plant: /** @type {Plant} */ (JSON.parse(String(row.state))),
  };
}

/** @param {State} ctx @param {string} id */
export function settleCultivatedGrowth(ctx, id) {
  const { db } = ctx;
  const job = db
    .prepare(
      "SELECT entity_id,cause_seq,growth_context,rule FROM scheduled_rules WHERE id=? AND growth_source='cultivated'",
    )
    .get(id);
  if (!job) throw Error("GAIA_RULE_STATE_INVALID");
  if (job.rule !== "plant.cultivated@1")
    throw Error("GAIA_RULE_VERSION_UNSUPPORTED");
  const entityId = String(job.entity_id);
  const segment = /** @type {GrowthSegment} */ (
    JSON.parse(String(job.growth_context))
  );
  const { plant, version } = cultivatedPlant(db, entityId);
  if (
    version !== segment.expectedVersion ||
    plant.status !== "growing" ||
    segment.until <= plant.settledAt
  )
    throw Error("GAIA_RULE_STATE_INVALID");
  const next = projectPlant(
    plant,
    segment.until,
    segment.weather,
    segment.sheltered,
    segment.growthMultiplier,
    undefined,
    segment.guarded,
  );
  completeGrowth(
    db,
    { id, entityId, state: next, replace: true },
    (entityVersion) => {
      if (next.status === plant.status) return 0;
      const seq = fact(ctx, "ecology.crop." + next.status, {
        target: entityId,
        publicPlace: "garden",
        cause: Number(job.cause_seq),
        payload: {
          stage: next.status,
          activeMs: next.maturedAt ?? next.settledAt,
          entityVersion,
        },
      });
      db.prepare("UPDATE events SET entity_id=? WHERE seq=?").run(
        entityId,
        seq,
      );
      return seq;
    },
  );
}
