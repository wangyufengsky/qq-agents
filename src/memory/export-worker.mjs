import { redactExcludedGardenRoots } from "./garden-export-privacy.mjs";
import { legacyGardenExportAllowed } from "./export-legacy-garden.mjs";
import { gardenEvidenceAllowed } from "../gaia/property-gift-evidence.mjs";
import { socialSafeExportRow, storedSocialEvidence } from "./protection.mjs";
import { withoutClosenessCache } from "../core/closeness.mjs";
import fs from "node:fs";
import {
  attachWorldEvidence,
  initializeWorldEvidence,
  reconcileBoardWithdrawals,
  worldEvidenceConnection,
} from "../dream/board-history.mjs";
import { DatabaseSync, backup } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { EXPORT_TABLES, exportDigest, exportHeader } from "./export-format.mjs";
import {
  DREAM_SCHEMA_VERSION,
  exportDreamCheckpoint,
} from "../dream/schema.mjs";

const { source, snapshot, output, agentId, limits } = workerData;
const cancelled = new Int32Array(workerData.cancelled);
const checkCancelled = () => {
  if (Atomics.load(cancelled, 0)) throw Error("EXPORT_CANCELLED");
};
const textChunkChars = 64 * 1024;

function rowParts(row) {
  const entries = Object.entries(row);
  if (
    !entries.some(
      ([, value]) => typeof value === "string" && value.length > textChunkChars,
    )
  ) {
    const text = JSON.stringify(row);
    if (Buffer.byteLength(text) > limits.rowBytes)
      throw Error("EXPORT_ROW_BUDGET");
    return [text];
  }

  // Avoid materializing the escaped form of an oversized row. A raw SQLite
  // string can grow severalfold in JSON, and a wide string can double heap use.
  let bytes = 0;
  const parts = [];
  const add = (text) => {
    checkCancelled();
    bytes += Buffer.byteLength(text);
    if (bytes > limits.rowBytes) throw Error("EXPORT_ROW_BUDGET");
    parts.push(text);
  };
  add("{");
  let separator = "";
  for (const [key, value] of entries) {
    if (value === undefined) continue;
    add(separator + JSON.stringify(key) + ":");
    separator = ",";
    if (typeof value !== "string" || value.length <= textChunkChars) {
      add(JSON.stringify(value));
      continue;
    }
    add('"');
    for (let start = 0; start < value.length;) {
      let end = Math.min(start + textChunkChars, value.length);
      // Keep a surrogate pair together so escaping and the digest match JSON.stringify.
      if (
        end < value.length &&
        (value.charCodeAt(end - 1) & 0xfc00) === 0xd800 &&
        (value.charCodeAt(end) & 0xfc00) === 0xdc00
      )
        end++;
      add(JSON.stringify(value.slice(start, end)).slice(1, -1));
      start = end;
    }
    add('"');
  }
  add("}");
  return parts;
}

let db, fd;
try {
  db = new DatabaseSync(source, { readOnly: true });
  db.exec("PRAGMA busy_timeout=1000; PRAGMA cache_size=-2048");
  const pageSize = db.prepare("PRAGMA page_size").get().page_size;
  const checkSize = (pages) => {
    if (pages * pageSize > limits.snapshotBytes)
      throw Error("EXPORT_SNAPSHOT_BUDGET");
  };
  checkSize(db.prepare("PRAGMA page_count").get().page_count);
  fs.closeSync(fs.openSync(snapshot, "wx", 0o600));
  // Pin one WAL snapshot only during the backup. Otherwise steady writes from
  // the live connection restart each incremental backup and can starve exports.
  // No live transaction remains open while rows are encoded or downloaded.
  db.exec("BEGIN");
  if (
    workerData.offline &&
    !db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='events'",
      )
      .get()
  )
    throw Error("UNSUPPORTED_EXPORT_SOURCE");
  db.prepare("SELECT count(*) FROM sqlite_schema").get();
  const snapshotDeadline = Date.now() + limits.snapshotMs;
  const checkSnapshot = () => {
    checkCancelled();
    if (Date.now() >= snapshotDeadline) throw Error("EXPORT_TIMEOUT");
  };
  checkSnapshot();
  await backup(db, snapshot, {
    rate: 128,
    progress: ({ totalPages }) => {
      checkSnapshot();
      checkSize(totalPages);
    },
  });
  checkSnapshot();
  db.close();
  db = undefined;
  if (workerData.offline) {
    // Older installations can be upgraded for export on the private copy.
    const { MemoryStore } = await import("./store.mjs");
    new MemoryStore(snapshot, { worldFile: workerData.worldFile }).close();
  }
  // Redact on the private copy before streaming any derivative text.
  db = new DatabaseSync(snapshot);
  const table = (name) =>
    Boolean(
      db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
        .get(name),
    );
  let evidence = workerData.evidence;
  const paired =
    table("gaia_host_identity") &&
    db
      .prepare("SELECT world_id FROM gaia_host_identity WHERE singleton=1")
      .get()?.world_id;
  if (!evidence && workerData.worldFile && paired)
    evidence = { file: workerData.worldFile, worldId: paired };
  if (paired && (!evidence || evidence.worldId !== paired))
    throw Error("EXPORT_SOURCE_CHANGED");
  if (evidence) {
    initializeWorldEvidence(db);
    attachWorldEvidence(db, evidence.file, evidence.worldId);
    if (
      evidence.identity &&
      worldEvidenceConnection(db)?.identity !== evidence.identity
    )
      throw Error("EXPORT_SOURCE_CHANGED");
    reconcileBoardWithdrawals(db);
  } else {
    if (
      db
        .prepare(
          "SELECT 1 FROM cognition_evidence WHERE agent_id=? AND source_type='board' LIMIT 1",
        )
        .get(agentId)
    )
      throw Error("EXPORT_SOURCE_CHANGED");
  }
  const gardenAllowed = (database, row) =>
    workerData.offline && !evidence
      ? legacyGardenExportAllowed(database, row)
      : gardenEvidenceAllowed(database, row, Boolean(evidence));
  db.exec("PRAGMA cache_size=-2048; PRAGMA mmap_size=0");
  if (
    db.prepare("PRAGMA user_version").get().user_version !==
    DREAM_SCHEMA_VERSION
  )
    throw Error("UNSUPPORTED_EXPORT_SCHEMA");
  const sources = EXPORT_TABLES.map((name) => [
    name,
    name === "diary_revisions"
      ? "diary_revisions r JOIN diaries d ON d.id=r.id WHERE d.agent_id=?"
      : `${name} r WHERE r.agent_id=?`,
  ]);
  for (const [name, from] of sources) {
    checkCancelled();
    // Check encoded column sizes in SQLite before materializing a large row in JS.
    const columns = db
      .prepare(`PRAGMA table_info(${name})`)
      .all()
      .map((x) => x.name);
    const size = columns
      .map((c) => `coalesce(octet_length(r.${c}),0)`)
      .join("+");
    if (
      db
        .prepare(`SELECT 1 FROM ${from} AND (${size})>? LIMIT 1`)
        .get(agentId, limits.rowBytes)
    )
      throw Error("EXPORT_ROW_BUDGET");
  }
  const socialEvidence = storedSocialEvidence(db, agentId, checkCancelled);
  redactExcludedGardenRoots(db, agentId, gardenAllowed);
  db.exec("PRAGMA query_only=ON");
  fd = fs.openSync(output, "wx", 0o600);
  let bytes = 0;
  const write = (value) => {
    checkCancelled();
    const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value);
    bytes += buffer.length;
    if (bytes > limits.outputBytes) throw Error("EXPORT_OUTPUT_BUDGET");
    let offset = 0;
    while (offset < buffer.length) offset += fs.writeSync(fd, buffer, offset);
  };
  const boardWorldId =
    evidence &&
    db
      .prepare(
        "SELECT 1 FROM cognition_evidence WHERE agent_id=? AND source_type='board' LIMIT 1",
      )
      .get(agentId)
      ? evidence.worldId
      : undefined;
  const header = exportHeader(agentId, new Date().toISOString(), boardWorldId);
  const digest = exportDigest(header),
    counts = {};
  write(JSON.stringify(header).slice(0, -1) + ',"tables":{');
  for (const [i, [name, from]] of sources.entries()) {
    write((i ? "," : "") + JSON.stringify(name) + ":[");
    digest.update(name + "\n");
    let count = 0;
    for (const original of db
      .prepare(
        // Restore assigns new rowids in file order; moods find the latest by rowid.
        `SELECT r.* FROM ${from}${name === "events" ? " ORDER BY r.seq" : ["moods", "diary_revisions", "memory_corrections"].includes(name) ? " ORDER BY r.rowid" : ""}`,
      )
      .iterate(agentId)) {
      if (name === "events" && !gardenAllowed(db, original)) continue;
      const row = socialSafeExportRow(
        name,
        name === "dream_checkpoints"
          ? exportDreamCheckpoint(db, original)
          : original,
        socialEvidence,
      );
      if (name === "person_notes")
        row.value = JSON.stringify(
          withoutClosenessCache(JSON.parse(row.value)),
        );
      const parts = rowParts(row);
      if (count++) write(",");
      for (const part of parts) {
        write(part);
        digest.update(part);
      }
      digest.update("\n");
    }
    counts[name] = count;
    write("]");
  }
  write(
    '},"manifest":' +
      JSON.stringify({
        algorithm: "sha256",
        counts,
        sha256: digest.digest("hex"),
      }) +
      "}",
  );
  fs.fsyncSync(fd);
  parentPort.postMessage({ bytes });
} catch (error) {
  // Never send SQLite messages, private paths, or row data across this boundary.
  parentPort.postMessage({
    error: /^(EXPORT_[A-Z_]+|UNSUPPORTED_EXPORT_(SCHEMA|SOURCE))$/.test(
      error.message,
    )
      ? error.message
      : "EXPORT_FAILED",
  });
} finally {
  if (fd !== undefined) fs.closeSync(fd);
  db?.close();
}
