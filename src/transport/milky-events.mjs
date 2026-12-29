// @ts-check
import { compactJsonCard } from "../apps/cards.mjs";
import { qqFace } from "./qq-faces.mjs";
import { segmentBody } from "./segment-body.mjs";
import { attachmentName } from "./attachments.mjs";

/** @param {any} n */
export const isUin = (n) =>
  Number.isSafeInteger(n) && n >= 10001 && n <= 4294967295;
/** @param {any} n */
export const isSequence = (n) => Number.isSafeInteger(n) && n >= 0;
/** @param {any} n */
export const validTime = (n) =>
  isSequence(n) && n > 0 && Number.isFinite(new Date(n * 1000).getTime());
/** @param {any} s */
export const resourceId = (s) =>
  typeof s === "string" && s.length <= 4096 && !!s && !/[:\\\s\0]/.test(s);
/** @param {any} s */
const name = (s) => (typeof s === "string" ? s.slice(0, 200) : "");

/** @param {any} d */
function fileData(d) {
  if (
    !resourceId(d.file_id) ||
    !isSequence(d.file_size) ||
    !attachmentName({ file_name: d.file_name })
  )
    return null;
  return {
    file_id: d.file_id,
    file_name: d.file_name.slice(0, 255),
    file_size: d.file_size,
    ...(resourceId(d.file_hash) && { file_hash: d.file_hash }),
  };
}

// Keep only stable resource handles. A quoted message and a forwarded node
// have a separate origin and must never contribute text to a new command.
/** @param {any} segment */
function incomingSegment(segment) {
  const d = segment?.data;
  if (!d || typeof d !== "object" || Array.isArray(d)) return null;
  switch (segment.type) {
    case "text":
      return typeof d.text === "string"
        ? { type: "text", data: { text: d.text } }
        : null;
    case "mention":
      return isUin(d.user_id)
        ? { type: "at", data: { qq: String(d.user_id) } }
        : null;
    case "mention_all":
      return { type: "at", data: { qq: "all" } };
    case "face": {
      const face = qqFace({ id: d.face_id });
      return face.id !== null ? { type: "face", data: { id: face.id } } : null;
    }
    case "reply":
      return isSequence(d.message_seq)
        ? { type: "reply", data: { id: String(d.message_seq) } }
        : null;
    case "file": {
      const data = fileData(d);
      return data && { type: "file", data };
    }
    case "image":
    case "record":
    case "video":
      return resourceId(d.resource_id)
        ? {
            type: segment.type,
            data: {
              resource_id: d.resource_id,
              ...(d.sub_type === "sticker" && { sub_type: "sticker" }),
              ...(isSequence(d.duration) && { duration: d.duration }),
              ...(isSequence(d.width) && { width: d.width }),
              ...(isSequence(d.height) && { height: d.height }),
            },
          }
        : null;
    case "forward":
      return resourceId(d.forward_id)
        ? { type: "forward", data: { id: d.forward_id } }
        : null;
    // Opaque card payloads, remote URLs and market-face keys do not belong
    // in the archive. Preserve the visible boundary even for new segment types.
    case "light_app":
      return { type: "json", data: { data: compactJsonCard(d.json_payload) } };
    case "market_face":
      return { type: "mface", data: {} };
    default:
      return { type: "unknown", data: {} };
  }
}

/** @param {any} values @returns {any[] | null} */
export function milkySegments(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const segments = values.map(incomingSegment);
  return segments.every(Boolean) ? segments : null;
}

/** @param {any} d @param {number} self */
function validMessagePeer(d, self) {
  if (!isUin(d.peer_id) || !isUin(d.sender_id) || !isSequence(d.message_seq))
    return false;
  if (d.message_scene === "friend")
    return (
      (d.sender_id === self || d.sender_id === d.peer_id) &&
      // LLBot resolves the friend entity from senderUid on a self echo.
      (!d.friend ||
        d.friend.user_id === d.peer_id ||
        (d.sender_id === self && d.friend.user_id === self)) &&
      !d.group &&
      !d.group_member
    );
  return (
    d.message_scene === "group" &&
    !d.friend &&
    (!d.group || d.group.group_id === d.peer_id) &&
    (!d.group_member ||
      (d.group_member.user_id === d.sender_id &&
        d.group_member.group_id === d.peer_id))
  );
}

/** @param {any} input @param {{accountId:string}} connection */
export function normalizeMilkyEvent(input, connection) {
  const self = input?.self_id;
  if (!isUin(self) || String(self) !== connection.accountId)
    throw Error("QQ_ACCOUNT_MISMATCH");
  const d = input.data;
  if (!d || typeof d !== "object") return null;
  let sender = d.user_id,
    group = d.group_id,
    peer = d.user_id,
    time = input.time;
  let kind,
    messageId,
    targetId,
    reaction,
    body,
    senderName = "";
  /** @type {any[]} */
  let segments = [];
  switch (input.event_type) {
    case "message_receive":
    case "message_recall": {
      if (!validMessagePeer(d, self)) return null;
      sender = d.sender_id;
      peer = d.peer_id;
      group = d.message_scene === "group" ? peer : undefined;
      messageId = String(d.message_seq);
      if (input.event_type === "message_recall") {
        kind = "message.recalled";
        break;
      }
      time = d.time;
      senderName = group
        ? name(d.group_member?.card) || name(d.group_member?.nickname)
        : sender === self
          ? ""
          : name(d.friend?.nickname);
      const parts = milkySegments(d.segments);
      if (!parts) return null;
      segments = parts;
      body = segmentBody(parts);
      if (!body.trim()) return null;
      kind = "message.received";
      break;
    }
    case "group_nudge":
      if (!isUin(group) || !isUin(d.receiver_id)) return null;
      sender = d.sender_id;
      targetId = String(d.receiver_id);
      kind = "notice.poke";
      break;
    case "friend_nudge":
      if (
        group !== undefined ||
        typeof d.is_self_send !== "boolean" ||
        typeof d.is_self_receive !== "boolean"
      )
        return null;
      sender = d.is_self_send ? self : peer;
      targetId = String(d.is_self_receive ? self : peer);
      kind = "notice.poke";
      break;
    case "group_member_increase":
      if (!isUin(group)) return null;
      kind = "notice.join";
      body = `[入群] QQ:${sender}`;
      break;
    case "group_message_reaction": {
      if (
        !isUin(group) ||
        !isSequence(d.message_seq) ||
        d.reaction_type !== "face" ||
        typeof d.is_add !== "boolean"
      )
        return null;
      const face = qqFace({ id: d.face_id });
      if (face.id === null) return null;
      kind = "notice.reaction";
      reaction = {
        messageId: String(d.message_seq),
        added: d.is_add,
        likes: [{ faceId: face.id, name: face.name }],
      };
      body = `[${reaction.added ? "贴表情" : "取消贴表情"}] QQ:${sender} → 消息 ${reaction.messageId}：${face.name || "未知表情 " + face.id}`;
      break;
    }
    case "friend_file_upload":
    case "group_file_upload": {
      if (input.event_type === "friend_file_upload") {
        if (group !== undefined || typeof d.is_self !== "boolean") return null;
        if (d.is_self) sender = self;
      } else if (!isUin(group)) return null;
      const data = fileData(d);
      if (!data) return null;
      // The message owns input and wake authority. Notifications may arrive
      // on either side of it and only supply private-file download metadata.
      kind = "file.metadata";
      segments = [{ type: "file", data }];
      break;
    }
    default:
      return null;
  }
  if (!isUin(sender) || !isUin(group ?? peer) || !validTime(time)) return null;
  if (targetId) body = `[拍一拍] QQ:${sender} → QQ:${targetId}`;
  return {
    conversation: group ? "group:" + group : "private:" + peer,
    messageId: messageId ?? null,
    senderId: String(sender),
    senderName,
    kind,
    ...(reaction && { reaction }),
    ...(targetId && { targetId }),
    direction: sender === self ? "out" : "in",
    status: kind === "message.recalled" ? "recalled" : "observed",
    body: body || "",
    segments,
    occurredAt: new Date(time * 1000).toISOString(),
    timeKnown: true,
    raw: { self_id: self, time, ...(targetId && { target_id: targetId }) },
  };
}
