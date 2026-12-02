// @ts-check
import { isDeepStrictEqual } from "node:util";
import {
  withImportTransaction,
  withImmediateTransaction,
} from "../core/sqlite-transaction.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {import("../home/garden-journal.mjs").Fact} Fact */
export const gardenHistorySchema = `
CREATE TABLE IF NOT EXISTS history_garden_facts (
 id INTEGER PRIMARY KEY, type TEXT NOT NULL, clock REAL, plants TEXT NOT NULL,
 actor_kind TEXT, actor_id TEXT, source TEXT NOT NULL, detail TEXT NOT NULL, unique_key TEXT UNIQUE,
 event_seq INTEGER UNIQUE REFERENCES events(seq)
);
CREATE INDEX IF NOT EXISTS history_garden_type_clock ON history_garden_facts(type,clock,id);
CREATE TABLE IF NOT EXISTS history_garden_cut (id INTEGER PRIMARY KEY CHECK(id=1), last_id INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS history_garden_start (
 id INTEGER PRIMARY KEY CHECK(id=1), clock REAL NOT NULL, legacy INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS history_plant_archive (
 plant_id TEXT PRIMARY KEY, plot INTEGER NOT NULL, crop_id TEXT NOT NULL, name TEXT NOT NULL,
 planted_clock REAL, actor_kind TEXT, actor_id TEXT, status TEXT NOT NULL, snapshot TEXT
);
CREATE INDEX IF NOT EXISTS history_plant_date ON history_plant_archive(crop_id,planted_clock);
CREATE TABLE IF NOT EXISTS history_journal_reads (reader TEXT PRIMARY KEY, through_id INTEGER NOT NULL);
`;

const partitions = [
  ["garden_history_start", "history_garden_start", "id,clock,legacy"],
  [
    "garden_plant_archive",
    "history_plant_archive",
    "plant_id,plot,crop_id,name,planted_clock,actor_kind,actor_id,status,snapshot",
  ],
  ["garden_journal_reads", "history_journal_reads", "reader,through_id"],
  [
    "garden_facts",
    "history_garden_facts",
    "id,type,clock,plants,actor_kind,actor_id,source,detail,unique_key",
  ],
];

/** @param {Db} source @param {Db} world */
export function reconcileGardenHistory(source, world) {
  /** @type {Record<string,number>} */
  const counts = {};
  for (const [origin, target, columns] of partitions) {
    const present = source
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
      .get(origin);
    const key = columns.split(",")[0];
    const from = present
      ? source
          .prepare(`SELECT ${columns} FROM ${origin} ORDER BY ${key}`)
          .iterate()
      : [][Symbol.iterator]();
    const to = world
      .prepare(`SELECT ${columns} FROM ${target} ORDER BY ${key}`)
      .iterate();
    let count = 0;
    for (const row of from) {
      if (!isDeepStrictEqual(row, to.next().value))
        throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
      count++;
    }
    if (!to.next().done) throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
    counts[origin] = count;
  }
  if (
    world
      .prepare(
        "SELECT 1 FROM history_garden_facts WHERE event_seq IS NOT NULL LIMIT 1",
      )
      .get() ||
    !world
      .prepare(
        "SELECT 1 FROM history_garden_cut WHERE id=1 AND last_id=(SELECT coalesce(max(id),0) FROM history_garden_facts)",
      )
      .get()
  )
    throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
  return counts;
}

/** Import into an unopened candidate. Archived rows keep their original domain
 * keys and have no live sequence, so replay cannot become new activity.
 * @param {Db|null} memory @param {Db} world */
export function importGardenHistory(memory, world) {
  return withImportTransaction(world, () => {
    world.exec(gardenHistorySchema);
    let count = 0;
    for (const [source, target, columns] of partitions) {
      const present = memory
        ?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
        .get(source);
      const keys = columns.split(",");
      const insert = world.prepare(
        `INSERT INTO ${target}(${columns}) VALUES(${keys.map(() => "?").join(",")}) ON CONFLICT(${keys[0]}) DO NOTHING`,
      );
      const lookup = world.prepare(
        `SELECT ${columns} FROM ${target} WHERE ${keys[0]}=?`,
      );
      let objects = 0;
      if (memory && present) {
        for (const row of memory
          .prepare(`SELECT ${columns} FROM ${source} ORDER BY ${keys[0]}`)
          .iterate()) {
          insert.run(...keys.map((key) => row[key]));
          if (!isDeepStrictEqual(lookup.get(row[keys[0]]), row))
            throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
          objects++;
        }
      }
      if (
        world.prepare(`SELECT count(*) AS n FROM ${target}`).get()?.n !==
        objects
      )
        throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
      count += objects;
    }
    const head =
      world
        .prepare("SELECT coalesce(max(id),0) AS id FROM history_garden_facts")
        .get()?.id ?? 0;
    world
      .prepare(
        "INSERT INTO history_garden_cut VALUES(1,?) ON CONFLICT(id) DO NOTHING",
      )
      .run(head);
    if (
      world.prepare("SELECT last_id FROM history_garden_cut WHERE id=1").get()
        ?.last_id !== head
    )
      throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
    return count;
  });
}

/** @param {Db} db @param {Fact} fact @param {number} [atMs] */
export function recordGardenFact(
  db,
  { type, clock, plants = [], actor, source, detail = {}, key },
  atMs,
) {
  const record = () => {
    if (atMs !== undefined) {
      if (
        !Number.isSafeInteger(atMs) ||
        atMs < 0 ||
        !db
          .prepare("SELECT 1 FROM world WHERE logical_ms<=? AND target_ms>=?")
          .get(atMs, atMs)
      )
        throw Error("GAIA_RULE_STATE_INVALID");
    }
    const row = db
      .prepare(
        `
      INSERT INTO history_garden_facts(type,clock,plants,actor_kind,actor_id,source,detail,unique_key)
      SELECT :type, CASE WHEN replay THEN NULL ELSE :clock END, :plants, :kind, :actor,
        CASE WHEN replay THEN 'legacy' ELSE :source END, :detail,:key
      FROM (SELECT EXISTS(SELECT 1 FROM history_garden_start
        WHERE legacy=1 AND :source NOT IN ('legacy','system','action') AND :clock<clock) AS replay)
      WHERE 1 ON CONFLICT(unique_key) DO NOTHING RETURNING id,source
    `,
      )
      .get({
        type,
        clock,
        plants: JSON.stringify(plants),
        kind: actor?.kind ?? null,
        actor: actor?.id ?? null,
        source,
        detail: JSON.stringify(detail),
        key: key ?? null,
      });
    if (!row) return undefined;
    // Sensitive gift text, actors, and plant payload stay in the scoped journal.
    // Unattributed historical backfill never enters the live delivery sequence.
    if (row.source !== "legacy") {
      const event = db
        .prepare(
          `INSERT INTO events(at_ms,type,place_id,rule,payload)
        SELECT coalesce(?,logical_ms),'garden.fact',CASE WHEN ?='private_gift' THEN NULL ELSE 'garden' END,'garden.history','{}' FROM world
        RETURNING seq`,
        )
        .get(atMs ?? null, type);
      if (!event) throw Error("GAIA_HOST_UNAVAILABLE");
      db.prepare("UPDATE history_garden_facts SET event_seq=? WHERE id=?").run(
        event.seq,
        row.id,
      );
    }
    return Number(row.id);
  };
  return db.isTransaction ? record() : withImmediateTransaction(db, record);
}
