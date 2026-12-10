// @ts-check
import { randomUUID } from "node:crypto";
import { inboxItemsOfProjections } from "../../vendor/dsh-qq/dsh-client.js";
import {
  projectWorkPrompt,
  projectWorkResult,
  projectWorkResumeRejected,
  workDeferred,
} from "./project-work-native.mjs";

const preset = "standard";
/** @typedef {Parameters<import("../../vendor/dsh-qq/dsh-client.js").NodeApiClient["sessions"]["create"]>[0]["sessionId"]} NativeSessionId */

/** @param {string} id @returns {NonNullable<NativeSessionId>} */
function workSessionId(id) {
  if (!/^session-[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id))
    throw Error("PROJECT_WORK_RESULT_INVALID");
  return /** @type {NonNullable<NativeSessionId>} */ (id);
}

/** @param {any} response */
function value(response) {
  if (!response?.result?.ok) throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
  return response.result.value;
}

/** @param {any} snapshot @param {string} sessionId @param {string} [cwd] */
function snapshotBusy(snapshot, sessionId, cwd) {
  const { header, records, projections } = snapshot;
  const lanes = projections?.values?.inbox;
  if (
    header?.id !== sessionId ||
    (cwd !== undefined && header.cwd !== cwd) ||
    header.agentPreset !== preset ||
    !Array.isArray(records) ||
    !["next-turn", "next-step"].every((lane) => Array.isArray(lanes?.[lane]))
  )
    throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
  const terminal = records.findLast(({ event }) =>
    ["turn/start", "turn/end"].includes(event.type),
  )?.event.type;
  if (lanes["next-turn"].length || lanes["next-step"].length) return true;
  if (terminal) return terminal === "turn/start";
  return records.length || snapshot.hasMore ? undefined : false;
}

/**
 * @param {import("../../vendor/dsh-qq/dsh-client.js").NodeApiClient} client
 * @param {NonNullable<NativeSessionId>} session
 * @param {AbortSignal} signal
 * @param {string} [cwd]
 */
async function sessionBusy(client, session, signal, cwd) {
  // The full session list reports the host's live running flag and inbox.
  const { items } = value(await client.sessions.list({}, signal));
  const row = items.find(
    (/** @type {{sessionId: string}} */ item) => item.sessionId === session,
  );
  if (!row) return false;
  if (
    typeof row.running !== "boolean" ||
    (cwd !== undefined && row.cwd !== cwd) ||
    (row.agentPreset !== undefined && row.agentPreset !== preset)
  )
    throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
  return (
    row.running || inboxItemsOfProjections(row.projections?.values).length > 0
  );
}

/**
 * @param {import("../../vendor/dsh-qq/dsh-client.js").NodeApiClient} client
 * @param {string} sessionId
 * @param {AbortSignal} signal
 * @param {string} [cwd]
 */
export async function stopDshProjectWork(client, sessionId, signal, cwd) {
  const session = workSessionId(sessionId);
  await client.stopSessionWork(session, { signal });
  if (await sessionBusy(client, session, signal, cwd))
    throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
}

export class DshProjectWork {
  busyResume = false;

  /**
   * @param {import("../../vendor/dsh-qq/dsh-client.js").NodeApiClient} client
   * @param {string} cwd
   * @param {string} [model]
   * @param {string} [provider]
   * @param {string} [effort]
   */
  constructor(client, cwd, model, provider, effort) {
    this.client = client;
    this.cwd = cwd;
    this.model = model;
    this.provider = provider;
    this.effort = effort;
  }

  /** @param {AbortSignal} signal */
  async create(signal) {
    const { workspace } = value(
      await this.client.workspace.create({ path: this.cwd }, signal),
    );
    const sessionId = workSessionId(`session-${randomUUID()}`);
    const created = value(
      await this.client.sessions.create({
        workspaceId: workspace.workspaceId,
        agentPreset: preset,
        sessionId,
      }),
    );
    if (created.sessionId !== sessionId)
      throw Error("PROJECT_WORK_RESULT_INVALID");
    return sessionId;
  }

  /** @param {import("./project-work-native.mjs").ProjectWorkOptions} options */
  async run(options) {
    const { signal } = options;
    signal.throwIfAborted();
    const resumed = !!options.session;
    const sessionId = options.session
      ? workSessionId(options.session)
      : await this.create(signal);
    this.session = sessionId;
    const prompt = projectWorkPrompt(options);
    let observing, turn, output;
    let dispatched = false;
    const stream = new AbortController();
    const streamSignal = AbortSignal.any([stream.signal, signal]);
    /** @type {ReturnType<typeof workDeferred<void>>} */
    const ready = workDeferred();
    const openingTimer = setTimeout(
      () => ready.reject(Error("PROJECT_WORK_BACKEND_UNSUPPORTED")),
      8000,
    );
    this.client.events.follow(sessionId);
    const events = (async () => {
      for await (const frame of this.client.events.mux({}, streamSignal)) {
        const p = frame.payload;
        if (p?.sessionId !== sessionId) continue;
        if (p.type === "stream/error") {
          if (resumed && !dispatched && p.error?.code === "session/not-found")
            throw projectWorkResumeRejected();
          throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
        }
        if (p.type === "session/snapshot") {
          if (dispatched) throw Error("PROJECT_WORK_RESULT_INVALID");
          const busy = snapshotBusy(p.snapshot, sessionId, this.cwd);
          if (
            busy ??
            (await sessionBusy(this.client, sessionId, streamSignal, this.cwd))
          ) {
            if (resumed) {
              this.busyResume = true;
              options.onSession?.(sessionId);
              throw projectWorkResumeRejected();
            }
            throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
          }
          ready.resolve();
          continue;
        }
        if (!dispatched || p.type !== "session/event") continue;
        const { type, data } = p.event;
        if (type === "turn/start") observing = data.turn;
        if (
          type === "user/message" &&
          observing !== undefined &&
          turn === undefined &&
          data.source?.kind === "user" &&
          data.content?.length === 1 &&
          data.content[0].type === "text" &&
          data.content[0].text === prompt
        )
          turn = observing;
        if (type === "turn/end" && data.turn === observing)
          observing = undefined;
        if (turn === undefined || data.turn !== turn) continue;
        if (type === "assistant/message" && !data.interrupted)
          output = data.message.content
            .filter((/** @type {{type:string}} */ part) => part.type === "text")
            .map((/** @type {{text:string}} */ part) => part.text)
            .join("");
        if (type === "turn/end") {
          if (!["completed", "done", "stop"].includes(data.reason?.kind))
            throw Error("PROJECT_WORK_RESULT_INVALID");
          return projectWorkResult(output, sessionId);
        }
      }
      throw Error("PROJECT_WORK_RESULT_INVALID");
    })();
    events.catch((error) => ready.reject(error));
    try {
      await ready.promise;
      clearTimeout(openingTimer);
      if (this.model) {
        const { selected } = value(
          await this.client.sessions.selectModel(
            {
              sessionId,
              model: this.model,
              reasoningEffort: this.effort || undefined,
              // The SDK derives the provider when it is omitted.
              provider: /** @type {string} */ (this.provider || undefined),
            },
            signal,
          ),
        );
        if (
          selected?.model !== this.model ||
          (this.provider && selected.provider !== this.provider)
        )
          throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
      }
      signal.throwIfAborted();
      options.onSession?.(sessionId);
      dispatched = true;
      // Keep the real admission receipt even when the caller stops waiting.
      this.admission = this.client.sessions.prompt({
        sessionId,
        mode: "queue",
        content: [{ type: "text", text: prompt }],
      });
      value(await this.admission);
      const completed = await events;
      this.completed = true;
      return completed;
    } finally {
      clearTimeout(openingTimer);
      stream.abort();
      this.client.events.forget(sessionId);
    }
  }

  async interrupt() {
    const session = this.session;
    if (!this.completed && session && (this.admission || this.busyResume)) {
      await this.admission?.catch(() => {});
      // A late admission must still get a fresh native cancellation budget.
      await stopDshProjectWork(
        this.client,
        session,
        AbortSignal.timeout(8000),
        this.cwd,
      );
    }
  }
}
