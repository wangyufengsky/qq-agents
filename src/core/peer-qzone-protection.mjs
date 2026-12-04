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

/** Resolve archived peer-Qzone provenance on stored records, derived evidence
 * chains and legacy markers.
 * @param {any} runtime @param {{agentId:string,privateRead?:Iterable<string>}} ctx
 * @param {Iterable<string>} [ids]
 * @returns {string[]}
 */
export function peerQzoneSources(runtime, ctx, ids = ctx.privateRead || []) {
  const targets = new Set();
  const pending = [...ids];
  const seen = new Set();
  const db = runtime.memory.db;
  let lookup = statements.get(db);
  if (!lookup) {
    lookup = db.prepare(
      "SELECT payload AS metadata FROM events WHERE agent_id=? AND id=? UNION ALL SELECT metadata FROM diaries WHERE agent_id=? AND id=? UNION ALL SELECT value AS metadata FROM work_notes WHERE agent_id=? AND id=? UNION ALL SELECT value AS metadata FROM intentions WHERE agent_id=? AND id=? UNION ALL SELECT value AS metadata FROM self_candidates WHERE agent_id=? AND id=?",
    );
    statements.set(db, lookup);
  }
  while (pending.length) {
    const id = pending.pop();
    if (typeof id !== "string" || seen.has(id)) continue;
    seen.add(id);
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
    )) {
      const value = JSON.parse(row.metadata);
      for (const target of value.protectedPeerQzoneTargets || [])
        targets.add(target);
      for (const ref of [
        ...(value.evidence || []),
        ...(value.counterEvidence || []),
        ...(value.app?.evidence || []),
        value.rootEventId,
        value.sourceEventId,
        value.confirmedEventId,
        value.source?.eventId,
        value.app?.source?.eventId,
        ...(value.sources || []).flatMap((/** @type {any} */ s) => [
          s.eventId,
          s.sourceEventId,
          s.recordId,
        ]),
        ...(value.evidenceSnapshot?.references || []).map(
          (/** @type {any} */ r) => r.id,
        ),
        ...(value.counterEvidenceSnapshot?.references || []).map(
          (/** @type {any} */ r) => r.id,
        ),
      ]) {
        if (typeof ref === "string" && !seen.has(ref)) pending.push(ref);
      }
      for (const ref of [
        ...(value.evidenceSnapshot?.references || []),
        ...(value.counterEvidenceSnapshot?.references || []),
      ]) {
        for (const target of ref?.metadata?.protectedPeerQzoneTargets || [])
          targets.add(target);
      }
    }
  }
  return [...targets].sort();
}

/** Check whether any returned record (or its derived provenance) carries
 * archived peer-Qzone provenance so read tools can attach the soft reminder
 * without blocking unrelated actions.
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
    for (const ref of [
      row.id,
      row.rootEventId,
      row.sourceEventId,
      ...(row.evidence || []),
      ...(row.metadata?.evidence || []),
      ...(row.counterEvidence || []),
      ...(row.sources || []).flatMap((/** @type {any} */ s) => [
        s.eventId,
        s.sourceEventId,
        s.recordId,
      ]),
      ...(row.scene?.messages || []).map((/** @type {any} */ m) => m?.id),
      ...(row.scene?.quoted || []).map((/** @type {any} */ q) => q?.id),
    ])
      if (typeof ref === "string") ids.push(ref);
  }
  return ids.length > 0 && peerQzoneSources(runtime, ctx, ids).length > 0;
}
