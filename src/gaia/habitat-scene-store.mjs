// @ts-check
import { initializeBoardStorage } from "./board-evidence.mjs";
import { initializeStoryTables } from "../home/story-circle.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */

/** @param {Db} db */
export function initializeWorldResidents(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS habitat_residents(
    agent_id TEXT PRIMARY KEY, generation TEXT NOT NULL, active INTEGER NOT NULL)`);
}

/** @param {Db} db */
export function initializeWorldLayouts(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS habitat_world_proposals(
      id TEXT PRIMARY KEY, generation TEXT NOT NULL, source TEXT NOT NULL,
      request_id TEXT NOT NULL, digest TEXT NOT NULL, nonce TEXT NOT NULL,
      created_at INTEGER NOT NULL, useful_until INTEGER, desktop_unified INTEGER NOT NULL,
      kind TEXT NOT NULL, proposal TEXT, status TEXT NOT NULL,
      revision INTEGER NOT NULL, review_at INTEGER, decided_at INTEGER,
      reason TEXT, reason_sources TEXT, receipt TEXT, receipt_shown INTEGER NOT NULL DEFAULT 0,
      UNIQUE(generation,source,request_id)
    );
    CREATE INDEX IF NOT EXISTS habitat_world_proposal_review
      ON habitat_world_proposals(generation,status,review_at);
    CREATE INDEX IF NOT EXISTS habitat_world_proposal_feedback
      ON habitat_world_proposals(generation,source,receipt_shown,decided_at);
    CREATE TABLE IF NOT EXISTS habitat_scene_layouts(
      scene_key TEXT NOT NULL,
      revision INTEGER NOT NULL,
      layout TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(scene_key,revision)
    );
    CREATE TABLE IF NOT EXISTS habitat_scene_operations(
      scene_key TEXT NOT NULL,
      request_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      result TEXT NOT NULL,
      PRIMARY KEY(scene_key,request_id)
    );
    CREATE INDEX IF NOT EXISTS habitat_scene_operation_request
      ON habitat_scene_operations(request_id,scene_key);
    CREATE TABLE IF NOT EXISTS habitat_astral_diy_scope(
      request_id TEXT PRIMARY KEY,
      scene_key TEXT NOT NULL,
      digest TEXT NOT NULL
    );

      CREATE TABLE IF NOT EXISTS habitat_room_item_sources(generation TEXT NOT NULL,slot TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(generation,slot));
      CREATE TABLE IF NOT EXISTS habitat_room_intents (
      generation TEXT NOT NULL, id TEXT PRIMARY KEY, request_id TEXT NOT NULL,
      digest TEXT NOT NULL, source_session TEXT NOT NULL, state TEXT NOT NULL,
      proposal TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      last_viewed_at INTEGER, resolved_at INTEGER, last_attempt_at INTEGER, last_attempt_error TEXT, operation_request_id TEXT, receipt TEXT,
      UNIQUE(generation,request_id));
      CREATE TABLE IF NOT EXISTS habitat_rooms(generation TEXT PRIMARY KEY,content_revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS habitat_room_items(generation TEXT NOT NULL,slot TEXT NOT NULL,item_id TEXT NOT NULL,revision INTEGER NOT NULL,state TEXT NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(generation,slot));
      CREATE TABLE IF NOT EXISTS habitat_room_write_usage(generation TEXT NOT NULL,day TEXT NOT NULL,writes INTEGER NOT NULL,PRIMARY KEY(generation,day));
    CREATE TABLE IF NOT EXISTS habitat_room_item_proofs(
    generation TEXT NOT NULL, slot TEXT NOT NULL, item_id TEXT NOT NULL,
    item_revision INTEGER NOT NULL, proof_version INTEGER NOT NULL,
    content_hash TEXT NOT NULL, source_ids TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY(generation,item_id,item_revision), UNIQUE(generation,slot));
  `);
  if (
    !db
      .prepare("PRAGMA table_info(habitat_world_proposals)")
      .all()
      .some((column) => column.name === "reason_sources")
  )
    db.exec(
      "ALTER TABLE habitat_world_proposals ADD COLUMN reason_sources TEXT",
    );
  initializeStoryTables(db);
  initializeBoardStorage(db);
}

/** @param {Db} db */
export function worldLayoutCommitOptions(db) {
  return {
    /** @param {string} sceneKey @param {{requestId:string}} command @param {{layoutRevision:number}} receipt */
    afterWrite(sceneKey, command, receipt) {
      const placeId = sceneKey === "shared:hall" ? "hall" : "living";
      const payload = {
        sceneKey,
        requestId: command.requestId,
        layoutRevision: receipt.layoutRevision,
      };
      const appended = db
        .prepare(
          `INSERT INTO events(at_ms,type,payload,place_id)
         SELECT logical_ms,'habitat.layout-changed',?,places.id
         FROM world, places WHERE places.id=?`,
        )
        .run(JSON.stringify(payload), placeId);
      if (appended.changes !== 1)
        throw Error("GAIA_HABITAT_LAYOUT_UNAVAILABLE");
    },
  };
}
