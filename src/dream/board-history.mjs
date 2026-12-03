// @ts-check
import { statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @type {WeakMap<Db, {file:string,worldId:string,identity:string,connected:boolean}>} */
const attached = new WeakMap();

/** @param {string} file */
function fileIdentity(file) {
  const info = statSync(file, { bigint: true, throwIfNoEntry: false });
  return info?.isFile() ? `${info.dev}:${info.ino}` : undefined;
}

/** Detached memory archives contain personal evidence IDs but no board bodies.
 * @param {Db} db */
export function initializeWorldEvidence(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS psyche_board_withdrawals(world_id TEXT PRIMARY KEY,last_seq INTEGER NOT NULL);
    CREATE TEMP VIEW IF NOT EXISTS world_board_evidence(seq,agent_id,id,author_kind,author_id,post_id,title,body,created_at,entry_id,encounter_kind) AS
    SELECT NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL WHERE 0;
    CREATE TEMP VIEW IF NOT EXISTS world_board_legacy_unknown(agent_id,entry_id,seq) AS SELECT NULL,NULL,NULL WHERE 0;
    CREATE TEMP VIEW IF NOT EXISTS world_board_restatements(entry_id,source_id) AS SELECT NULL,NULL WHERE 0;`);
}

/** @param {Db} db */
export function detachWorldEvidence(db) {
  const current = attached.get(db);
  if (!current) return;
  if (db.isOpen) disconnect(db, current);
  attached.delete(db);
}

/** @param {Db} db @param {{connected:boolean}} current */
function disconnect(db, current) {
  if (!current.connected) return;
  db.exec(`DROP VIEW IF EXISTS temp.world_board_evidence;
    DROP VIEW IF EXISTS temp.world_board_restatements;
    DROP VIEW IF EXISTS temp.world_board_legacy_unknown;
    DETACH DATABASE gaia_evidence;`);
  current.connected = false;
  initializeWorldEvidence(db);
}

/** @param {Db} db @param {string} file @param {string} worldId */
export function attachWorldEvidence(db, file, worldId) {
  const current = attached.get(db);
  if (current) {
    if (current.file !== file || current.worldId !== worldId)
      throw Error("GAIA_HOST_UNAVAILABLE");
    worldEvidenceConnection(db);
    return;
  }
  const identity = fileIdentity(file);
  if (!identity) throw Error("GAIA_HOST_UNAVAILABLE");
  const candidate = { file, worldId, identity, connected: false };
  connect(db, candidate);
  attached.set(db, candidate);
}

/** @param {Db} db @param {{file:string,worldId:string,identity:string,connected:boolean}} candidate */
function connect(db, candidate) {
  db.prepare("ATTACH DATABASE ? AS gaia_evidence").run(
    pathToFileURL(candidate.file).href + "?mode=ro",
  );
  candidate.connected = true;
  try {
    if (
      db.prepare("SELECT id FROM gaia_evidence.world").get()?.id !==
        candidate.worldId ||
      fileIdentity(candidate.file) !== candidate.identity
    )
      throw Error("GAIA_HOST_UNAVAILABLE");
    const currentBoard = Boolean(
      db
        .prepare(
          "SELECT 1 FROM gaia_evidence.sqlite_schema WHERE type='view' AND name='habitat_board_legacy_unknown'",
        )
        .get(),
    );
    const boardSources = currentBoard
      ? "SELECT * FROM gaia_evidence.habitat_board_sources"
      : `SELECT seq,agent_id,id,author_kind,author_id,post_id,title,body,created_at,
           id AS entry_id,'authored' AS encounter_kind FROM gaia_evidence.habitat_board_sources
         WHERE author_kind='agent' AND author_id=agent_id`;
    const legacyUnknown = currentBoard
      ? "SELECT * FROM gaia_evidence.habitat_board_legacy_unknown"
      : `SELECT agent_id,id AS entry_id,seq FROM gaia_evidence.habitat_board_sources
         WHERE NOT (author_kind='agent' AND author_id=agent_id)`;
    // Read-only archive workers may attach a pre-upgrade world. Use the same
    // proof policy without requiring a schema write on the archived copy.
    db.prepare(boardSources + " LIMIT 0");
    db.exec(`DROP VIEW IF EXISTS temp.world_board_evidence;
      DROP VIEW IF EXISTS temp.world_board_restatements;
      DROP VIEW IF EXISTS temp.world_board_legacy_unknown;
      CREATE TEMP VIEW world_board_evidence AS ${boardSources};
      CREATE TEMP VIEW world_board_legacy_unknown AS ${legacyUnknown};
      CREATE TEMP VIEW world_board_restatements AS SELECT * FROM gaia_evidence.habitat_board_restatements;`);
  } catch (error) {
    disconnect(db, candidate);
    throw error;
  }
}

/** @param {Db} db */
export function worldEvidenceConnection(db) {
  const current = attached.get(db);
  if (!current) return;
  if (fileIdentity(current.file) !== current.identity) {
    if (!db.isTransaction) disconnect(db, current);
    throw Error("GAIA_HOST_UNAVAILABLE");
  }
  if (!current.connected) connect(db, current);
  return {
    file: current.file,
    worldId: current.worldId,
    identity: current.identity,
  };
}

/** Synchronize every affected personal derivative before it can leave Psyche.
 * The world tombstone remains authoritative during interruption or restart.
 * @param {Db} db */
export function reconcileBoardWithdrawals(db) {
  const current = worldEvidenceConnection(db);
  if (!current) {
    const paired = db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE name='gaia_host_identity' AND type='table'",
      )
      .get();
    if (
      paired &&
      db.prepare("SELECT 1 FROM gaia_host_identity WHERE singleton=1").get()
    )
      throw Error("GAIA_HOST_UNAVAILABLE");
    return 0;
  }
  const max = () =>
    Number(
      db
        .prepare(
          "SELECT coalesce(max(seq),0) AS n FROM gaia_evidence.habitat_board_withdrawals",
        )
        .get()?.n,
    );
  const cursor = () =>
    Number(
      db
        .prepare(
          "SELECT last_seq FROM psyche_board_withdrawals WHERE world_id=?",
        )
        .get(current.worldId)?.last_seq ?? 0,
    );
  const pending = max();
  if (pending === cursor()) return pending;
  const apply = () => {
    const after = cursor(),
      through = max();
    if (after > through) throw Error("GAIA_HOST_UNAVAILABLE");
    db.prepare(
      `INSERT INTO dream_privacy_purge(agent_id,source_id,source_type,source_revision)
      SELECT DISTINCT e.agent_id,e.source_id,'board',NULL FROM cognition_evidence e
      JOIN gaia_evidence.habitat_board_withdrawals w ON e.source_id IN (w.entry_id,'board-preview:' || w.entry_id,'board-confirmed:' || w.entry_id)
      WHERE e.source_type='board' AND w.seq>? AND w.seq<=?`,
    ).run(after, through);
    db.prepare(
      "INSERT INTO psyche_board_withdrawals VALUES(?,?) ON CONFLICT(world_id) DO UPDATE SET last_seq=excluded.last_seq",
    ).run(current.worldId, through);
    return through;
  };
  return db.isTransaction ? apply() : withImmediateTransaction(db, apply);
}
