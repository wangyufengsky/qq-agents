// @ts-check
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { tableInventory } from "./migration-inventory.mjs";
import { WorldKernel } from "./kernel.mjs";
import { applyWorldDomainBatches } from "./migration-domains.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
const conflict = () => Error("GAIA_HABITAT_MIGRATION_CONFLICT");
/** @param {string} name */
const id = (name) => '"' + name.replaceAll('"', '""') + '"';

/** All personal tables and schema objects participate in the cut. Even a
 * single new chat receipt or pending dispatch invalidates a previous snapshot.
 * @param {Db} db @param {{wallHigh?:number}} [clock] */
export function databaseFingerprint(db, clock = {}) {
  const schema = db
    .prepare(
      "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name",
    )
    .all();
  const hash = createHash("sha256").update(JSON.stringify(schema));
  for (const { type, name } of schema) {
    if (type === "table")
      hash.update(
        JSON.stringify(tableInventory(db, String(name), clock.wallHigh)),
      );
  }
  for (const key of ["application_id", "user_version"])
    hash.update(JSON.stringify(db.prepare("PRAGMA " + key).get()));
  return hash.digest("hex");
}

/** @param {string} source @param {string} target */
export function compareDatabaseCopies(source, target) {
  const a = new DatabaseSync(source, { readOnly: true });
  let b;
  try {
    b = new DatabaseSync(target, { readOnly: true });
    a.exec("BEGIN");
    b.exec("BEGIN");
    if (databaseFingerprint(a) !== databaseFingerprint(b)) throw conflict();
  } finally {
    try {
      b?.close();
    } finally {
      a.close();
    }
  }
}

// Native schema evolution is checked on a separate copy. Imported rows can
// extend exactly these collections; every original field and key must survive.
const extended = new Set([
  "entities",
  "places",
  "scheduled_rules",
  "society_items",
  "property_principals",
]);

/** @param {Db} prev @param {Db} current @param {string} name */
function checkNativeRows(prev, current, name) {
  const cols = prev
    .prepare("SELECT name,pk FROM pragma_table_info(?) ORDER BY cid")
    .all(name);
  const fields = cols.map((c) => String(c.name));
  const keys = cols
    .filter((c) => Number(c.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((c) => String(c.name));
  const select = "SELECT " + fields.map(id).join(",") + " FROM " + id(name);
  const rows = prev.prepare(select);
  rows.setReadBigInts(true);
  const lookup = keys.length
    ? current.prepare(
        select + " WHERE " + keys.map((k) => id(k) + " IS ?").join(" AND "),
      )
    : null;
  lookup?.setReadBigInts(true);
  if (!lookup) {
    const a = tableInventory(prev, name),
      b = tableInventory(current, name);
    if (!isDeepStrictEqual(a, b)) throw conflict();
    return a.count;
  }
  let count = 0;
  for (const row of rows.iterate()) {
    if (!isDeepStrictEqual(row, lookup.get(...keys.map((k) => row[k]))))
      throw conflict();
    count++;
  }
  if (
    !extended.has(name) &&
    current.prepare("SELECT count(*) AS n FROM " + id(name)).get()?.n !== count
  )
    throw conflict();
  return count;
}

/** Compare every native source key after independently upgrading its schema.
 * A second import from the immutable cut also detects extra candidate objects
 * and lost empty-table/allocator boundaries, including legacy-only worlds.
 * @param {string|null} source @param {Db} memory @param {Db|null} original @param {Db} current
 * @param {{cutId:string,worldId:string,installationId:string}} cut */
export function checkNativeWorld(source, memory, original, current, cut) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gaia-schema-check-"));
  let reference;
  try {
    const file = path.join(dir, "reference.sqlite");
    if (source) fs.copyFileSync(source, file, fs.constants.COPYFILE_EXCL);
    reference = new WorldKernel(file, { create: !source, clock: () => 0 });
    if (!source) reference.initialize(cut.worldId);
    const db = reference.db;
    const names = db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
      )
      .all();
    /** @type {Record<string,number>} */
    const counts = {};
    for (const { name } of names) {
      if (
        ["home_layouts", "home_operations", "habitat_layout_target"].includes(
          String(name),
        )
      )
        continue;
      if (!db.prepare("SELECT 1 FROM " + id(String(name)) + " LIMIT 1").get())
        continue;
      counts[String(name)] = checkNativeRows(db, current, String(name));
    }
    applyWorldDomainBatches(memory, original, db, cut);
    if (databaseFingerprint(db) !== databaseFingerprint(current))
      throw conflict();
    return counts;
  } finally {
    try {
      reference?.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
