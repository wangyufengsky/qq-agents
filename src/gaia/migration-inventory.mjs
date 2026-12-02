// @ts-check
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { openNoFollow } from "../core/no-follow.mjs";
import { readWorldDatabase } from "./storage.mjs";
import {
  sharedLayoutMigration,
  sharedLayoutPairMatches,
  sharedLayoutTarget,
} from "./habitat-layout.mjs";

/** @typedef {import("node:sqlite").SQLOutputValue} Value */

const invalid = () => Error("GAIA_HABITAT_MIGRATION_INVALID");

/** @param {string} file */
function regular(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw invalid();
  return Boolean(st);
}

/** @param {string} file */
function contents(file) {
  const fd = openNoFollow(file);
  try {
    if (!fs.fstatSync(fd).isFile()) throw invalid();
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** @param {Buffer|string} data */
const digest = (data) => createHash("sha256").update(data).digest("hex");

/** @param {string} data @param {string} [config] */
export function worldSourcePaths(data, config) {
  const root = path.resolve(data);
  const policy = path.resolve(config ?? path.join(root, "config.json"));
  return {
    root,
    config: policy,
    memory: path.join(root, "memory.sqlite"),
    world: path.join(path.dirname(policy), "gaia", "gaia.sqlite"),
    media: path.join(root, "media"),
  };
}

/** @param {string} id */
const quoted = (id) => '"' + id.replaceAll('"', '""') + '"';

/** @param {Value} value */
function field(value) {
  // SQLite int64 and REAL can compare numerically but represent different source data.
  if (typeof value === "bigint") return ["integer", String(value)];
  if (value instanceof Uint8Array)
    return ["bytes", Buffer.from(value).toString("base64")];
  return [value === null ? "null" : typeof value, value];
}

/** @param {DatabaseSync} db @param {string} name */
function tableInventory(db, name) {
  const columns = db
    .prepare("SELECT name,pk FROM pragma_table_info(?) ORDER BY cid")
    .all(name);
  const key = columns
    .filter((c) => Number(c.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((c) => String(c.name));
  const order = key.length ? key.map(quoted).join(",") : "rowid";
  const read = db.prepare(
    "SELECT * FROM " + quoted(name) + " ORDER BY " + order,
  );
  read.setReadBigInts(true);
  const hash = createHash("sha256");
  const names = columns.map((c) => String(c.name));
  hash.update(JSON.stringify(names) + "\n");
  let count = 0;
  for (const row of read.iterate()) {
    hash.update(JSON.stringify(names.map((col) => field(row[col]))) + "\n");
    count++;
  }
  return { name, key, count, sha256: hash.digest("hex") };
}

/** @param {DatabaseSync} db @param {"memory"|"world"} source */
function tables(db, source) {
  const rows = db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
    )
    .all();
  return rows
    .map((r) => String(r.name))
    .filter(
      (name) =>
        source === "world" ||
        /^(garden_|home_|board_|story_|habitat_)/.test(name),
    )
    .map((name) => tableInventory(db, name));
}

/** @param {DatabaseSync} db @param {string} name */
function hasTable(db, name) {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
      .get(name),
  );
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

/** @param {DatabaseSync} db */
function memoryIdentity(db) {
  const v = Number(db.prepare("PRAGMA user_version").get()?.user_version);
  if (v > 12) throw Error("MEMORY_SCHEMA_NEWER_THAN_CODE");
  // Runtime constructors upgrade schemas. Inventory checks only the source identity.
  db.prepare("SELECT seq,id,agent_id,dedupe,kind FROM events LIMIT 0");
  return v;
}

/** @param {DatabaseSync} db */
function clock(db) {
  const row = db
    .prepare("SELECT id,logical_ms,target_ms,wall_high_ms,paused FROM world")
    .all();
  if (row.length !== 1) throw invalid();
  return { ...row[0] };
}

/** @param {string} data @param {string} [config] */
export function inspectWorldSource(data, config) {
  return inspectWorldFiles(worldSourcePaths(data, config));
}

/** @param {Pick<ReturnType<typeof worldSourcePaths>,"root"|"config"|"memory"|"world">} files */
export function inspectWorldFiles(files) {
  if (!fs.statSync(files.root).isDirectory()) throw invalid();
  const configBytes = regular(files.config) ? contents(files.config) : null;
  const hasMemory = regular(files.memory);
  const hasWorld = regular(files.world);
  if (
    !hasMemory &&
    !hasWorld &&
    !configBytes &&
    fs.readdirSync(files.root).some((name) => name !== "process.lock")
  )
    throw invalid();
  const policy = configBytes ? JSON.parse(configBytes.toString("utf8")) : null;
  if (
    configBytes &&
    (!policy || policy.version !== 1 || !Array.isArray(policy.agents))
  )
    throw Error("CONFIG_SCHEMA_INVALID");
  if (!hasMemory && hasWorld) throw invalid();
  if (hasMemory && !configBytes) throw invalid();
  const memory = hasMemory
    ? new DatabaseSync(files.memory, { readOnly: true })
    : null;
  try {
    memory?.exec("BEGIN");
    const memoryVersion = memory ? memoryIdentity(memory) : null;
    /** @param {DatabaseSync|null} world */
    const inspect = (world) => {
      world?.exec("BEGIN");
      const state = world ? clock(world) : null;
      const paired =
        memory && hasTable(memory, "gaia_host_identity")
          ? memory
              .prepare(
                "SELECT world_id FROM gaia_host_identity WHERE singleton=1",
              )
              .get()
          : undefined;
      if (paired && paired.world_id !== state?.id)
        throw Error("GAIA_HOST_UNAVAILABLE");
      return {
        format: 1,
        source: world
          ? "paired"
          : memory
            ? "legacy"
            : policy
              ? "configured"
              : "new",
        configSha256: configBytes ? digest(configBytes) : null,
        memorySchema: memoryVersion,
        worldSchema: world
          ? Number(world.prepare("PRAGMA user_version").get()?.user_version)
          : null,
        clock: state,
        sharedLayout: sharedSourceAtCut(memory, world),
        memoryTables: memory ? tables(memory, "memory") : [],
        worldTables: world ? tables(world, "world") : [],
      };
    };
    return hasWorld ? readWorldDatabase(files.world, inspect) : inspect(null);
  } finally {
    memory?.close();
  }
}
