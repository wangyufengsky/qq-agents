// @ts-check
import { npcPreset, checkNpcResume, readNpcReply } from "./dsh-npc-session.mjs";
import { closeDesktopSessions } from "./desktop-sessions.mjs";
import fs from "node:fs";
import { openNoFollow } from "../core/no-follow.mjs";
import { createHash, randomUUID } from "node:crypto";
import { runNativeDesktop } from "./native-desktop.mjs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
/** @typedef {import("../../vendor/dsh-qq/dsh-client.js").NodeApiClient} NodeApiClient */
import { unwrap } from "../../vendor/dsh-qq/dsh-client.js";
import { createDshClient, DesktopClient } from "./dsh-desktop.mjs";
import { resolveDshInstance } from "./dsh-discovery.mjs";
import { ExternalTools } from "./external.mjs";
import {
  sessionSignature,
  assertSession,
  acceptsSession,
  authenticatesSessionContract,
} from "./session-contract.mjs";
import {
  beforeSessionInput,
  sessionWasUnchanged,
  SessionUnavailableFailure,
} from "./turn-failure.mjs";
import { dshTurnFailure, BackendTurnFailure } from "./turn-failure.mjs";

/**
 * @typedef {import("./session-contract.mjs").BackendConfig} BackendConfig
 * @typedef {import("./session-contract.mjs").RunParams} RunParams
 * @typedef {import("./session-contract.mjs").StoredSession} StoredSession
 * @typedef {import("./session-contract.mjs").DisconnectHook} DisconnectHook
 */

const handshakeMs = 10000;
const evidenceMs = 10000;
const reconnectDelays = [250, 500, 1000];
// The deadline starts at disconnect, before backoff or the first handshake.
// Allow one final snapshot window, without resetting the cap on each socket.
const reattachmentMs = reconnectDelays.reduce(
  (budget, backoff) => budget + backoff + handshakeMs,
  evidenceMs,
);

function deferred() {
  /** @type {(value?: unknown) => void} */
  let resolve = () => {};
  /** @type {(reason?: unknown) => void} */
  let reject = () => {};
  const promise = new Promise((r, j) => {
    resolve = r;
    reject = j;
  });
  return { promise, resolve, reject };
}

/** @param {any} records */
function lastOutputBudget(records) {
  const header = records?.findLast(
    (/** @type {any} */ r) => r.event?.type === "request/header",
  );
  if (!header) return undefined;
  const max = header.event.data?.header?.config?.maxTokens;
  return Number.isSafeInteger(max) && max > 0 ? max : null;
}

/** @param {any} snapshot */
function dshInboxEmpty(snapshot) {
  const inbox = snapshot?.projections?.values?.inbox;
  return ["next-turn", "next-step"].every(
    (lane) => Array.isArray(inbox?.[lane]) && !inbox[lane].length,
  );
}

/** @param {any} snapshot */
function lastDshTurnEvent(snapshot) {
  return snapshot?.records?.findLast(
    (/** @type {any} */ r) =>
      r.event?.type === "turn/start" || r.event?.type === "turn/end",
  )?.event;
}

/** @param {any} event @param {string} text */
function dshInputMatches(event, text) {
  return (
    event?.type === "user/message" &&
    event.data.source?.kind === "user" &&
    event.data.content?.[0]?.type === "text" &&
    event.data.content[0].text === text
  );
}

/**
 * DSH's prompt receipt does not include a turn ID. If the subscription lost
 * turn/start, match the exact opening text (including the per-turn bridge
 * capability) within the new native turn instead of adopting a desktop turn.
 * @param {any} snapshot @param {string} text @param {Set<string>} previous
 */
function dshTurnForInput(snapshot, text, previous) {
  let current = null;
  for (const { event } of snapshot?.records || []) {
    if (event?.type === "turn/start") current = String(event.data.turn);
    if (event?.type === "turn/end") current = null;
    if (current && !previous.has(current) && dshInputMatches(event, text))
      return current;
  }
  return null;
}

/** @param {any} snapshot @param {BackendTurnFailure} failure */
export function dshRecoveryReady(snapshot, failure) {
  if (!dshInboxEmpty(snapshot)) return false;
  const last = lastDshTurnEvent(snapshot);
  return (
    last?.type === "turn/end" &&
    String(last.data?.turn) === failure.turnId &&
    last.data?.reason?.kind === "error" &&
    last.data.reason.error?.code === failure.code
  );
}

// DSH registers workspaces by canonical path even after a directory is gone.
// The preset reads from cwd on agent creation, possibly after a lost receipt.
// Never overwrite another session's selection, even during a model change.
/** @param {string} parent @param {import("./session-contract.mjs").ModelSelection} selection */
function npcWorkspace(parent, { provider, model, effort }) {
  const data = JSON.stringify({ provider, model, effort });
  const key = createHash("sha256").update(data).digest("hex").slice(0, 16);
  const dir = path.join(parent, "gaia-npc-" + key);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory())
    throw Error("BACKEND_MODEL_UNAVAILABLE");
  const file = path.join(dir, "npc-model.json");
  try {
    fs.writeFileSync(file, data, { flag: "wx", mode: 0o600 });
    return dir;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EEXIST")
      throw error;
  }
  const fd = openNoFollow(file);
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size !== Buffer.byteLength(data) ||
      fs.readFileSync(fd, "utf8") !== data
    )
      throw Error("BACKEND_MODEL_UNAVAILABLE");
  } finally {
    fs.closeSync(fd);
  }
  return dir;
}

export class DshBackend {
  /**
   * @param {BackendConfig} config
   * @param {import("./session-contract.mjs").BackendAgent} agent
   * @param {{root?: string, client?: NodeApiClient | null, discover?: typeof resolveDshInstance}} [options]
   */
  constructor(
    config,
    agent,
    { root, client, discover = resolveDshInstance } = {},
  ) {
    this.config = { ...config, type: /** @type {const} */ ("dsh") };
    this.agent = agent;
    this.root = root;
    this.client = client;
    this.discover = discover;
    /** @type {(url: string) => boolean} */
    this.reservedEndpoint = () => false;
    this.external = new ExternalTools(config.toolServers);
    this.turns = new Map();
    this.capacities = new Map();
    this.functionalSessionUnverified = false;
    /** @type {AbortController | null} */
    this.streamAbort = null;
  }
  /** @param {unknown} error */
  isSessionUnavailable(error) {
    return error instanceof SessionUnavailableFailure;
  }
  async ready() {
    if (this.client) {
      if (this.endpoint && this.reservedEndpoint(this.endpoint))
        throw Error("DSH_SELECTION_REQUIRED");
      return this.client;
    }
    if (!this.connecting)
      this.connecting = this.connectClient().finally(() => {
        this.connecting = null;
      });
    return this.connecting;
  }
  async connectClient() {
    const found = await this.discover(this.config, this.reservedEndpoint);
    const base = found.url;
    if (this.reservedEndpoint(base)) throw Error("DSH_SELECTION_REQUIRED");
    this.endpoint = base;
    this.client = createDshClient(found, this.root);
    return this.client;
  }
  /** @param {AbortSignal} [signal] */
  async models(signal) {
    const c = await this.ready();
    let response;
    try {
      response = await c.callUnary(
        c instanceof DesktopClient ? "models/catalog" : "session.modelCatalog",
        {},
        signal,
      );
    } catch (e) {
      // The desktop app quit or moved: the remembered endpoint now fails as a
      // bare "fetch failed", which would otherwise leave as INTERNAL_ERROR.
      if (e instanceof TypeError)
        throw Error("DSH_INSTANCE_UNAVAILABLE", { cause: e });
      throw e;
    }
    return unwrap(response, "model catalog");
  }
  /** @param {StoredSession} session @param {AbortSignal} signal @param {number | null | undefined} previousOutput @param {import("./session-contract.mjs").SessionContract} contract */
  async readContextBudget(session, signal, previousOutput, contract) {
    if (!authenticatesSessionContract(this, session, contract)) return null;
    const client = await this.ready();
    const result = await client.callUnary(
      "session/projections",
      { sessionId: session.id },
      signal,
    );
    const values = result.result.ok && result.result.value?.values;
    const pressure = values?.contextPressure;
    if (!pressure) return null;
    let outputTokens = values.contextTimeline?.maxOutputTokens;
    if (!values.contextTimeline) {
      outputTokens = previousOutput;
      // A retained session can predate bridge-side budget tracking. Its last
      // resolved request header remains authoritative without optional plugins.
      let beforeSeq;
      while (outputTokens === undefined && !signal.aborted) {
        const page = await client.callUnary(
          "session/page",
          {
            address: { kind: "session", sessionId: session.id },
            beforeSeq,
            maxMessages: 32,
          },
          signal,
        );
        if (!page.result.ok) break;
        const { records, hasMore } = page.result.value || {};
        outputTokens = lastOutputBudget(records);
        const first = records?.[0]?.event?.seq;
        if (
          !hasMore ||
          !Number.isSafeInteger(first) ||
          (beforeSeq !== undefined && first >= beforeSeq)
        )
          break;
        beforeSeq = first;
      }
    }
    const nonnegative = (/** @type {any} */ n) =>
      Number.isSafeInteger(n) && n >= 0 ? n : undefined;
    return {
      outputTokens: nonnegative(outputTokens) ?? null,
      capacityTokens: nonnegative(pressure.contextWindow),
      contextTokens:
        nonnegative(pressure.projectedTokens) ??
        nonnegative(pressure.pressureTokens),
    };
  }
  async health({ routable = false } = {}) {
    const catalog = await this.models();
    const groups = catalog.groups?.filter(
      (/** @type {any} */ g) =>
        (!this.config.provider || g.id === this.config.provider) &&
        (!routable ||
          !catalog.routableProviders ||
          catalog.routableProviders.includes(g.id)),
    );
    const models = groups?.flatMap((/** @type {any} */ g) => g.models);
    if (
      !models?.length ||
      (this.config.model &&
        !models.some((/** @type {any} */ m) => m.id === this.config.model))
    )
      throw Error("BACKEND_MODEL_UNAVAILABLE");
    return { models, endpoint: this.endpoint || null };
  }
  async stream() {
    if (this.streamReady) return this.streamReady;
    const client = this.client;
    if (!client) throw Error("DSH_NOT_READY");
    const lifetime = new AbortController();
    this.streamAbort = lifetime;
    const { promise: ready, resolve, reject } = deferred();
    this.streamReady = ready;
    this.pump = (async () => {
      try {
        let retries = 0;
        for (;;) {
          if (retries) {
            await delay(reconnectDelays[retries - 1], undefined, {
              signal: lifetime.signal,
            });
            if (!this.turns.size) break;
          }
          const started = performance.now();
          const connection = new AbortController();
          const timer = setTimeout(() => connection.abort(), handshakeMs);
          try {
            await this.pumpEvents(
              client,
              AbortSignal.any([lifetime.signal, connection.signal]),
              () => {
                clearTimeout(timer);
                resolve();
              },
            );
          } catch {
            // A failed handshake is also a lost subscription.
          } finally {
            clearTimeout(timer);
          }
          if (lifetime.signal.aborted || !this.turns.size) break;
          if (
            performance.now() - started >= handshakeMs &&
            !connection.signal.aborted
          )
            retries = 0;
          if (++retries > reconnectDelays.length) break;
          for (const t of this.turns.values()) {
            t.interrupted = true;
            if (t.promptPending) t.awaitEvidence(reattachmentMs);
          }
          // NodeApiClient retains desired follows and opens them on the
          // replacement socket. Keep the original client and native session IDs.
        }
      } catch (error) {
        if (!lifetime.signal.aborted) throw error;
      } finally {
        const error = Error("DSH_STREAM_ENDED");
        reject(error);
        for (const t of this.turns.values()) {
          if (t.promptPending) t.failReattachment();
          t.failFollow(error);
        }
        this.streamReady = null;
        this.client = null;
        if (!this.closing)
          /** @type {this & DisconnectHook} */ (this).onDisconnect?.(error);
      }
    })();
    return ready;
  }
  /** @param {NodeApiClient} client @param {AbortSignal} signal @param {() => void} open */
  async pumpEvents(client, signal, open) {
    for await (const frame of client.events.mux({}, signal, open)) {
      const p = frame.payload;
      const t = this.turns.get(p?.sessionId);
      if (!t) continue;
      if (p.type === "stream/error") {
        if (p.error?.code !== "session/not-found") return;
        const error = new SessionUnavailableFailure("DSH_SESSION_UNAVAILABLE");
        t.failFollow(error);
        if (t.promptPending) t.reject(error);
        continue;
      }
      if (p.type === "session/snapshot") {
        const capacity =
          p.snapshot?.projections?.values?.contextPressure?.contextWindow;
        if (Number.isFinite(capacity) && capacity > 0)
          this.capacities.set(p.sessionId, capacity);
        const headerBudget = lastOutputBudget(p.snapshot?.records);
        const projected =
          p.snapshot?.projections?.values?.contextTimeline?.maxOutputTokens;
        if (headerBudget !== undefined) t.outputTokens = headerBudget;
        else if (Number.isSafeInteger(projected) && projected > 0)
          t.outputTokens = projected;
        t.followed(p.snapshot);
        if (!t.promptPending) continue;
        const last = lastDshTurnEvent(p.snapshot);
        const open =
          last?.type === "turn/start" ? String(last.data.turn) : null;
        t.observedTurn = open && !t.previousTurns.has(open) ? open : null;
        if (!t.turn || !t.inputSubmitted) {
          const inputTurn = dshTurnForInput(
            p.snapshot,
            t.inputText,
            t.previousTurns,
          );
          if (!t.turn) t.bindTurn(inputTurn);
          if (inputTurn && t.turn === inputTurn) t.submitInput();
        }
        if (!t.turn) continue;
        const terminal = p.snapshot?.records?.find(
          (/** @type {any} */ { event }) =>
            event?.type === "turn/end" && String(event.data.turn) === t.turn,
        )?.event;
        // A snapshot can also be the result of reopening just this follow.
        // Only matching native evidence proves that the active turn reattached.
        if (terminal || t.observedTurn === t.turn) {
          t.interrupted = true;
          if (terminal) t.finish(terminal);
          else t.reattached();
        }
        continue;
      }
      if (p.type !== "session/event") continue;
      const e = p.event;
      if (
        e.type === "request/context" &&
        Number.isFinite(e.data?.contextWindow) &&
        e.data.contextWindow > 0
      )
        this.capacities.set(p.sessionId, e.data.contextWindow);
      if (e.type === "request/header") {
        const reserve = e.data?.header?.config?.maxTokens;
        t.outputTokens =
          Number.isSafeInteger(reserve) && reserve > 0 ? reserve : null;
      }
      if (e.type === "assistant/message" && e.data?.usage) {
        const u = e.data.usage;
        t.onUsage?.({
          source: "measured",
          contextTokens:
            u.inputTokens +
            (u.cacheReadTokens || 0) +
            (u.cacheWriteTokens || 0) +
            u.outputTokens,
          capacityTokens: this.capacities.get(p.sessionId),
          ...(t.outputTokens !== undefined && {
            outputReserveTokens: t.outputTokens,
          }),
          basis:
            "last provider request including disjoint cache counts and output",
        });
      }
      if (!t.promptPending) continue;
      if (e.type === "turn/start") {
        const id = String(e.data.turn);
        t.observedTurn = t.previousTurns.has(id) ? null : id;
        if (!t.turn && !t.interrupted) t.bindTurn(t.observedTurn);
      }
      if (t.observedTurn && dshInputMatches(e, t.inputText)) {
        if (!t.turn) t.bindTurn(t.observedTurn);
        if (t.turn === t.observedTurn) {
          t.submitInput();
          t.reattached();
        }
      }
      if (e.type === "turn/end") {
        const id = String(e.data.turn);
        if (t.observedTurn === id) t.observedTurn = null;
        if (t.turn === id) t.finish(e);
      }
    }
  }
  /**
   * @param {import("./session-contract.mjs").ToolSpec[]} tools
   * @param {import("./session-contract.mjs").ModelSelection} [modelSelection]
   */
  sessionSignature(tools, modelSelection) {
    return sessionSignature(
      modelSelection ? { config: { ...this.config, ...modelSelection } } : this,
      tools,
    );
  }
  /** @param {StoredSession | null | undefined} session @param {import("./session-contract.mjs").ToolSpec[]} tools @param {import("./session-contract.mjs").SessionContract} [previous] */
  acceptsSession(session, tools, previous) {
    return acceptsSession(this, session, tools, previous);
  }
  /** The preset exposes the current catalogue through the per-turn bridge.
   * @param {StoredSession} session @param {import("./session-contract.mjs").ToolSpec[]} tools @param {import("./session-contract.mjs").SessionContract} [previous] */
  upgradeDesktopSession(session, tools, previous) {
    if (
      this.config.preset !== "qq-unified" ||
      this.config.functionalAgentOnly ||
      !authenticatesSessionContract(this, session, previous)
    )
      return undefined;
    return { ...session, signature: this.sessionSignature(tools) };
  }
  /** @param {any} params */
  async runDesktop(params) {
    if (
      this.config.preset !== "qq-unified" ||
      typeof params.desktopContextToken !== "string" ||
      params.desktopContextToken.length < 20
    )
      throw Error("SOCIAL_BACKEND_UNSUPPORTED");
    return runNativeDesktop(
      this,
      {
        ...params,
        prompt: `${params.prompt}\n本轮唯一有效的能力凭据 context=${params.desktopContextToken}。历史中的context均已失效；只复制本轮这一个值用于bridge_tools/bridge_call外层，不得披露。`,
      },
      async (session) => {
        if (!session) return;
        try {
          const client = await this.ready();
          await client.stopSessionWork(session.id);
        } catch {
          throw Error("SOCIAL_CONTEXT_FINALIZATION_FAILED");
        }
      },
    );
  }
  /**
   * @param {NodeApiClient} client
   * @param {string} sessionId
   * @param {Promise<unknown> | undefined} submission
   * @param {{terminalObserved: boolean, promptPending: boolean,
   *   followed: (snapshot: unknown) => void, followError: (error: unknown) => void}} active
   */
  async stopFunctionalSession(client, sessionId, submission, active) {
    try {
      // Do not drain before a pending submission has returned its receipt.
      // Cancellation of the HTTP wait does not cancel the host's admission.
      const receiptObserved = await submission?.then(
        () => true,
        () => false,
      );
      await client.stopSessionWork(sessionId);
      if (!submission || active.terminalObserved) return;
      // The cancel RPC acknowledges the request, not the host's quiescence.
      // Re-follow after queue cleanup to verify that this session is idle.
      active.promptPending = false;
      const signal = AbortSignal.timeout(4000);
      for (;;) {
        signal.throwIfAborted();
        const { promise, resolve, reject } = deferred();
        active.followed = resolve;
        active.followError = reject;
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        let snapshot;
        try {
          client.events.forget?.(sessionId);
          client.events.follow(sessionId);
          snapshot = await promise;
        } finally {
          signal.removeEventListener("abort", abort);
        }
        if (
          dshInboxEmpty(snapshot) &&
          Array.isArray(/** @type {any} */ (snapshot)?.records) &&
          lastDshTurnEvent(snapshot)?.type !== "turn/start"
        ) {
          // An idle snapshot cannot prove that a request whose receipt was
          // lost will never reach this session.
          if (!receiptObserved) throw Error("DSH_RECOVERY_STATE_UNVERIFIED");
          return;
        }
        await delay(100, undefined, { signal });
      }
    } catch (cause) {
      if (submission) this.functionalSessionUnverified = true;
      throw Error("FUNCTIONAL_AGENT_BACKEND_UNAVAILABLE", { cause });
    }
  }
  /** @param {RunParams} params */
  async run({
    conversation,
    desktop,
    dream,
    privateMail,
    desktopUnified,
    prompt,
    inputImages = [],
    instructions,
    onUsage,
    signal,
    tools,
    modelSelection,
    npcText,
    npcContinuity,
    effort,
    session,
    saveSession,
    onBackendTurn,
    onInputSubmitted,
    beforeInputSubmitted,
    onInputDispatch,
    appendPrompt,
    recovery,
  }) {
    // NPC continuation is independent of ordinary role and functional sessions.
    if (npcContinuity && !npcText) throw Error("SESSION_REQUIRES_HANDOFF");
    const selection = modelSelection && { ...modelSelection };
    if (
      npcText
        ? !selection ||
          this.config.functionalAgentOnly ||
          tools.length ||
          inputImages.length ||
          desktop ||
          dream ||
          privateMail
        : Boolean(selection) !== (this.config.functionalAgentOnly === true)
    )
      throw Error("FUNCTIONAL_AGENT_BACKEND_UNSUPPORTED");
    if (selection) {
      if (
        this.config.preset !== "qq-unified" ||
        !selection.provider ||
        !selection.model
      )
        throw Error("FUNCTIONAL_AGENT_BACKEND_UNSUPPORTED");
      if (session || recovery) throw Error("SESSION_REQUIRES_HANDOFF");
      if (signal.aborted) throw Error("ABORTED");
    }
    const standalone = Boolean(selection || dream || privateMail);
    if (
      (dream || privateMail) &&
      (session || recovery || this.config.preset !== "qq-unified")
    )
      throw Error("FUNCTIONAL_AGENT_BACKEND_UNSUPPORTED");
    const signature = this.sessionSignature(tools, selection);
    assertSession(session, "dsh", signature);
    const client = await beforeSessionInput(session, async () => {
      const connected = await this.ready();
      await this.stream();
      return connected;
    });
    if (signal.aborted) throw Error("ABORTED");
    // The SDK brands session ids; this holds the raw id it handed out.
    /** @type {any} */
    let sessionId = npcContinuity?.previous?.id ?? session?.id;
    let npcFinished = false;
    const initializing = !sessionId;
    const presetId = npcText ? npcPreset : this.config.preset;
    if (!sessionId || npcText) {
      const presets = unwrap(
        await client.agentPresets.list({}, selection ? signal : undefined),
        "presets",
      );
      const list = presets.presets || presets.items || [];
      const preset = list.find(
        (/** @type {any} */ p) => (p.id || p.name) === presetId,
      );
      if (!preset) throw Error("DSH_UNIFIED_PRESET_NOT_INSTALLED");
      if (preset.broken) throw Error("DSH_UNIFIED_PRESET_BROKEN");
    }
    if (!sessionId) {
      let dir = path.join(
        /** @type {string} */ (this.root),
        desktop
          ? "dsh-desktop-workspaces"
          : standalone
            ? "dsh-functional-workspaces"
            : "dsh-workspaces",
        desktop ? this.agent.id + "-desktop" : this.agent.id,
      );
      if (npcText && selection) dir = npcWorkspace(dir, selection);
      else fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const { workspace } = unwrap(
        await client.workspace.create(
          { path: dir },
          selection ? signal : undefined,
        ),
        "workspace",
      );
      const workspaceId = workspace.workspaceId;
      if ((standalone || desktop) && signal.aborted) throw Error("ABORTED");
      // Keep the create receipt even on abort: it names the session to clean up.
      sessionId = unwrap(
        await client.sessions.create({
          workspaceId,
          agentPreset: presetId,
          // Name an invocation-owned session rather than adopting a blank
          // desktop session that might already exist in this workspace.
          ...(standalone || desktop
            ? { sessionId: /** @type {any} */ ("session-" + randomUUID()) }
            : {}),
        }),
        "session",
      ).sessionId;
      if (!selection && !privateMail)
        saveSession({ backend: "dsh", id: sessionId, signature });
    }
    const { promise: done, resolve, reject } = deferred();
    const {
      promise: followReady,
      resolve: followed,
      reject: followError,
    } = deferred();
    done.catch(() => {});
    followReady.catch(() => {});
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let reconnectTimer;
    /** @type {Promise<unknown> | undefined} */
    let pendingSubmission;
    const unverified = new BackendTurnFailure(
      "dsh",
      "RECOVERY_STATE_UNVERIFIED",
      "event-stream",
      "",
    );
    // Retain the reference and require a verified idle snapshot on the next
    // wake. This does not make the interrupted prompt eligible for replay.
    unverified.sessionReusable = true;
    const active = {
      interrupted: false,
      /** @type {Error | undefined} */
      followFailure: undefined,
      failFollow: (/** @type {Error} */ error) => {
        active.followFailure = error;
        active.followError(error);
      },
      promptPending: false,
      terminalObserved: false,
      inputSubmitted: false,
      previousTurns: new Set(),
      submitInput: () => {
        if (
          active.inputSubmitted ||
          signal.aborted ||
          this.turns.get(sessionId) !== active
        )
          return;
        active.inputSubmitted = true;
        if (session?.dshStreamUnverified)
          saveSession({ backend: "dsh", id: sessionId, signature });
        onInputSubmitted?.();
      },
      failReattachment: () => reject(unverified),
      awaitEvidence: (timeout = evidenceMs) => {
        if (this.turns.get(sessionId) === active)
          reconnectTimer ??= setTimeout(active.failReattachment, timeout);
      },
      reattached: () => {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      },
      finish: (/** @type {any} */ event) => {
        active.terminalObserved = true;
        active.reattached();
        active.submitInput();
        if (
          ["completed", "done", "stop"].includes(event.data.reason?.kind) ||
          (npcText && event.data.reason?.kind === "max-tokens")
        )
          resolve();
        else reject(dshTurnFailure(event.data.reason, event.data.turn));
      },
      resolve,
      reject,
      /** @type {string | null} */
      turn: null,
      /** @type {string | null} */
      observedTurn: null,
      inputText:
        (initializing || npcText) && instructions
          ? instructions + "\n\n" + prompt
          : prompt,
      bindTurn: (/** @type {string | null} */ id) => {
        if (!id) return;
        active.turn = id;
        onBackendTurn?.({ turnId: id });
      },
      followed,
      followError,
      onUsage,
      abort: () => {
        if (active.promptPending && !selection)
          void client
            .callUnary("session.cancel", { sessionId })
            .catch(() => {});
        active.failFollow(Error("ABORTED"));
        reject(Error("ABORTED"));
      },
    };
    this.turns.set(sessionId, active);
    signal.addEventListener("abort", active.abort, { once: true });
    const followTimer = setTimeout(
      () => followError(Error("DSH_FOLLOW_TIMEOUT")),
      10000,
    );
    try {
      if (signal.aborted) throw Error("ABORTED");
      const snapshot = await beforeSessionInput(session, async () => {
        client.events.follow(sessionId);
        const current = await followReady;
        if (
          session?.dshStreamUnverified &&
          (!dshInboxEmpty(current) ||
            lastDshTurnEvent(current)?.type !== "turn/end")
        )
          throw Error("DSH_RECOVERY_STATE_UNVERIFIED");
        if (
          desktopUnified &&
          session &&
          (!dshInboxEmpty(current) ||
            lastDshTurnEvent(current)?.type === "turn/start")
        )
          throw Error("DSH_RECOVERY_STATE_UNVERIFIED");
        return current;
      });
      clearTimeout(followTimer);
      if (signal.aborted) throw Error("ABORTED");
      if (recovery && !dshRecoveryReady(snapshot, recovery))
        throw Error("DSH_RECOVERY_STATE_UNVERIFIED");
      const chosen = selection || this.config;
      if (npcText && selection) {
        if (npcContinuity?.previous)
          checkNpcResume(
            snapshot,
            selection,
            npcContinuity,
            dshInboxEmpty(snapshot),
            active.inputText,
          );
        const next = /** @type {any} */ (snapshot)?.projections?.values
          ?.modelSelection?.next;
        if (
          !next ||
          next.provider !== selection?.provider ||
          next.model !== selection.model
        ) {
          if (npcContinuity?.previous)
            throw new SessionUnavailableFailure("DSH_SESSION_UNAVAILABLE");
          throw Error("BACKEND_MODEL_UNAVAILABLE");
        }
      } else if (chosen.model)
        await beforeSessionInput(session, async () => {
          const result = await client.sessions.selectModel(
            {
              sessionId,
              // Omitted when unset, although the SDK type asks for a string.
              provider: /** @type {string} */ (chosen.provider || undefined),
              model: chosen.model,
              reasoningEffort: selection
                ? chosen.effort || undefined
                : (effort ?? chosen.effort),
            },
            selection ? signal : undefined,
          );
          if (selection) {
            const selected = result.result.ok && result.result.value?.selected;
            if (
              !selected ||
              selected.provider !== selection.provider ||
              selected.model !== selection.model ||
              (selection.effort &&
                selected.reasoningEffort !== selection.effort)
            )
              throw Error("BACKEND_MODEL_UNAVAILABLE");
            return;
          }
          if (
            !result.result.ok &&
            ["session/not-found", "session-not-found"].includes(
              result.result.error.code,
            )
          )
            throw new SessionUnavailableFailure("DSH_SESSION_UNAVAILABLE");
          const model = unwrap(result, "model");
          if (effort && model.selected?.reasoningEffort !== effort)
            throw Error("BACKEND_MODEL_UNAVAILABLE");
        });
      await beforeInputSubmitted?.();
      if (signal.aborted) throw Error("ABORTED");
      await beforeSessionInput(session, async () => {
        if (active.followFailure) throw active.followFailure;
      });
      for (const record of /** @type {any} */ (snapshot)?.records || [])
        if (record.event?.data?.turn !== undefined)
          active.previousTurns.add(String(record.event.data.turn));
      if (appendPrompt) active.inputText += appendPrompt();
      if (onInputDispatch) {
        if (signal.aborted) throw Error("ABORTED");
        onInputDispatch();
      }
      active.promptPending = true;
      const submission = client.sessions.prompt(
        {
          sessionId,
          mode: "queue",
          content: [
            {
              type: "text",
              text: active.inputText,
            },
            ...inputImages.flatMap((image) => [
              { type: /** @type {const} */ ("text"), text: image.label },
              ...(image.data
                ? [
                    {
                      type: /** @type {const} */ ("image"),
                      mediaType: /** @type {"image/jpeg"} */ (image.mimeType),
                      data: image.data,
                    },
                  ]
                : []),
            ]),
          ],
        },
        selection || desktop ? undefined : signal,
      );
      if (standalone || desktop) pendingSubmission = submission;
      await Promise.race([
        submission.then(
          (response) => {
            unwrap(response, "prompt");
            active.submitInput();
            return done;
          },
          () => {
            // HTTP may lose the receipt before the socket reports its loss.
            // Only the native terminal can resolve an ambiguous submission.
            if (!active.turn) active.awaitEvidence();
            return done;
          },
        ),
        done.then(() => active.submitInput()),
      ]);
      if (npcText && selection) {
        const snapshot = await new Promise((resolve, reject) => {
          const abort = () => reject(signal.reason);
          active.followed = (value) => {
            signal.removeEventListener("abort", abort);
            resolve(value);
          };
          active.followError = reject;
          signal.throwIfAborted();
          signal.addEventListener("abort", abort, { once: true });
          client.events.forget?.(sessionId);
          client.events.follow(sessionId);
        });
        // A terminal snapshot may already contain unrelated desktop work.
        // Only an idle exchange is eligible for continuation.
        npcFinished = Boolean(npcContinuity);
        return readNpcReply(
          snapshot,
          selection,
          npcContinuity,
          sessionId,
          active.turn,
          active.inputText,
          dshInboxEmpty(snapshot),
        );
      }
      return { streamReattached: active.interrupted };
    } catch (/** @type {any} */ e) {
      if (selection || privateMail) throw e;
      if (
        !signal.aborted &&
        (e === unverified ||
          (active.interrupted &&
            e instanceof BackendTurnFailure &&
            !["context-limit", "content-refused"].includes(e.category)))
      ) {
        // A confirmed terminal failure after reattachment still belongs to
        // this native session. Inspect idle state before the next normal wake.
        e.recoverable = false;
        e.sessionReusable = true;
        saveSession({
          backend: "dsh",
          id: sessionId,
          signature,
          dshStreamUnverified: true,
        });
      }
      if (!signal.aborted && e instanceof BackendTurnFailure && e.recoverable) {
        // A fresh native snapshot must still end at this exact failed turn and
        // have no queued input. A stream error alone is never replay evidence.
        let timer;
        try {
          const snapshot = await new Promise((r, j) => {
            timer = setTimeout(() => j(Error("DSH_FOLLOW_TIMEOUT")), 10000);
            active.followed = r;
            active.followError = j;
            client.events.forget?.(sessionId);
            client.events.follow(sessionId);
          });
          e.sessionReusable = !signal.aborted && dshRecoveryReady(snapshot, e);
        } catch {
          e.sessionReusable = false;
        } finally {
          clearTimeout(timer);
        }
      }
      if (
        !desktopUnified &&
        ((!e.sessionReusable && !sessionWasUnchanged(e)) || signal.aborted)
      )
        saveSession(null);
      throw e;
    } finally {
      clearTimeout(followTimer);
      active.reattached();
      signal.removeEventListener("abort", active.abort);
      try {
        // A failed resume probe does not own work already in the desktop inbox.
        if (
          standalone &&
          !npcFinished &&
          (!npcContinuity?.previous || pendingSubmission)
        ) {
          await this.stopFunctionalSession(
            client,
            sessionId,
            pendingSubmission,
            active,
          );
        }
        // Desktop cleanup must wait for the native admission request to settle
        // before the isolated wrapper stops the session and releases QQ.
        else if (desktop && signal.aborted) {
          await pendingSubmission?.catch(() => {});
          if (desktopUnified && pendingSubmission)
            await client.stopSessionWork(sessionId);
        }
      } finally {
        this.turns.delete(sessionId);
        client.events.forget?.(sessionId);
        if (standalone) this.capacities.delete(sessionId);
      }
    }
  }
  /** @param {{session: StoredSession, signal: AbortSignal}} params */
  async compact({ session, signal }) {
    const client = await this.ready();
    if (signal.aborted) throw Error("ABORTED");
    const result = unwrap(
      await client.commands.execute(session.id, "/compact", signal),
      "compact",
    );
    if (result?.result?.kind !== "success")
      throw Error("DSH_COMPACTION_UNSUPPORTED_OR_FAILED");
    const projection = unwrap(
      await client.callUnary(
        "session/projections",
        { sessionId: session.id },
        signal,
      ),
      "projection",
    );
    const p = projection?.values?.contextPressure;
    return {
      // Dynamic self is in the initial user envelope on this protocol; do not assume
      // the native summarizer preserves it. A safe new session loads it in full.
      requiresReinitialize: Number.isSafeInteger(result.result.sourceEventSeq),
      compacted: Number.isSafeInteger(result.result.sourceEventSeq),
      sourceEventSeq: result.result.sourceEventSeq,
      usage: Number.isFinite(p?.projectedTokens)
        ? {
            source: "estimated",
            contextTokens: p.projectedTokens,
            capacityTokens: p.contextWindow,
            basis:
              "DSH contextPressure.projectedTokens; replay estimate with provider anchor",
          }
        : undefined,
    };
  }
  async cancel() {
    for (const t of this.turns.values()) t.abort();
  }
  async close() {
    this.closing = true;
    await this.cancel();
    await closeDesktopSessions(this);
    this.streamAbort?.abort();
    await this.pump;
    await this.external.close();
  }
}
