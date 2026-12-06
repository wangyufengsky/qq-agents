// @ts-check
import { antigravityHookDenialCodes } from "../core/error-codes.mjs";

/** @param {import("node:http").IncomingMessage} req @param {string} token */
export function authorizedBridgeRequest(req, token) {
  return !req.headers.origin && req.headers.authorization === `Bearer ${token}`;
}

/** @param {import("node:http").ServerResponse} res */
export function bridgeReply(res) {
  return (/** @type {number} */ status, /** @type {unknown} */ body) => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
}

/** @param {import("node:http").IncomingMessage} req @param {number} [limit] */
export async function bridgeBody(req, limit = 1048576) {
  /** @type {Buffer[]} */
  const chunks = [];
  let bytes = 0;
  for await (const part of req) {
    bytes += part.length;
    if (bytes > limit) return null;
    chunks.push(part);
  }
  return Buffer.concat(chunks, bytes).toString("utf8");
}

/** @param {import("node:http").IncomingMessage} req */
export function bridgeHookReason(req) {
  const reason = req.headers["x-qq-hook-reason"];
  return typeof reason === "string" && antigravityHookDenialCodes.has(reason)
    ? reason
    : undefined;
}
