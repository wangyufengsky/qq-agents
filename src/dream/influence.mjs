// @ts-check
import { referenceNamespaceSql } from "../memory/message-ids.mjs";
import { prepared } from "../core/recall-boundary.mjs";

/** @type {WeakMap<object,{epoch:unknown,refs:Set<string>}>} */
const receipts = new WeakMap();

/** @param {{inputEpoch?:unknown}} ctx @param {string[]} references */
export function receiveCognitions(ctx, references) {
  let receipt = receipts.get(ctx);
  if (!receipt || receipt.epoch !== ctx.inputEpoch) {
    receipt = { epoch: ctx.inputEpoch, refs: new Set() };
    receipts.set(ctx, receipt);
  }
  for (const ref of references)
    if (ref.startsWith("cognition:")) receipt.refs.add(ref);
}

/** @param {any} ctx */
export function contextCognitions(ctx) {
  const receipt = receipts.get(ctx);
  return receipt && receipt.epoch === ctx.inputEpoch ? [...receipt.refs] : [];
}

/**
 * The caller owns the diary or delivery reservation transaction. Persist only
 * IDs of delivered versions, including historical reads, never their text.
 * @param {any} memory @param {string[]} refs @param {string} kind
 * @param {string} id @param {number} revision
 */
export function recordCognitionContext(memory, refs, kind, id, revision) {
  for (const ref of refs) {
    const [, key, version] = ref.split(":");
    prepared(
      memory.db,
      `INSERT OR IGNORE INTO cognition_influences
      SELECT agent_id,cognition_id,version,?,?,? FROM cognition_revisions
      WHERE agent_id=? AND cognition_id=? AND version=? AND after_json!='null'`,
    ).run(kind, id, revision, memory.agentId, key, Number(version));
  }
}

/** @param {any} memory @param {import("./store.mjs").Cognition} row
 * @param {ReturnType<typeof import("./source-filter.mjs").dreamSources>} reader */
export function cognitionInfluences(memory, row, reader) {
  const db = memory.db;
  const edges = prepared(
    db,
    `SELECT edge.record_type,edge.record_id,edge.record_revision,e.id AS event_id
    FROM cognition_influences edge
    LEFT JOIN diary_revisions r ON edge.record_type='diary' AND r.id=edge.record_id AND r.revision=edge.record_revision
    LEFT JOIN deliveries d ON edge.record_type='delivery' AND d.agent_id=edge.agent_id AND d.request_id=edge.record_id AND d.status='sent'
    LEFT JOIN events e ON e.agent_id=d.agent_id AND e.dedupe='send:'||d.request_id||':sent'
      AND e.conversation=d.conversation AND e.status='confirmed'
    WHERE edge.agent_id=? AND edge.cognition_id=? AND edge.cognition_version=? AND (r.id IS NOT NULL OR e.id IS NOT NULL)
    ORDER BY coalesce(r.written_at,d.created_at) DESC,edge.record_type,edge.record_id,edge.record_revision DESC LIMIT 20`,
  ).all(memory.agentId, row.id, row.version);
  const result = [];
  // An awakening summary is assembled by the framework from exact versions.
  // This is a direct derivative even before a model has seen the summary.
  const summaries = prepared(
    db,
    `SELECT scope_id FROM awakening_contexts WHERE agent_id=? AND EXISTS
    (SELECT 1 FROM json_each(source_refs_json) WHERE json_extract(value,'$.id')=? AND json_extract(value,'$.version')=?) ORDER BY scope_id`,
  ).all(memory.agentId, row.id, row.version);
  for (const summary of summaries)
    result.push({
      relation: "direct",
      type: "awakening",
      id: String(summary.scope_id),
    });
  for (const edge of edges) {
    const diary = edge.record_type === "diary";
    const source = diary
      ? reader.read(String(edge.record_id), Number(edge.record_revision))
      : reader.read(String(edge.event_id));
    if (!source) continue;
    const { id, type, revision } = source;
    result.push({
      relation: "context",
      id,
      type,
      ...(revision && { revision }),
    });
    // Follow only stored citations to this particular diary revision. The
    // dependency view uses the citing revision sequence to resolve its parent.
    const derived = prepared(
      db,
      `SELECT r.id,r.revision FROM diary_revisions r JOIN diaries d ON d.id=r.id
      WHERE d.agent_id=? AND EXISTS(SELECT 1 FROM json_each(r.metadata,'$.evidence') WHERE value=?)
      AND (?=0 OR (SELECT p.revision FROM diary_revisions p WHERE p.id=? AND p.seq<r.seq ORDER BY p.seq DESC LIMIT 1)=?)
      ORDER BY r.seq DESC LIMIT 8`,
    ).all(memory.agentId, id, revision ?? 0, id, revision ?? 0);
    for (const entry of derived)
      if (reader.read(String(entry.id), Number(entry.revision)))
        result.push({
          relation: "direct",
          via: id,
          id: String(entry.id),
          type: "diary",
          revision: Number(entry.revision),
        });
    if (type !== "event") continue;
    const replies = prepared(
      db,
      `SELECT DISTINCT e.id FROM message_identities anchor
      JOIN event_links link ON link.agent_id=anchor.agent_id AND link.connection_id=anchor.connection_id
        AND link.conversation=anchor.conversation AND link.target_message_id=anchor.message_id
      JOIN events e ON e.seq=link.source_seq
      WHERE anchor.agent_id=? AND anchor.event_id=? AND link.relation='explicit-reply'
        AND e.kind IN ('message.received','message.sent') AND e.id<>anchor.event_id AND
        (${referenceNamespaceSql("e")} IS NULL OR ${referenceNamespaceSql("e")}=anchor.namespace)
        AND NOT EXISTS(SELECT 1 FROM message_identities other WHERE other.agent_id=anchor.agent_id
          AND other.connection_id=anchor.connection_id AND other.conversation=anchor.conversation
          AND other.message_id=anchor.message_id AND other.event_id<>anchor.event_id
          AND (${referenceNamespaceSql("e")} IS NULL OR other.namespace=anchor.namespace))
      ORDER BY e.seq LIMIT 8`,
    ).all(memory.agentId, id);
    for (const reply of replies)
      if (reader.read(String(reply.id)))
        result.push({
          relation: "response",
          via: id,
          id: String(reply.id),
          type: "event",
        });
  }
  return result;
}
