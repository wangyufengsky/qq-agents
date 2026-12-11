// @ts-check
import { CodexRpc } from "../../vendor/local-bridge/codex-rpc.mjs";
import {
  ProjectWorkOutput,
  projectWorkTimeoutMs,
  projectWorkPrompt,
  projectWorkResumeRejected,
} from "./project-work-native.mjs";

// Reuse stdio framing and request settlement. ACP has its own handshake and
// no `initialized` notification, and requires the JSON-RPC version field.
export class ProjectWorkAcpRpc extends CodexRpc {
  /** @param {any} message @param {Parameters<CodexRpc["write"]>[1]} [onSent] */
  write(message, onSent) {
    if (message.method === "initialized") return;
    if (message.method === "initialize")
      message = {
        ...message,
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "qq-agents-project-work", version: "1" },
        },
      };
    return super.write({ jsonrpc: "2.0", ...message }, onSent);
  }
}

export class AcpProjectWork {
  /**
   * @param {CodexRpc} rpc
   * @param {string} cwd
   * @param {string} [model]
   * @param {string} [effort]
   */
  constructor(rpc, cwd, model, effort) {
    this.rpc = rpc;
    this.cwd = cwd;
    this.model = model;
    this.effort = effort;
    rpc.on("request", ({ id, method, params }) => {
      if (method !== "session/request_permission") return rpc.reject(id);
      const option =
        params?.sessionId === this.session &&
        params.options?.find(
          (/** @type {{kind:string}} */ choice) => choice.kind === "allow_once",
        );
      rpc.respond(id, {
        outcome: option
          ? { outcome: "selected", optionId: option.optionId }
          : { outcome: "cancelled" },
      });
    });
  }

  /** @param {string} [session] */
  async open(session) {
    const initialized = await this.rpc.start();
    if (initialized?.protocolVersion !== 1)
      throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
    if (session && initialized.agentCapabilities?.loadSession !== true)
      throw projectWorkResumeRejected();
    const scope = {
      cwd: this.cwd,
      mcpServers: [],
    };
    let opened;
    try {
      opened = session
        ? await this.rpc.request("session/load", {
            ...scope,
            sessionId: session,
          })
        : await this.rpc.request("session/new", scope);
    } catch (error) {
      if (
        session &&
        error instanceof Error &&
        "rpcRejected" in error &&
        error.rpcRejected &&
        /\b(?:session|conversation)(?: id)? (?:not found|does not exist|has expired)\b|\b(?:unknown|expired) (?:session|conversation) id\b/i.test(
          error.message,
        )
      )
        throw projectWorkResumeRejected();
      throw error;
    }
    const id = session ?? opened?.sessionId;
    if (
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id ?? "") ||
      (opened?.sessionId && opened.sessionId !== id)
    )
      throw Error("PROJECT_WORK_RESULT_INVALID");
    if (this.model)
      await this.rpc.request("session/set_model", {
        sessionId: id,
        modelId: this.model,
      });
    if (this.effort)
      await this.rpc.request("session/set_config_option", {
        sessionId: id,
        configId: "thought_level",
        value: this.effort,
      });
    this.session = id;
    return id;
  }

  /** @param {import("./project-work-native.mjs").ProjectWorkOptions} options */
  async run(options) {
    await this.open(options.session);
    options.signal.throwIfAborted();
    const output = new ProjectWorkOutput();
    /** @param {import("./project-work-native.mjs").NativeNotification} notice */
    const handle = ({ method, params }) => {
      if (method !== "session/update" || params?.sessionId !== this.session)
        return;
      options.onProgress?.("working");
      const update = params.update;
      if (
        update?.sessionUpdate === "agent_message_chunk" &&
        update.content?.type === "text" &&
        typeof update.content.text === "string"
      )
        output.append(update.content.text);
    };
    this.rpc.on("notification", handle);
    try {
      this.prompting = true;
      options.onProgress?.("submitted");
      this.admission = this.rpc.request(
        "session/prompt",
        {
          sessionId: this.session,
          prompt: [
            {
              type: "text",
              text: projectWorkPrompt(options),
            },
          ],
        },
        options.timeoutMs ?? projectWorkTimeoutMs,
      );
      const result = await this.admission;
      if (result?.stopReason === "cancelled")
        throw Error("PROJECT_WORK_BACKEND_CANCELLED");
      if (result?.stopReason !== "end_turn")
        throw Error("PROJECT_WORK_BACKEND_FAILED");
      return output.result(this.session);
    } finally {
      this.prompting = false;
      this.rpc.off("notification", handle);
    }
  }

  async interrupt() {
    if (!this.prompting) return;
    this.rpc.write({
      method: "session/cancel",
      params: { sessionId: this.session },
    });
    await this.admission?.catch(() => {});
  }
}
