import { gardenOwnerKey } from "../../src/home/garden-items.mjs";
import { initializeGardenRuleTables } from "../../src/gaia/ecology-rule-schema.mjs";
import {
  bindGardenMigrationFixture,
  gardenRuleTables,
} from "../../src/gaia/ecology-rule-tables.mjs";
import { bindGardenFixtureAssets } from "../../src/gaia/ecology-garden-effect-assets.mjs";
import { initializeGiftTables, GardenGifts } from "./legacy-garden-items.mjs";
/** @param {import("node:sqlite").DatabaseSync} db */
export function initializeGardenTables(db) {
  bindGardenMigrationFixture(db, {
    ...Object.fromEntries(
      Object.keys(gardenRuleTables(db)).map((name) => [name, name]),
    ),
    weather_seed_query: "SELECT seed FROM garden_weather_seed WHERE id=1",
  });
  initializeGiftTables(db);
  const gifts = new GardenGifts(db);
  bindGardenFixtureAssets(db, {
    items: "garden_items",
    loans: "garden_table_loans",
    grant: gifts.grantEventItem.bind(gifts),
    consume(id, owner) {
      return Boolean(
        db
          .prepare(
            "UPDATE garden_items SET consumed=1,slot=NULL,description='',public_note='' WHERE id=? AND owner=? AND consumed=0",
          )
          .run(id, gardenOwnerKey(owner)).changes,
      );
    },
    loan(id, event, owner) {
      db.prepare("INSERT INTO garden_table_loans VALUES(?,?,?)").run(
        id,
        event,
        gardenOwnerKey(owner),
      );
    },
    returnItems(event, mark) {
      db.prepare(
        `
        UPDATE garden_items SET
          event_note=CASE WHEN event_note='' THEN :mark WHEN instr(event_note,:mark)>0 THEN event_note ELSE event_note || ' ' || :mark END,
          craft_meta=CASE WHEN craft_meta IS NOT NULL THEN json_set(craft_meta,'$.mothMark',json('true')) ELSE NULL END
        WHERE EXISTS(SELECT 1 FROM garden_table_loans WHERE event_id=:event AND item_id=garden_items.id AND owner=garden_items.owner)
      `,
      ).run({ ":mark": mark, ":event": event });
      db.prepare("DELETE FROM garden_table_loans WHERE event_id=?").run(event);
    },
  });
  db.exec(`CREATE TABLE IF NOT EXISTS home_identities (
    agent_id TEXT PRIMARY KEY, generation TEXT NOT NULL, active INTEGER NOT NULL
  )`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS garden_history_start (
      id INTEGER PRIMARY KEY CHECK (id=1),
      clock REAL NOT NULL,
      legacy INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS garden_plant_archive (
      plant_id TEXT PRIMARY KEY,
      plot INTEGER NOT NULL,
      crop_id TEXT NOT NULL,
      name TEXT NOT NULL,
      planted_clock REAL,
      actor_kind TEXT,
      actor_id TEXT,
      status TEXT NOT NULL,
      snapshot TEXT
    );
    CREATE INDEX IF NOT EXISTS garden_archive_crop_date ON garden_plant_archive(crop_id,planted_clock);
    CREATE TABLE IF NOT EXISTS garden_facts (
      id INTEGER PRIMARY KEY,
      type TEXT NOT NULL,
      clock REAL,
      plants TEXT NOT NULL,
      actor_kind TEXT,
      actor_id TEXT,
      source TEXT NOT NULL,
      detail TEXT NOT NULL,
      unique_key TEXT UNIQUE
    );
    CREATE INDEX IF NOT EXISTS garden_facts_type_clock ON garden_facts(type,clock,id);
    CREATE TABLE IF NOT EXISTS garden_journal_reads (
      reader TEXT PRIMARY KEY,
      through_id INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS garden_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      clock REAL NOT NULL CHECK (clock >= 0),
      revision INTEGER NOT NULL,
      settings_revision INTEGER NOT NULL,
      settings TEXT NOT NULL,
      balance INTEGER NOT NULL CHECK (balance >= 0),
      plots TEXT NOT NULL,
      seeds TEXT NOT NULL,
      fertilizer INTEGER NOT NULL CHECK (fertilizer >= 0)
    );
    CREATE TABLE IF NOT EXISTS garden_ledger (
      seq INTEGER PRIMARY KEY,
      at INTEGER NOT NULL,
      actor_kind TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      action TEXT NOT NULL,
      delta INTEGER NOT NULL,
      balance INTEGER NOT NULL CHECK (balance >= 0)
    );
    CREATE TABLE IF NOT EXISTS garden_facilities (
      id TEXT PRIMARY KEY,
      built_day INTEGER NOT NULL,
      built_at INTEGER NOT NULL,
      builder_kind TEXT NOT NULL,
      builder_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS garden_harvests (
      id TEXT PRIMARY KEY,
      crop_id TEXT NOT NULL,
      planted_by TEXT NOT NULL,
      quality TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity >= 0),
      harvested_at INTEGER NOT NULL,
      last_use TEXT
    );
    CREATE TABLE IF NOT EXISTS garden_actions (
      seq INTEGER PRIMARY KEY,
      actor_kind TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      turn_id TEXT,
      request_id TEXT NOT NULL,
      action TEXT NOT NULL,
      at INTEGER NOT NULL,
      digest TEXT NOT NULL,
      result TEXT NOT NULL,
      UNIQUE(actor_kind, actor_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS garden_actions_turn ON garden_actions(actor_id,turn_id);
    CREATE TABLE IF NOT EXISTS garden_weather_seed (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      seed TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS garden_days (
      day INTEGER PRIMARY KEY,
      rules_revision INTEGER NOT NULL,
      weather TEXT NOT NULL,
      kind_streak INTEGER NOT NULL,
      id_streak INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS garden_gifts (
      id TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      harvest_id TEXT NOT NULL REFERENCES garden_harvests(id),
      giver_kind TEXT NOT NULL,
      giver_id TEXT NOT NULL,
      recipient_kind TEXT NOT NULL,
      recipient_id TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity > 0)
    );
    CREATE INDEX IF NOT EXISTS garden_gifts_recipient ON garden_gifts(recipient_kind,recipient_id,at);
  `);
  if (
    !db
      .prepare(
        "SELECT 1 FROM pragma_table_info('garden_harvests') WHERE name='plant_id'",
      )
      .get()
  )
    db.exec("ALTER TABLE garden_harvests ADD COLUMN plant_id TEXT");
  if (
    !db
      .prepare(
        "SELECT 1 FROM pragma_table_info('garden_harvests') WHERE name='harvest_meta'",
      )
      .get()
  )
    db.exec("ALTER TABLE garden_harvests ADD COLUMN harvest_meta TEXT");
  db.exec(`
    CREATE TABLE IF NOT EXISTS garden_table_loans (
      item_id TEXT PRIMARY KEY REFERENCES garden_items(id),
      event_id TEXT NOT NULL,
      owner TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS garden_table_loan_event ON garden_table_loans(event_id);
  `);
  initializeGardenRuleTables(db, { seed: true });
}
