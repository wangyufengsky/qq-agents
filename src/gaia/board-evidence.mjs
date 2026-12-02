// @ts-check

/** @typedef {import("node:sqlite").DatabaseSync} Db */

/** @param {Db} db */
export function initializeBoardStorage(db) {
  db.exec(`
      CREATE TABLE IF NOT EXISTS habitat_board_entries(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,post_id TEXT,reply_to TEXT,author_kind TEXT NOT NULL,author_id TEXT NOT NULL,request_id TEXT,title TEXT NOT NULL,body TEXT NOT NULL,day TEXT NOT NULL,created_at TEXT NOT NULL,removed_at TEXT,UNIQUE(author_kind,author_id,request_id));
      CREATE TABLE IF NOT EXISTS habitat_board_restatements(entry_id TEXT PRIMARY KEY,source_id TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS habitat_board_threads ON habitat_board_entries(post_id,seq);
      CREATE INDEX IF NOT EXISTS habitat_board_quota ON habitat_board_entries(author_kind,author_id,day);
      CREATE TABLE IF NOT EXISTS habitat_board_reads(agent_id TEXT PRIMARY KEY,seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS habitat_board_mentions(entry_seq INTEGER NOT NULL,target_kind TEXT NOT NULL,target_id TEXT NOT NULL,PRIMARY KEY(entry_seq,target_kind,target_id));
      CREATE INDEX IF NOT EXISTS habitat_board_mention_targets ON habitat_board_mentions(target_kind,target_id,entry_seq);
      CREATE TABLE IF NOT EXISTS habitat_board_pins(post_id TEXT PRIMARY KEY,pinned_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS habitat_board_mention_seen(agent_id TEXT NOT NULL,entry_seq INTEGER NOT NULL,PRIMARY KEY(agent_id,entry_seq));
      CREATE TABLE IF NOT EXISTS habitat_board_reactions(entry_seq INTEGER NOT NULL,actor_kind TEXT NOT NULL,actor_id TEXT NOT NULL,emoji TEXT NOT NULL,day TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(entry_seq,actor_kind,actor_id,emoji));
      CREATE INDEX IF NOT EXISTS habitat_board_reaction_quota ON habitat_board_reactions(actor_kind,actor_id,day);
      CREATE TABLE IF NOT EXISTS habitat_board_removals(entry_seq INTEGER PRIMARY KEY,by_kind TEXT NOT NULL,by_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS habitat_board_post_tags(entry_seq INTEGER PRIMARY KEY,tag TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS habitat_board_encounters (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      UNIQUE(agent_id,entry_id)
    );
    CREATE INDEX IF NOT EXISTS habitat_board_encounters_cursor ON habitat_board_encounters(agent_id,seq);
    CREATE VIEW IF NOT EXISTS habitat_board_sources AS
      SELECT x.seq,x.agent_id,e.id,e.author_kind,e.author_id,e.post_id,
        coalesce(p.title,e.title) AS title,e.body,e.created_at
      FROM habitat_board_encounters x JOIN habitat_board_entries e ON e.id=x.entry_id
      LEFT JOIN habitat_board_entries p ON p.id=e.post_id
      WHERE e.removed_at IS NULL AND (e.post_id IS NULL OR (p.id IS NOT NULL AND p.removed_at IS NULL));
    CREATE TRIGGER IF NOT EXISTS habitat_board_author_encounter AFTER INSERT ON habitat_board_entries
    WHEN NEW.author_kind='agent' BEGIN
      INSERT OR IGNORE INTO habitat_board_encounters(agent_id,entry_id) VALUES
        (NEW.author_id,NEW.id),(NEW.author_id,NEW.post_id),(NEW.author_id,NEW.reply_to);
    END;
    CREATE TABLE IF NOT EXISTS habitat_board_withdrawals(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id TEXT NOT NULL UNIQUE,
      entry_seq INTEGER NOT NULL,
      hidden_at TEXT NOT NULL
    );
  `);
}

/** @param {Db} db @param {string} entryId @param {string} readerAgentId */
export function boardEvidence(db, entryId, readerAgentId) {
  return db
    .prepare("SELECT * FROM habitat_board_sources WHERE id=? AND agent_id=?")
    .get(entryId, readerAgentId);
}
