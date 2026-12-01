// @ts-check

export const packSchema = `
CREATE TABLE world_packs(
  pack_id TEXT NOT NULL, version INTEGER NOT NULL, digest TEXT NOT NULL, manifest TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('installed','retired')),
  PRIMARY KEY(pack_id,version)
);
CREATE TABLE pack_material_claims(
  avatar TEXT NOT NULL REFERENCES avatars(entity_id), pack_id TEXT NOT NULL, pack_version INTEGER NOT NULL,
  PRIMARY KEY(avatar,pack_id,pack_version),
  FOREIGN KEY(pack_id,pack_version) REFERENCES world_packs(pack_id,version)
);
CREATE TABLE pack_materials(
  avatar TEXT NOT NULL REFERENCES avatars(entity_id), pack_id TEXT NOT NULL, pack_version INTEGER NOT NULL,
  material TEXT NOT NULL, quantity INTEGER NOT NULL CHECK(quantity>=0),
  PRIMARY KEY(avatar,pack_id,pack_version,material),
  FOREIGN KEY(pack_id,pack_version) REFERENCES world_packs(pack_id,version)
);
CREATE TABLE pack_objects(
  entity_id TEXT PRIMARY KEY REFERENCES society_items(id), pack_id TEXT NOT NULL, pack_version INTEGER NOT NULL,
  digest TEXT NOT NULL,item_key TEXT NOT NULL, stage TEXT NOT NULL,
  lifecycle TEXT NOT NULL CHECK(lifecycle IN ('crafted','planted','harvested')),
  display_avatar TEXT REFERENCES avatars(entity_id), root_seq INTEGER REFERENCES events,
  FOREIGN KEY(pack_id,pack_version) REFERENCES world_packs(pack_id,version)
);
CREATE TABLE pack_due(
  entity_id TEXT PRIMARY KEY REFERENCES pack_objects(entity_id), rule_key TEXT NOT NULL,
  due_ms INTEGER NOT NULL, cause_seq INTEGER NOT NULL REFERENCES events,
  waterer TEXT NOT NULL REFERENCES avatars(entity_id), blocked INTEGER NOT NULL DEFAULT 0 CHECK(blocked IN (0,1))
);
CREATE INDEX pack_due_time ON pack_due(due_ms,entity_id) WHERE blocked=0;
`;
