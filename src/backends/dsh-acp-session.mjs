// @ts-check
import { SessionUnavailableFailure } from "./turn-failure.mjs";
import { deferred } from "./dsh-role-sessions.mjs";
/** @typedef {import("./dsh-acp-process.mjs").DshAcpProcess} Worker */
export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
/** @param {any[]} options @param {string} key */
export function selection(options, key) {
  return options?.find((item) => item.id === key);
}

/** @param {Worker} worker @param {{cwd:string,mcpServers:any[]}} scope
 * @param {string|undefined} previous @param {AbortSignal} signal @param {string} effort */
export async function openAcpSession(worker, scope, previous, signal, effort) {
  signal.throwIfAborted();
  if (previous && !uuid.test(previous))
    throw new SessionUnavailableFailure("DSH_SESSION_UNAVAILABLE");

  const opened = previous
    ? await worker.rpc
        .request("session/resume", { ...scope, sessionId: previous })
        .catch((/** @type {any} */ error) => {
          // Busy sessions and mismatched directories use the same RPC code.
          // Only a confirmed missing record permits a fresh submission.
          if (
            error?.rpcRejected &&
            error.rpcCode === -32602 &&
            error.message ===
              `Invalid params: session is not resumable: ${previous}`
          )
            throw new SessionUnavailableFailure("DSH_SESSION_UNAVAILABLE");
          throw Error("DSH_NOT_READY");
        })
    : await worker.rpc.request("session/new", scope);
  const id = previous ?? opened?.sessionId;
  if (!uuid.test(id) || (opened.sessionId && opened.sessionId !== id))
    throw Error("DSH_NOT_READY");
  let options = opened.configOptions;
  const expected = JSON.stringify([
    worker.config.provider,
    worker.config.model,
  ]);
  // DSH ACP exposes opaque selections. A restored session must not silently
  // continue on a different provider, even for an identically named model.
  if (selection(options, "model")?.currentValue !== expected)
    throw Error("BACKEND_MODEL_UNAVAILABLE");

  if (
    effort &&
    selection(options, "reasoning_effort")?.currentValue !== effort
  ) {
    signal.throwIfAborted();
    options = (
      await worker.rpc.request("session/set_config_option", {
        sessionId: id,
        configId: "reasoning_effort",
        value: effort,
      })
    ).configOptions;
    if (
      selection(options, "reasoning_effort")?.currentValue !== effort ||
      selection(options, "model")?.currentValue !== expected
    )
      throw Error("BACKEND_MODEL_UNAVAILABLE");
  }
  return String(id);
}

/** ACP can report end_turn even for a native error or aborted request.
 * Match private terminal evidence before accepting any standalone result.
 * @param {Worker} worker @param {string} sessionId @param {string} text
 * @param {AbortSignal} signal @param {number} timeout @param {()=>void} [dispatch] */
export async function standalonePrompt(
  worker,
  sessionId,
  text,
  signal,
  timeout,
  dispatch,
) {
  const end = deferred();
  /** @type {string|undefined} */
  let turn;
  worker.marker = (event) => {
    if (event.sessionId !== sessionId || signal.aborted) return;
    if (event.type === "turn/start") turn = event.turn;
    if (event.type === "turn/end" && turn && turn === event.turn)
      end.resolve(event);
  };
  worker.cancelPrompt = () => {
    try {
      worker.rpc.write({ method: "session/cancel", params: { sessionId } });
    } catch {
      worker.fail();
    }
  };
  try {
    signal.throwIfAborted();
    dispatch?.();
    const result = await worker.rpc.request(
      "session/prompt",
      { sessionId, prompt: [{ type: "text", text }] },
      timeout,
    );
    const marker = await waitMarker(end.promise, signal);
    if (
      !marker ||
      marker.code ||
      !(
        (result?.stopReason === "end_turn" && marker.reason === "completed") ||
        (result?.stopReason === "max_tokens" && marker.reason === "max-tokens")
      )
    )
      throw Error("BACKEND_TURN_FAILED");
    return marker;
  } finally {
    worker.marker = undefined;
    worker.cancelPrompt = undefined;
  }
}
/** @param {Promise<unknown>} pending @param {AbortSignal} signal @returns {Promise<any>} */
export async function waitMarker(pending, signal) {
  signal.throwIfAborted();
  const limit = deferred();
  const timeout = setTimeout(() => limit.resolve(), 1500);
  const cancel = () => limit.resolve();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const event = await Promise.race([pending, limit.promise]);
    signal.throwIfAborted();
    return event;
  } finally {
    signal.removeEventListener("abort", cancel);
    clearTimeout(timeout);
  }
}
