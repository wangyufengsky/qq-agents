// @ts-check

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
