import { randomUUID } from "node:crypto";
import { withImmediateTransaction } from "../../src/core/sqlite-transaction.mjs";
import { HomeStore } from "../../src/home/store.mjs";
import { openWorldDatabase } from "../../src/gaia/storage.mjs";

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

import {
  readLegacySharedRows,
  sharedLayoutMigration,
  sharedLayoutTarget,
} from "../../src/gaia/habitat-layout.mjs";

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
  if (!source || source.phase === "legacy")
    return use(new LegacyHomeStore(memory));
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
    return use(new LegacyHomeStore(world), {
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

/** Only the frozen pre-cutover fixture writes legacy SQLite tables. */
export class LegacyHomeStore extends HomeStore {
  constructor(db) {
    super(db);
    this.layoutTable = "home_layouts";
    this.operationTable = "home_operations";
  }
}
