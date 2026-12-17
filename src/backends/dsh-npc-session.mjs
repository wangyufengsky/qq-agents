// @ts-check
import { createHash } from "node:crypto";
import { npcOutputTokens } from "./dsh-npc-preset.mjs";
import { SessionUnavailableFailure } from "./turn-failure.mjs";

/** @typedef {import("./session-contract.mjs").ModelSelection} Selection */
/** @typedef {{id:string,proof:string}} NpcSession */
/** @typedef {{scope:string,previous?:NpcSession}} NpcContinuity */

export const npcPreset = "qq-town-npc-v2";

// A snapshot can include many completed turns. Never borrow a request,
// answer, or tool result from the preceding exchange.
/** @param {any} snapshot @param {Selection} selection */
function exchange(snapshot, selection) {
  const records = /** @type {{event:any}[]} */ (snapshot.records);
  const start = records.findLastIndex(
    ({ event }) => event?.type === "turn/start",
  );
  if (start < 0) return;
  const events = records.slice(start).map(({ event }) => event);
  const end = events.find((e) => e.type === "turn/end");
  if (
    !end ||
    end.data.turn !== events[0].data.turn ||
    !Number.isSafeInteger(end.seq)
  )
    return;
  const inputs = events.filter(
    (e) => e.type === "user/message" && e.data.source?.kind === "user",
  );
  const content = inputs[0]?.data.content;
  if (
    inputs.length !== 1 ||
    content?.length !== 1 ||
    content[0].type !== "text"
  )
    return;
  const request = events.findLast((e) => e.type === "request/header")?.data
    .header;
  if (
    request?.config?.provider !== selection.provider ||
    request.config.model !== selection.model
  )
    return;
  // Tool declarations describe availability. Only a call or result is
  // evidence of tool use. Check all steps, even if the last is plain text.
  const messages = events.filter((e) => e.type === "assistant/message");
  if (
    events.some((e) => e.type === "tool/call" || e.type === "tool/result") ||
    messages.some((e) =>
      e.data.message.content.some(
        (/** @type {{type:string}} */ part) =>
          part.type === "tool-call" ||
          part.type === "tool_use" ||
          part.type === "toolCall",
      ),
    )
  )
    return;
  const message = messages.at(-1)?.data;
  if (message && message.turn !== end.data.turn) return;
  const text = message?.message.content
    .filter((/** @type {{type:string}} */ part) => part.type === "text")
    .map((/** @type {{text:string}} */ part) => part.text)
    .join("");
  const reason = end.data.reason?.kind;
  if (
    !["completed", "done", "stop", "max-tokens"].includes(reason) ||
    (!text && reason !== "max-tokens")
  )
    return;
  return {
    turn: String(end.data.turn),
    seq: end.seq,
    input: content[0].text,
    text: reason === "max-tokens" ? undefined : text,
    maxTokens: request.config.maxTokens,
    usage: message?.usage,
    capacity: events.findLast((e) => e.type === "request/context")?.data
      .contextWindow,
  };
}

/** @param {NpcContinuity} continuity @param {string} id @param {NonNullable<ReturnType<typeof exchange>>} result */
function proof({ scope }, id, { turn, seq, input, text }) {
  return createHash("sha256")
    .update(JSON.stringify([npcPreset, scope, id, turn, seq, input, text]))
    .digest("hex");
}

/** @param {any} snapshot @param {Selection} selection @param {NpcContinuity} continuity @param {boolean} idle @param {string|number} input */
export function checkNpcResume(snapshot, selection, continuity, idle, input) {
  const previous = continuity.previous;
  const last = idle && exchange(snapshot, selection);
  if (
    !previous ||
    !last ||
    // Retained sessions can still run the old module under the same preset ID.
    (last.maxTokens !== undefined && last.maxTokens < npcOutputTokens) ||
    proof(continuity, previous.id, last) !== previous.proof
  )
    throw new SessionUnavailableFailure("DSH_SESSION_UNAVAILABLE");
  const pressure = snapshot.projections.values.contextPressure;
  const capacity = pressure?.contextWindow ?? last.capacity;
  const usage = last.usage;
  const measured =
    usage &&
    usage.inputTokens +
      usage.outputTokens +
      (usage.cacheReadTokens ?? 0) +
      (usage.cacheWriteTokens ?? 0);
  const used = Math.max(
    pressure?.projectedTokens ?? 0,
    pressure?.pressureTokens ?? 0,
    measured ?? 0,
  );
  // Rebuild from current world facts before the next admission. UTF-8
  // bytes conservatively bound the new text, with room for the response.
  if (
    !Number.isSafeInteger(capacity) ||
    !Number.isSafeInteger(used) ||
    used <= 0 ||
    used +
      (typeof input === "number" ? input : Buffer.byteLength(input)) +
      npcOutputTokens >=
      capacity * 0.75
  )
    throw new SessionUnavailableFailure("DSH_SESSION_UNAVAILABLE");
}

/** @param {any} snapshot @param {Selection} selection @param {NpcContinuity|undefined} continuity @param {string} id @param {string|null} turn @param {string} input @param {boolean} idle */
export function readNpcReply(
  snapshot,
  selection,
  continuity,
  id,
  turn,
  input,
  idle,
) {
  const result = exchange(snapshot, selection);
  if (!result || result.turn !== turn || result.input !== input)
    throw Error("DSH_RECOVERY_STATE_UNVERIFIED");
  return {
    text: result.text,
    model: selection.model,
    provider: selection.provider,
    tools: [],
    ...(continuity &&
      idle && { npcSession: { id, proof: proof(continuity, id, result) } }),
  };
}
