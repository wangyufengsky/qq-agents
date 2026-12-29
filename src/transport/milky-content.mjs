// @ts-check
import { createHash } from "node:crypto";
import { isUin, isSequence } from "./milky-events.mjs";

/** @param {string} code @param {string} [reason] */
export function milkyRefusal(code, reason) {
  return Object.assign(Error(code), { gatewayRejected: true, reason });
}

/** @param {any} value @param {(n:number)=>boolean} valid */
function integer(value, valid) {
  const n = Number(value);
  if (!valid(n) || String(n) !== String(value))
    throw milkyRefusal("INVALID_TARGET");
  return n;
}
/** @param {any} value */
export const uin = (value) => integer(value, isUin);
/** @param {any} value */
export const sequence = (value) => integer(value, isSequence);

/** @param {string} conversation */
export function milkyPeer(conversation) {
  const parts = /^(group|private):(\d+)$/.exec(conversation);
  if (!parts) throw milkyRefusal("INVALID_TARGET");
  const id = uin(parts[2]);
  const group = parts[1] === "group";
  return { group, id, params: group ? { group_id: id } : { user_id: id } };
}

/** @param {any[]} parts @param {boolean} group */
export function outgoingSegments(parts, group) {
  if (!parts?.length) throw milkyRefusal("MILKY_UNSUPPORTED_SEGMENT");
  return parts.map(({ type, data }) => {
    if (type === "text" && typeof data.text === "string")
      return { type, data: { text: data.text } };
    if (type === "at" && group)
      return { type: "mention", data: { user_id: uin(data.qq) } };
    if (type === "face" && /^\d{1,6}$/.test(data.id))
      return { type, data: { face_id: String(data.id) } };
    if (type === "reply")
      return { type, data: { message_seq: sequence(data.id) } };
    if (
      ["record", "image", "video"].includes(type) &&
      typeof data.file === "string" &&
      /^base64:\/\/[a-zA-Z0-9+/]+=*$/.test(data.file)
    )
      return {
        type,
        data: {
          uri: data.file,
          ...(type === "image" &&
            data.sub_type === "sticker" && { sub_type: "sticker" }),
        },
      };
    throw milkyRefusal("MILKY_UNSUPPORTED_SEGMENT", "ACTION_UNSUPPORTED");
  });
}

// QQ can combine adjacent text and assign new media IDs. Verify the ordered
// visible text, references, mentions, faces, and presence/count of media.
// No attachment bytes or original text are stored in a receipt.
/** @param {any[]} parts */
function display(parts) {
  /** @type {string[][]} */
  const values = [];
  for (const { type, data } of parts) {
    if (type === "text") {
      if (!data.text) continue;
      const last = values.at(-1);
      if (last?.[0] === "text") last[1] += data.text;
      else values.push([type, data.text]);
    } else if (type === "at") values.push([type, String(data.qq)]);
    else if (type === "face" || type === "reply")
      values.push([type, String(data.id)]);
    else values.push([type]);
  }
  return values;
}

/** @param {any[]} segments @param {any[]} [nodes] */
export function contentProof(segments, nodes) {
  const visible = display(segments);
  const forwarded = nodes?.map((node) => display(node.message));
  const material = JSON.stringify([visible, forwarded]);
  return {
    digest: createHash("sha256").update(material).digest("hex"),
    // The outer forward can survive even when LLBot dropped an inner
    // attachment. Record kinds only, retaining node order in the digest.
    types: visible
      .map((x) => x[0])
      .concat(forwarded?.flatMap((parts) => parts.map((x) => x[0])) ?? []),
  };
}

/** @param {{types:string[],digest:string}} expected @param {any[]} parts @param {any[]} [nodes] */
export function compareProof(expected, parts, nodes) {
  const actual = contentProof(parts, nodes);
  if (expected.digest === actual.digest) return { verified: true };
  const remaining = new Map();
  for (const type of actual.types)
    remaining.set(type, (remaining.get(type) ?? 0) + 1);
  const missing = expected.types.filter((type) => {
    const count = remaining.get(type);
    if (!count) return true;
    remaining.set(type, count - 1);
    return false;
  });
  return {
    verified: false,
    reason: missing.length
      ? "MILKY_CONTENT_PARTIAL"
      : "MILKY_CONTENT_UNVERIFIED",
    missing,
  };
}
