// @ts-check
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { walletSchema, issueWelcomeCoins } from "./resident-wallet.mjs";
import { gardenEconomySchema } from "./property-economy.mjs";
import { upgradePropertyOwnership } from "./property-ownership.mjs";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { societySchema } from "./society-state.mjs";
import { creationExtensionSchema } from "./creation-extension-schema.mjs";
import { migrateEcology } from "./ecology-storage.mjs";
import { gardenHistorySchema } from "./garden-history.mjs";
import { packSchema } from "./pack-storage.mjs";
import { astralVisitorSchema } from "./astral-visitors.mjs";
import { websiteSchema } from "./websites.mjs";
import { hallGameSchema } from "./hall-games.mjs";
import { astralPostSchema } from "./astral-post.mjs";
import { astralTopologySchema } from "./astral-topology-store.mjs";
import { astralNpcSchema } from "./astral-npcs.mjs";
import { astralNavigationSchema } from "./astral-navigation.mjs";
import { astralTownSchema, seedAstralTownClock } from "./astral-town.mjs";
import {
  astralSeasonalSchema,
  migrateAstralGatheringPhotos,
} from "./astral-seasonal.mjs";

import { residentSchema } from "./resident-signals.mjs";
import { worldDoorSchema } from "./world-door.mjs";

const applicationId = 0x47414941;
const schemaVersion = 11;
const knockPresentationColumn =
  "presented INTEGER NOT NULL DEFAULT 0 CHECK(presented IN (0,1))";
const privateRoomSchema = `
ALTER TABLE avatars ADD COLUMN room_door_mode TEXT NOT NULL DEFAULT 'open'
  CHECK(room_door_mode IN ('open','knock','dnd'));
CREATE TABLE private_room_knocks (
  room_id TEXT NOT NULL REFERENCES avatars(room_id),
  guest_agent_id TEXT NOT NULL,
  guest_generation TEXT NOT NULL,
  guest_visit_epoch INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  at_ms INTEGER NOT NULL,
  ${knockPresentationColumn},
  PRIMARY KEY(room_id, guest_agent_id)
);
-- Retire physical seating from the legacy visit protocol without changing its history.
UPDATE entities SET place_id=COALESCE((SELECT id FROM places WHERE id='hall'),'garden'),
  version=version+1
WHERE id IN (
  SELECT a.entity_id FROM avatars a JOIN entities e ON e.id=a.entity_id
  JOIN avatars host ON host.room_id=e.place_id
  JOIN places p ON p.id=host.room_id AND p.access='private'
  WHERE a.visit_id IS NOT NULL AND a.room_id<>host.room_id
);
UPDATE avatars SET visit_epoch=visit_epoch+1,visit_id=NULL WHERE visit_id IS NOT NULL;
`;
const schema = `
CREATE TABLE world (
  id TEXT PRIMARY KEY, logical_ms INTEGER NOT NULL, target_ms INTEGER NOT NULL,
  wall_high_ms INTEGER NOT NULL, paused INTEGER NOT NULL CHECK(paused IN (0,1)),
  rule_version INTEGER NOT NULL, CHECK(logical_ms >= 0 AND target_ms >= logical_ms)
);
CREATE UNIQUE INDEX one_world ON world((1));
CREATE TABLE places (id TEXT PRIMARY KEY, access TEXT NOT NULL, owner TEXT);
CREATE TABLE connections (
  from_id TEXT NOT NULL REFERENCES places, to_id TEXT NOT NULL REFERENCES places,
  PRIMARY KEY(from_id,to_id), CHECK(from_id != to_id)
);
CREATE TABLE entities (
  id TEXT PRIMARY KEY, place_id TEXT NOT NULL REFERENCES places, kind TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0), state TEXT NOT NULL, owner TEXT,
  container_id TEXT REFERENCES entities
);
CREATE TABLE events (
  seq INTEGER PRIMARY KEY, at_ms INTEGER NOT NULL, type TEXT NOT NULL,
  entity_id TEXT REFERENCES entities, cause_seq INTEGER REFERENCES events,
  request_id TEXT, rule TEXT, payload TEXT NOT NULL
);
CREATE INDEX entity_events ON events(entity_id,seq);
CREATE TABLE scheduled_rules (
  id TEXT PRIMARY KEY, rule TEXT NOT NULL, due_ms INTEGER NOT NULL,
  entity_id TEXT NOT NULL REFERENCES entities, cause_seq INTEGER NOT NULL REFERENCES events
);
CREATE INDEX scheduled_rules_due ON scheduled_rules(due_ms,id);
CREATE TABLE receipts (request_id TEXT PRIMARY KEY, digest TEXT NOT NULL, result TEXT NOT NULL);
`;

// Role references are local to this world. A role's action IDs are separate
// from every other role and the existing administrator command ledger.
const embodimentSchema = `
CREATE TABLE avatars (
  agent_id TEXT PRIMARY KEY, entity_id TEXT NOT NULL UNIQUE REFERENCES entities,
  room_id TEXT NOT NULL UNIQUE REFERENCES places
);
CREATE TABLE activities (
  id TEXT PRIMARY KEY, avatar_id TEXT NOT NULL REFERENCES avatars(entity_id),
  target_id TEXT NOT NULL REFERENCES entities, place_id TEXT NOT NULL REFERENCES places,
  started_at_ms INTEGER NOT NULL, due_at_ms INTEGER NOT NULL,
  started_event_seq INTEGER NOT NULL REFERENCES events,
  terminal_event_seq INTEGER REFERENCES events,
  status TEXT NOT NULL CHECK(status IN ('running','completed','canceled','interrupted'))
);
CREATE UNIQUE INDEX activity_avatar_busy ON activities(avatar_id) WHERE status='running';
CREATE UNIQUE INDEX activity_target_busy ON activities(target_id) WHERE status='running';
CREATE TABLE avatar_receipts (
  avatar_id TEXT NOT NULL REFERENCES avatars(entity_id), request_id TEXT NOT NULL,
  digest TEXT NOT NULL, result TEXT NOT NULL,
  PRIMARY KEY(avatar_id,request_id)
);
`;

/** @param {DatabaseSync} db */
function identity(db) {
  // A competing initializer can commit all three markers between statements.
  return /** @type {{application:number,version:number,populated:number}} */ (
    db
      .prepare(
        `SELECT application_id AS application, user_version AS version,
      EXISTS(SELECT 1 FROM sqlite_schema) AS populated FROM pragma_application_id, pragma_user_version`,
      )
      .get()
  );
}

/** @param {ReturnType<typeof identity>} info @param {boolean} create */
function check(info, create) {
  if (
    info.application === applicationId &&
    info.version >= 1 &&
    info.version <= schemaVersion
  )
    return;
  if (create && info.application === 0 && info.version === 0 && !info.populated)
    return;
  throw Error("GAIA_DATABASE_INCOMPATIBLE");
}

/**
 * Historical evidence can consult an existing authority without initializing,
 * migrating or starting its world.
 * Only the owner of a reserved initialization may inspect an empty database.
 * @template T @param {string} file @param {(db:DatabaseSync,info:ReturnType<typeof identity>)=>T} read
 * @param {{allowEmpty?:boolean}} [options]
 */
export function readWorldDatabase(file, read, { allowEmpty = false } = {}) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const info = identity(db);
    check(info, allowEmpty);
    return read(db, info);
  } finally {
    db.close();
  }
}

export class WorldIdentityMismatch extends Error {
  constructor() {
    super("GAIA_DATABASE_INCOMPATIBLE");
  }
}

/** @param {DatabaseSync} db @param {string|undefined} expectedWorldId */
function checkWorldId(db, expectedWorldId) {
  if (
    expectedWorldId !== undefined &&
    db.prepare("SELECT id FROM world").get()?.id !== expectedWorldId
  )
    throw new WorldIdentityMismatch();
}

/** One explicitly selected file owns one world. Only initialization can adopt an empty file.
 * @param {string} file @param {{create?:boolean,readOnly?:boolean,expectedWorldId?:string}} [options]
 */
export function openWorldDatabase(
  file,
  { create = false, readOnly = false, expectedWorldId } = {},
) {
  if (readOnly) {
    if (!fs.existsSync(file)) throw Error("GAIA_NOT_INITIALIZED");
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      check(identity(db), false);
      checkWorldId(db, expectedWorldId);
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }
  if (file !== ":memory:") {
    if (create) {
      try {
        fs.closeSync(fs.openSync(file, "wx", 0o600));
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EEXIST")
          throw error;
      }
    } else if (!fs.existsSync(file)) throw Error("GAIA_NOT_INITIALIZED");
  }
  // SQLite must never recreate a missing authority during an ordinary open.
  const source =
    file === ":memory:" ? file : pathToFileURL(file).href + "?mode=rw";
  const db = new DatabaseSync(source);
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
    check(identity(db), create);
    checkWorldId(db, expectedWorldId);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
    if (identity(db).version !== schemaVersion) {
      // Rebuilding referenced item tables needs foreign_keys disabled before BEGIN.
      db.exec("PRAGMA foreign_keys=OFF");
      try {
        withImmediateTransaction(db, () => {
          const info = identity(db);
          check(info, create);
          if (info.version === schemaVersion) return;
          if (info.version === 0) db.exec(schema);
          if (info.version < 2) db.exec(embodimentSchema);
          // Prior snapshots have no reliable occurrence location. Keep their
          // administrator history but leave them out of resident projections.
          if (info.version < 3)
            db.exec(`ALTER TABLE events ADD COLUMN place_id TEXT REFERENCES places;
          CREATE INDEX place_entity_events ON events(place_id,entity_id,seq);
          ALTER TABLE avatars ADD COLUMN generation TEXT;
          ALTER TABLE avatars ADD COLUMN visit_id TEXT;
          CREATE TABLE habitat_requests(
            avatar_id TEXT NOT NULL REFERENCES avatars(entity_id),
            request_id TEXT NOT NULL, digest TEXT NOT NULL, operation TEXT NOT NULL,
            target TEXT NOT NULL, place_id TEXT NOT NULL REFERENCES places,
            generation TEXT NOT NULL, source_key TEXT NOT NULL,
            PRIMARY KEY(avatar_id,request_id)
          )`);
          if (info.version < 4) db.exec(societySchema);
          if (info.version < 5) db.exec(packSchema + creationExtensionSchema);
          if (info.version < 6) migrateEcology(db);
          if (info.version < 7) {
            db.exec(gardenEconomySchema);
            upgradePropertyOwnership(db);
          }
          if (info.version < 9) db.exec(residentSchema + worldDoorSchema);
          if (info.version < 10)
            db.exec(`ALTER TABLE resident_signals ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
              ALTER TABLE resident_signals ADD COLUMN priority_attempted INTEGER NOT NULL DEFAULT 0;
              CREATE INDEX resident_unarchived_signals ON resident_signals(listener_id,state,event_seq) WHERE archived=0;`);
          if (info.version < 11) db.exec(privateRoomSchema);
          db.exec(
            `PRAGMA application_id=${applicationId}; PRAGMA user_version=${schemaVersion}`,
          );
        });
      } finally {
        db.exec("PRAGMA foreign_keys=ON");
      }
    }
    // Earlier writable v11 checkpoints already have the knock table.
    const hasPresentation = () =>
      db
        .prepare(
          "SELECT 1 FROM pragma_table_info('private_room_knocks') WHERE name='presented'",
        )
        .get();
    if (!hasPresentation())
      withImmediateTransaction(db, () => {
        if (!hasPresentation())
          db.exec(
            `ALTER TABLE private_room_knocks ADD COLUMN ${knockPresentationColumn}`,
          );
      });
    db.exec(
      gardenHistorySchema +
        astralTopologySchema +
        astralNpcSchema +
        astralNavigationSchema +
        astralTownSchema +
        astralSeasonalSchema +
        hallGameSchema +
        websiteSchema +
        astralPostSchema +
        astralVisitorSchema +
        `
      CREATE INDEX IF NOT EXISTS events_place_speech ON events(place_id,seq) WHERE type='resident.spoke';`,
    );
    withImmediateTransaction(db, () => {
      db.exec(walletSchema);
      issueWelcomeCoins(db);
      migrateAstralGatheringPhotos(db);
      if (
        !db
          .prepare(
            "SELECT 1 FROM pragma_table_info('web_versions') WHERE name='settings'",
          )
          .get()
      )
        db.exec(
          "ALTER TABLE web_versions ADD COLUMN settings TEXT NOT NULL DEFAULT '{}'",
        );
      if (
        !db
          .prepare(
            "SELECT 1 FROM pragma_table_info('astral_npcs') WHERE name='footing'",
          )
          .get()
      )
        db.exec("ALTER TABLE astral_npcs ADD COLUMN footing TEXT");
    });
    seedAstralTownClock(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
