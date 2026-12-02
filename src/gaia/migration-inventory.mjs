// @ts-check
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { openNoFollow } from "../core/no-follow.mjs";
import { readWorldDatabase } from "./storage.mjs";
import { sharedSourceAtCut } from "./habitat-layout.mjs";
export { sharedSourceAtCut } from "./habitat-layout.mjs";

import { tableInventory } from "../core/sqlite-fingerprint.mjs";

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
