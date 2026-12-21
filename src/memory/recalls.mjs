// @ts-check
export const RECALL_NOTICE_BODY = "[消息已撤回]";

// Projection-only annotations preserve immutable archive bodies and evidence digests.
/** @param {import("node:sqlite").DatabaseSync} db @param {string} agentId @param {string} id */
export function recallAnnotation(db, agentId, id) {
  const action = db
    .prepare(
      "SELECT id,observed_at FROM events WHERE agent_id=? AND kind='action.confirmed' AND status='confirmed' AND json_extract(payload,'$.recalledEventId')=? AND json_extract(payload,'$.actionKind')='recall' ORDER BY seq LIMIT 1",
    )
    .get(agentId, id);
  return action
    ? {
        recalled: {
          eventId: String(action.id),
          at: String(action.observed_at),
        },
        recallNotice: "（你已撤回）",
      }
    : {};
}

/** @param {import("node:sqlite").DatabaseSync} db @param {{agent_id:string,connection_id:string,conversation:string,message_id:string,payload:string|{messageNamespace?:string}}} row */
export function recallNoticeSource(db, row) {
  // Contact selection has already decoded the payload, unlike raw archive reads.
  const payload =
    typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload;
  const notice = db
    .prepare(
      `SELECT n.id,n.observed_at FROM event_links l JOIN events n ON n.seq=l.source_seq
    WHERE l.agent_id=? AND l.connection_id=? AND l.conversation=? AND l.target_message_id=?
      AND l.relation='recall-notice' AND n.kind='message.recalled' AND n.origin='live'
      AND json_extract(n.payload,'$.trustedInput')=1
      AND COALESCE(json_extract(n.payload,'$.messageNamespace'),'onebot')=? LIMIT 1`,
    )
    .get(
      row.agent_id,
      row.connection_id,
      row.conversation,
      row.message_id,
      payload.messageNamespace || "onebot",
    );
  return notice
    ? { eventId: String(notice.id), at: String(notice.observed_at) }
    : null;
}

/** @param {Parameters<typeof recallNoticeSource>[0]} db @param {Parameters<typeof recallNoticeSource>[1]} row */
export function hasRecallNotice(db, row) {
  return recallNoticeSource(db, row) !== null;
}

/** @param {import("node:sqlite").DatabaseSync} db @param {any} row */
export function messageWithdrawal(db, row) {
  if (row.status === "recalled")
    return { eventId: row.id, at: row.observed_at };
  if (
    row.kind === "message.received" &&
    row.direction === "in" &&
    row.message_id
  )
    return recallNoticeSource(db, row);
  if (row.kind === "message.sent")
    return recallAnnotation(db, row.agent_id, row.id).recalled || null;
  return null;
}
