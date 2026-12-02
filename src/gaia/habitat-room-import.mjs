// @ts-check
import { isDeepStrictEqual } from "node:util";
import { withImportTransaction } from "../core/sqlite-transaction.mjs";
import { assertKnownSourceTables } from "./habitat-source-check.mjs";
import { initializeBoardStorage } from "./board-evidence.mjs";
import { initializeWorldLayouts } from "./habitat-scene-store.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */

const rooms = [
  [
    "home_layouts",
    "habitat_scene_layouts",
    "scene_key,revision,layout,created_at",
    "scene_key,revision",
  ],
  [
    "home_operations",
    "habitat_scene_operations",
    "scene_key,request_id,digest,result",
    "scene_key,request_id",
  ],
  ["home_rooms", "habitat_rooms", "generation,content_revision", "generation"],
  [
    "home_items",
    "habitat_room_items",
    "generation,slot,item_id,revision,state,title,body,updated_at",
    "generation,slot",
  ],
  [
    "home_item_sources",
    "habitat_room_item_sources",
    "generation,slot,value",
    "generation,slot",
  ],
  [
    "home_write_usage",
    "habitat_room_write_usage",
    "generation,day,writes",
    "generation,day",
  ],
  [
    "home_social_item_proofs",
    "habitat_room_item_proofs",
    "generation,slot,item_id,item_revision,proof_version,content_hash,source_ids,created_at",
    "generation,slot",
  ],
  [
    "home_intents",
    "habitat_room_intents",
    "generation,id,request_id,digest,source_session,state,proposal,created_at,expires_at,last_viewed_at,resolved_at,last_attempt_at,last_attempt_error,operation_request_id,receipt",
    "generation,id",
  ],
];

const stories = [
  [
    "story_books",
    "habitat_story_books",
    "id,shelf,updated_at,search_text,document",
    "id",
  ],
  [
    "story_requests",
    "habitat_story_requests",
    "actor,request_id,digest,receipt",
    "actor,request_id",
  ],
];

const board = [
  [
    "board_entries",
    "habitat_board_entries",
    "seq,id,post_id,reply_to,author_kind,author_id,request_id,title,body,day,created_at,removed_at",
    "seq",
  ],
  [
    "board_restatements",
    "habitat_board_restatements",
    "entry_id,source_id",
    "entry_id",
  ],
  ["board_reads", "habitat_board_reads", "agent_id,seq", "agent_id"],
  [
    "board_mentions",
    "habitat_board_mentions",
    "entry_seq,target_kind,target_id",
    "entry_seq,target_kind,target_id",
  ],
  ["board_pins", "habitat_board_pins", "post_id,pinned_at", "post_id"],
  [
    "board_mention_seen",
    "habitat_board_mention_seen",
    "agent_id,entry_seq",
    "agent_id,entry_seq",
  ],
  [
    "board_reactions",
    "habitat_board_reactions",
    "entry_seq,actor_kind,actor_id,emoji,day,created_at",
    "entry_seq,actor_kind,actor_id,emoji",
  ],
  [
    "board_removals",
    "habitat_board_removals",
    "entry_seq,by_kind,by_id",
    "entry_seq",
  ],
  ["board_post_tags", "habitat_board_post_tags", "entry_seq,tag", "entry_seq"],
  [
    "board_encounters",
    "habitat_board_encounters",
    "seq,agent_id,entry_id",
    "seq",
  ],
];

/** @param {Db|null} memory @param {Db} candidate */
export function importWorldBoard(memory, candidate) {
  return withImportTransaction(candidate, () => {
    initializeWorldLayouts(candidate);
    // Imported posts cannot create new encounters. Preserve the recorded
    // source IDs and positions, including gaps in encounter coverage.
    candidate.exec("DROP TRIGGER habitat_board_author_encounter");
    const imported = copyContentRows(candidate, boardRows(memory));
    initializeBoardStorage(candidate);
    if (
      memory
        ?.prepare("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'")
        .get()
    )
      for (const source of ["board_entries", "board_encounters"]) {
        const row = memory
          .prepare("SELECT seq FROM sqlite_sequence WHERE name=?")
          .get(source);
        if (!row) continue;
        const name = "habitat_" + source;
        const update = candidate
          .prepare("UPDATE sqlite_sequence SET seq=max(seq,?) WHERE name=?")
          .run(row.seq, name);
        if (!update.changes)
          candidate
            .prepare("INSERT INTO sqlite_sequence(name,seq) VALUES(?,?)")
            .run(name, row.seq);
      }
    return imported;
  });
}

/** @param {Db|null} memory @param {Db} candidate */
export function importPrivateWorldRooms(memory, candidate) {
  return importContent(memory, candidate, rooms);
}

/** @param {Db|null} memory @param {Db} candidate */
export function importWorldStories(memory, candidate) {
  return importContent(memory, candidate, stories);
}

/** @param {Db|null} memory @param {Db} candidate @param {string[][]} mapping */
function importContent(memory, candidate, mapping) {
  return withImportTransaction(candidate, () => {
    initializeWorldLayouts(candidate);
    return copyContentRows(candidate, contentRows(memory, mapping));
  });
}

/** @param {Db} candidate @param {ReturnType<typeof contentRows>} records */
function copyContentRows(candidate, records) {
  for (const { target, columns, rows } of records) {
    const fields = columns.split(",");
    const insert = candidate.prepare(
      `INSERT OR IGNORE INTO ${target}(${columns}) VALUES(${fields.map(() => "?").join(",")})`,
    );
    for (const row of rows) insert.run(...fields.map((field) => row[field]));
  }
  return reconcileContentRows(candidate, records);
}

/** @param {Db|null} memory @param {string[][]} mapping */
function contentRows(memory, mapping) {
  const scope =
    mapping === board
      ? /^board_/
      : mapping === stories
        ? /^story_/
        : /^home_(?:room|item|write_usage|intents|layout|operation)/;
  assertKnownSourceTables(
    memory,
    scope,
    mapping.map(([source]) => source),
  );
  return mapping.map(([source, target, columns, key]) => {
    const filter = columns.startsWith("scene_key,")
      ? " WHERE scene_key LIKE 'room:%'"
      : "";
    const exists = memory
      ?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
      .get(source);
    const rows = exists
      ? (memory
          ?.prepare(`SELECT ${columns} FROM ${source}${filter} ORDER BY ${key}`)
          .all() ?? [])
      : [];
    return { target, columns, filter, key, rows };
  });
}

/** @param {Db} candidate @param {ReturnType<typeof contentRows>} records */
function reconcileContentRows(candidate, records) {
  return Object.fromEntries(
    records.map(({ target, columns, filter, key, rows }) => {
      const stored = candidate
        .prepare(`SELECT ${columns} FROM ${target}${filter} ORDER BY ${key}`)
        .all();
      if (!isDeepStrictEqual(rows, stored))
        throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
      return [target, rows.length];
    }),
  );
}

/** @param {Db|null} memory @param {Db} candidate */
export function reconcilePrivateWorldRooms(memory, candidate) {
  return reconcileContentRows(candidate, contentRows(memory, rooms));
}

/** @param {Db|null} memory @param {Db} candidate */
export function reconcileWorldStories(memory, candidate) {
  return reconcileContentRows(candidate, contentRows(memory, stories));
}

/** @param {Db|null} memory @param {Db} candidate */
export function reconcileWorldBoard(memory, candidate) {
  return reconcileContentRows(candidate, boardRows(memory));
}

/** @param {Db|null} memory */
function boardRows(memory) {
  const records = contentRows(memory, board);
  if (
    !memory ||
    !hasTable(memory, "board_entries") ||
    hasTable(memory, "board_encounters")
  )
    return records;

  // Match the upgrade that first introduced encounters. Its read watermarks
  // and seen mentions establish the historical relationship, without a receipt
  // for the exact excerpt delivered to the model.
  const mentions = hasTable(memory, "board_mention_seen")
    ? "UNION SELECT m.agent_id,e.id FROM board_mention_seen m JOIN board_entries e ON e.seq=m.entry_seq"
    : "";
  const reads = hasTable(memory, "board_reads")
    ? "UNION SELECT m.agent_id,e.id FROM board_reads m JOIN board_entries e ON e.seq<=m.seq"
    : "";
  const encounters = memory
    .prepare(
      `
    SELECT row_number() OVER (ORDER BY agent_id,entry_id) AS seq,agent_id,entry_id
    FROM (
      SELECT author_id AS agent_id,id AS entry_id FROM board_entries WHERE author_kind='agent'
      UNION SELECT author_id,post_id FROM board_entries WHERE author_kind='agent' AND post_id IS NOT NULL
      UNION SELECT author_id,reply_to FROM board_entries WHERE author_kind='agent' AND reply_to IS NOT NULL
      ${mentions}
      ${reads}
    ) ORDER BY seq
  `,
    )
    .all();
  for (const record of records)
    if (record.target === "habitat_board_encounters") record.rows = encounters;
  return records;
}

/** @param {Db} memory @param {string} name */
function hasTable(memory, name) {
  return Boolean(
    memory
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
      .get(name),
  );
}
