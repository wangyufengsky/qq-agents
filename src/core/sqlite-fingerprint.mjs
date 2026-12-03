// @ts-check
import { createHash } from "node:crypto";
/** @typedef {import("node:sqlite").DatabaseSync} DatabaseSync */
/** @typedef {import("node:sqlite").SQLOutputValue} Value */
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

/** @param {DatabaseSync} db @param {string} name @param {number} [originalWall] */
export function tableInventory(db, name, originalWall) {
  const columns = db
    .prepare("SELECT name,pk FROM pragma_table_info(?) ORDER BY cid")
    .all(name);
  const key = columns
    .filter((c) => Number(c.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((c) => String(c.name));
  const names = columns.map((c) => String(c.name));
  const explicit = new Set(names.map((name) => name.toLowerCase()));
  const hasRowid = !Number(
    db
      .prepare("SELECT wr FROM pragma_table_list(?) WHERE schema='main'")
      .get(name)?.wr,
  );
  const rowid = hasRowid
    ? ["rowid", "_rowid_", "oid"].find((alias) => !explicit.has(alias))
    : undefined;
  const order = key.length
    ? key.map(quoted).join(",")
    : (rowid ?? names.map(quoted).join(","));
  const rebase = name === "world" && originalWall !== undefined;
  const projection = rebase
    ? columns
        .map((c) =>
          c.name === "wall_high_ms"
            ? "CAST(? AS INTEGER) AS wall_high_ms"
            : quoted(String(c.name)),
        )
        .join(",")
    : "*";
  const read = db.prepare(
    "SELECT " +
      (rowid ? rowid + " AS " + quoted(rowid) + "," : "") +
      projection +
      " FROM " +
      quoted(name) +
      " ORDER BY " +
      order,
  );
  read.setReadBigInts(true);
  const hash = createHash("sha256");
  // Existing harvest and activity ledgers can use implicit row IDs as historical sequence numbers.
  if (rowid) names.unshift(rowid);
  hash.update(JSON.stringify(names) + "\n");
  let count = 0;
  for (const row of read.iterate(...(rebase ? [originalWall] : []))) {
    hash.update(JSON.stringify(names.map((col) => field(row[col]))) + "\n");
    count++;
  }
  return { name, key, count, sha256: hash.digest("hex") };
}

/** All personal tables and schema objects participate in the cut. Even a
 * single new chat receipt or pending dispatch invalidates a previous snapshot.
 * @param {DatabaseSync} db @param {{wallHigh?:number,derivedTables?: Set<string>}} [clock] */
export function databaseFingerprint(db, clock = {}) {
  const schema = db
    .prepare(
      "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name",
    )
    .all()
    .filter(
      ({ type, name }) =>
        type !== "table" || !clock.derivedTables?.has(String(name)),
    );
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
