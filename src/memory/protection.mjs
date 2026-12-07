// @ts-check
import {
  socialRecordSources,
  parseSocialMarker,
} from "../core/social-protection.mjs";
import { evidenceColumns, referencedEvidence } from "./evidence-references.mjs";

// Protection is monotonic: editing text or removing evidence cannot declassify
// information already incorporated into a saved record.
/** @param {...any} records */
export function mergeProtection(...records) {
  const targets = new Set();
  for (const record of records) {
    const values = record?.protectedPeerQzoneTargets;
    if (values === undefined) continue;
    if (
      !Array.isArray(values) ||
      values.some((v) => typeof v !== "string" || !/^[1-9]\d{4,19}$/.test(v))
    )
      throw Error("INVALID_PROTECTION_METADATA");
    for (const id of values) targets.add(id);
  }
  const repositories = new Set();
  for (const record of records) {
    const values = record?.protectedRepositories;
    if (values === undefined) continue;
    if (
      !Array.isArray(values) ||
      values.some((v) => typeof v !== "string" || !v)
    )
      throw Error("INVALID_PROTECTION_METADATA");
    for (const repo of values) repositories.add(repo.toLowerCase());
  }
  const social = [...new Set(records.flatMap(socialRecordSources))].sort();
  return {
    ...(social.length ? { protectedSocialSources: social } : {}),
    ...(targets.size ? { protectedPeerQzoneTargets: [...targets].sort() } : {}),
    ...(records.some((r) => r?.protectedOperations === true)
      ? { protectedOperations: true }
      : {}),
    ...(repositories.size
      ? { protectedRepositories: [...repositories].sort() }
      : {}),
  };
}

// Personal exports are not a private social transcript export. Keep durable taint
// while removing text, including nested frozen evidence and old diary revisions.
/** @param {any} value @param {Set<string>} sources */
function collectSocial(value, sources) {
  if (typeof value === "string" && parseSocialMarker(value)) sources.add(value);
  if (!value || typeof value !== "object") return;
  for (const marker of socialRecordSources(value)) sources.add(marker);
  for (const item of Object.values(value)) collectSocial(item, sources);
}

// Include escaped keys or markers in legacy JSON.
const possibleEvidence = /social|evidence|eventIds?|sources|\\/i;
/** @param {string} raw */
function parseEvidence(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    /* A plain-text value is not structured evidence. */
  }
}

/** @typedef {Map<string,Set<string>>} EvidenceIndex */

/** Follow the same role-owned records as protected recall. Index only IDs and
 * labels so large bodies do not accumulate in the streaming worker.
 * @param {(table:string,column:string)=>Iterable<any>} rows @returns {EvidenceIndex} */
export function socialEvidenceIndex(rows) {
  /** @type {EvidenceIndex} */
  const sources = new Map();
  /** @type {EvidenceIndex} */
  const dependents = new Map();
  /** @type {[string,string][]} */
  const pending = [];
  for (const [table, column] of Object.entries(evidenceColumns)) {
    for (const row of rows(table, column)) {
      const raw = row[column];
      if (typeof raw !== "string" || !possibleEvidence.test(raw)) continue;
      const value = parseEvidence(raw);
      if (!value) continue;
      /** @type {Set<string>} */
      const direct = new Set();
      collectSocial(value, direct);
      for (const marker of direct) pending.push([row.id, marker]);
      for (const parent of referencedEvidence(value)) {
        const children = dependents.get(parent) || new Set();
        children.add(row.id);
        dependents.set(parent, children);
      }
    }
  }
  for (let entry; (entry = pending.pop());) {
    const [id, marker] = entry;
    const labels = sources.get(id) || new Set();
    if (labels.has(marker)) continue;
    labels.add(marker);
    sources.set(id, labels);
    for (const child of dependents.get(id) || []) pending.push([child, marker]);
  }
  return sources;
}

/** @param {import("node:sqlite").DatabaseSync} db @param {string} agentId
 * @param {()=>void} [checkCancelled] */
export function storedSocialEvidence(db, agentId, checkCancelled) {
  return socialEvidenceIndex(function* (table, column) {
    for (const row of db
      .prepare(`SELECT id,${column} FROM ${table} WHERE agent_id=?`)
      .iterate(agentId)) {
      checkCancelled?.();
      yield row;
    }
  });
}

const referenceFields = new Set([
  "evidence",
  "counterEvidence",
  "eventIds",
  "rootEventId",
  "sourceEventId",
  "confirmedEventId",
  "eventId",
  "recordId",
]);
/** @param {any} value @param {Set<string>} references @param {string} [key] @returns {any} */
function redactSocial(value, references, key = "") {
  if (key === "protectedSocialSources")
    return socialRecordSources({ protectedSocialSources: value });
  // Other audience labels remain authoritative after restoring redacted prose.
  if (key === "protectedPeerQzoneTargets" || key === "protectedRepositories")
    return mergeProtection({ [key]: value })[key] || [];
  if (typeof value === "string" && parseSocialMarker(value) !== null)
    return value;
  if (typeof value === "string")
    return (referenceFields.has(key) && references.has(value)) ||
      [
        "id",
        "agentId",
        "agent_id",
        "conversation",
        "status",
        "state",
        "kind",
        "direction",
        "origin",
        "requestId",
      ].includes(key)
      ? value
      : "";
  if (Array.isArray(value))
    return value.map((item) =>
      redactSocial(item, references, referenceFields.has(key) ? key : ""),
    );
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [
        name,
        redactSocial(item, references, name),
      ]),
    );
  return value;
}
/** @param {any[]} values @param {EvidenceIndex} [index] @param {Set<string>} [inherited] */
function exportSocialProtection(values, index, inherited) {
  const sources = new Set(inherited);
  const references = new Set(values.flatMap(referencedEvidence));
  for (const value of values) collectSocial(value, sources);
  for (const id of references)
    for (const marker of index?.get(id) || []) sources.add(marker);
  return { sources, references };
}

/** @param {string} table @param {any} original @param {EvidenceIndex} [index] @returns {any} */
export function socialSafeExportRow(table, original, index) {
  const row = { ...original };
  const fields = ["payload", "metadata", "value"];
  const inherited = evidenceColumns[table] ? index?.get(row.id) : undefined;
  // One protected field protects prose in every field of the record.
  if (
    !inherited &&
    !fields.some(
      (key) => typeof row[key] === "string" && possibleEvidence.test(row[key]),
    )
  )
    return row;
  /** @type {Record<string, any>} */
  const parsed = {};
  for (const key of fields) {
    if (typeof row[key] !== "string") continue;
    const value = parseEvidence(row[key]);
    if (value !== undefined) parsed[key] = value;
  }
  // Each person record revision has its own evidence and audience.
  const history =
    table === "person_notes" || table === "person_items"
      ? parsed.value?.history
      : undefined;
  const hasHistory = Array.isArray(history);
  if (hasHistory) delete parsed.value.history;
  const { sources, references } = exportSocialProtection(
    Object.values(parsed),
    index,
    inherited,
  );
  let changed = sources.size > 0;
  if (changed) {
    const column =
      table === "diary_revisions"
        ? "metadata"
        : evidenceColumns[table] || "value";
    for (const [key, value] of Object.entries(parsed)) {
      const redacted = redactSocial(value, references);
      if (
        key === column &&
        redacted &&
        typeof redacted === "object" &&
        !Array.isArray(redacted)
      )
        redacted.protectedSocialSources = [...sources].sort();
      parsed[key] = redacted;
    }
    for (const key of ["body", "title", "summary"])
      if (key in row) row[key] = "";
  }
  if (hasHistory) {
    parsed.value.history = history.map((revision) => {
      const { sources, references } = exportSocialProtection([revision], index);
      if (!sources.size) return revision;
      changed = true;
      const redacted = redactSocial(revision, references);
      if (
        redacted &&
        typeof redacted === "object" &&
        !Array.isArray(redacted)
      ) {
        redacted.body = "";
        redacted.protectedSocialSources = [...sources].sort();
      }
      return redacted;
    });
  }
  if (changed)
    for (const [key, value] of Object.entries(parsed))
      row[key] = JSON.stringify(value);
  return row;
}
