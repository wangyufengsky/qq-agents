// Fixtures start from today's schema. Remove the newer tables as well as the
// version marker so migration tests faithfully exercise an older empty shape.
export function downgradeWorldSchemaForTest(db, version) {
  db.exec(`
    DROP TABLE ecology_garden_days; DROP TABLE ecology_garden;
    DROP INDEX ecology_growth_entity;
    DROP INDEX scheduled_rules_due;
    ALTER TABLE scheduled_rules DROP COLUMN growth_source;
    ALTER TABLE scheduled_rules DROP COLUMN growth_context;
    ALTER TABLE scheduled_rules DROP COLUMN blocked;
    ALTER TABLE scheduled_rules DROP COLUMN waterer;
    CREATE INDEX scheduled_rules_due ON scheduled_rules(due_ms,id);
    DROP TABLE pack_objects; DROP TABLE pack_materials;
    DROP TABLE pack_material_claims; DROP TABLE world_packs;
    DROP TABLE creation_space_electors; DROP TABLE creation_space_proposals;
    DROP TABLE creation_spaces; DROP TABLE creation_activity_origins;
    DROP TABLE creation_external_facts;
  `);
  if (version < 4)
    db.exec(`
      DROP TABLE society_event_members; DROP TABLE society_event_audiences;
      DROP TABLE society_electors; DROP TABLE society_proposals; DROP TABLE society_gifts;
      DROP TABLE society_item_uses; DROP TABLE society_items; DROP TABLE society_contributions;
      DROP TABLE society_activity_invites; DROP TABLE society_activity_members; DROP TABLE society_activities;
      DELETE FROM entities WHERE kind='society-item';
    `);
  if (version === 1)
    db.exec(`
      DROP TABLE habitat_requests; DROP TABLE avatar_receipts; DROP TABLE activities; DROP TABLE avatars;
      DROP INDEX place_entity_events; ALTER TABLE events DROP COLUMN place_id;
    `);
  db.exec(`PRAGMA user_version=${version}`);
}
