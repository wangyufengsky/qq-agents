// @ts-check
import { DatabaseSync } from "node:sqlite";
import { GardenJournal } from "../home/garden-journal.mjs";
import { readCultivatedCutpoint } from "./ecology-import.mjs";
import { gardenHistorySchema } from "./garden-history.mjs";

const archivedTables = [
  ["garden_history_start", "history_garden_start"],
  ["garden_plant_archive", "history_plant_archive"],
  ["garden_journal_reads", "history_journal_reads"],
  ["garden_facts", "history_garden_facts"],
];

/**
 * Before #367 the action ledger and live plots were the only journal sources.
 * Reuse its conservative reconstruction in a disposable database. The frozen
 * source and the candidate used for reconciliation can both stay read-only.
 * @template T
 * @param {DatabaseSync} source
 * @param {(db:DatabaseSync)=>T} use
 * @returns {T}
 */
export function withGardenHistorySource(source, use) {
  const table = source.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
  );
  if (
    archivedTables.some(
      ([name]) =>
        table.get(name) &&
        source.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get(),
    )
  )
    return use(source);

  const cut = readCultivatedCutpoint(source);
  if (!cut) return use(source);

  const scratch = new DatabaseSync(":memory:");
  try {
    scratch.exec(`
      CREATE TABLE events(seq INTEGER PRIMARY KEY);
      CREATE TABLE property_garden_actions(seq INTEGER PRIMARY KEY,actor_kind TEXT,actor_id TEXT,action TEXT,result TEXT);
      CREATE TABLE property_garden_harvests(id TEXT PRIMARY KEY,crop_id TEXT);
      CREATE TABLE ecology_garden_events(day INTEGER PRIMARY KEY,value TEXT);
      ${gardenHistorySchema}
    `);
    const action = scratch.prepare(
      "INSERT INTO property_garden_actions VALUES(?,?,?,?,?)",
    );
    for (const row of source
      .prepare(
        "SELECT seq,actor_kind,actor_id,action,result FROM garden_actions ORDER BY seq",
      )
      .iterate())
      action.run(row.seq, row.actor_kind, row.actor_id, row.action, row.result);
    const harvest = scratch.prepare(
      "INSERT INTO property_garden_harvests VALUES(?,?)",
    );
    for (const row of source
      .prepare("SELECT id,crop_id FROM garden_harvests")
      .iterate())
      harvest.run(row.id, row.crop_id);

    if (table.get("garden_events")) {
      const event = scratch.prepare(
        "INSERT INTO ecology_garden_events VALUES(?,?)",
      );
      for (const row of source
        .prepare("SELECT day,value FROM garden_events")
        .iterate())
        event.run(row.day, row.value);
    }
    new GardenJournal(scratch).initialize(
      {
        settings: cut.settings,
        plots: cut.plots,
        clock: cut.elapsed,
      },
      true,
    );
    for (const [legacy, projected] of archivedTables)
      scratch.exec(`CREATE TABLE ${legacy} AS SELECT * FROM ${projected}`);
    scratch.exec("PRAGMA query_only=ON");
    return use(scratch);
  } finally {
    scratch.close();
  }
}
