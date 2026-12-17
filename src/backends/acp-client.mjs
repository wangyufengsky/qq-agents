// @ts-check
import { AcpRpc } from "./acp-rpc.mjs";
import { acpProfile, claudeOptions } from "./acp-profile.mjs";
import {
  localWorkProcess,
  projectWorkTimeoutMs,
} from "./project-work-native.mjs";
import { SessionUnavailableFailure } from "./turn-failure.mjs";

/** @typedef {import("./session-contract.mjs").BackendConfig} Config */
/** @typedef {import("./acp-profile.mjs").Purpose} Purpose */
/** @param {any[]} options @param {string} key */
function option(options, key) {
  return options.find((x) => x.id === key && x.type === "select");
}
/** @param {any} item @returns {any[]} */
function choices(item) {
  return (item?.options ?? []).flatMap(
    (/** @type {any} */ x) => x.options ?? [x],
  );
}
/** @param {any[]} options @param {Config} config */
function catalog(options, config) {
  return choices(option(options, "model"))
    .filter(
      (x) =>
        typeof x.value === "string" &&
        (config.type !== "claude" ||
          config.provider !== "deepseek" ||
          x.value === config.model),
    )
    .map((x) => ({
      id: x.value,
      name: x.name ?? x.value,
      ...(x.value === option(options, "model")?.currentValue && {
        supportedReasoningEfforts: choices(option(options, "effort")).map(
          (o) => o.value,
        ),
      }),
    }));
}

/** @param {any} error */
function sanitized(error) {
  if (error instanceof SessionUnavailableFailure) return error;
  if (error?.code === "ENOENT") return Error("ACP_NOT_FOUND");
  if (error?.rpcCode === -32000 || error?.rpcCode === 401)
    return Error("ACP_LOGIN_REQUIRED");
  if (
    !error?.rpcRejected &&
    [
      "ACP_NOT_FOUND",
      "ACP_LOGIN_REQUIRED",
      "BACKEND_MODEL_UNAVAILABLE",
      "ACP_PROTOCOL_ERROR",
      "ACP_TURN_FAILED",
      "ACP_IMAGE_UNSUPPORTED",
    ].includes(error?.message)
  )
    return error;
  return Error("ACP_PROTOCOL_ERROR");
}

/** One process per exchange. No MCP registrations, permission grants or
 * late updates can cross from a previous prompt into a new one. */
export class AcpClient {
  /** @type {string|undefined} */
  prompting;
  /** @type {((update:any)=>void)|undefined} */
  update;
  /** @type {Promise<void>|undefined} */
  closing;
  /** @param {Config} config @param {string} root @param {string} agentId @param {Purpose} purpose @param {string} scope @param {AbortSignal} signal @param {typeof localWorkProcess} [launch] */
  constructor(
    config,
    root,
    agentId,
    purpose,
    scope,
    signal,
    launch = localWorkProcess,
  ) {
    this.config = config;
    this.purpose = purpose;
    this.signal = signal;
    signal.throwIfAborted();
    try {
      const { cleanup, ...options } = acpProfile(
        config,
        root,
        agentId,
        purpose,
        scope,
      );
      this.cleanup = cleanup;
      this.cwd = options.cwd;
      this.child = launch(AcpRpc, options);
    } catch (error) {
      this.cleanup?.();
      throw sanitized(error);
    }
    const rpc = this.child.rpc;
    this.rpc = rpc;
    this.abort = () => {
      void this.close();
    };
    signal.addEventListener("abort", this.abort, { once: true });
    rpc.on("request", ({ id, method, params }) => {
      try {
        if (
          method !== "session/request_permission" ||
          !this.prompting ||
          params?.sessionId !== this.prompting ||
          signal.aborted ||
          !params.toolCall?.toolCallId
        )
          return rpc.reject(id);
        const once = params.options?.find(
          (/** @type {any} */ o) =>
            o.kind === "allow_once" && typeof o.optionId === "string",
        );
        // OpenCode has an explicit permission file. Claude asks for a
        // one-shot confirmation of its configured project tools.
        const permit =
          purpose === "work" &&
          config.type === "claude" &&
          once &&
          !params.toolCall._meta?.claudeCode?.mcpServer &&
          ["read", "edit", "search", "execute", "fetch"].includes(
            params.toolCall.kind,
          );
        rpc.respond(id, {
          outcome: permit
            ? { outcome: "selected", optionId: once.optionId }
            : { outcome: "cancelled" },
        });
      } catch {
        this.abort();
      }
    });
    rpc.on("notification", ({ method, params }) => {
      if (
        method !== "session/update" ||
        !this.prompting ||
        params?.sessionId !== this.prompting ||
        signal.aborted
      )
        return;
      try {
        this.update?.(params.update);
      } catch {
        this.abort();
      }
    });
  }
  /** @param {string|undefined} previous @param {any[]} mcpServers @param {boolean} [images] */
  async open(previous, mcpServers, images = false) {
    const { config, rpc, purpose, signal } = this;
    const claude = config.type === "claude";
    try {
      signal.throwIfAborted();
      const init = await rpc.start();
      const caps = init?.agentCapabilities;
      if (
        init?.protocolVersion !== 1 ||
        !caps ||
        (claude
          ? init.agentInfo?.name !== "@agentclientprotocol/claude-agent-acp"
          : init.agentInfo?.name !== "OpenCode" ||
            !/^2\./.test(init.agentInfo?.version))
      )
        throw Error("ACP_PROTOCOL_ERROR");
      if (images && !caps.promptCapabilities?.image)
        throw Error("ACP_IMAGE_UNSUPPORTED");
      const valid = claude
        ? /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
        : /^ses_[a-zA-Z0-9_-]{8,128}$/;
      if (previous && !valid.test(previous))
        throw new SessionUnavailableFailure("ACP_SESSION_UNAVAILABLE");
      const method = !previous
        ? "session/new"
        : caps.sessionCapabilities?.resume
          ? "session/resume"
          : caps.loadSession
            ? "session/load"
            : "";
      if (!method) throw Error("ACP_PROTOCOL_ERROR");
      signal.throwIfAborted();
      // Replay notifications from load cannot reach the live output handler.
      const opened = await rpc
        .request(method, {
          cwd: this.cwd,
          mcpServers,
          ...(previous && { sessionId: previous }),
          ...(claude && {
            _meta: {
              claudeCode: {
                options: {
                  ...claudeOptions(purpose),
                  ...(config.model && { model: config.model }),
                },
              },
            },
          }),
        })
        .catch((/** @type {any} */ e) => {
          if (
            previous &&
            e?.rpcRejected &&
            /\b(?:session|conversation)(?: id)? (?:not found|does not exist|has expired)\b|\bunknown session\b/i.test(
              e.message,
            )
          )
            throw new SessionUnavailableFailure("ACP_SESSION_UNAVAILABLE");
          throw e;
        });
      const id = previous ?? opened.sessionId;
      if (
        typeof id !== "string" ||
        !valid.test(id) ||
        (opened.sessionId !== undefined && opened.sessionId !== id)
      )
        throw Error("ACP_PROTOCOL_ERROR");
      let opts = opened.configOptions;
      for (const [key, value] of [
        ["model", config.model],
        ["effort", config.effort],
      ]) {
        if (!value) continue;
        const item = option(opts, key);
        if (item?.currentValue === value) continue;
        if (!choices(item).some((x) => x.value === value))
          throw Error("BACKEND_MODEL_UNAVAILABLE");
        signal.throwIfAborted();
        opts = (
          await rpc.request("session/set_config_option", {
            sessionId: id,
            configId: key,
            value,
          })
        ).configOptions;
        if (option(opts, key)?.currentValue !== value)
          throw Error("BACKEND_MODEL_UNAVAILABLE");
      }
      const current = option(opts, "model")?.currentValue;
      if (!current || (config.model && config.model !== current))
        throw Error("BACKEND_MODEL_UNAVAILABLE");
      signal.throwIfAborted();
      return { id, models: catalog(opts, config), model: current };
    } catch (error) {
      signal.throwIfAborted();
      throw sanitized(error);
    }
  }
  /** @param {string} sessionId @param {any[]} prompt @param {(update:any)=>void} update @param {()=>void} dispatch @param {number} [timeout] */
  async prompt(
    sessionId,
    prompt,
    update,
    dispatch,
    timeout = projectWorkTimeoutMs,
  ) {
    this.signal.throwIfAborted();
    dispatch();
    this.signal.throwIfAborted();
    this.prompting = sessionId;
    this.update = update;
    try {
      const result = await this.rpc.request(
        "session/prompt",
        { sessionId, prompt },
        timeout,
      );
      this.signal.throwIfAborted();
      if (this.closing || result?.stopReason !== "end_turn")
        throw Error("ACP_TURN_FAILED");
    } catch (error) {
      this.signal.throwIfAborted();
      throw sanitized(error);
    } finally {
      this.prompting = undefined;
      this.update = undefined;
    }
  }
  close() {
    return (this.closing ??= this.stop());
  }
  async stop() {
    this.signal.removeEventListener("abort", this.abort);
    const sessionId = this.prompting;
    this.prompting = undefined;
    try {
      if (sessionId && this.rpc.child?.stdin?.writable)
        this.rpc.write({ method: "session/cancel", params: { sessionId } });
    } catch {
      // Terminating the owned process also interrupts an unresponsive transport.
    } finally {
      try {
        await this.child.close();
      } finally {
        this.cleanup();
      }
    }
  }
}
