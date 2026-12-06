// @ts-check
import { finalizeMcpOutput, toolOutputText } from "./tool-output.mjs";
import { closeSocialSessions } from "./social-sessions.mjs";
import {
  desktopCaptureBatch,
  MAX_DESKTOP_CAPTURE_BYTES,
  MAX_DESKTOP_CAPTURE_DISPLAYS,
  MAX_DESKTOP_CAPTURE_ENCODED,
} from "../home/desktop-capture-protocol.mjs";
import { runNativeSocial } from "./native-social.mjs";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import crossSpawn from "cross-spawn";
import { z } from "zod";
import { execFileSync } from "node:child_process";
import { buildChildEnv } from "../core/child-env.mjs";
import { antigravityHookDenialCodes } from "../core/error-codes.mjs";
import { sanitizeBackendDiagnostic } from "../core/session-records.mjs";
import { ExternalTools } from "./external.mjs";
import {
  assertSession,
  sessionSignature,
  acceptsSession,
  authenticatesSessionContract,
  sessionContract,
  toolSchema as antigravitySchemaContract,
} from "./session-contract.mjs";
import {
  BackendTurnFailure,
  SessionPreparationFailure,
  SessionUnavailableFailure,
  beforeSessionInput,
} from "./turn-failure.mjs";
import {
  ACP_TOOL_CALL,
  acpToolFallback,
  acpFailureCategories,
} from "./antigravity-acp.mjs";
import { AntigravityMedia } from "./antigravity-media.mjs";
import { AntigravityStreamWorker } from "./antigravity-stream.mjs";
import {
  DESKTOP_BROWSER_CONTROL,
  DESKTOP_DECISION,
  DESKTOP_NATIVE_CONTROL,
  DESKTOP_SCREEN_VIEW,
} from "../tools/names.mjs";
import {
  VIDEO_READ,
  videoDelivery,
  videoResponseGuide,
} from "../video/policy.mjs";
import { mediaLease, mediaSubmitted } from "../tools/media-lease.mjs";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const here = path.dirname(fileURLToPath(import.meta.url));
const MAX_OUTPUT = 16 * 1024 * 1024;
const acpReplyName = "qq_reply_call";
const acpDesktopName = "qq_desktop_call";
const acpVideoName = "qq_video_call";
const acpReplyActions = new Set(["qq_send", "qq_send_burst", "qq_draft"]);
const acpVideoActions = new Set([VIDEO_READ]);
const acpDesktopActions = new Set([
  DESKTOP_NATIVE_CONTROL,
  DESKTOP_BROWSER_CONTROL,
]);
const acpEagerTools = new Set([
  ACP_TOOL_CALL,
  acpReplyName,
  acpDesktopName,
  "conversation_read",
  "qq_delivery_status",
  "qq_image_read",
  "sticker_read",
  acpVideoName,
]);

/** @param {string} name @param {Set<string>} names @param {Set<string> | undefined} permitted @param {string} description */
function acpActionTool(name, names, permitted, description) {
  const actions = [...names].filter(
    (name) => !permitted || permitted.has(name),
  );
  if (!actions.length) return null;
  return {
    name,
    description,
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", ...(permitted && { enum: actions }) },
        argumentsJson: { type: "string" },
      },
      required: ["name", "argumentsJson"],
      additionalProperties: false,
    },
  };
}

/** @param {Set<string>} names */
function acpReplyTool(names) {
  return acpActionTool(
    acpReplyName,
    names,
    acpReplyActions,
    "Run an allowed QQ text or draft action. Use its logical name and serialize its original argument object as argumentsJson. Delivery and draft checks still apply.",
  );
}

/** @param {Set<string>} names */
function acpDesktopTool(names) {
  return acpActionTool(
    acpDesktopName,
    names,
    acpDesktopActions,
    "Run an authorized desktop window or browser action. Use its logical name and serialize its original argument object as argumentsJson.",
  );
}

/** @param {Set<string>} names */
function acpVideoTool(names) {
  return acpActionTool(
    acpVideoName,
    names,
    acpVideoActions,
    "Watch an authorized video. Set name to video_read and argumentsJson to its serialized arguments: sourceId, action (overview or rewatch), optional linkIndex, and for rewatch, startMs, endMs and the current requestId when following up on an earlier message.",
  );
}

/** @param {import("./session-contract.mjs").ToolSpec[]} tools */
function acpToolRouting(tools) {
  const names = new Set(tools.map(({ name }) => name));
  const reply = acpReplyTool(names);
  const desktop = acpDesktopTool(names);
  const video = acpVideoTool(names);
  // A stable declaration avoids asking the CLI to register a different schema on every load.
  const fallback = acpActionTool(
    ACP_TOOL_CALL,
    names,
    undefined,
    "Call a currently authorized QQ Agents tool by its logical name with its original arguments serialized as argumentsJson.",
  );
  return {
    nativeTools: tools.filter(
      ({ name }) =>
        !(desktop && acpDesktopActions.has(name)) &&
        !(video && name === VIDEO_READ),
    ),
    entries: new Map(
      [reply, desktop, video, fallback].flatMap((tool) =>
        tool ? [[tool.name, tool]] : [],
      ),
    ),
  };
}

const acpActionEnvelope = z
  .object({
    name: z.string(),
    argumentsJson: z
      .string()
      .transform((text, ctx) => {
        try {
          return JSON.parse(text);
        } catch {
          ctx.addIssue({ code: "custom", message: "Expected a JSON object" });
          return z.NEVER;
        }
      })
      .pipe(z.record(z.string(), z.unknown())),
  })
  .strict();

const genericMcpGuide =
  'Call call_mcp_tool with ServerName="qq-agents", ToolName equal to an allowed name, and Arguments matching that tool\'s JSON schema below. ';
const acpNativeGuide =
  "For qq_send, qq_send_burst, or qq_draft, use mcp_qq-agents_qq_reply_call if listed. For desktop_native_control or desktop_browser_control, use mcp_qq-agents_qq_desktop_call. For video_read, use mcp_qq-agents_qq_video_call. For these entries, pass the logical tool name as name and serialize its original argument object as argumentsJson. For other actions, use the native MCP tool if it is listed for this turn. ";
const previousAcpMcpGuide =
  acpNativeGuide +
  'Otherwise, if call_mcp_tool is available, use ServerName="qq-agents", the logical ToolName, and Arguments matching the schema below. ';
const previousAcpImageGuide =
  "Authorized MCP image content blocks contain visible pixels. Inspect those pixels directly; never read files to view an image. ";
const previousAcpScopedImageGuide =
  "Inspect inline MCP image blocks directly. For an authorized image returned as a file, use the native image reader on the exact path returned for this turn. Never read other files or reuse a previous turn image path. ";
const previousAcpScopedScreenshotGuide =
  "Inspect inline MCP images directly. For an authorized image file use the exact scoped path. The bridge supplies a captured desktop screenshot in the next native prompt of this desktop turn. Do not describe pixels before that image arrives. ";
const acpImageGuide =
  "For each authorized image entry from a tool, call native read_file (Path) separately on its exact bridge-provided path before describing its pixels. Follow the listed order and frame times. Never read other paths or reuse paths from previous turns. Images attached to the prompt can be inspected directly. ";
const acpScreenshotGuide =
  acpImageGuide +
  "The bridge supplies a captured desktop screenshot in the next native prompt of this desktop turn. Do not describe pixels before that image arrives. ";
const legacyAcpInlineScreenshotGuide =
  "Inspect inline MCP image blocks directly. The bridge supplies a captured desktop screenshot in the next native prompt of this desktop turn. Do not describe pixels before that image arrives. ";
const previousAcpScreenshotGuide =
  "Inspect inline MCP image blocks directly. For a desktop screenshot returned as a file, use native read_file (Path) or view_file (AbsolutePath) on the exact path authorized for this turn before describing the pixels. Never read other files or reuse a previous turn image path. ";
const acpScreenWaiting = {
  content: [
    {
      type: "text",
      text: "截图已就绪。请结束当前模型请求，先不要提交桌面决定；桥接会在同一桌面回合继续下一次模型请求并提供图片。",
    },
  ],
};

/** @param {RunParams} params */
function acpDesktopScreen(params) {
  return (
    params.desktop === true &&
    params.tools.some(({ name }) => name === DESKTOP_SCREEN_VIEW)
  );
}

/** Headless result usage is cumulative; only a completed model-response step
 * describes the latest request. Cache reads are excluded from input_tokens.
 * @param {any} usage */
function responseOccupancy(usage) {
  const counts = [
    usage?.input_tokens,
    usage?.output_tokens,
    usage?.cache_read_tokens ?? 0,
  ];
  if (!counts.every((n) => Number.isSafeInteger(n) && n >= 0)) return null;
  const tokens = counts.reduce((sum, n) => sum + n, 0);
  return Number.isSafeInteger(tokens) && counts[0] + counts[2] > 0
    ? tokens
    : null;
}
export { antigravitySchemaContract, responseOccupancy };
/** Emit only fixed diagnostic fields; provider text must never leave the adapter.
 * @param {RunParams} params @param {number} start @param {Record<string, unknown>} value */
export function antigravityDiagnostic(params, start, value) {
  const event = sanitizeBackendDiagnostic({
    ...value,
    ...("terminalStatus" in value
      ? {
          terminalStatus: ["SUCCESS", "ERROR", "CANCELLED"].includes(
            /** @type {string} */ (value.terminalStatus),
          )
            ? value.terminalStatus
            : "unrecognized",
        }
      : {}),
    elapsedMs: Math.min(86400000, Math.max(0, performance.now() - start)),
  });
  try {
    params.onDiagnostic?.(event);
  } catch {
    console.warn("Antigravity diagnostic recording failed");
  }
}
/** @type {WeakSet<import("node:child_process").ChildProcess>} */
const terminatedGroups = new WeakSet();
function isolatedEnv() {
  return {
    ...buildChildEnv("antigravity"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  };
}
/** CLI customizations resolve at the Git root, which must never be an ancestor.
 * @param {string} directory */
function isolatedWorkspace(directory) {
  const git = path.join(directory, ".git");
  try {
    if (fs.existsSync(git)) {
      if (
        !fs.lstatSync(git).isDirectory() ||
        fs.lstatSync(git).isSymbolicLink()
      )
        throw Error("ANTIGRAVITY_WORKSPACE_UNSAFE");
    } else {
      execFileSync(
        "git",
        [
          "init",
          "--quiet",
          "--template=",
          "--initial-branch=qq-agents",
          directory,
        ],
        {
          env: isolatedEnv(),
          stdio: "ignore",
          windowsHide: true,
          timeout: 10000,
        },
      );
    }
    const actual = execFileSync(
      "git",
      ["-C", directory, "rev-parse", "--show-toplevel"],
      {
        env: isolatedEnv(),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        timeout: 10000,
      },
    ).trim();
    // Git and Node can return different drive-letter casing on Windows.
    // Compare the actual directory identity without accepting an ancestor.
    const expected = fs.statSync(directory, { bigint: true });
    const resolved = fs.statSync(actual, { bigint: true });
    if (
      !expected.ino ||
      expected.dev !== resolved.dev ||
      expected.ino !== resolved.ino
    )
      throw Error("ANTIGRAVITY_WORKSPACE_UNSAFE");
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    // The bridge reports only the fixed outer category, never Git diagnostics.
    throw Error(
      code === "ENOENT"
        ? "ANTIGRAVITY_GIT_REQUIRED"
        : "ANTIGRAVITY_WORKSPACE_UNSAFE",
      { cause: error },
    );
  }
}
/** @param {string} directory */
function privateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (
    !fs.lstatSync(directory).isDirectory() ||
    fs.lstatSync(directory).isSymbolicLink()
  )
    throw Error("ANTIGRAVITY_PROFILE_UNSAFE");
  return directory;
}
/** @param {string} file @param {string} content */
function managedFile(file, content) {
  if (
    fs.existsSync(file) &&
    (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink())
  )
    throw Error("ANTIGRAVITY_PROFILE_UNSAFE");
  // Replace only bridge-owned files; never follow an existing destination link.
  const temporary = file + "." + randomBytes(8).toString("hex");
  fs.writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
  fs.renameSync(temporary, file);
}
/** @param {string} value @param {NodeJS.Platform} [platform] */
export function antigravityShellQuote(value, platform = process.platform) {
  if (platform === "win32") {
    if (/["%!?^&|<>\r\n]/.test(value))
      throw Error("ANTIGRAVITY_COMMAND_UNSAFE");
    return `"${value}"`;
  }
  return "'" + value.replaceAll("'", "'\\''") + "'";
}
/** @param {import("node:child_process").ChildProcess} child @param {NodeJS.Signals} signal */
function stopTree(child, signal) {
  if (!child.pid || terminatedGroups.has(child)) return;
  try {
    if (process.platform === "win32") {
      if (child.exitCode !== null || child.signalCode !== null) return;
      execFileSync(
        path.join(
          process.env.SystemRoot || "C:\\Windows",
          "System32",
          "taskkill.exe",
        ),
        ["/pid", String(child.pid), "/T", "/F"],
        { stdio: "ignore", windowsHide: true, timeout: 10000 },
      );
    } else {
      // A dead group leader can leave descendants holding the stdio pipes open.
      // Escalate the owned group once, independently of the leader's exit state.
      if (signal === "SIGKILL") terminatedGroups.add(child);
      process.kill(-child.pid, signal);
    }
  } catch {
    if (child.exitCode === null && child.signalCode === null)
      child.kill(signal);
  }
}
/** @param {string} text @param {string} status @param {boolean} hookDenied */
export function antigravityFailure(text, status = "ERROR", hookDenied = false) {
  // Match categories only. Provider diagnostics never become an error message.
  const category = /RESOURCE_EXHAUSTED|quota|429/i.test(text)
    ? "quota"
    : /UNAUTHENTICATED|authentication required|sign.?in|login required/i.test(
          text,
        )
      ? "authentication"
      : /context.*(?:limit|exceed)|too many tokens/i.test(text)
        ? "context-limit"
        : /permission|hook|denied/i.test(text) || hookDenied
          ? "permission"
          : /CANCELED|INTERRUPTED/.test(status)
            ? "cancelled"
            : "unknown";
  return new BackendTurnFailure(
    "antigravity",
    category === "unknown"
      ? "TURN_FAILED"
      : category.toUpperCase().replaceAll("-", "_"),
    category,
    "",
    false,
  );
}

/** @typedef {import("./session-contract.mjs").BackendConfig} BackendConfig */
/** @typedef {import("./session-contract.mjs").RunParams} RunParams */
export class AntigravityBackend {
  /** @param {BackendConfig} config @param {import("./session-contract.mjs").BackendAgent} agent
   * @param {{root?: string, spawn?: typeof crossSpawn, stop?: typeof stopTree}} [options] */
  constructor(
    config,
    agent,
    { root, spawn = crossSpawn, stop = stopTree } = {},
  ) {
    this.config = { ...config, type: /** @type {const} */ ("antigravity") };
    this.agent = agent;
    this.sessionProtocol =
      config.cliProtocol === "acp"
        ? "antigravity-acp-v1"
        : "antigravity-tools-v3";
    this.spawn = spawn;
    this.stop = stop;
    this.root = privateDirectory(
      path.join(/** @type {string} */ (root), "antigravity", agent.id),
    );
    this.profile = privateDirectory(path.join(this.root, "profile"));
    this.external = new ExternalTools(config.toolServers);
    /** @type {Set<{abort: () => void, done: Promise<unknown>}>} */
    this.active = new Set();
    this.conversations = new Set();
    /** @type {Map<string, AntigravityStreamWorker>} */
    this.workers = new Map();
    this.closing = false;
  }
  /** @param {import("./session-contract.mjs").ToolSpec[]} tools */
  sessionSignature(tools) {
    // Native sessions retain their old prompt and native tool contract. Hand off
    // once to install the turn-scoped image reader instead of arbitrary file access.
    return sessionSignature(this, tools);
  }
  /** @param {import("./session-contract.mjs").StoredSession | null | undefined} session @param {import("./session-contract.mjs").ToolSpec[]} tools @param {import("./session-contract.mjs").SessionContract} [previous] */
  acceptsSession(session, tools, previous) {
    return acceptsSession(this, session, tools, previous);
  }
  /** @param {import("./session-contract.mjs").StoredSession} session @param {import("./session-contract.mjs").ToolSpec[]} tools @param {import("./session-contract.mjs").SessionContract} [previous] */
  upgradeDesktopSession(session, tools, previous) {
    if (
      !uuid.test(session.id) ||
      !authenticatesSessionContract(this, session, previous)
    )
      return undefined;
    return {
      ...session,
      signature: this.sessionSignature(tools),
      nativeSignature: session.nativeSignature ?? session.signature,
    };
  }
  profileArgs() {
    return ["--gemini_dir", this.profile, "--app_data_dir", "cli"];
  }
  checkProfile() {
    isolatedWorkspace(this.root);
    privateDirectory(this.profile);
    const configuration = privateDirectory(path.join(this.profile, "config"));
    // These directories are exclusively bridge-owned; personal customizations
    // would make an agent inherit tools or executable hooks outside its contract.
    for (const name of fs.readdirSync(configuration))
      if (
        !["mcp_config.json", "projects", ".migrated", "config.json"].includes(
          name,
        ) ||
        fs.lstatSync(path.join(configuration, name)).isSymbolicLink()
      )
        throw Error("ANTIGRAVITY_PROFILE_UNSAFE");
    for (const name of ["GEMINI.md", "AGENTS.md", "skills", "hooks.json"])
      if (fs.existsSync(path.join(this.profile, name)))
        throw Error("ANTIGRAVITY_PROFILE_UNSAFE");
    // New CLI versions persist a default swarm plugin on first use. Pin it off
    // before startup; only this exact inert configuration is permitted on reuse.
    const pluginConfig = path.join(configuration, "config.json");
    const disabledPlugins = { plugins: { swarm: { enabled: false } } };
    if (fs.existsSync(pluginConfig)) {
      try {
        if (
          JSON.stringify(JSON.parse(fs.readFileSync(pluginConfig, "utf8"))) !==
          JSON.stringify(disabledPlugins)
        )
          throw Error();
      } catch {
        throw Error("ANTIGRAVITY_PROFILE_UNSAFE");
      }
    }
    managedFile(pluginConfig, JSON.stringify(disabledPlugins) + "\n");
    const mcp = path.join(configuration, "mcp_config.json");
    if (fs.existsSync(mcp)) {
      if (fs.lstatSync(mcp).isSymbolicLink())
        throw Error("ANTIGRAVITY_PROFILE_UNSAFE");
      const raw = fs.readFileSync(mcp, "utf8").trim();
      try {
        if (raw && Object.keys(JSON.parse(raw).mcpServers || {}).length)
          throw Error();
      } catch {
        throw Error("ANTIGRAVITY_PROFILE_UNSAFE");
      }
    }
    managedFile(mcp, "{}\n");
    const cli = privateDirectory(path.join(this.profile, "cli"));
    for (const name of [
      "skills",
      "plugins",
      "hooks.json",
      "GEMINI.md",
      "AGENTS.md",
    ])
      if (fs.existsSync(path.join(cli, name)))
        throw Error("ANTIGRAVITY_PROFILE_UNSAFE");
    const settings = path.join(cli, "settings.json");
    if (fs.existsSync(settings)) {
      try {
        if (
          fs.lstatSync(settings).isSymbolicLink() ||
          Object.keys(JSON.parse(fs.readFileSync(settings, "utf8"))).length
        )
          throw Error();
      } catch {
        throw Error("ANTIGRAVITY_PROFILE_UNSAFE");
      }
    }
  }
  /** @param {string[]} args */
  async command(args) {
    if (this.closing) throw Error("ANTIGRAVITY_CLOSED");
    this.checkProfile();
    const child = this.spawn(
      this.config.command || "agy",
      [...this.profileArgs(), ...args],
      {
        cwd: this.root,
        env: isolatedEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      },
    );
    let output = "",
      diagnostic = "",
      failed = false;
    child.stdout?.on("data", (b) => {
      output += b;
      if (output.length > MAX_OUTPUT) {
        failed = true;
        this.stop(child, "SIGKILL");
      }
    });
    child.stderr?.on("data", (b) => {
      diagnostic = (diagnostic + b).slice(-65536);
    });
    const timer = setTimeout(() => {
      failed = true;
      this.stop(child, "SIGKILL");
    }, 30000);
    let finishDone = () => {};
    const entry = {
      abort: () => {
        failed = true;
        this.stop(child, "SIGKILL");
      },
      done: new Promise((resolve) => {
        finishDone = () => resolve(undefined);
      }),
    };
    this.active.add(entry);
    try {
      const code = await new Promise((resolve, reject) => {
        child.once("error", () => reject(Error("ANTIGRAVITY_NOT_FOUND")));
        child.once("close", resolve);
      });
      if (failed || code !== 0) {
        if (antigravityFailure(diagnostic).category === "authentication")
          throw Error("ANTIGRAVITY_LOGIN_REQUIRED");
        throw Error("ANTIGRAVITY_PROBE_FAILED");
      }
      return output;
    } finally {
      clearTimeout(timer);
      this.active.delete(entry);
      finishDone();
    }
  }
  async models() {
    const text = await this.command(["models"]);
    const models = text.split(/\r?\n/).flatMap((line) => {
      const match = /^([a-zA-Z0-9][a-zA-Z0-9._-]*)\t([^\r\n]+)$/.exec(line);
      return match ? [{ id: match[1], name: match[2] }] : [];
    });
    if (!models.length) throw Error("ANTIGRAVITY_PROBE_FAILED");
    return models;
  }
  async health() {
    const models = await this.models();
    if (this.config.model && !models.some((m) => m.id === this.config.model))
      throw Error("BACKEND_MODEL_UNAVAILABLE");
    return { models, endpoint: "stdio" };
  }
  /** @param {RunParams} params @param {string} signature */
  prepare(params, signature) {
    this.checkProfile();
    const key = createHash("sha256")
      .update(params.conversation || "subject")
      .digest("hex");
    const workspaces = privateDirectory(path.join(this.root, "workspaces"));
    const workspace = privateDirectory(path.join(workspaces, key));
    isolatedWorkspace(workspace);
    const custom = privateDirectory(path.join(workspace, ".agents"));
    const agents = privateDirectory(path.join(custom, "agents"));
    const binding = path.join(workspace, "session.json");
    if (this.conversations.has(key))
      throw Error("ANTIGRAVITY_CONVERSATION_BUSY");
    if (params.session) {
      const file = path.join(
        this.profile,
        "cli",
        "conversations",
        params.session.id + ".db",
      );
      let bound;
      try {
        if (fs.lstatSync(binding).isSymbolicLink()) throw Error();
        bound = JSON.parse(fs.readFileSync(binding, "utf8"));
      } catch {
        /* A lost binding is not permission to resume another chat. */
      }
      const nativeSignature = params.session.nativeSignature;
      const desktopMigration =
        /^antigravity-(?:tools-v3|acp-v1):contract-v4:/.test(
          nativeSignature || "",
        );
      const nativeBindingMatches =
        nativeSignature &&
        bound?.signature === nativeSignature &&
        (!desktopMigration ||
          (params.desktopUnified &&
            params.conversation === "@desktop" &&
            authenticatesSessionContract(
              this,
              { ...params.session, signature: nativeSignature },
              bound.contract,
            )));
      if (
        !uuid.test(params.session.id) ||
        !fs.existsSync(file) ||
        fs.lstatSync(file).isSymbolicLink() ||
        bound?.id !== params.session.id ||
        (!nativeBindingMatches &&
          !this.acceptsSession(
            {
              backend: "antigravity",
              id: bound?.id,
              signature: bound?.signature,
            },
            params.tools,
            bound?.contract,
          ))
      ) {
        const error = Error("ANTIGRAVITY_SESSION_UNAVAILABLE");
        if (desktopMigration) throw new SessionPreparationFailure(error);
        params.saveSession(null);
        throw new SessionUnavailableFailure(error.message);
      }
    }
    return { key, workspace, custom, agents, binding, signature };
  }
  /** @param {RunParams} params @param {ReturnType<AntigravityBackend["prepare"]>} details
   * @param {AntigravityMedia} media @param {boolean} [reuse] @param {string} [mediaRoot] */
  configure(
    params,
    { workspace, custom, agents },
    media,
    reuse = false,
    mediaRoot,
  ) {
    const acp = this.config.cliProtocol === "acp";
    const routingTools = acp ? acpToolRouting(params.tools) : null;
    const names = new Set(
      routingTools
        ? [
            ...routingTools.nativeTools.map(({ name }) => name),
            ...routingTools.entries.keys(),
          ]
        : reuse
          ? ["qq_turn_call"]
          : params.tools.map(({ name }) => name),
    );
    let hook = [process.execPath, path.join(here, "antigravity-guard.mjs")]
      .map((v) => antigravityShellQuote(v))
      .join(" ");
    if (process.platform === "win32") {
      // The CLI escapes quoted hook commands before invoking cmd.exe. A
      // relative batch name avoids that extra quoting while keeping paths
      // with spaces inside the bridge-owned script and preserving stdin.
      managedFile(
        path.join(workspace, "qq-agents-hook.cmd"),
        `@echo off\r\nchcp 65001 >nul\r\n${hook}\r\nexit /b %errorlevel%\r\n`,
      );
      hook = "qq-agents-hook.cmd";
    }
    managedFile(
      path.join(custom, "hooks.json"),
      JSON.stringify({
        "qq-agents": {
          PreToolUse: [
            {
              matcher: "*",
              hooks: [{ type: "command", command: hook, timeout: 5 }],
            },
          ],
        },
      }),
    );
    managedFile(
      path.join(custom, "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          "qq-agents": {
            command: process.execPath,
            args: [path.join(here, "antigravity-mcp.mjs")],
            enabledTools: [...names],
            // ACP can switch between lazy and native routes across sessions.
            // Register the reply path before generation using the same allowlist.
            ...(acp
              ? {
                  tools: Object.fromEntries(
                    [...names]
                      .filter((name) => acpEagerTools.has(name))
                      .map((name) => [name, { eager: true }]),
                  ),
                }
              : {}),
            timeoutSeconds: 660,
          },
        },
      }),
    );
    const agentFile = path.join(agents, "qq-agents.md");
    const routing = reuse
      ? 'Use only call_mcp_tool with ServerName="qq-agents", ToolName="qq_turn_call" and Arguments={"epoch":the current bridge epoch,"name":an allowed logical tool name,"arguments":that tool arguments}. The epoch is a public routing label, not authorization. Take it only from the current bridge input, never a historical turn. Tool schemas below describe logical arguments inside the envelope. '
      : "";
    if (
      !params.session ||
      params.instructions !== undefined ||
      !fs.existsSync(agentFile)
    )
      managedFile(
        agentFile,
        `---\nname: qq-agents\ndescription: QQ Agents restricted role\nmainAgent: true\nsubagent: false\ntools:\n  - finish\n  - view_file\nenable_mcp_tools: true\ncommandExecutionPolicy: off\n---\n${params.instructions || ""}\n\n${routing}Use the qq-agents MCP tools for actions. ${reuse ? "" : genericMcpGuide}Do not guess parameter names or read framework source to discover arguments. The current chat and authorization are bound by the bridge; never add target, chatId or context fields unless the schema requires them. Ordinary assistant text is never delivered to QQ. Only native read_file (Path) or legacy view_file (AbsolutePath) on the exact image paths returned by an authorized tool in the CURRENT turn is allowed. Always call the native image reader before describing those pixels; MCP path text is not visual evidence. Never read other files or reuse a previous turn image path; request the original bridge tool again. No native task, filesystem writes, shell, browser, scheduling or subagent actions are authorized.\n\nAllowed tool argument schemas keyed by ToolName (required fields and additionalProperties are binding):\n${JSON.stringify(Object.fromEntries(params.tools.map(({ name, inputSchema }) => [name, antigravitySchemaContract(inputSchema)])))}\n`,
      );
    else {
      // Preserve the role instructions while refreshing compatible optional fields.
      if (fs.lstatSync(agentFile).isSymbolicLink())
        throw Error("ANTIGRAVITY_WORKSPACE_UNSAFE");
      const previous = fs.readFileSync(agentFile, "utf8");
      const marker =
        "\n\nAllowed tool argument schemas keyed by ToolName (required fields and additionalProperties are binding):\n";
      const offset = previous.lastIndexOf(marker);
      if (offset < 0) throw Error("ANTIGRAVITY_WORKSPACE_UNSAFE");
      managedFile(
        agentFile,
        // Native aliases resolve to one tool; register it once and preserve the transcript.
        previous
          .slice(0, offset)
          .replace(
            "\ntools:\n  - finish\n  - read_file\n  - view_file\n",
            "\ntools:\n  - finish\n  - view_file\n",
          )
          .replace(
            "\ntools:\n  - finish\nenable_mcp_tools:",
            "\ntools:\n  - finish\n  - view_file\nenable_mcp_tools:",
          )
          .replace(
            "Only native view_file on the exact image paths",
            "Only native read_file (Path) or legacy view_file (AbsolutePath) on the exact image paths",
          )
          .replace(
            "Always call view_file before describing those pixels",
            "Always call the native image reader before describing those pixels",
          ) +
          marker +
          JSON.stringify(
            Object.fromEntries(
              params.tools.map(({ name, inputSchema }) => [
                name,
                antigravitySchemaContract(inputSchema),
              ]),
            ),
          ) +
          "\n",
      );
    }
    if (acp) {
      // Replace only bridge-owned guidance, preserving arbitrary role instructions.
      const headless =
        "Only native read_file (Path) or legacy view_file (AbsolutePath) on the exact image paths returned by an authorized tool in the CURRENT turn is allowed. Always call the native image reader before describing those pixels; MCP path text is not visual evidence. Never read other files or reuse a previous turn image path; request the original bridge tool again. ";
      const imageGuide = acpDesktopScreen(params)
        ? acpScreenshotGuide
        : acpImageGuide;
      const acpMcpGuide =
        acpNativeGuide +
        (names.has(ACP_TOOL_CALL) ? acpToolFallback + " " : "");
      const sourceGuide = fs.readFileSync(agentFile, "utf8");
      const guide = sourceGuide
        .replace(acpNativeGuide + acpToolFallback + " ", acpNativeGuide)
        .replace(previousAcpMcpGuide, acpNativeGuide)
        .replace(genericMcpGuide, acpNativeGuide)
        .replace(acpNativeGuide, acpMcpGuide)
        .replace(
          [
            acpScreenshotGuide,
            acpImageGuide,
            headless,
            previousAcpImageGuide,
            previousAcpScopedImageGuide,
            previousAcpScopedScreenshotGuide,
            previousAcpScreenshotGuide,
            legacyAcpInlineScreenshotGuide,
          ].find((text) => sourceGuide.includes(text)) || headless,
          imageGuide,
        );
      managedFile(agentFile, guide);
    }
    const settings = path.join(workspace, "settings.json");
    managedFile(
      settings,
      JSON.stringify({
        toolPermission: "request-review",
        useG1Credits: false,
        permissions: {
          deny: [
            "command(*)",
            "write_file(*)",
            "read_url(*)",
            "execute_url(*)",
          ],
          allow: [
            ...[...names].map((name) => `mcp(qq-agents/${name})`),
            ...(acp
              ? []
              : [
                  `read_file(${(mediaRoot || media.prepare()).replaceAll("\\", "/")}/*)`,
                ]),
          ],
        },
      }),
    );
    return settings;
  }
  /** @param {RunParams} params @param {string} workspace @param {string} settings
   * @param {string} endpoint @param {string} token */
  spawnCli(params, workspace, settings, endpoint, token) {
    const childEnv = isolatedEnv();
    if (process.platform === "win32") {
      // The CLI may execute hooks outside the chat workspace. Resolve only
      // this bridge-owned batch entry through the turn's child environment.
      childEnv.PATH = [workspace, childEnv.PATH]
        .filter(Boolean)
        .join(path.delimiter);
    }
    if (this.config.cliProtocol === "acp")
      return this.spawn(
        process.execPath,
        [
          path.join(here, "antigravity-acp.mjs"),
          JSON.stringify({
            command: this.config.command || "agy",
            profile: this.profile,
            settings,
            workspace,
            model: this.config.model,
            effort: this.config.effort,
            session: params.session?.id,
            desktop: params.desktop === true,
            desktopScreen: acpDesktopScreen(params),
            bridgeTools: params.tools.length > 0,
            groupToolNames: params.conversation?.startsWith("group:")
              ? params.tools
                  .map(({ name }) => name)
                  .filter(
                    (name) =>
                      name === "conversation_read" || acpReplyActions.has(name),
                  )
              : undefined,
            videoFrames: params.tools.some(({ name }) => name === "video_read"),
          }),
        ],
        {
          cwd: workspace,
          env: { ...childEnv, QQ_AGY_ENDPOINT: endpoint, QQ_AGY_TOKEN: token },
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
          windowsHide: true,
        },
      );
    return this.spawn(
      this.config.command || "agy",
      [
        ...this.profileArgs(),
        "--settings",
        settings,
        "--agent",
        "qq-agents",
        "--disable-slash-commands",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        ...(this.config.model ? ["--model", this.config.model] : []),
        ...(this.config.effort ? ["--effort", this.config.effort] : []),
        ...(params.session ? ["--conversation", params.session.id] : []),
      ],
      {
        cwd: workspace,
        env: {
          ...childEnv,
          QQ_AGY_ENDPOINT: endpoint,
          QQ_AGY_TOKEN: token,
        },
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      },
    );
  }
  /** @param {RunParams} params @param {ReturnType<AntigravityBackend["prepare"]>} details @param {string} id */
  bindSession(params, details, id) {
    managedFile(
      details.binding,
      JSON.stringify({
        id,
        signature: details.signature,
        contract: sessionContract(this, params.tools),
      }),
    );
    params.saveSession({
      backend: "antigravity",
      id,
      signature: details.signature,
    });
  }
  /** Unverified native recovery is retired independently of the model outcome.
   * @param {RunParams} params @param {string} binding @param {number} start */
  retireCompletedSession(params, binding, start) {
    // Revoke the persisted reference even if a local binding cannot be replaced.
    antigravityDiagnostic(params, start, {
      origin: "finalization",
      phase: "settled",
      sessionDisposition: "retiring",
    });
    params.saveSession(null);
    antigravityDiagnostic(params, start, {
      origin: "finalization",
      phase: "settled",
      sessionDisposition: "retired",
    });
    try {
      if (fs.existsSync(binding)) managedFile(binding, "{}\n");
    } catch {
      console.warn("Antigravity retired binding cleanup failed");
    }
  }
  /** @param {RunParams} params */
  async runReusable(params) {
    const start = performance.now();
    if (this.closing) throw Error("ANTIGRAVITY_CLOSED");
    if (params.signal.aborted) throw Error("ABORTED");
    const signature = this.sessionSignature(params.tools);
    assertSession(params.session, "antigravity", signature);
    const details = await beforeSessionInput(params.session, async () => {
      const prepared = this.prepare(params, signature);
      // Acquire ownership before the preparation wrapper yields to another run.
      this.conversations.add(prepared.key);
      return prepared;
    });
    let worker = this.workers.get(details.key);
    let inputSubmitted = false;
    let finishDone = () => {};
    const entry = {
      abort: () => {
        if (worker) void worker.close();
      },
      done: new Promise((resolve) => {
        finishDone = () => resolve(undefined);
      }),
    };
    this.active.add(entry);
    try {
      if (worker && !worker.matches(params, signature)) {
        await worker.close();
        worker = undefined;
      }
      if (this.closing || params.signal.aborted) throw Error("ABORTED");
      if (!worker) {
        worker = new AntigravityStreamWorker(this, details, params);
        this.workers.set(details.key, worker);
      }
      const preparationMs = performance.now() - start;
      await worker.run({
        ...params,
        onInputSubmitted: () => {
          inputSubmitted = true;
          params.onInputSubmitted?.();
        },
        onTiming: (value) =>
          params.onTiming?.({
            ...value,
            elapsedMs: preparationMs + value.elapsedMs,
          }),
      });
      if (!worker.available)
        this.retireCompletedSession(params, details.binding, start);
      else
        antigravityDiagnostic(params, start, {
          origin: "finalization",
          phase: "settled",
          sessionDisposition: "retained",
        });
      if (worker.available && !this.closing) {
        worker.idle(this.config.cliReuse?.idleTimeoutMs ?? 600000);
        const idle = [...this.workers.values()]
          .filter((value) => !value.turn)
          .sort((a, b) => a.lastUsed - b.lastUsed);
        const limit = this.config.cliReuse?.maxIdleProcesses ?? 2;
        for (const unused of idle.slice(0, Math.max(0, idle.length - limit))) {
          try {
            await unused.close();
          } catch {
            // Pool housekeeping must not invalidate a completed turn or expose
            // cleanup diagnostics that may contain private filesystem details.
            console.warn("Antigravity idle worker cleanup failed");
          }
        }
      }
    } catch (error) {
      if (worker) {
        try {
          await worker.close();
        } catch {
          // Teardown cannot replace the input-stage evidence or the original failure.
          console.warn("Antigravity worker cleanup failed");
        }
      }
      if (
        params.session &&
        !params.signal.aborted &&
        error instanceof Error &&
        !inputSubmitted
      )
        throw new SessionPreparationFailure(error);
      if (fs.existsSync(details.binding)) managedFile(details.binding, "{}\n");
      params.saveSession(null);
      throw error;
    } finally {
      this.active.delete(entry);
      this.conversations.delete(details.key);
      finishDone();
    }
  }
  /** @param {{windowId?: string, actorGeneration?: string}} [filter] */
  async closeSocialSessions(filter = {}) {
    await closeSocialSessions(this, filter);
  }
  /** @param {any} params */
  async runDesktop(params) {
    return this.runIsolated(params, "desktop");
  }
  /** @param {any} params */
  async runSocial(params) {
    return this.runIsolated(params, "social");
  }
  /** @param {any} params @param {"social" | "desktop"} surface */
  async runIsolated(params, surface) {
    return runNativeSocial(
      this,
      params,
      (session, conversation) =>
        this.disposeIsolatedSession(session, conversation),
      surface,
    );
  }

  /** @param {import("./session-contract.mjs").StoredSession|null|undefined} session @param {string} conversation */
  async disposeIsolatedSession(session, conversation) {
    const key = createHash("sha256").update(conversation).digest("hex");
    try {
      fs.rmSync(path.join(this.root, "workspaces", key), {
        recursive: true,
        force: true,
      });
      if (session)
        for (const suffix of ["", "-wal", "-shm"])
          fs.rmSync(
            path.join(
              this.profile,
              "cli",
              "conversations",
              session.id + ".db" + suffix,
            ),
            { force: true },
          );
    } catch {
      throw Error("SOCIAL_CONTEXT_FINALIZATION_FAILED");
    }
  }

  /** @param {RunParams} params */
  async run(params) {
    return params.privateMail
      ? this.runPrivateMail(params)
      : this.runInWorkspace(params);
  }

  /** @param {RunParams} params */
  async runPrivateMail(params) {
    if (params.session || params.recovery)
      throw Error("SESSION_REQUIRES_HANDOFF");
    if (this.closing) throw Error("ANTIGRAVITY_CLOSED");
    if (params.signal.aborted) throw Error("ABORTED");
    const root = fs.mkdtempSync(path.join(this.root, "private-mail-"));
    const controller = new AbortController();
    const signal = AbortSignal.any([params.signal, controller.signal]);
    /** @type {AntigravityBackend|undefined} */
    let scoped;
    /** @type {Set<Promise<void>>} */
    const running = new Set();
    let finish = () => {};
    const done = new Promise((resolve) => {
      finish = () => resolve(undefined);
    });
    const abort = () => {
      controller.abort();
      // The capability probe has not installed the normal turn abort handler.
      void scoped?.cancel().catch(() => controller.abort());
    };
    const entry = { abort, done };
    this.active.add(entry);
    params.signal.addEventListener("abort", abort, { once: true });
    let failed = false;
    let failure;
    try {
      const temporary = privateDirectory(path.join(root, "tmp"));
      scoped = new AntigravityBackend(this.config, this.agent, {
        root,
        spawn: /** @type {typeof crossSpawn} */ (
          (command, args, options) => {
            const child = this.spawn(command, args, {
              ...options,
              env: {
                ...options?.env,
                TMPDIR: temporary,
                TMP: temporary,
                TEMP: temporary,
              },
            });
            // A process may still write after stdin failure or cancellation.
            // Wait for its actual close before removing the isolated data root.
            const closed = new Promise((resolve) => {
              child.once("close", () => resolve(undefined));
            });
            running.add(closed);
            void closed.then(() => running.delete(closed));
            return child;
          }
        ),
        stop: this.stop,
      });
      try {
        // Check both routing flags without giving an incompatible CLI any mail.
        // The fresh profile has no conversations of its own to resume.
        const listing = await scoped.command(["conversations", "list"]);
        if (listing.trim() !== "No saved conversations found.")
          throw Error("ANTIGRAVITY_PROBE_FAILED");
      } catch (error) {
        if (signal.aborted) throw Error("ABORTED", { cause: error });
        throw new SessionPreparationFailure(
          Error("GAIA_WORLD_PRIVATE_UNAVAILABLE", { cause: error }),
        );
      }
      if (signal.aborted) throw Error("ABORTED");
      await scoped.runInWorkspace({
        ...params,
        signal,
        dream: true,
        conversation: "private-mail",
        saveSession() {},
      });
    } catch (error) {
      failed = true;
      failure = error;
    }
    params.signal.removeEventListener("abort", abort);
    let teardownError;
    try {
      await scoped?.close();
    } catch (error) {
      teardownError = error;
    }
    try {
      await Promise.all(running);
      fs.rmSync(root, { recursive: true, force: true });
    } catch (error) {
      teardownError ??= error;
    } finally {
      this.active.delete(entry);
      finish();
    }
    if (teardownError)
      throw Error("SOCIAL_CONTEXT_FINALIZATION_FAILED", {
        cause: teardownError,
      });
    if (failed) throw failure;
  }

  /** @param {RunParams} params */
  async runInWorkspace(params) {
    if (
      this.config.cliProtocol !== "acp" &&
      !params.social &&
      !params.dream &&
      this.config.cliReuse?.enabled
    )
      return this.runReusable(params);
    const timingStart = performance.now();
    const timing = (/** @type {string} */ phase) =>
      params.onTiming?.({
        phase,
        elapsedMs: performance.now() - timingStart,
        processReused: false,
      });
    if (this.closing) throw Error("ANTIGRAVITY_CLOSED");
    if (params.signal.aborted) throw Error("ABORTED");
    const signature = this.sessionSignature(params.tools);
    assertSession(params.session, "antigravity", signature);
    const details = await beforeSessionInput(params.session, async () =>
      this.prepare(params, signature),
    );
    const { key, workspace, binding } = details;
    const token = randomBytes(32).toString("hex");
    let resolveInput = () => {};
    let rejectInput = (/** @type {unknown} */ _error) => {};
    const inputSubmission = new Promise((resolve, reject) => {
      resolveInput = () => resolve(undefined);
      rejectInput = reject;
    });
    void inputSubmission.catch(() => {});
    let live = true;
    let hookDenied = false;
    let ioFailed = false;
    let diagnosticActive = true;
    let terminalObserved = false;
    const pending = new Set();
    const diagnosticEvent = (/** @type {Record<string, unknown>} */ value) =>
      diagnosticActive && antigravityDiagnostic(params, timingStart, value);
    const acp = this.config.cliProtocol === "acp";
    const media = new AntigravityMedia(
      params.privateMail ? this.root : undefined,
      acp,
    );
    const names = new Set(params.tools.map((tool) => tool.name));
    // Screens and video retain their separate native prompt receipts.
    const screenContinuation = acp && acpDesktopScreen(params);
    const videoContinuation = acp && names.has("video_read");
    /** @type {{contents: any[], current: () => boolean, setPending: (pending: boolean, submitted?: boolean) => void} | undefined} */
    let videoFrames;
    /** @type {{payload: {image: any} | {content: any[]}, current: () => boolean, submitted?: () => void} | undefined} */
    let screenFrame;
    /** @type {{id: string, current: () => boolean, submitted?: () => void} | undefined} */
    let screenClaim;
    // Keep declarations, eager registration and dispatch in sync on every ACP load.
    const { nativeTools, entries } = acp
      ? acpToolRouting(params.tools)
      : { nativeTools: params.tools, entries: new Map() };
    const server = http.createServer(async (req, res) => {
      const reply = (
        /** @type {number} */ status,
        /** @type {unknown} */ body,
      ) => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.headers.authorization !== `Bearer ${token}` || req.headers.origin)
        return reply(403, { error: "ANTIGRAVITY_MCP_FORBIDDEN" });
      if (req.method === "GET" && req.url === "/lease")
        return reply(200, { alive: true });
      if (!live || params.signal.aborted)
        return reply(410, { error: "ANTIGRAVITY_TURN_INACTIVE" });
      if (
        videoContinuation &&
        req.method === "POST" &&
        req.url === "/video-frames"
      ) {
        const frames = videoFrames;
        videoFrames = undefined;
        try {
          const contents = frames?.current() ? frames.contents : [];
          if (frames) {
            frames.setPending(false);
            if (contents.length)
              res.once("finish", () => frames.setPending(false, true));
          }
          return reply(200, { contents });
        } catch {
          return reply(200, { contents: [] });
        }
      }
      if (
        screenContinuation &&
        req.method === "POST" &&
        req.url === "/desktop-frame"
      ) {
        const frame = screenFrame;
        screenFrame = undefined;
        /** @type {{image: any} | {content: any[]}} */
        let payload = { image: null };
        let receiptId;
        try {
          if (frame?.current()) {
            payload = frame.payload;
            receiptId = randomBytes(16).toString("hex");
            screenClaim = {
              id: receiptId,
              current: frame.current,
              submitted: frame.submitted,
            };
          }
        } catch {
          // A revoked or expired frame must not leave this turn.
        }
        return reply(200, {
          ...payload,
          ...(receiptId && { receiptId }),
        });
      }
      if (
        screenContinuation &&
        req.method === "POST" &&
        req.url === "/desktop-frame-ack"
      ) {
        let body = "";
        for await (const part of req) {
          body += part;
          if (body.length > 256) return reply(413, {});
        }
        let receiptId;
        try {
          ({ receiptId } = JSON.parse(body));
        } catch {
          return reply(400, {});
        }
        const claim = screenClaim;
        if (!claim || receiptId !== claim.id) return reply(409, {});
        screenClaim = undefined;
        try {
          if (live && !params.signal.aborted && claim.current())
            claim.submitted?.();
        } catch {
          // An expired grant cannot confirm a late image.
        }
        return reply(200, {});
      }
      if (req.method === "POST" && req.url === "/hook-denied") {
        hookDenied = true;
        const hookReason = req.headers["x-qq-hook-reason"];
        if (
          typeof hookReason === "string" &&
          antigravityHookDenialCodes.has(hookReason)
        )
          diagnosticEvent({
            origin: "tool-hook",
            phase: "running",
            hookReason,
          });
        return reply(200, {});
      }
      if (req.method === "GET" && req.url === "/catalog")
        return reply(200, {
          tools: [...nativeTools, ...entries.values()],
          nativeMcp: acp,
          images: media.catalog(),
        });
      if (req.method !== "POST" || req.url !== "/call") return reply(404, {});
      /** @type {import("./session-contract.mjs").ToolSpec | undefined} */
      let spec;
      try {
        let body = "";
        for await (const part of req) {
          body += part;
          if (body.length > 1048576) return reply(413, {});
        }
        const value = JSON.parse(body);
        let { name, arguments: args } = value;
        await inputSubmission;
        if (!live || params.signal.aborted) return reply(410, {});
        const entry = entries.get(name);
        if (entry) {
          const envelope = acpActionEnvelope.parse(args);
          const actions = entry.inputSchema.properties.name.enum;
          if (actions && !actions.includes(envelope.name))
            return reply(403, {});
          name = envelope.name;
          args = envelope.argumentsJson;
        } else if (
          (entries.has(acpDesktopName) && acpDesktopActions.has(name)) ||
          (entries.has(acpVideoName) && name === VIDEO_READ)
        )
          return reply(403, {});
        if (!names.has(name)) {
          if (entry && value.name === ACP_TOOL_CALL)
            throw Error("TOOL_DISABLED");
          return reply(403, {});
        }
        spec = params.tools.find((tool) => tool.name === name);
        if (name === DESKTOP_DECISION && screenFrame)
          return reply(200, acpScreenWaiting);
        const accepted = Promise.resolve().then(() => {
          if (
            cancelled ||
            params.signal.aborted ||
            (!live && !terminalObserved)
          )
            throw Error("ABORTED");
          return params.callTool(name, args || {});
        });
        pending.add(accepted);
        let result;
        try {
          result = await accepted;
        } finally {
          pending.delete(accepted);
        }
        if (!live || params.signal.aborted) return reply(410, {});
        // ACP can replace large textual MCP results with a file path. The
        // model must receive the inline review page before it can act on it.
        const inlineChatInput =
          this.config.cliProtocol === "acp" &&
          ((result && typeof result === "object" && "preparation" in result) ||
            [
              "conversation_read",
              "memory_read",
              "qq_wait_for_messages",
            ].includes(name));
        /** @type {typeof screenFrame} */
        let frame;
        /** @type {typeof videoFrames} */ let pendingVideo;
        const { wire: content, receipt } = await finalizeMcpOutput(
          params,
          result,
          (value) => {
            if (videoContinuation && name === "video_read" && !value.isError) {
              const current = value[mediaLease];
              if (typeof current !== "function" || videoFrames)
                throw Error("VIDEO_BUSY");
              pendingVideo = {
                contents: value.content,
                current,
                setPending: value[videoDelivery],
              };
              return {
                content: [
                  {
                    type: "text",
                    text: videoResponseGuide,
                  },
                ],
              };
            }
            if (
              !screenContinuation ||
              name !== DESKTOP_SCREEN_VIEW ||
              value.isError
            )
              return media.fromTool(value, params.signal);
            const content = value.content;
            const images = content.filter(
              (/** @type {any} */ item) => item.type === "image",
            );
            const current = value[mediaLease];
            if (
              typeof current !== "function" ||
              images.length === 0 ||
              images.length > MAX_DESKTOP_CAPTURE_DISPLAYS ||
              content.length > MAX_DESKTOP_CAPTURE_DISPLAYS * 2 ||
              content.some((/** @type {any} */ item) =>
                item.type === "image"
                  ? item.mimeType !== "image/jpeg" ||
                    typeof item.data !== "string" ||
                    item.data.length > MAX_DESKTOP_CAPTURE_ENCODED
                  : item.type !== "text" ||
                    typeof item.text !== "string" ||
                    item.text.length > 512,
              ) ||
              images.reduce(
                (/** @type {number} */ bytes, /** @type {any} */ image) =>
                  bytes + Buffer.byteLength(image.data, "base64"),
                0,
              ) > MAX_DESKTOP_CAPTURE_BYTES
            )
              throw Error("DESKTOP_SCREEN_UNAVAILABLE");
            frame = {
              payload: value[desktopCaptureBatch]
                ? { content }
                : { image: images[0] },
              current,
              submitted: value[mediaSubmitted],
            };
            return acpScreenWaiting;
          },
          inlineChatInput ? 8192 : undefined,
        );
        if (!live || params.signal.aborted) return reply(410, {});
        if (frame && !content.isError) screenFrame = frame;
        if (pendingVideo && !content.isError) {
          pendingVideo.setPending(true);
          videoFrames = pendingVideo;
        }
        res.once("finish", () => {
          if (live && !params.signal.aborted)
            params.commitToolOutput?.(receipt, toolOutputText(content));
        });
        reply(200, content);
      } catch (error) {
        const { wire: content, receipt } = await finalizeMcpOutput(
          params,
          error,
          (value) => {
            if (spec && value.isError) {
              const failure = JSON.parse(value.content[0].text);
              if (failure.code === "INVALID_TOOL_ARGUMENTS")
                value.content[0].text = JSON.stringify({
                  ...failure,
                  tool: { name: spec.name, inputSchema: spec.inputSchema },
                });
            }
            return value;
          },
        );
        res.once("finish", () => {
          if (live && !params.signal.aborted)
            params.commitToolOutput?.(receipt, toolOutputText(content));
        });
        reply(200, content);
      }
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve(undefined));
    });
    if (this.conversations.has(key)) {
      server.close();
      throw Error("ANTIGRAVITY_CONVERSATION_BUSY");
    }
    this.conversations.add(key);
    const endpoint = `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (server.address()).port}`;
    /** @type {import("node:child_process").ChildProcess | undefined} */
    let child;
    /** @type {NodeJS.Timeout | undefined} */
    let force;
    let cancelled = false;
    let inputSubmitted = false;
    let abortSettlement = () => {};
    let modelSucceeded = false;
    let acpSessionBound = Boolean(acp && params.session);
    const abort = () => {
      if (cancelled) return;
      cancelled = true;
      live = false;
      rejectInput(Error("ABORTED"));
      abortSettlement();
      server.closeAllConnections();
      if (child) {
        this.stop(child, "SIGINT");
        force = setTimeout(() => {
          if (child) this.stop(child, "SIGKILL");
        }, 2000);
      }
    };
    let finishDone = () => {};
    const entry = {
      abort,
      done: new Promise((resolve) => {
        finishDone = () => resolve(undefined);
      }),
    };
    this.active.add(entry);
    params.signal.addEventListener("abort", abort, { once: true });
    try {
      const settings = this.configure(params, details, media);
      if (params.signal.aborted || cancelled || this.closing)
        throw Error("ABORTED");
      child = this.spawnCli(params, workspace, settings, endpoint, token);
      timing("prepared");
      let buffer = "",
        diagnostic = "",
        bytes = 0,
        initialized = false,
        initializedId = "";
      /** @type {any} */ let terminal;
      let lastResponseStep = -1;
      let responseSeen = false;
      /** @type {number | null} */ let contextTokens = null;
      /** @type {Error | undefined} */ let protocolError;
      const fail = () => {
        diagnosticEvent({
          origin: "protocol",
          phase: "running",
          trustedTerminal: false,
          backendOutcome: "failed",
        });
        protocolError = Error("ANTIGRAVITY_PROTOCOL_ERROR");
        live = false;
        if (child) this.stop(child, "SIGKILL");
      };
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (data) => {
        bytes += data.length;
        if (bytes > MAX_OUTPUT) return fail();
        buffer += data;
        while (buffer.includes("\n")) {
          const end = buffer.indexOf("\n"),
            line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          if (!line.trim()) continue;
          try {
            const event = JSON.parse(line);
            if (event.event === "init") {
              if (
                terminal ||
                initialized ||
                !uuid.test(event.conversation_id) ||
                (params.session && params.session.id !== event.conversation_id)
              )
                return fail();
              initialized = true;
              acpSessionBound ||= acp;
              timing("initialized");
              initializedId = event.conversation_id;
              if (live && !cancelled && !params.signal.aborted) {
                managedFile(
                  binding,
                  JSON.stringify({
                    id: event.conversation_id,
                    signature,
                    contract: sessionContract(this, params.tools),
                  }),
                );
                params.saveSession({
                  backend: "antigravity",
                  id: event.conversation_id,
                  signature,
                });
              }
            } else if (event.event === "step_update") {
              const step = event.step_update;
              if (
                live &&
                initialized &&
                !terminal &&
                step?.conversation_id === initializedId &&
                step.step_type === "agent_response" &&
                Number.isSafeInteger(step.step_index) &&
                step.step_index >= 0 &&
                step.step_index >= lastResponseStep
              ) {
                if (step.step_index > lastResponseStep) {
                  lastResponseStep = step.step_index;
                  contextTokens = null;
                }
                if (step.state === "DONE") {
                  contextTokens = responseOccupancy(step.usage);
                  if (!responseSeen) {
                    responseSeen = true;
                    timing("firstResponse");
                  }
                  timing("lastResponse");
                }
              }
            } else if (event.event === "result") {
              if (
                !initialized ||
                terminal ||
                event.result?.conversation_id !== initializedId ||
                (event.result?.status === "SUCCESS" && !responseSeen)
              )
                return fail();
              terminal = event.result;
              terminalObserved = true;
              timing("terminal");
              diagnosticEvent({
                origin: "terminal",
                phase: "terminal-observed",
                terminalStatus: terminal.status,
                trustedTerminal: true,
              });
              // Revoke before process teardown; a trailing tool cannot use a completed turn.
              live = false;
            }
          } catch {
            return fail();
          }
        }
      });
      child.stderr?.on("data", (data) => {
        diagnostic = (diagnostic + data).slice(-65536);
      });
      const completed = new Promise((resolve, reject) => {
        child?.once("error", () => {
          diagnosticEvent({
            origin: "process-exit",
            phase: terminal ? "settling" : "preparing",
            trustedTerminal:
              Boolean(terminal) && !protocolError && !buffer.trim(),
            workerOutcome: "exit-warning",
          });
          if (terminal) {
            ioFailed = true;
            resolve(null);
          } else {
            const failure = Error("ANTIGRAVITY_NOT_FOUND");
            rejectInput(failure);
            reject(failure);
          }
        });
        child?.once("close", (code, signal) => {
          live = false;
          diagnosticEvent({
            origin: "process-exit",
            phase: "settling",
            trustedTerminal:
              Boolean(terminal) && !protocolError && !buffer.trim(),
            exitCode: code,
            signal,
            wrapperError: diagnostic.includes("AGY_BACKGROUND_START_FAILED"),
            workerOutcome:
              code === 0 && !signal && !ioFailed ? "recycled" : "exit-warning",
          });
          resolve(code);
        });
        child?.stdin?.once("error", (error) => {
          ioFailed = true;
          diagnosticEvent({
            origin: "stdin",
            phase: terminal ? "settling" : "running",
            ioCode: /** @type {NodeJS.ErrnoException} */ (error).code,
            trustedTerminal:
              Boolean(terminal) && !protocolError && !buffer.trim(),
            workerOutcome: "exit-warning",
          });
          if (!terminal) {
            const failure = antigravityFailure(diagnostic);
            rejectInput(failure);
            reject(failure);
          }
          if (child) this.stop(child, "SIGKILL");
        });
      });
      // Startup can fail while the submission fence is still being awaited.
      void completed.catch(() => {});
      // Prompts and credentials never appear in process arguments. EOF ends this
      // turn's process after its result; subsequent turns explicitly resume by ID.
      try {
        await params.beforeInputSubmitted?.();
      } catch (error) {
        if (
          acp &&
          params.session &&
          !protocolError &&
          error instanceof Error &&
          !(error instanceof SessionUnavailableFailure)
        )
          throw new SessionPreparationFailure(error);
        throw error;
      }
      if (params.signal.aborted) throw Error("ABORTED");
      inputSubmitted = true;
      child.stdin?.write(
        JSON.stringify({
          event: "user",
          message: {
            content: params.prompt + (params.appendPrompt?.() || ""),
            ...(this.config.cliProtocol === "acp"
              ? { inputImages: params.inputImages }
              : {}),
          },
        }) + "\n",
        (error) => {
          if (error) return rejectInput(error);
          if (
            cancelled ||
            params.signal.aborted ||
            protocolError ||
            (!live && !terminalObserved)
          )
            return rejectInput(Error("ABORTED"));
          try {
            params.onInputSubmitted?.();
            timing("inputSubmitted");
            resolveInput();
          } catch (error) {
            rejectInput(error);
          }
        },
      );
      child.stdin?.end();
      await inputSubmission;
      const code = await completed;
      if (cancelled || params.signal.aborted) throw Error("ABORTED");
      if (protocolError) throw protocolError;
      if (buffer.trim()) {
        fail();
        throw protocolError;
      }
      if (!terminal) {
        const acpCode =
          acp &&
          diagnostic
            .split(/\r?\n/)
            .find((line) => acpFailureCategories.has(line));
        if (acpCode === "ANTIGRAVITY_ACP_SESSION_UNAVAILABLE")
          throw new SessionUnavailableFailure(acpCode);
        if (acpCode) {
          const failure = new BackendTurnFailure(
            "antigravity",
            acpCode,
            /** @type {string} */ (acpFailureCategories.get(acpCode)),
            "",
          );
          failure.sessionReusable =
            acpSessionBound &&
            !["response-stream", "cancelled"].includes(failure.category);
          throw failure;
        }
        if (
          acp &&
          diagnostic.split(/\r?\n/).includes("ANTIGRAVITY_PROTOCOL_ERROR")
        )
          throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
        throw antigravityFailure(diagnostic, undefined, hookDenied);
      }
      let rejectCancelled = () => {};
      const cancellation = new Promise((_, reject) => {
        rejectCancelled = () => reject(Error("ABORTED"));
        abortSettlement = rejectCancelled;
        params.signal.addEventListener("abort", rejectCancelled, {
          once: true,
        });
      });
      try {
        await Promise.race([Promise.allSettled([...pending]), cancellation]);
      } finally {
        abortSettlement = () => {};
        params.signal.removeEventListener("abort", rejectCancelled);
      }
      if (cancelled || params.signal.aborted) throw Error("ABORTED");
      if (protocolError) throw protocolError;
      if (terminal?.status !== "SUCCESS")
        throw antigravityFailure(
          diagnostic + " " + (terminal?.error || ""),
          terminal?.status,
          hookDenied,
        );
      if (contextTokens !== null)
        params.onUsage?.({
          source: "measured",
          contextTokens,
          basis:
            "Antigravity latest completed agent_response input_tokens + cache_read_tokens + output_tokens; excludes cumulative result and auxiliary steps",
        });
      modelSucceeded = true;
      diagnosticEvent({
        origin: "finalization",
        phase: "settled",
        trustedTerminal: true,
        backendOutcome: "success",
      });
      if (
        !acp &&
        !params.desktopUnified &&
        (code !== 0 || child.signalCode || ioFailed)
      )
        this.retireCompletedSession(params, binding, timingStart);
      else
        diagnosticEvent({
          origin: "finalization",
          phase: "settled",
          sessionDisposition: "retained",
        });
    } catch (error) {
      diagnosticEvent({
        origin: "finalization",
        phase: "settled",
        backendOutcome:
          cancelled || params.signal.aborted
            ? "cancelled"
            : modelSucceeded
              ? "success"
              : "failed",
      });
      if (
        !acp &&
        params.session &&
        !(error instanceof SessionUnavailableFailure) &&
        !params.signal.aborted &&
        error instanceof Error &&
        (!inputSubmitted || !child?.pid)
      )
        throw new SessionPreparationFailure(error);
      const retainAcpSession =
        (!inputSubmitted && error instanceof SessionPreparationFailure) ||
        (error instanceof BackendTurnFailure && error.sessionReusable);
      if (acp ? !retainAcpSession : !params.desktopUnified) {
        if (fs.existsSync(binding)) managedFile(binding, "{}\n");
        params.saveSession(null);
      } else if (acp) {
        diagnosticEvent({
          origin: "finalization",
          phase: "settled",
          sessionDisposition: "retained",
        });
      }
      throw error;
    } finally {
      diagnosticActive = false;
      live = false;
      rejectInput(Error("ABORTED"));
      screenFrame = undefined;
      screenClaim = undefined;
      try {
        media.close();
      } catch {
        // Local media cleanup must not turn a confirmed success into a backend failure.
        console.warn("Antigravity turn media cleanup failed");
      }
      params.signal.removeEventListener("abort", abort);
      if (force) clearTimeout(force);
      if (child) this.stop(child, "SIGKILL");
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      this.active.delete(entry);
      finishDone();
      this.conversations.delete(key);
      timing("complete");
    }
  }
  async cancel() {
    for (const entry of this.active) entry.abort();
    await Promise.all(
      [...this.workers.values()].map((worker) => worker.close()),
    );
    await Promise.all([...this.active].map((e) => e.done));
  }
  async close() {
    this.closing = true;
    await this.cancel();
    await this.closeSocialSessions();
    await this.external.close();
  }
}
