// @ts-check
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { openNoFollow } from "../core/no-follow.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {{name:string,bytes:number,sha256:string}} Entry */
const conflict = () => Error("GAIA_HABITAT_MIGRATION_CONFLICT");
const ownerId = /^[a-z][a-z0-9_-]{0,63}$/;
const hashId = /^[a-f0-9]{64}$/;
const ext = /^(wav|ogg|flac|mp3|amr|silk|m4a)$/;
const deletion = createHash("sha256")
  .update(JSON.stringify({ version: 1, deletedByAgent: true }, null, 2) + "\n")
  .digest("hex");

/** @param {string} root @param {Entry} entry */
function metadata(root, entry) {
  if (entry.bytes > 4 * 1024 * 1024) throw conflict();
  const handle = openNoFollow(path.join(root, entry.name));
  try {
    const bytes = fs.readFileSync(handle);
    if (createHash("sha256").update(bytes).digest("hex") !== entry.sha256)
      throw conflict();
    return JSON.parse(bytes.toString("utf8"));
  } finally {
    fs.closeSync(handle);
  }
}

/** @param {Db} db @param {string} root @param {Entry[]} entries */
export function assertDurableWorldResources(db, root, entries) {
  const exists = db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
  );
  const resources = new Map(entries.map((item) => [item.name, item]));
  const checked = new Set();
  /** @param {unknown} owner @param {unknown} value @param {"image"|"voice"|"file"} kind */
  const requireResource = (owner, value, kind) => {
    if (
      typeof owner !== "string" ||
      !ownerId.test(owner) ||
      typeof value !== "string" ||
      !hashId.test(value)
    )
      throw conflict();
    const key = `${kind}:${owner}/${value}`;
    if (checked.has(key)) return;
    const dirs =
      kind === "image"
        ? ["world-media", "media"]
        : [kind === "voice" ? "voices" : "files"];
    const found = dirs.some((dir) => {
      const base = `resources/${dir}/${owner}/${value}`;
      const entry = resources.get(base + ".json");
      const marker = resources.get(base + ".blocked");
      if (kind === "file" && marker && marker.sha256 === deletion)
        return !entry && !resources.has(base + ".bin");
      if (!entry || marker) return false;
      const record = metadata(root, entry);
      if ((kind === "file" ? record?.fileId : record?.id) !== value)
        return false;
      if (kind === "voice" && !ext.test(record.ext)) return false;
      const body = resources.get(
        base + "." + (kind === "voice" ? record.ext : "bin"),
      );
      return body?.sha256 === value && body.bytes === record.bytes;
    });
    if (!found) throw conflict();
    checked.add(key);
  };

  try {
    // An uncertain delivery can retain a locally versioned payload for review.
    // A terminal receipt and an ephemeral desktop descriptor remain history.
    if (exists.get("deliveries") && exists.get("events")) {
      for (const row of db
        .prepare(
          `
        SELECT d.agent_id,e.payload
        FROM deliveries d JOIN events e ON e.agent_id=d.agent_id
          AND e.dedupe='send:' || d.request_id || ':pending'
          AND e.conversation=d.conversation
        WHERE d.status IN ('pending','unknown') AND e.kind='message.send-attempt' AND e.direction='out'
      `,
        )
        .iterate()) {
        const p = JSON.parse(String(row.payload));
        if (p.mediaId != null)
          requireResource(row.agent_id, p.mediaId, "image");
        if (p.audioId != null)
          requireResource(row.agent_id, p.audioId, "voice");
        if (p.fileId != null) requireResource(row.agent_id, p.fileId, "file");
      }
    }
    if (exists.get("image_generations")) {
      for (const row of db
        .prepare(
          `
        SELECT agent_id,json_extract(value,'$.mediaId') AS media_id
        FROM image_generations WHERE json_extract(value,'$.status')='ready'
      `,
        )
        .iterate()) {
        requireResource(row.agent_id, row.media_id, "image");
      }
    }
  } catch {
    throw conflict();
  }
}
