// @ts-check
import { randomUUID } from "node:crypto";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { HomeStore } from "../home/store.mjs";
import { openWorldDatabase } from "./storage.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} DatabaseSync */
/** @typedef {{source_id:string,migration_id:string,world_id:string,phase:"frozen"|"world"|"rollback"|"legacy"}} Source */
/** @typedef {{source_id:string,migration_id:string,phase:"ready"|"sealed"}} Target */

const shared = "scene_key IN ('shared:living','shared:hall')";
const layoutColumns = "scene_key,revision,layout,created_at";
const operationColumns = "scene_key,request_id,digest,result";

const sourceTable = `
CREATE TABLE IF NOT EXISTS habitat_layout_source(
  id INTEGER PRIMARY KEY CHECK(id=1),source_id TEXT NOT NULL,
  migration_id TEXT NOT NULL,world_id TEXT NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN ('frozen','world','rollback','legacy'))
);`;
const targetTables = `
CREATE TABLE IF NOT EXISTS habitat_layout_target(
  id INTEGER PRIMARY KEY CHECK(id=1),source_id TEXT NOT NULL,
  migration_id TEXT NOT NULL,phase TEXT NOT NULL CHECK(phase IN ('ready','sealed'))
);
CREATE TABLE IF NOT EXISTS home_layouts(
  scene_key TEXT NOT NULL,revision INTEGER NOT NULL,layout TEXT NOT NULL,
  created_at TEXT NOT NULL,PRIMARY KEY(scene_key,revision)
);
CREATE TABLE IF NOT EXISTS home_operations(
  scene_key TEXT NOT NULL,request_id TEXT NOT NULL,digest TEXT NOT NULL,
  result TEXT NOT NULL,PRIMARY KEY(scene_key,request_id)
);`;

const conflict = () => Error("GAIA_HABITAT_MIGRATION_CONFLICT");
const unavailable = () => Error("GAIA_HABITAT_LAYOUT_UNAVAILABLE");

/** @param {DatabaseSync} memory */
export function registeredWorldId(memory) {
  if (
    !memory
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='gaia_host_identity'",
      )
      .get()
  )
    return undefined;
  return memory
    .prepare("SELECT world_id FROM gaia_host_identity WHERE singleton=1")
    .get()?.world_id;
}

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

/** @param {DatabaseSync} world */
function worldState(world) {
  const row = world.prepare("SELECT id,logical_ms FROM world").get();
  if (!row) throw conflict();
  return row;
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

/** @param {DatabaseSync} memory */
function createSourceFence(memory) {
  memory.exec(sourceTable);
  // Old bridge binaries still use HomeStore against memory.sqlite. Block both
  // layout and receipt writes to these two scenes while Gaia owns the data.
  for (const table of ["home_layouts", "home_operations"]) {
    for (const [operation, row] of [
      ["INSERT", "NEW"],
      ["UPDATE", "NEW"],
      ["DELETE", "OLD"],
    ]) {
      const isShared =
        `${row}.${shared}` +
        (operation === "UPDATE" ? ` OR OLD.${shared}` : "");
      memory.exec(`
        CREATE TRIGGER IF NOT EXISTS habitat_fence_${table}_${operation}
        BEFORE ${operation} ON ${table}
        WHEN (${isShared}) AND EXISTS (SELECT 1 FROM habitat_layout_source WHERE phase <> 'legacy')
        BEGIN SELECT RAISE(ABORT,'GAIA_HABITAT_LAYOUT_UNAVAILABLE'); END;
      `);
    }
  }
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

/** @param {DatabaseSync} db @param {ReturnType<typeof readLegacySharedRows>} rows */
function replaceRows(db, rows) {
  db.exec(
    `DELETE FROM home_layouts WHERE ${shared}; DELETE FROM home_operations WHERE ${shared}`,
  );
  const writeLayout = db.prepare(
    `INSERT INTO home_layouts(${layoutColumns}) VALUES(?,?,?,?)`,
  );
  for (const row of rows.layouts)
    writeLayout.run(row.scene_key, row.revision, row.layout, row.created_at);
  const writeOperation = db.prepare(
    `INSERT INTO home_operations(${operationColumns}) VALUES(?,?,?,?)`,
  );
  for (const row of rows.operations)
    writeOperation.run(row.scene_key, row.request_id, row.digest, row.result);
}

/** @param {DatabaseSync} db @param {string} type @param {Record<string,unknown>} payload */
function appendFact(db, type, payload) {
  const scene = typeof payload.sceneKey === "string" ? payload.sceneKey : "";
  const place =
    scene === "shared:hall"
      ? "hall"
      : scene === "shared:living"
        ? "living"
        : null;
  db.prepare(
    "INSERT INTO events(at_ms,type,payload,place_id) VALUES(?,?,?,(SELECT id FROM places WHERE id=?))",
  ).run(worldState(db).logical_ms, type, JSON.stringify(payload), place);
}

/** @param {DatabaseSync} world */
function assertLegacyLayoutWorld(world) {
  if (
    world
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='habitat_scene_layouts'",
      )
      .get()
  )
    throw conflict();
}

/**
 * Offline administration, protected by the bridge process lock at the CLI.
 * Each phase is independently durable. A frozen source is never writable.
 * @param {DatabaseSync} memory
 * @param {DatabaseSync} world
 */
export function migrateSharedLayouts(memory, world) {
  assertLegacyLayoutWorld(world);
  const worldId = worldState(world).id;
  const source = withImmediateTransaction(memory, () => {
    createSourceFence(memory);
    const previous = sharedLayoutMigration(memory);
    if (
      previous &&
      (previous.world_id !== worldId || previous.phase === "rollback")
    )
      throw conflict();
    if (previous && previous.phase !== "legacy") return previous;
    memory
      .prepare(
        `INSERT INTO habitat_layout_source VALUES(1,?,?,?,'frozen')
      ON CONFLICT(id) DO UPDATE SET migration_id=excluded.migration_id,phase='frozen'`,
      )
      .run(previous?.source_id ?? randomUUID(), randomUUID(), worldId);
    return /** @type {Source} */ (sharedLayoutMigration(memory));
  });
  withImmediateTransaction(world, () => {
    world.exec(targetTables);
    const target = sharedLayoutTarget(world);
    if (sameMigration(source, target)) {
      if (target?.phase !== "ready") throw conflict();
      return;
    }
    if (
      source.phase !== "frozen" ||
      (target &&
        (target.phase !== "sealed" || target.source_id !== source.source_id))
    )
      throw conflict();
    replaceRows(world, readLegacySharedRows(memory));
    world
      .prepare(
        `INSERT INTO habitat_layout_target VALUES(1,?,?,'ready')
      ON CONFLICT(id) DO UPDATE SET migration_id=excluded.migration_id,phase='ready'`,
      )
      .run(source.source_id, source.migration_id);
    appendFact(world, "habitat.layout-imported", {
      migrationId: source.migration_id,
    });
  });
  withImmediateTransaction(memory, () => {
    const current = sharedLayoutMigration(memory);
    if (
      !current ||
      current.migration_id !== source.migration_id ||
      (current.phase !== "frozen" && current.phase !== "world")
    )
      throw conflict();
    memory.exec("UPDATE habitat_layout_source SET phase='world' WHERE id=1");
  });
  return { worldId, migrationId: source.migration_id, authority: "gaia" };
}

/** @param {DatabaseSync} memory @param {DatabaseSync} world */
export function rollbackSharedLayouts(memory, world) {
  assertLegacyLayoutWorld(world);
  const worldId = worldState(world).id;
  const source = withImmediateTransaction(memory, () => {
    const current = sharedLayoutMigration(memory);
    if (!current || current.world_id !== worldId || current.phase === "frozen")
      throw conflict();
    if (current.phase === "world")
      memory.exec(
        "UPDATE habitat_layout_source SET phase='rollback' WHERE id=1",
      );
    return current;
  });
  if (source.phase !== "legacy") {
    withImmediateTransaction(world, () => {
      const target = sharedLayoutTarget(world);
      if (!sameMigration(source, target)) throw conflict();
      if (target?.phase === "sealed") return;
      world.exec("UPDATE habitat_layout_target SET phase='sealed' WHERE id=1");
      appendFact(world, "habitat.layout-sealed", {
        migrationId: source.migration_id,
      });
    });
    const rows = readLegacySharedRows(world);
    withImmediateTransaction(memory, () => {
      const current = sharedLayoutMigration(memory);
      if (
        current?.migration_id !== source.migration_id ||
        current.phase !== "rollback"
      )
        throw conflict();
      memory.exec("UPDATE habitat_layout_source SET phase='legacy' WHERE id=1");
      replaceRows(memory, rows);
    });
  }
  return { worldId, migrationId: source.migration_id, authority: "legacy" };
}

/**
 * Read through the route without ever falling back from a frozen/missing
 * authority. The old HomeStore instance remains responsible for private rooms.
 * @template T
 * @param {DatabaseSync} memory
 * @param {()=>string} worldFile
 * @param {(store:HomeStore,options?:Parameters<HomeStore["commit"]>[5])=>T} use
 */
export function withSharedLayoutAuthority(memory, worldFile, use) {
  const source = sharedLayoutMigration(memory);
  if (!source || source.phase === "legacy") return use(new HomeStore(memory));
  if (source.phase !== "world") throw unavailable();
  let world;
  try {
    world = openWorldDatabase(worldFile());
  } catch (cause) {
    throw Error("GAIA_HABITAT_LAYOUT_UNAVAILABLE", { cause });
  }
  try {
    if (worldState(world).id !== source.world_id) throw unavailable();
    const assertCurrent = () => {
      const target = sharedLayoutTarget(/** @type {DatabaseSync} */ (world));
      if (!sameMigration(source, target) || target?.phase !== "ready")
        throw unavailable();
    };
    assertCurrent();
    return use(new HomeStore(world), {
      beforeWrite: assertCurrent,
      afterWrite: (key, data, receipt) =>
        appendFact(
          /** @type {DatabaseSync} */ (world),
          "habitat.layout-changed",
          {
            sceneKey: key,
            requestId: data.requestId,
            layoutRevision: receipt.layoutRevision,
          },
        ),
    });
  } finally {
    world?.close();
  }
}
