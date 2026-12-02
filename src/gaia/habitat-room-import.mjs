// @ts-check
import { isDeepStrictEqual } from "node:util";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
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
  return withImmediateTransaction(candidate, () => {
    initializeWorldLayouts(candidate);
    return Object.fromEntries(
      mapping.map(([source, target, columns, key]) => {
        const filter = columns.startsWith("scene_key,")
          ? " WHERE scene_key LIKE 'room:%'"
          : "";
        const exists = memory
          ?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
          .get(source);
        const rows = exists
          ? (memory
              ?.prepare(
                `SELECT ${columns} FROM ${source}${filter} ORDER BY ${key}`,
              )
              .all() ?? [])
          : [];
        const fields = columns.split(",");
        const insert = candidate.prepare(
          `INSERT OR IGNORE INTO ${target}(${columns}) VALUES(${fields.map(() => "?").join(",")})`,
        );
        for (const row of rows)
          insert.run(...fields.map((field) => row[field]));
        const stored = candidate
          .prepare(`SELECT ${columns} FROM ${target}${filter} ORDER BY ${key}`)
          .all();
        if (!isDeepStrictEqual(rows, stored))
          throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
        return [target, rows.length];
      }),
    );
  });
}
