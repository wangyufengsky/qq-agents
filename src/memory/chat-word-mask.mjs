// @ts-check
// Bind each display policy to its own archive. Raw data still drives identity,
// evidence versions, delivery reconciliation and the private backup/export.
const patterns = new WeakMap();

/** @param {object} db @param {string[]} [words] */
export function setChatBlockedWords(db, words = []) {
  if (!words.length) {
    patterns.delete(db);
    return;
  }
  const literals = [...new Set(words)].sort((a, b) => b.length - a.length);
  patterns.set(
    db,
    new RegExp(
      literals
        .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join("|"),
      "giu",
    ),
  );
}

/** @param {object} db @param {string} text @returns {string} */
export function chatText(db, text) {
  const pattern = patterns.get(db);
  return pattern ? text.replace(pattern, "****") : text;
}

// Full memory reads also contain OneBot's duplicate text, forwarded nodes,
// card data and legacy observations. Gateway extensions can name their own
// display fields; preserve protocol identifiers and the original SQLite row.
const textKeys = new Set([
  "text",
  "body",
  "plain",
  "message",
  "raw_message",
  "originalBody",
  "originalPlain",
  "file_name",
  "filename",
  "url",
  "comment",
  "label",
  "originalText",
  "nickname",
  "card",
  "senderName",
  "sender",
  "group_name",
  "title",
  "summary",
  "content",
  "description",
  "data",
  "name",
  "messageText",
  "tail",
  "excerpt",
  "prompt",
]);

const gatewayProtocolField =
  /(?:^id$|_id$|^qq$|^type$|_type$|^role$|^time$|^seq$)/i;

/** @param {object} db @param {any} value @param {string} [key] @param {boolean} [gateway] @returns {any} */
export function chatDisplayFields(db, value, key = "", gateway = false) {
  if (!patterns.has(db) || value == null) return value;
  if (typeof value === "string")
    return textKeys.has(key) || (gateway && !gatewayProtocolField.test(key))
      ? chatText(db, value)
      : value;
  if (Array.isArray(value))
    return value.map((item) => chatDisplayFields(db, item, key, gateway));
  if (typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [
      name,
      chatDisplayFields(
        db,
        item,
        name,
        gateway || name === "raw" || name === "segments",
      ),
    ]),
  );
}
