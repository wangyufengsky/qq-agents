// @ts-check
import {
  projectWorkPrompt,
  projectWorkResult,
  projectWorkResumeRejected,
  workDeferred,
} from "./project-work-native.mjs";

/** @param {string} cwd */
export function codexWorkSandbox(cwd) {
  return { type: "workspaceWrite", writableRoots: [cwd], networkAccess: true };
}

export class CodexProjectWork {
  /**
   * @param {import("../../vendor/local-bridge/codex-rpc.mjs").CodexRpc} rpc
   * @param {string} cwd
   * @param {string} [model]
   * @param {string} [effort]
   */
  constructor(rpc, cwd, model, effort) {
    this.rpc = rpc;
    this.cwd = cwd;
    this.model = model;
    this.effort = effort;
    rpc.on("request", ({ id }) => rpc.reject(id));
  }

  /** @param {string} [session] */
  async open(session) {
    await this.rpc.start();
    const effective = await this.rpc.request("config/read", {
      cwd: this.cwd,
      includeLayers: false,
    });
    if (!effective?.config || typeof effective.config !== "object")
      throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
    const servers = effective.config.mcp_servers ?? {};
    if (typeof servers !== "object" || Array.isArray(servers))
      throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
    const parameters = {
      cwd: this.cwd,
      sandbox: "workspace-write",
      approvalPolicy: "never",
      ...(this.model && { model: this.model }),
      config: {
        "features.shell_tool": true,
        "sandbox_workspace_write.network_access": true,
        mcp_servers: Object.fromEntries(
          Object.keys(servers).map((name) => [name, { enabled: false }]),
        ),
      },
    };
    let opened;
    try {
      opened = session
        ? await this.rpc.request("thread/resume", {
            ...parameters,
            threadId: session,
            excludeTurns: true,
          })
        : await this.rpc.request("thread/start", parameters);
    } catch (error) {
      if (
        session &&
        error instanceof Error &&
        "rpcRejected" in error &&
        error.rpcRejected &&
        "rpcCode" in error &&
        error.rpcCode === -32600 &&
        /^(?:no rollout found for thread|thread not found|unknown thread)/i.test(
          error.message,
        )
      )
        throw projectWorkResumeRejected();
      throw error;
    }
    if (
      opened?.cwd !== this.cwd ||
      opened.thread?.cwd !== this.cwd ||
      opened.approvalPolicy !== "never" ||
      opened.sandbox?.type !== "workspaceWrite" ||
      opened.sandbox.networkAccess !== true ||
      typeof opened.thread?.id !== "string" ||
      (session && opened.thread.id !== session)
    )
      throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
    this.thread = opened.thread.id;
    return this.thread;
  }

  /** @param {import("./project-work-native.mjs").ProjectWorkOptions} options */
  async run(options) {
    await this.open(options.session);
    options.signal.throwIfAborted();
    const terminal = workDeferred();
    let output;
    /** @type {import("./project-work-native.mjs").NativeNotification[]} */
    const early = [];
    /** @param {import("./project-work-native.mjs").NativeNotification} notice */
    const handle = ({ method, params }) => {
      if (
        params?.threadId !== this.thread ||
        !["turn/completed", "item/completed"].includes(method)
      )
        return;
      if (!this.turn) {
        if (early.length >= 128)
          terminal.reject(Error("PROJECT_WORK_RESULT_INVALID"));
        else early.push({ method, params });
        return;
      }
      if (method === "turn/completed") {
        if (params.turn?.id === this.turn) {
          this.completed = true;
          terminal.resolve(params.turn.status);
        }
      } else if (params.turnId === this.turn) {
        options.onProgress?.("working");
        if (params.item?.type === "agentMessage") output = params.item.text;
        if (
          params.item?.type === "commandExecution" &&
          Number.isInteger(params.item.exitCode)
        )
          options.reportCheck("local-command", params.item.exitCode);
      }
    };
    const disconnected = () => terminal.reject(Error("CODEX_DISCONNECTED"));
    this.rpc.on("notification", handle);
    this.rpc.on("disconnected", disconnected);
    terminal.promise.catch(() => {});
    try {
      options.onProgress?.("submitted");
      this.admission = this.rpc.request("turn/start", {
        threadId: this.thread,
        cwd: this.cwd,
        approvalPolicy: "never",
        sandboxPolicy: codexWorkSandbox(this.cwd),
        ...(this.effort && { effort: this.effort }),
        input: [
          { type: "text", text: projectWorkPrompt(options), text_elements: [] },
        ],
      });
      const receipt = await this.admission;
      if (typeof receipt?.turn?.id !== "string")
        throw Error("PROJECT_WORK_RESULT_INVALID");
      this.turn = receipt.turn.id;
      for (const message of early) handle(message);
      const status = await terminal.promise;
      if (status === "interrupted")
        throw Error("PROJECT_WORK_BACKEND_CANCELLED");
      if (status !== "completed") throw Error("PROJECT_WORK_BACKEND_FAILED");
      return projectWorkResult(output, this.thread);
    } finally {
      this.rpc.off("notification", handle);
      this.rpc.off("disconnected", disconnected);
    }
  }

  async interrupt() {
    if (this.completed) return;
    const receipt = await this.admission;
    const turnId = receipt?.turn?.id;
    if (this.thread && typeof turnId === "string")
      await this.rpc.request(
        "turn/interrupt",
        { threadId: this.thread, turnId },
        1500,
      );
  }
}
