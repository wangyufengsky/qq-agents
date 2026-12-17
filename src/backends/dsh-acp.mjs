// @ts-check
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { closeDesktopSessions } from "./desktop-sessions.mjs";
import { DshAcpProcess } from "./dsh-acp-process.mjs";
import { deferred, DshRoleSessions } from "./dsh-role-sessions.mjs";
import { assertSession } from "./session-contract.mjs";
import {
  beforeSessionInput,
  dshTurnFailure,
  SessionUnavailableFailure,
} from "./turn-failure.mjs";

/** @typedef {import("./session-contract.mjs").RunParams} Run */
/** @typedef {import("./session-contract.mjs").BackendConfig} Config */
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const mcp = fileURLToPath(new URL("../mcp.mjs", import.meta.url));

/** @param {any[]} options @param {string} key */
function selection(options, key) {
  return options?.find((item) => item.id === key);
}

/** @param {any[]} options */
function catalog(options) {
  const groups = [];
  for (const { group: id, name, options: choices } of selection(
    options,
    "model",
  )?.options ?? []) {
    const models = [];
    for (const choice of choices) {
      const [provider, model] = JSON.parse(choice.value);
      if (provider === id && typeof model === "string")
        models.push({ id: model, name: choice.name });
    }
    groups.push({ id, name, models });
  }
  return { groups };
}

export class DshAcpBackend extends DshRoleSessions {
  sessionProtocol = "dsh-acp-v1";
  /** @type {Set<DshAcpProcess>} */
  workers = new Set();
  /** @type {DshAcpProcess|undefined} */
  idle;
  /** @type {Set<AbortController>} */
  active = new Set();
  /** @param {Config} config @param {import("./session-contract.mjs").BackendAgent} agent
   * @param {{root:string,port:number,host?:string,spawn?:typeof import("cross-spawn")}} options */
  constructor(config, agent, { root, port, host, spawn }) {
    super(config, agent, root);
    this.port = port;
    // Never send bridge capabilities to a non-loopback listen address.
    this.loopback =
      host === "::1" || host === "::"
        ? "[::1]"
        : host === "localhost"
          ? host
          : "127.0.0.1";
    this.spawn = spawn;
    this.cwd = path.join(root, "dsh-workspaces", agent.id);
  }
  /** @param {DshAcpProcess} worker */
  async release(worker) {
    if (!this.closing && !worker.dead && !this.idle) {
      this.idle = worker;
      worker.disconnected = () => {
        if (this.idle !== worker) return;
        this.idle = undefined;
        this.workers.delete(worker);
        /** @type {import("./session-contract.mjs").DisconnectHook} */ (
          this
        ).onDisconnect?.(Error("DSH_INSTANCE_UNAVAILABLE"));
      };
    } else {
      await worker.close();
      this.workers.delete(worker);
    }
  }
  /** @template T @param {AbortSignal} signal @param {(worker:DshAcpProcess)=>Promise<T>} action
   * @param {Run["session"]} [session] */
  async withWorker(signal, action, session) {
    signal.throwIfAborted();
    if (this.closing) throw Error("DSH_NOT_READY");
    fs.mkdirSync(this.cwd, { recursive: true, mode: 0o700 });
    const worker =
      this.idle ?? new DshAcpProcess(this.config, this.cwd, this.spawn);
    this.idle = undefined;
    worker.disconnected = undefined;
    this.workers.add(worker);
    const abort = () => {
      // EOF and bounded tree shutdown also cover cancellation during admission.
      worker.cancelPrompt?.();
      void worker.close();
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      await beforeSessionInput(session, () => worker.ready);
      signal.throwIfAborted();
      return await action(worker);
    } catch (error) {
      // Never reassign a process after a missing receipt or failed close.
      await worker.close();
      signal.throwIfAborted();
      if (
        error instanceof Error &&
        ("rpcRejected" in error || error.message.startsWith("CODEX_"))
      )
        throw Error("DSH_NOT_READY", { cause: error });
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
      await this.release(worker);
    }
  }
  async health() {
    return this.withWorker(AbortSignal.timeout(30000), async (worker) => {
      await worker.rpc.request("session/list", { cwd: this.cwd });
      const { model, efforts } = worker.route;
      if (this.config.effort && !efforts.includes(this.config.effort))
        throw Error("BACKEND_MODEL_UNAVAILABLE");
      return { models: [{ id: model }], endpoint: "DSH ACP" };
    });
  }
  async models(signal = AbortSignal.timeout(30000)) {
    return this.withWorker(signal, async (worker) => {
      const opened = await worker.rpc.request("session/new", {
        cwd: this.cwd,
        mcpServers: [],
      });
      try {
        return catalog(opened.configOptions);
      } finally {
        await worker.rpc.request("session/close", {
          sessionId: opened.sessionId,
        });
      }
    });
  }
  /** @param {DshAcpProcess} worker @param {Run} params @param {AbortSignal} signal */
  async open(worker, params, signal) {
    if (!Number.isInteger(this.port) || this.port < 1 || this.port > 65535)
      throw Error("DSH_NOT_READY");
    if (params.inputImages?.some((image) => image.data) && !worker.route.image)
      throw Error("BACKEND_MODEL_UNAVAILABLE");
    const scope = {
      cwd: this.cwd,
      mcpServers: [
        {
          name: "qq-unified",
          command: process.execPath,
          args: [mcp],
          env: [
            {
              name: "QQ_UNIFIED_URL",
              value: `http://${this.loopback}:${this.port}`,
            },
            {
              name: "QQ_UNIFIED_RELAY_TOKEN_FILE",
              value: path.join(this.root, "relay-token"),
            },
          ],
        },
      ],
    };
    const previous = params.session?.id;
    const opened = previous
      ? await worker.rpc
          .request("session/resume", { ...scope, sessionId: previous })
          .catch((/** @type {any} */ error) => {
            if (error?.rpcRejected && error.rpcCode === -32602)
              throw new SessionUnavailableFailure("DSH_SESSION_UNAVAILABLE");
            throw Error("DSH_NOT_READY");
          })
      : await worker.rpc.request("session/new", scope);
    const id = previous ?? opened?.sessionId;
    if (!uuid.test(id) || (opened.sessionId && opened.sessionId !== id))
      throw Error("DSH_NOT_READY");
    let options = opened.configOptions;
    const expected = JSON.stringify([this.config.provider, this.config.model]);
    // DSH ACP exposes opaque selections. A restored session must not silently
    // continue on a different provider, even for an identically named model.
    if (selection(options, "model")?.currentValue !== expected)
      throw Error("BACKEND_MODEL_UNAVAILABLE");
    const effort = params.effort ?? this.config.effort;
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
  /** @param {Run} params */
  async run(params) {
    if (
      params.modelSelection ||
      params.npcText ||
      params.npcContinuity ||
      params.recovery ||
      this.config.functionalAgentOnly ||
      this.config.preset !== "qq-unified" ||
      ((params.dream || params.privateMail) && params.session)
    )
      throw Error("FUNCTIONAL_AGENT_BACKEND_UNSUPPORTED");
    const signature = this.sessionSignature(params.tools);
    assertSession(params.session, "dsh", signature);
    if (params.session && !uuid.test(params.session.id))
      throw new SessionUnavailableFailure("DSH_SESSION_UNAVAILABLE");
    const controller = new AbortController();
    this.active.add(controller);
    const signal = AbortSignal.any([controller.signal, params.signal]);
    try {
      await this.withWorker(
        signal,
        async (worker) => {
          const sessionId = await beforeSessionInput(params.session, () =>
            this.open(worker, params, signal),
          );
          signal.throwIfAborted();
          if (!params.session && !params.privateMail)
            params.saveSession({ id: sessionId, backend: "dsh", signature });
          await params.beforeInputSubmitted?.();
          signal.throwIfAborted();
          const text =
            (!params.session && params.instructions
              ? params.instructions + "\n\n"
              : "") +
            params.prompt +
            (params.appendPrompt?.() ?? "");
          const prompt = [
            { type: "text", text },
            ...(params.inputImages ?? []).flatMap((image) => [
              { type: "text", text: image.label },
              ...(image.data
                ? [
                    {
                      type: "image",
                      mimeType: image.mimeType,
                      data: image.data,
                    },
                  ]
                : []),
            ]),
          ];
          await this.prompt(worker, sessionId, prompt, params, signal);
          // Once ACP has confirmed end_turn, a lost close receipt must not
          // retroactively turn a completed exchange into a failed input.
          await worker.rpc
            .request("session/close", { sessionId }, 5000)
            .catch(() => worker.close());
          signal.throwIfAborted();
        },
        params.session,
      );
    } finally {
      this.active.delete(controller);
    }
  }
  /** @param {DshAcpProcess} worker @param {string} sessionId @param {any[]} prompt @param {Run} params @param {AbortSignal} signal */
  async prompt(worker, sessionId, prompt, params, signal) {
    let accepted = false;
    const terminal = deferred();
    /** @type {string|undefined} */
    let turnId;
    /** @type {ReturnType<typeof dshTurnFailure>|undefined} */
    let failure;
    const acceptedInput = () => {
      if (accepted || signal.aborted) return;
      accepted = true;
      params.onInputSubmitted?.();
    };
    worker.cancelPrompt = () => {
      try {
        worker.rpc.write({ method: "session/cancel", params: { sessionId } });
      } catch {
        worker.fail();
      }
    };
    worker.marker = (event) => {
      if (event.sessionId !== sessionId || signal.aborted) return;
      if (event.type === "turn/start") {
        turnId = event.turn;
        acceptedInput();
        params.onBackendTurn?.({ turnId: event.turn, inputAccepted: true });
      }
      if (event.type !== "turn/end" || !turnId || event.turn !== turnId) return;
      terminal.resolve();
      if (event.code) {
        failure = dshTurnFailure(
          { kind: "error", error: { code: event.code } },
          event.turn,
        );
        // ACP has no native snapshot operation for verifying continuation.
        failure.recoverable = false;
      }
    };
    worker.update = ({ sessionId: id, update }) => {
      if (id !== sessionId || signal.aborted) return;
      if (
        update?.sessionUpdate === "usage_update" &&
        Number.isSafeInteger(update.used) &&
        update.used >= 0 &&
        Number.isSafeInteger(update.size) &&
        update.size > 0
      )
        params.onUsage?.({
          source: "estimated",
          contextTokens: update.used,
          capacityTokens: update.size,
          basis: "DSH ACP usage_update",
        });
    };
    try {
      signal.throwIfAborted();
      params.onInputDispatch?.();
      const result = await worker.rpc.request(
        "session/prompt",
        { sessionId, prompt },
        3600000,
      );
      signal.throwIfAborted();
      if (result?.stopReason !== "end_turn" || failure)
        throw Error("BACKEND_TURN_FAILED");
      acceptedInput();
    } catch {
      signal.throwIfAborted();
      // ACP replies and the native marker stream are independent pipes.
      // A rejected prompt may also have failed before a turn was created.
      const timeout = setTimeout(() => terminal.resolve(), 1000);
      const abort = () => terminal.resolve();
      signal.addEventListener("abort", abort, { once: true });
      try {
        await terminal.promise;
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener("abort", abort);
      }
      signal.throwIfAborted();
      throw (
        failure ??
        Error(worker.dead ? "DSH_INSTANCE_UNAVAILABLE" : "BACKEND_TURN_FAILED")
      );
    } finally {
      worker.cancelPrompt = undefined;
      worker.marker = undefined;
      worker.update = undefined;
    }
  }
  async cancel() {
    for (const controller of this.active) controller.abort();
  }
  async close() {
    this.closing = true;
    await this.cancel();
    await Promise.all([...this.workers].map((worker) => worker.close()));
    await closeDesktopSessions(this);
    await this.external.close();
  }
}
