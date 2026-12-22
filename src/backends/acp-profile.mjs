// @ts-check
import fs from "node:fs";
import { validAcpModel } from "./capabilities.mjs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { buildChildEnv } from "../core/child-env.mjs";

/** @typedef {import("./session-contract.mjs").BackendConfig} Config */
/** @typedef {"role"|"memory"|"work"|"npc"|"probe"} Purpose */
/** @param {string[]} parts */
export function scopeHash(...parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** A server-wide grant would also cover tools added after the initial handshake. */
const bridgeTools = ["bridge_tools", "bridge_call"];
const projectTools = [
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "Bash",
  "WebFetch",
  "WebSearch",
];
/** @param {Purpose} purpose */
export function claudeOptions(purpose) {
  const work = purpose === "work";
  return {
    tools: work ? projectTools : [],
    allowedTools:
      purpose === "role" ? bridgeTools.map((name) => "mcp__qq__" + name) : [],
    settingSources: [],
    strictMcpConfig: true,
    disableSlashCommands: true,
    promptSuggestions: false,
    settings: { disableAllHooks: true, autoMemoryEnabled: false },
    permissionMode: "default",
  };
}
/** @param {Purpose} purpose */
export function openCodeRules(purpose) {
  const actions =
    purpose === "role" || purpose === "memory"
      ? bridgeTools.map((name) => "qq_" + name)
      : purpose === "work"
        ? [
            "read",
            "edit",
            "glob",
            "grep",
            "list",
            "shell",
            "webfetch",
            "websearch",
          ]
        : [];
  return ["*", ...actions].map((action) => ({
    action,
    resource: "*",
    effect: action === "*" ? "deny" : "allow",
  }));
}

/** Only the selected provider's API key enters the child. Never copy auth.json
 * or load the user's plugins into a chat or a project.
 * @param {string} provider */
function openCodeKey(provider) {
  if (provider === "opencode-go" && process.env.OPENCODE_GO_API_KEY)
    return process.env.OPENCODE_GO_API_KEY;
  const directory = path.join(
    process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"),
    "opencode",
  );
  // v2 may leave a stale legacy entry behind. Only consult the selected
  // active API credential. Never migrate or open the user's store for writes.
  const file = path.join(directory, "opencode.db");
  if (fs.existsSync(file)) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      if (
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='credential'",
          )
          .get()
      ) {
        const rows = db
          .prepare(
            "SELECT value FROM credential WHERE integration_id=? AND active=1 LIMIT 2",
          )
          .all(provider);
        if (rows.length !== 1) return;
        const credential = JSON.parse(String(rows[0].value));
        return credential.type === "key" && typeof credential.key === "string"
          ? credential.key
          : undefined;
      }
    } finally {
      db.close();
    }
  }
  const source = path.join(directory, "auth.json");
  if (!fs.existsSync(source)) return;
  const auth = JSON.parse(fs.readFileSync(source, "utf8"));
  const entry = Object.hasOwn(auth, provider) && auth[provider];
  if (entry?.type === "api" && typeof entry.key === "string") return entry.key;
}

/** @param {Config} config @param {string} root @param {string} agentId @param {Purpose} purpose @param {string} scope */
export function acpProfile(config, root, agentId, purpose, scope) {
  const { type, id, model, provider } = config;
  if (!validAcpModel(config)) throw Error("BACKEND_MODEL_UNAVAILABLE");
  const base = path.resolve(
    root,
    "acp",
    type,
    scopeHash(id, agentId, purpose, scope, provider, model),
  );
  // A recall must never load another lookup's transcript, even for the same role.
  if (purpose === "memory") {
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    const dir = fs.mkdtempSync(path.join(base, "lookup-"));
    const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
    try {
      return { ...prepareProfile(config, dir, purpose, scope), cleanup };
    } catch (error) {
      cleanup();
      throw error;
    }
  }
  return prepareProfile(config, base, purpose, scope);
}
/** @param {Config} config @param {string} base @param {Purpose} purpose @param {string} scope */
function prepareProfile(config, base, purpose, scope) {
  const { type, model, provider, command } = config;
  const cwd = purpose === "work" ? scope : path.join(base, "workspace");
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  if (purpose !== "work") fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const env = buildChildEnv("acp");
  Object.assign(env, {
    HOME: base,
    USERPROFILE: base,
    XDG_DATA_HOME: path.join(base, "data"),
    XDG_CACHE_HOME: path.join(base, "cache"),
    XDG_STATE_HOME: path.join(base, "state"),
    XDG_CONFIG_HOME: path.join(base, "config"),
  });
  if (type === "claude") {
    env.CLAUDE_AGENT_ACP_PROTOCOL = "v1";
    env.CLAUDE_CONFIG_DIR = path.join(base, ".claude");
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    env.DISABLE_AUTOUPDATER = "1";
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
    env.ENABLE_TOOL_SEARCH = "false";
    if (process.env.CLAUDE_CODE_EXECUTABLE)
      env.CLAUDE_CODE_EXECUTABLE = process.env.CLAUDE_CODE_EXECUTABLE;
    if (provider === "deepseek") {
      if (!process.env.DEEPSEEK_API_KEY) throw Error("ACP_LOGIN_REQUIRED");
      env.ANTHROPIC_BASE_URL = "https://api.deepseek.com/anthropic";
      env.ANTHROPIC_AUTH_TOKEN = process.env.DEEPSEEK_API_KEY;
      env.ANTHROPIC_MODEL = model;
      for (const name of ["HAIKU", "OPUS", "SONNET"])
        env["ANTHROPIC_DEFAULT_" + name + "_MODEL"] = model;
      env.CLAUDE_CODE_SUBAGENT_MODEL = model;
    } else if (process.env.ANTHROPIC_API_KEY)
      env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
    else if (process.env.CLAUDE_CODE_OAUTH_TOKEN)
      env.CLAUDE_CODE_OAUTH_TOKEN = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else throw Error("ACP_LOGIN_REQUIRED");
    return { command, cwd, args: [], env, cleanup: () => {} };
  }
  const key = model.split("/")[0];
  const apiKey = key && openCodeKey(key);
  if (key && key !== "opencode" && !apiKey) throw Error("ACP_LOGIN_REQUIRED");
  if (apiKey) env.QQ_MODEL_KEY = apiKey;
  env.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
  env.OPENCODE_DISABLE_AUTOUPDATE = "1";
  // Watcher registration can stall ACP startup. Only project work uses a live
  // directory; isolated workers read fresh configuration on each launch.
  if (purpose !== "work") env.OPENCODE_FILEWATCHER_DISABLE = "1";
  // A unique config directory prevents concurrent launches racing the policy file.
  const dir = fs.mkdtempSync(path.join(base, "config-"));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    env.XDG_CONFIG_HOME = dir;
    fs.mkdirSync(path.join(dir, "opencode"), { mode: 0o700 });
    fs.writeFileSync(
      path.join(dir, "opencode", "opencode.json"),
      JSON.stringify({
        ...(model && { model }),
        ...(apiKey && { providers: { [key]: { env: ["QQ_MODEL_KEY"] } } }),
        permissions: openCodeRules(purpose),
      }),
      { mode: 0o600, flag: "wx" },
    );
    return { command, cwd, args: ["acp"], env, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
