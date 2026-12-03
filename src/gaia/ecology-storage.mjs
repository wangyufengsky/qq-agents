// @ts-check
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { stageDeadline } from "./ecology-growth.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */

/** Migrate the queued deadlines and stages together so a reopen cannot repeat growth.
 * @param {import("node:sqlite").DatabaseSync} db
 */
export function migrateEcology(db) {
  db.exec(`
    ALTER TABLE scheduled_rules ADD COLUMN waterer TEXT REFERENCES avatars(entity_id);
    ALTER TABLE scheduled_rules ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0 CHECK(blocked IN (0,1));
    ALTER TABLE scheduled_rules ADD COLUMN growth_source TEXT CHECK(growth_source IN ('genesis','pack','cultivated'));
    ALTER TABLE scheduled_rules ADD COLUMN growth_context TEXT;
    UPDATE scheduled_rules SET growth_source='genesis' WHERE rule='plant.grow@1' OR (id='plant-growth' AND entity_id='plant');
    UPDATE entities SET state=json_set(state,'$.stage',(
      SELECT stage FROM pack_objects WHERE entity_id=entities.id
    )) WHERE id IN (SELECT entity_id FROM pack_objects);
    INSERT INTO scheduled_rules(id,rule,due_ms,entity_id,cause_seq,waterer,blocked,growth_source)
      SELECT 'pack-growth:' || entity_id,rule_key,due_ms,entity_id,cause_seq,waterer,blocked,'pack' FROM pack_due;
    DROP TABLE pack_due;
    ALTER TABLE pack_objects DROP COLUMN stage;
    CREATE TABLE ecology_garden(
      id INTEGER PRIMARY KEY CHECK(id=1),elapsed REAL NOT NULL,world_target INTEGER NOT NULL,
      world_logical INTEGER NOT NULL,revision INTEGER NOT NULL,settings_revision INTEGER NOT NULL,
      enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),speed REAL NOT NULL,weather_seed TEXT NOT NULL,
      weather_pool TEXT NOT NULL,digest TEXT NOT NULL
    );
    CREATE TABLE ecology_garden_days(
      day INTEGER PRIMARY KEY,rules_revision INTEGER NOT NULL,weather TEXT NOT NULL,
      kind_streak INTEGER NOT NULL,id_streak INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX ecology_growth_entity ON scheduled_rules(entity_id) WHERE growth_source IS NOT NULL;
    DROP INDEX scheduled_rules_due;
    CREATE INDEX scheduled_rules_due ON scheduled_rules(due_ms,id) WHERE blocked=0;
  `);
}

const genesisTransitions = [
  { from: "seed", to: "sprout", delayMs: 1000 },
  { from: "sprout", to: "flower", delayMs: 1000 },
];

/** @param {Db} db */
export function genesisFixtureEnabled(db) {
  return Boolean(
    process.env.NODE_TEST_CONTEXT &&
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE name='test_genesis_fixture' AND type='table'",
      )
      .get(),
  );
}

/** Only explicit use, history references or confirmed observations establish
 * resident meaning. Automated Genesis growth alone proves no encounter.
 * @param {Db} world @param {Db|undefined} personal @param {string} worldId */
function potHasHistory(world, personal, worldId) {
  if (
    world
      .prepare(
        `
    SELECT 1 FROM activities WHERE target_id IN ('plant','pot')
    UNION ALL SELECT 1 FROM events WHERE entity_id IN ('plant','pot')
      AND (type NOT IN ('plant.grew','plant.growth-blocked') OR rule IS NOT 'plant.grow@1')
    LIMIT 1
  `,
      )
      .get()
  )
    return true;
  const hasTable = (/** @type {string} */ table) =>
    personal
      ?.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'")
      .get(table);
  if (personal) {
    for (const table of ["world_intentions", "world_intention_revisions"])
      if (
        hasTable(table) &&
        personal
          .prepare(
            `
        SELECT 1 FROM ${table}
        WHERE json_valid(value)
          AND json_extract(value,'$.worldId')=?
          AND json_extract(value,'$.entityId') IN ('plant','pot')
        LIMIT 1
      `,
          )
          .get(worldId)
      )
        return true;
  }
  if (!personal || !hasTable("events")) {
    // A standalone copy can be missing personal history. Keep the plant live
    // when resident observations are possible and cannot be checked.
    return Boolean(world.prepare("SELECT 1 FROM avatars LIMIT 1").get());
  }
  const facts = world
    .prepare("SELECT seq FROM events WHERE entity_id IN ('plant','pot')")
    .all()
    .map(({ seq }) => seq);
  return Boolean(
    personal
      .prepare(
        `
    SELECT 1 FROM events e
    WHERE e.kind='gaia.experience' AND e.status='observed' AND e.origin='gaia'
      AND json_extract(e.payload,'$.worldId')=:worldId
      AND (
        json_extract(e.payload,'$.object.id') IN ('plant','pot')
        OR json_extract(e.payload,'$.propertyGift.id') IN ('plant','pot')
        OR json_extract(e.payload,'$.eventSeq') IN (SELECT value FROM json_each(:facts))
        OR EXISTS (
          SELECT 1 FROM json_each(e.payload,'$.facts') fact
          WHERE json_extract(fact.value,'$.seq') IN (SELECT value FROM json_each(:facts))
        )
        OR EXISTS (
          SELECT 1 FROM json_each(e.payload,'$.objects') obj
          WHERE json_extract(obj.value,'$.id') IN ('plant','pot')
        )
      )
    LIMIT 1
  `,
      )
      .get({ worldId, facts: JSON.stringify(facts) }),
  );
}

/** Keep entity keys, receipts and event lineage while detaching the fixture
 * from the active ecology. This is safe before any clock settlement.
 * @param {Db} db @param {Db} [personal] */
export function retireGenesisPot(db, personal) {
  if (genesisFixtureEnabled(db)) return;
  const seed = db.prepare(`
    SELECT p.state,w.id AS world_id FROM entities p JOIN entities pot ON p.container_id=pot.id
    CROSS JOIN world w
    WHERE p.id='plant' AND p.kind='plant' AND p.owner='admin' AND p.place_id='garden'
      AND pot.id='pot' AND pot.kind='container' AND pot.owner='admin' AND pot.place_id=p.place_id
      AND json_extract(p.state,'$.stage') IN ('seed','sprout','flower')
      AND json_type(p.state,'$.moist') IN ('true','false')
  `);
  const legacyDue = db.prepare(
    "SELECT 1 FROM scheduled_rules WHERE rule='plant.grow@1' AND blocked=0 LIMIT 1",
  );
  if (!seed.get() && !legacyDue.get()) return;
  withImmediateTransaction(db, () => {
    const plant = seed.get();
    // An unrecognized test deadline is retained for inspection and kept out
    // of the dispatcher. There is no production fallback to the old rule.
    db.prepare(
      "UPDATE scheduled_rules SET blocked=1 WHERE rule='plant.grow@1' AND blocked=0 AND entity_id IS NOT ?",
    ).run(plant ? "plant" : null);
    if (!plant) return;
    const due = db
      .prepare(
        `
      SELECT due_ms,cause_seq,blocked FROM scheduled_rules
      WHERE entity_id='plant' AND rule='plant.grow@1'
    `,
      )
      .get();
    db.prepare(
      "DELETE FROM scheduled_rules WHERE entity_id='plant' AND rule='plant.grow@1'",
    ).run();
    if (!potHasHistory(db, personal, String(plant.world_id))) {
      db.exec(`
        UPDATE entities SET kind='archived-genesis-plant' WHERE id='plant';
        UPDATE entities SET kind='archived-genesis-pot' WHERE id='pot';
      `);
      return;
    }
    const state = {
      ...JSON.parse(String(plant.state)),
      stageTransitions: genesisTransitions,
    };
    db.prepare(
      "UPDATE entities SET kind='potted-plant',state=? WHERE id='plant'",
    ).run(JSON.stringify(state));
    // Rebind the original deadline and causal root without simulating time or
    // manufacturing a fresh watering action.
    const transition = due && stageDeadline("plant", state, 0);
    if (transition)
      db.prepare(
        `
      INSERT INTO scheduled_rules(id,rule,due_ms,entity_id,cause_seq,growth_source,blocked)
      VALUES(?,?,?,'plant',?,'cultivated',?)
    `,
      ).run(
        transition.id,
        transition.rule,
        due.due_ms,
        due.cause_seq,
        due.blocked,
      );
  });
}
