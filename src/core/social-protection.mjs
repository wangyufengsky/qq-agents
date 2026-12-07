// @ts-check
import { createHash } from "node:crypto";
import { resolveProjectSnapshot } from "../home/project-snapshots.mjs";
import { restrictedSources } from "./protected-mind.mjs";
// Markers name server-owned records; no caller-supplied audience grants authority.
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const messagePattern = new RegExp(`^social:(${uuid}):(${uuid})$`, "i");
const versionPattern = new RegExp(
  `^social-(grant|invitation):(${uuid}):([1-9]\\d*)$`,
  "i",
);
/** @param {any} value @returns {{kind:string,id:string,messageId?:string,revision?:number}|null} */
export function parseSocialMarker(value) {
  if (typeof value !== "string") return null;
  const message = value.match(messagePattern);
  if (message)
    return {
      kind: "message",
      id: message[1].toLowerCase(),
      messageId: message[2].toLowerCase(),
    };
  const version = value.match(versionPattern);
  if (!version || !Number.isSafeInteger(Number(version[3]))) return null;
  return {
    kind: version[1].toLowerCase(),
    id: version[2].toLowerCase(),
    revision: Number(version[3]),
  };
}
/** @param {string} value */
function checkedMarker(value) {
  if (!parseSocialMarker(value)) throw Error("INVALID_PROTECTION_METADATA");
  return value;
}
/** @param {string} visitId @param {string} messageId */
export const socialMarker = (visitId, messageId) =>
  checkedMarker(`social:${visitId}:${messageId}`);
/** @param {string} visitId @param {number} revision */
export const socialGrantMarker = (visitId, revision) =>
  checkedMarker(`social-grant:${visitId}:${revision}`);
/** @param {string} invitationId @param {number} revision */
export const socialInvitationMarker = (invitationId, revision) =>
  checkedMarker(`social-invitation:${invitationId}:${revision}`);
/** @param {any} record @returns {string[]} */
export function socialRecordSources(record) {
  const values = record?.protectedSocialSources;
  if (values === undefined) return [];
  if (!Array.isArray(values) || values.some((v) => !parseSocialMarker(v)))
    throw Error("INVALID_PROTECTION_METADATA");
  return [...new Set(values)].sort();
}
/** @param {any} runtime @param {any} ctx @param {Iterable<string>} [ids] @returns {string[]} */
export function socialSources(runtime, ctx, ids = ctx.privateRead || []) {
  return restrictedSources(runtime, ctx, { ids }).protectedSocialSources;
}
/** @param {any} ctx @param {any} record */
export function trackSocial(ctx, record) {
  for (const marker of socialRecordSources(record)) ctx.privateRead.add(marker);
}
/** No general disclosure grant can widen the audience of social private material.
 * Uses the unified restrictedSources() graph so direct, recursive and frozen
 * social provenance are all enforced identically.
 * @param {any} runtime @param {any} ctx */
export function assertNoSocialDisclosure(runtime, ctx) {
  const sources = restrictedSources(runtime, ctx).protectedSocialSources;
  if (!sources.length) return;
  for (const marker of sources) ctx.privateRead?.add?.(marker);
  ctx.persistTaint?.();
  throw Error("SOCIAL_SOURCE_DENIED");
}

/** Read-only verification of server-owned fixed drafts; legacy absence is not provenance.
 * @param {any} runtime @param {any} ctx
 * @param {{hostGeneration:string,slot:string,itemId:string,itemRevision:number}} selected */
export function assertRoomItemShareable(runtime, ctx, selected) {
  try {
    const db = runtime.gaia.layoutDatabase();
    const identity = db
      .prepare(
        "SELECT agent_id FROM habitat_residents WHERE generation=? AND active=1",
      )
      .get(selected.hostGeneration);
    const host = runtime.config.agents.find(
      (/** @type {any} */ a) => a.id === identity?.agent_id,
    );
    if (!host?.home?.enabled || !host.home.publishing)
      throw Error("SOCIAL_SOURCE_DENIED");
    const roomDb = db;
    const item = roomDb
      .prepare("SELECT * FROM habitat_room_items WHERE generation=? AND slot=?")
      .get(selected.hostGeneration, selected.slot);
    if (
      !item ||
      item.item_id !== selected.itemId ||
      item.revision !== selected.itemRevision ||
      item.state !== "published"
    )
      throw Error("SOCIAL_SOURCE_DENIED");
    const record = roomDb
      .prepare(
        "SELECT value FROM habitat_room_item_sources WHERE generation=? AND slot=?",
      )
      .get(selected.hostGeneration, selected.slot);
    const source = record && JSON.parse(record.value);
    // This context only rechecks host-owned stored proof. It never creates a turn.
    const proofContext = {
      ...ctx,
      agentId: host.id,
      conversation: "@subject",
      privateRead: new Set(),
    };
    if (source) {
      if (
        !host.home.projectSnapshots?.enabled ||
        source.type !== "project-draft" ||
        typeof source.id !== "string" ||
        !Number.isSafeInteger(source.revision) ||
        source.revision < 1
      )
        throw Error("SOCIAL_SOURCE_DENIED");
      const proof = resolveProjectSnapshot(
        runtime.home.rooms,
        proofContext,
        source,
      );
      if (proof.title !== item.title || proof.body !== item.body)
        throw Error("SOCIAL_SOURCE_DENIED");
      return;
    }
    const original = roomDb
      .prepare(
        "SELECT * FROM habitat_room_item_proofs WHERE generation=? AND slot=? AND item_id=? AND item_revision=?",
      )
      .get(
        selected.hostGeneration,
        selected.slot,
        selected.itemId,
        selected.itemRevision,
      );
    if (
      !original ||
      original.proof_version !== 1 ||
      original.content_hash !== itemHash(item.title, item.body)
    )
      throw Error("SOCIAL_SOURCE_DENIED");
    const evidence = JSON.parse(original.source_ids);
    if (
      !Array.isArray(evidence) ||
      evidence.some((id) => typeof id !== "string")
    )
      throw Error("SOCIAL_SOURCE_DENIED");
    proofContext.privateRead = new Set(evidence);
    runtime.home.rooms.assertNoProtectedSource(proofContext);
    runtime.assertSafeOutput(
      proofContext,
      JSON.stringify({ title: item.title, body: item.body }),
    );
  } catch {
    throw Error("SOCIAL_SOURCE_DENIED");
  }
}

/** @param {string} title @param {string} body */
function itemHash(title, body) {
  return createHash("sha256")
    .update(JSON.stringify([title, body]))
    .digest("hex");
}
/** Called only after shareable succeeds, inside the actual item write transaction.
 * @param {any} db @param {any} value */
export function recordSocialItemProof(db, value) {
  db.prepare(
    "INSERT INTO habitat_room_item_proofs(generation,slot,item_id,item_revision,proof_version,content_hash,source_ids,created_at) VALUES(?,?,?,?,1,?,?,?)",
  ).run(
    value.generation,
    value.slot,
    value.itemId,
    value.itemRevision,
    itemHash(value.title, value.body),
    JSON.stringify([...value.sourceIds].sort()),
    value.now,
  );
}
