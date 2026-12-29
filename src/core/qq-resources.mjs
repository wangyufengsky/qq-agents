import { hasRecallNotice } from "../memory/recalls.mjs";
import { isLogicalImportInput } from "../memory/input-state.mjs";
import { allowed } from "./config.mjs";
import { fileUrl } from "../transport/operations.mjs";

// Locators are meaningful only on their original route. Locally saved
// assets remain readable after changing the connection's namespace.
export function resourceTransport(runtime, agentId, event) {
  const a = runtime.agent(agentId);
  const c = runtime.connection(a.connectionId);
  const transport = runtime.transports.get(a.connectionId);
  // A forwarded attachment borrows only its observed envelope's route.
  // The node's claimed sender cannot authorize a private file download.
  if (c.gateway === "milky" && event.type === "forward.node") {
    const row = runtime.memory.db
      .prepare(
        `SELECT * FROM events WHERE agent_id=? AND id=? AND conversation=? AND connection_id=? AND kind='message.received' AND origin='live'`,
      )
      .get(
        agentId,
        event.payload?.rootEventId ?? null,
        event.conversation,
        c.id,
      );
    if (
      !row ||
      event.origin !== "forward-claimed-author" ||
      event.payload?.source !== "gateway" ||
      event.connectionId !== c.id ||
      event.payload.messageNamespace !== c.messageIdNamespace ||
      isLogicalImportInput(runtime.memory.db, event.id)
    )
      throw Error("QQ_GATEWAY_MISMATCH");
    event = runtime.memory
      .bind(agentId)
      .transportEvent(row, event.conversation);
  }
  const p = event.payload;
  if (
    // Old OneBot archives did not always record connectionId. They may use
    // the existing role's default OneBot route, never a Milky locator.
    ((event.connectionId || c.gateway === "milky") &&
      event.connectionId !== a.connectionId) ||
    (p?.messageNamespace ?? "onebot") !== (c.messageIdNamespace ?? "onebot") ||
    (p?.raw?.self_id != null && String(p.raw.self_id) !== c.accountId)
  )
    throw Error("QQ_GATEWAY_MISMATCH");
  if (
    c.gateway === "milky" &&
    (!allowed(a, event.conversation, runtime.config) ||
      event.origin !== "live" ||
      event.type !== "message.received" ||
      p.trustedInput !== true ||
      String(p.raw?.self_id) !== c.accountId ||
      isLogicalImportInput(runtime.memory.db, event.id) ||
      (event.messageId &&
        hasRecallNotice(runtime.memory.db, {
          agent_id: agentId,
          connection_id: c.id,
          conversation: event.conversation,
          message_id: event.messageId,
          payload: p,
        })))
  )
    throw Error("QQ_GATEWAY_MISMATCH");
  if (!transport?.connected) throw Error("QQ_NOT_CONNECTED");
  return transport;
}

export async function mediaUrl(runtime, agentId, event, data, signal) {
  signal?.throwIfAborted();
  const t = resourceTransport(runtime, agentId, event);
  if (!t.mediaUrl) throw Error("QQ_GATEWAY_MISMATCH");
  const url = await t.mediaUrl(data.resource_id, signal);
  signal?.throwIfAborted();
  if (resourceTransport(runtime, agentId, event) !== t)
    throw Error("QQ_GATEWAY_MISMATCH");
  return url;
}

export async function attachmentUrl(runtime, agentId, event, data, signal) {
  signal?.throwIfAborted();
  const transport = resourceTransport(runtime, agentId, event);
  const c = runtime.connection(event.connectionId);
  if (c.gateway === "milky" && event.type !== "message.received")
    throw Error("FILE_DOWNLOAD_UNAVAILABLE");
  const self = event.senderId === c.accountId;
  const id = data.file_id || data.id;
  let hash = data.file_hash;
  if (
    c.gateway === "milky" &&
    !hash &&
    event.conversation.startsWith("private:")
  ) {
    const rows = runtime.memory.db
      .prepare(
        `SELECT DISTINCT json_extract(payload,'$.segments[0].data.file_hash') AS hash
      FROM events WHERE agent_id=? AND connection_id=? AND conversation=? AND sender_id=?
      AND origin='live' AND kind='file.metadata' AND json_extract(payload,'$.accountId')=?
      AND json_extract(payload,'$.messageNamespace')=? AND json_extract(payload,'$.segments[0].data.file_id')=?
      AND json_extract(payload,'$.segments[0].data.file_hash') IS NOT NULL LIMIT 2`,
      )
      .all(
        agentId,
        c.id,
        event.conversation,
        event.senderId,
        c.accountId,
        c.messageIdNamespace,
        id,
      );
    if (rows.length !== 1) throw Error("FILE_DOWNLOAD_UNAVAILABLE");
    hash = rows[0].hash;
  }
  const url = await fileUrl(
    transport,
    event.conversation,
    data,
    id,
    hash,
    self,
    signal,
  );
  signal?.throwIfAborted();
  if (resourceTransport(runtime, agentId, event) !== transport)
    throw Error("QQ_GATEWAY_MISMATCH");
  return url;
}
