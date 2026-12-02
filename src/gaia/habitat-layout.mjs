// @ts-check

/** @typedef {import("node:sqlite").DatabaseSync} DatabaseSync */
/** @typedef {{source_id:string,migration_id:string,world_id:string,phase:"frozen"|"world"|"rollback"|"legacy"}} Source */
/** @typedef {{source_id:string,migration_id:string,phase:"ready"|"sealed"}} Target */

const shared = "scene_key IN ('shared:living','shared:hall')";
const layoutColumns = "scene_key,revision,layout,created_at";
const operationColumns = "scene_key,request_id,digest,result";

/** @param {DatabaseSync} memory */
export function sharedLayoutMigration(memory) {
  if (
    !memory
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE name='habitat_layout_source' AND type='table'",
      )
      .get()
  )
    return undefined;
  return /** @type {Source|undefined} */ (
    memory.prepare("SELECT * FROM habitat_layout_source WHERE id=1").get()
  );
}

/** @param {DatabaseSync} world */
export function sharedLayoutTarget(world) {
  if (
    !world
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE name='habitat_layout_target' AND type='table'",
      )
      .get()
  )
    return undefined;
  return /** @type {Target|undefined} */ (
    world.prepare("SELECT * FROM habitat_layout_target WHERE id=1").get()
  );
}

/** @param {Source} source @param {Target|undefined} target */
function sameMigration(source, target) {
  return (
    target?.source_id === source.source_id &&
    target.migration_id === source.migration_id
  );
}

/**
 * Every completed phase and crash cut must pair with its corresponding target.
 * Unpaired active authority or a target from a different legacy store fails.
 * @param {Source|undefined} source
 * @param {Target|undefined} target
 * @param {unknown} worldId
 */
export function sharedLayoutPairMatches(source, target, worldId) {
  if (!source) return !target;
  if (source.world_id !== worldId) return false;
  if (source.phase === "frozen") {
    // An interrupted repeat migration may precede import into the sealed
    // previous cycle, or follow current-cycle import before source activation.
    return (
      !target ||
      (target.phase === "sealed"
        ? target.source_id === source.source_id
        : sameMigration(source, target))
    );
  }
  if (!target || !sameMigration(source, target)) return false;
  if (source.phase === "world") return target.phase === "ready";
  if (source.phase === "legacy") return target.phase === "sealed";
  return source.phase === "rollback";
}

/** @param {DatabaseSync|null} memory @param {DatabaseSync|null} world */
export function sharedSourceAtCut(memory, world) {
  const source = memory ? sharedLayoutMigration(memory) : undefined;
  const target = world ? sharedLayoutTarget(world) : undefined;
  const worldId = world?.prepare("SELECT id FROM world").get()?.id;
  if (!sharedLayoutPairMatches(source, target, worldId))
    throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
  const inWorld =
    source?.phase === "world" ||
    source?.phase === "rollback" ||
    (source?.phase === "frozen" && target?.phase === "ready");
  return {
    authority: inWorld ? "world" : "memory",
    sourcePhase: source?.phase ?? null,
    targetPhase: target?.phase ?? null,
  };
}

/** @param {DatabaseSync} db @param {boolean} [native] */
export function readLegacySharedRows(db, native = false) {
  const layouts = native ? "habitat_scene_layouts" : "home_layouts";
  const operations = native ? "habitat_scene_operations" : "home_operations";
  return {
    layouts: db
      .prepare(
        `SELECT ${layoutColumns} FROM ${layouts} WHERE ${shared} ORDER BY scene_key,revision`,
      )
      .all(),
    operations: db
      .prepare(
        `SELECT ${operationColumns} FROM ${operations} WHERE ${shared} ORDER BY scene_key,request_id`,
      )
      .all(),
  };
}
