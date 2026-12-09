// @ts-check
import { CodexRpc } from "../../vendor/local-bridge/codex-rpc.mjs";
import {
  maxProjectWorkResultBytes,
  projectWorkPrompt,
  projectWorkResult,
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

/** @param {string} profile */
export function acpWorkArgs(profile) {
  return [
    "acp",
    "--gemini-dir",
    profile,
    "--app-data-dir",
    "cli",
    "--include-default-customizations=false",
    "--disable-telemetry",
    "--sandbox",
  ];
}

export class AcpProjectWork {
  /**
   * @param {CodexRpc} rpc
   * @param {string} cwd
   * @param {string} [model]
   * @param {import("./index.mjs").ProjectWorkAcpTool} [tool]
   */
  constructor(rpc, cwd, model, tool) {
    this.rpc = rpc;
    this.cwd = cwd;
    this.model = model;
    this.tool = tool;
    rpc.on("request", ({ id, method }) => {
      if (method === "session/request_permission")
        rpc.respond(id, { outcome: { outcome: "cancelled" } });
      else rpc.reject(id);
    });
  }

  /** @param {string} [session] */
  async open(session) {
    const initialized = await this.rpc.start();
    if (
      initialized?.protocolVersion !== 1 ||
      initialized.agentCapabilities?.loadSession !== true
    )
      throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
    const scope = {
      cwd: this.cwd,
      mcpServers: this.tool ? [this.tool] : [],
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
    this.session = id;
    return id;
  }

  /** @param {import("./project-work-native.mjs").ProjectWorkOptions} options */
  async run(options) {
    await this.open(options.session);
    options.signal.throwIfAborted();
    let output = "";
    /** @param {import("./project-work-native.mjs").NativeNotification} notice */
    const handle = ({ method, params }) => {
      if (method !== "session/update" || params?.sessionId !== this.session)
        return;
      const update = params.update;
      if (
        update?.sessionUpdate === "agent_message_chunk" &&
        update.content?.type === "text" &&
        output.length <= maxProjectWorkResultBytes
      )
        output += update.content.text;
    };
    this.rpc.on("notification", handle);
    try {
      this.prompting = true;
      const result = await this.rpc.request(
        "session/prompt",
        {
          sessionId: this.session,
          prompt: [
            {
              type: "text",
              text:
                (this.tool
                  ? "通过 mcp_qq-agents_work_command 执行项目内的离线命令。提供 command 字符串与简短的 toolSummary。\n\n"
                  : "") + projectWorkPrompt(options),
            },
          ],
        },
        300000,
      );
      if (result?.stopReason !== "end_turn")
        throw Error("PROJECT_WORK_RESULT_INVALID");
      return projectWorkResult(output, this.session);
    } finally {
      this.prompting = false;
      this.rpc.off("notification", handle);
    }
  }

  interrupt() {
    if (this.prompting)
      this.rpc.write({
        method: "session/cancel",
        params: { sessionId: this.session },
      });
  }
}
