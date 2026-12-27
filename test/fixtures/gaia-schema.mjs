export function dropPrivateRoomSchemaForTest(db) {
  db.exec(`DROP TABLE private_room_knocks;
    ALTER TABLE avatars DROP COLUMN room_door_mode;`);
}

export function dropResidentSchemaForTest(db) {
  dropPrivateRoomSchemaForTest(db);
  db.exec(`
    DROP TABLE IF EXISTS resident_door_exits;
    DROP TABLE IF EXISTS resident_door_occupancy;
    DROP TABLE IF EXISTS resident_door_requests;
    DROP TABLE IF EXISTS resident_door;
    DROP TABLE resident_signals;
    DROP TABLE resident_speech;
    DROP INDEX resident_bubble_replies;
    DROP INDEX events_place_speech;
    DROP TABLE resident_admin_receipts;
    DROP TABLE resident_admin_budget;
    ALTER TABLE avatars DROP COLUMN visit_epoch;
    ALTER TABLE avatars DROP COLUMN resident_active;
  `);
}

// Fixtures start from today's schema. Remove the newer tables as well as the
// version marker so migration tests faithfully exercise an older empty shape.
export function downgradeWorldSchemaForTest(db, version) {
  dropResidentSchemaForTest(db);
  restoreAvatarOwnershipForTest(db);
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

export function restoreAvatarOwnershipForTest(db) {
  db.exec("PRAGMA foreign_keys=OFF");
  try {
    db.exec(`
      DROP TABLE IF EXISTS resident_coin_entries;
      DROP TABLE property_garden_loans;
      DROP TABLE property_garden_received_batches;
      DROP TABLE property_garden_batch_transfers;
      DROP TABLE property_garden_gift_spend;
      DROP TABLE property_garden_items;
      DROP TABLE property_transfers;
      DROP TABLE property_garden_harvests;
      DROP TABLE property_garden_ledger;
      DROP TABLE property_garden_stock;
      DROP TABLE property_garden_accounts;
      DROP TABLE property_garden_craft_facilities;
      DROP TABLE property_garden_craft_sources;
      DROP TABLE property_garden_actions;
      CREATE TABLE society_items_old (
        id TEXT PRIMARY KEY REFERENCES entities, owner TEXT REFERENCES avatars(entity_id),
        placement TEXT NOT NULL CHECK(placement IN ('public','stored')),
        item_type TEXT NOT NULL, use_limit INTEGER NOT NULL, portable INTEGER NOT NULL CHECK(portable IN (0,1)),
        origin_seq INTEGER REFERENCES events, CHECK(placement='public' OR owner IS NOT NULL)
      );
      INSERT INTO society_items_old
      SELECT i.id,p.avatar_id,i.placement,i.item_type,i.use_limit,i.portable,i.origin_seq
      FROM society_items i LEFT JOIN property_principals p ON p.id=i.owner;
      DROP TABLE society_items;
      ALTER TABLE society_items_old RENAME TO society_items;
      CREATE TABLE society_gifts_old(
        id TEXT PRIMARY KEY, item TEXT NOT NULL REFERENCES society_items,
        sender TEXT NOT NULL REFERENCES avatars(entity_id), recipient TEXT NOT NULL REFERENCES avatars(entity_id),
        item_version INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL CHECK(status IN ('pending','accepted','declined','canceled','expired')),
        due_ms INTEGER NOT NULL, root_seq INTEGER NOT NULL REFERENCES events, CHECK(sender<>recipient)
      );
      INSERT INTO society_gifts_old
      SELECT g.id,g.item,s.avatar_id,r.avatar_id,g.item_version,g.version,g.status,g.due_ms,g.root_seq
      FROM society_gifts g JOIN property_principals s ON s.id=g.sender
      JOIN property_principals r ON r.id=g.recipient;
      DROP TABLE society_gifts;
      ALTER TABLE society_gifts_old RENAME TO society_gifts;
      CREATE UNIQUE INDEX society_item_gift ON society_gifts(item) WHERE status='pending';
      DROP TABLE property_principals;
    `);
  } finally {
    db.exec("PRAGMA foreign_keys=ON");
  }
}
