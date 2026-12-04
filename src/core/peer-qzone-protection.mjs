// @ts-check

const statements = new WeakMap();

export const PEER_QZONE_NOTICE =
  "不要到处说别人的 QQ 空间帖子。结合你们的关系和现在的场合决定要不要提起。";

/** Legacy marker helper kept for provenance inspection of older sessions.
 * @param {string} userId
 */
export const peerQzoneMarker = (userId) => "peer-qzone:" + userId;

/** Audience check retained for provenance metadata inspection.
 * @param {string[]} targets @param {string} conversation
 */
export const peerQzoneContext = (targets, conversation) =>
  targets.every((id) => conversation === `private:${id}`);

/** Resolve archived peer-Qzone provenance on stored records and legacy markers.
 * @param {any} runtime @param {{agentId:string,privateRead:Iterable<string>}} ctx
 * @param {Iterable<string>} [ids]
 * @returns {string[]}
 */
export function peerQzoneSources(runtime, ctx, ids = ctx.privateRead) {
  const targets = new Set();
  const db = runtime.memory.db;
  let lookup = statements.get(db);
  if (!lookup) {
    lookup = db.prepare(
      "SELECT payload AS metadata FROM events WHERE agent_id=? AND id=? UNION ALL SELECT metadata FROM diaries WHERE agent_id=? AND id=? UNION ALL SELECT value AS metadata FROM work_notes WHERE agent_id=? AND id=? UNION ALL SELECT value AS metadata FROM intentions WHERE agent_id=? AND id=? UNION ALL SELECT value AS metadata FROM self_candidates WHERE agent_id=? AND id=?",
    );
    statements.set(db, lookup);
  }
  for (const id of ids) {
    if (id.startsWith("peer-qzone:")) targets.add(id.slice(11));
    for (const row of lookup.all(
      ctx.agentId,
      id,
      ctx.agentId,
      id,
      ctx.agentId,
      id,
      ctx.agentId,
      id,
      ctx.agentId,
      id,
    ))
      for (const target of JSON.parse(row.metadata).protectedPeerQzoneTargets ||
        [])
        targets.add(target);
  }
  return [...targets].sort();
}

/** Check whether any returned record carries archived peer-Qzone provenance so
 * read tools can attach the soft reminder without blocking unrelated actions.
 * @param {any} runtime @param {any} ctx @param {any[]} records
 */
export function hasPeerQzoneRecord(runtime, ctx, records) {
  const ids = [];
  for (const row of records || []) {
    if (!row || typeof row !== "object") continue;
    for (const candidate of [
      row,
      row.metadata,
      row.payload,
      ...(row.sources || []),
      ...(row.scene?.messages || []),
      ...(row.scene?.quoted || []),
      ...(row.evidenceSnapshot?.references || []).map(
        (/** @type {any} */ r) => r.metadata,
      ),
      ...(row.counterEvidenceSnapshot?.references || []).map(
        (/** @type {any} */ r) => r.metadata,
      ),
    ]) {
      if (candidate?.protectedPeerQzoneTargets?.length) return true;
    }
    if (typeof row.id === "string") ids.push(row.id);
    for (const item of [
      ...(row.scene?.messages || []),
      ...(row.scene?.quoted || []),
    ])
      if (typeof item?.id === "string") ids.push(item.id);
  }
  return ids.length > 0 && peerQzoneSources(runtime, ctx, ids).length > 0;
}

/** Peer-Qzone provenance stays on archived records and surfaces as a soft notice
 * on read; reading it never taints a session or blocks unrelated actions.
 * @param {any} _ctx @param {any} _record */
export function trackPeerQzone(_ctx, _record) {}
