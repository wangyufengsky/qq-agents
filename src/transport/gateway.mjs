import { OneBot, normalizeEvent as onebotEvent } from "./onebot.mjs";
import { Milky } from "./milky.mjs";
import { normalizeMilkyEvent } from "./milky-events.mjs";

export function createTransport(connection, options) {
  return connection.gateway === "milky"
    ? new Milky(connection, options)
    : new OneBot(connection, options);
}

export function normalizeEvent(raw, connection) {
  return connection.gateway === "milky"
    ? normalizeMilkyEvent(raw, connection)
    : onebotEvent(raw, connection);
}
// Only the shared group chatter counter can use a native sequence reported
// by both protocols. It never creates a message alias or a receipt.
export function groupObservationKey(event, connection, fallback) {
  if (event.kind !== "message.received") return fallback;
  const seq =
    connection.gateway === "milky"
      ? event.messageId
      : connection.gateway === "napcat"
        ? event.raw?.real_seq
        : null;
  if (
    (typeof seq === "string" || typeof seq === "number") &&
    /^[1-9]\d*$/.test(String(seq)) &&
    Number.isSafeInteger(Number(seq))
  )
    return "group-seq:" + seq;
  return (
    (connection.messageIdNamespace ?? "onebot") +
    ":" +
    (event.messageId ?? fallback)
  );
}
