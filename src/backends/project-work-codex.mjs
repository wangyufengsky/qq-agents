// @ts-check
import {
  projectWorkPrompt,
  projectWorkResult,
  projectWorkResumeRejected,
  workDeferred,
} from "./project-work-native.mjs";

export const codexWorkProfile = {
  "features.shell_tool": true,
  "features.multi_agent": false,
  "features.plugins": false,
  "features.memories": false,
  "features.skill_search": false,
  "features.js_repl": false,
  "features.code_mode": false,
  "tools.view_image": false,
  "apps._default.enabled": false,
  project_doc_max_bytes: 0,
  web_search: "disabled",
  "sandbox_workspace_write.network_access": false,
  "sandbox_workspace_write.exclude_slash_tmp": true,
  "sandbox_workspace_write.exclude_tmpdir_env_var": true,
};

/** @param {string} cwd */
export function codexWorkSandbox(cwd) {
  return {
    type: "workspaceWrite",
    writableRoots: [cwd],
    networkAccess: false,
    excludeSlashTmp: true,
    excludeTmpdirEnvVar: true,
  };
}

export class CodexProjectWork {
  /**
   * @param {import("../../vendor/local-bridge/codex-rpc.mjs").CodexRpc} rpc
   * @param {string} cwd
   * @param {string} [model]
   * @param {string} [permissionProfile]
   * @param {import("./index.mjs").ProjectWorkExecutor} [executor]
   */
  constructor(rpc, cwd, model, permissionProfile, executor) {
    this.rpc = rpc;
    this.cwd = cwd;
    this.model = model;
    this.permissionProfile = permissionProfile;
    this.executor = executor;
    rpc.on("request", ({ id }) => rpc.reject(id));
  }

  /** @param {string} [session] */
  async open(session) {
    await this.rpc.start();
    if (this.executor) {
      const { id, url, cwd } = this.executor;
      const endpoint = URL.parse(url);
      if (
        this.permissionProfile ||
        !endpoint ||
        endpoint.protocol !== "ws:" ||
        !["127.0.0.1", "[::1]"].includes(endpoint.hostname) ||
        endpoint.username ||
        endpoint.password ||
        endpoint.search ||
        endpoint.hash ||
        !/^[a-zA-Z0-9-]{1,80}$/.test(id) ||
        !cwd.startsWith("/")
      )
        throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
      await this.rpc.request("environment/add", {
        environmentId: id,
        execServerUrl: endpoint.href,
        connectTimeoutMs: 5000,
      });
      this.environments = [{ environmentId: id, cwd }];
    }
    const effective = await this.rpc.request("config/read", {
      cwd: this.cwd,
      includeLayers: false,
    });
    if (!effective?.config || typeof effective.config !== "object")
      throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
    if (
      this.permissionProfile &&
      effective.config.default_permissions !== this.permissionProfile
    )
      throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
    const servers = effective.config.mcp_servers ?? {};
    if (typeof servers !== "object" || Array.isArray(servers))
      throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
    const parameters = {
      cwd: this.cwd,
      ...(this.permissionProfile ? {} : { sandbox: "workspace-write" }),
      approvalPolicy: "never",
      ...(this.model && { model: this.model }),
      config: {
        ...codexWorkProfile,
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
        : await this.rpc.request("thread/start", {
            ...parameters,
            ...(this.environments && { environments: this.environments }),
          });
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
      opened.sandbox.networkAccess !== false ||
      (!this.permissionProfile &&
        (!opened.sandbox.excludeSlashTmp ||
          !opened.sandbox.excludeTmpdirEnvVar)) ||
      opened.sandbox.writableRoots?.some(
        (/** @type {string} */ root) =>
          root !== this.cwd && root !== this.executor?.cwd,
      ) ||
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
      this.admission = this.rpc.request("turn/start", {
        threadId: this.thread,
        cwd: this.cwd,
        approvalPolicy: "never",
        // The supervisor owns the remote unit and independently confines its
        // tools. Named local profiles already include their own read policy.
        ...(this.environments
          ? {
              environments: this.environments,
              sandboxPolicy: {
                type: "externalSandbox",
                networkAccess: "restricted",
              },
            }
          : this.permissionProfile
            ? {}
            : { sandboxPolicy: codexWorkSandbox(this.cwd) }),
        input: [
          { type: "text", text: projectWorkPrompt(options), text_elements: [] },
        ],
      });
      const receipt = await this.admission;
      if (typeof receipt?.turn?.id !== "string")
        throw Error("PROJECT_WORK_RESULT_INVALID");
      this.turn = receipt.turn.id;
      for (const message of early) handle(message);
      if ((await terminal.promise) !== "completed")
        throw Error("PROJECT_WORK_RESULT_INVALID");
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
