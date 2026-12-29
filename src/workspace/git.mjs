// @ts-check
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { promisify } from "node:util";
import {
  requestGithub,
  roleApp,
  botEmail,
  RoleAppTokens,
} from "./github-app.mjs";
import { readDiscussion, discussionPage } from "./pull-feedback.mjs";
import { invitations, pullFiles } from "./peer-review.mjs";
import {
  decodeWorkspaceText,
  isSensitiveWorkspaceEntry,
  normalizeRelPath,
} from "./service.mjs";

/** @typedef {import("./policy.mjs").SharedWorkspaceConfig} Workspace */
/** @typedef {{tree:string,paths:string[],layer?:string,source?:string}} MergePlan */

const execFileAsync = promisify(execFile);
const MAX_DIFF_CHARS = 16000;
const MAX_BUFFER = 2 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30000;
const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,60}$/;
const HEX_REF_RE = /^[0-9a-fA-F]{4,40}$/;
const LOG_SEP = "\x1f";
const LOG_END = "\x1e";

const SAFE_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  // Windows system environment required by Git for Windows / MSYS2 runtime.
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "PROGRAMDATA",
  "SYSTEMDRIVE",
  "HOMEDRIVE",
  "HOMEPATH",
];

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
];

const SAFE_ENV_UPPER = new Set(SAFE_ENV_KEYS.map((k) => k.toUpperCase()));
const PROXY_ENV_UPPER = new Set(PROXY_ENV_KEYS.map((k) => k.toUpperCase()));

/** @param {unknown} value */
const fingerprintOf = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** @param {string} text @param {number} [maxChars] */
function boundText(text, maxChars = MAX_DIFF_CHARS) {
  if (text.length <= maxChars) return { text, truncated: false };
  const suffix = "\n... [output truncated]";
  return {
    text: text.slice(0, Math.max(0, maxChars - suffix.length)) + suffix,
    truncated: true,
  };
}

/** @param {string} url @returns {{owner: string, repo: string, fullName: string} | null} */
export function parseGithubRemoteUrl(url) {
  const trimmed = String(url || "").trim();
  const httpsMatch =
    /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
      trimmed,
    );
  const sshMatch =
    /^git@github\.com:([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
      trimmed,
    );
  const match = httpsMatch || sshMatch;
  if (!match) return null;
  const owner = match[1];
  const repo = match[2];
  if (repo === "." || repo === "..") return null;
  return { owner, repo, fullName: `${owner}/${repo}` };
}

/** @param {string} remoteUrl */
function isLocalBareRemote(remoteUrl) {
  const trimmed = String(remoteUrl || "").trim();
  if (!trimmed) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return false;
  // Reject SCP-style SSH remotes (e.g. git@github.com:org/repo.git) without rejecting Windows drive paths.
  if (/^[^/\\]+@[^/\\]+:/.test(trimmed)) return false;
  return path.isAbsolute(trimmed);
}

/** @param {boolean} includeNetwork */
function buildGitEnv(includeNetwork = false) {
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/bin/false",
  };
  for (const key of Object.keys(process.env)) {
    const upper = key.toUpperCase();
    if (
      (SAFE_ENV_UPPER.has(upper) ||
        (includeNetwork && PROXY_ENV_UPPER.has(upper))) &&
      process.env[key] !== undefined
    ) {
      env[key] = process.env[key];
    }
  }
  return env;
}

/** @param {string} rawPath */
function isSafeGitPath(rawPath) {
  try {
    normalizeRelPath(rawPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Strips potentially unsafe paths (e.g. `.env`, `.ssh/*`, `.git/*`) from porcelain output.
 * @param {string} stdout
 */
function parsePorcelainZ(stdout) {
  /** @type {Array<{path: string, indexStatus: string, workTreeStatus: string, origPath?: string}>} */
  const files = [];
  const entries = stdout.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || entry.length < 4) continue;
    const indexStatus = entry[0];
    const workTreeStatus = entry[1];
    const filePath = entry.slice(3);
    /** @type {string | undefined} */
    let origPath;
    if (
      (indexStatus === "R" ||
        indexStatus === "C" ||
        workTreeStatus === "R" ||
        workTreeStatus === "C") &&
      i + 1 < entries.length
    ) {
      origPath = entries[++i];
    }
    if (!isSafeGitPath(filePath)) continue;
    if (origPath && !isSafeGitPath(origPath)) continue;
    files.push({
      path: filePath,
      indexStatus,
      workTreeStatus,
      ...(origPath ? { origPath } : {}),
    });
  }
  return files;
}

/**
 * @param {import("./policy.mjs").SharedWorkspaceConfig} ws
 * @param {string} agentId
 * @param {string} branch
 * @param {string} baseBranch
 */
export function assertAgentBranch(ws, agentId, branch, baseBranch) {
  const normalized = String(branch || "").trim();
  if (
    !normalized ||
    normalized === baseBranch ||
    normalized === "main" ||
    normalized === "master"
  ) {
    throw Error("WORKSPACE_GIT_DEFAULT_BRANCH_PROTECTED");
  }
  const requiredPrefix = `${ws.git.branchPrefix}${agentId}/`;
  if (!normalized.startsWith(requiredPrefix)) {
    throw Error("WORKSPACE_GIT_BRANCH_DENIED");
  }
  const slug = normalized.slice(requiredPrefix.length);
  if (!SLUG_RE.test(slug)) throw Error("WORKSPACE_GIT_BRANCH_DENIED");
}

/** Git for Windows can spell the same directory using long and 8.3 paths.
 * @param {string} location
 * @param {{dev: bigint, ino: bigint}} expected
 */
function matchesDirectory(location, expected) {
  try {
    const dir = fs.statSync(location, { bigint: true });
    return (
      dir.isDirectory() && dir.dev === expected.dev && dir.ino === expected.ino
    );
  } catch {
    // Other registered worktrees may no longer be on disk.
    return false;
  }
}

export class SharedWorkspaceGit {
  /** @param {import("./service.mjs").SharedWorkspaceService} workspaces */
  constructor(workspaces) {
    this.workspaces = workspaces;
    this.appTokens = new RoleAppTokens();
    this.nextPoll = 0;
    this.polling = false;
    /** @type {WeakMap<Workspace, {status:string, checkedAt:string, commit?:string}>} */
    this.syncResults = new WeakMap();
  }

  /** @returns {any} */
  get runtime() {
    return this.workspaces.runtime;
  }

  /**
   * @param {string} cwd
   * @param {string[]} args
   * @param {{env?: NodeJS.ProcessEnv, network?: boolean, allowFailure?: boolean, allowFileProtocol?: boolean}} [options]
   * @returns {Promise<{ok: boolean, stdout: string, stderr: string, code?: unknown}>}
   */
  async #git(
    cwd,
    args,
    {
      env,
      network = false,
      allowFailure = false,
      allowFileProtocol = false,
    } = {},
  ) {
    const safeArgs = [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      `protocol.file.allow=${allowFileProtocol ? "always" : "never"}`,
      "-c",
      "core.fsmonitor=false",
      "-c",
      "gc.auto=0",
      ...args,
    ];
    try {
      const result = await execFileAsync("git", safeArgs, {
        cwd,
        env: { ...buildGitEnv(network), ...(env || {}) },
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER,
        encoding: "utf8",
      });
      return {
        ok: true,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
      };
    } catch (error) {
      if (allowFailure) {
        const err = /** @type {any} */ (error);
        return {
          ok: false,
          stdout: typeof err.stdout === "string" ? err.stdout : "",
          stderr: typeof err.stderr === "string" ? err.stderr : "",
          code: err.code,
        };
      }
      throw Error("WORKSPACE_GIT_COMMAND_FAILED", { cause: error });
    }
  }

  /**
   * Verifies `ws.root` is valid and is strictly the top-level of its own Git repo
   * (never a subdirectory of a parent repo).
   * @param {import("./policy.mjs").SharedWorkspaceConfig} ws
   */
  async #assertRepoRoot(ws) {
    if (!ws.git?.enabled) throw Error("WORKSPACE_GIT_DISABLED");
    const rootSnap = this.workspaces.validateRoot(ws.root);
    const gitEntry = path.join(rootSnap.realPath, ".git");
    try {
      const stat = fs.lstatSync(gitEntry);
      if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
        throw Error("WORKSPACE_GIT_NOT_REPO");
      }
    } catch (error) {
      if (error instanceof Error && error.message === "WORKSPACE_GIT_NOT_REPO")
        throw error;
      throw Error("WORKSPACE_GIT_NOT_REPO", { cause: error });
    }
    const top = await this.#git(
      rootSnap.realPath,
      [
        "rev-parse",
        "--show-toplevel",
        ...(ws.git.roleWorktrees
          ? ["--path-format=absolute", "--git-common-dir"]
          : []),
      ],
      { allowFailure: true },
    );
    if (!top.ok || !top.stdout.trim()) throw Error("WORKSPACE_GIT_NOT_REPO");
    const [topPath, commonDir] = top.stdout.trim().split(/\r?\n/);
    if (!matchesDirectory(topPath, rootSnap))
      throw Error("WORKSPACE_GIT_NOT_REPO");
    return { ...rootSnap, commonDir };
  }

  /** Resolve a role's checkout inside the workspace lock. A detached starting
   * point keeps main available to its owner and avoids inventing a draft name.
   * @param {Workspace} ws
   * @param {string} agentId
   */
  async roleRoot(ws, agentId) {
    const primary = await this.#assertRepoRoot(ws);
    const parent = primary.realPath + "-worktrees";
    const target = path.join(parent, agentId);
    if (!fs.existsSync(parent)) {
      this.workspaces.assertAllowedRoot(parent);
      fs.mkdirSync(parent, { mode: 0o700 });
    }
    this.workspaces.validateRoot(parent);
    if (!fs.lstatSync(target, { throwIfNoEntry: false })) {
      const base = await this.#resolveBaseBranch(primary.realPath, ws);
      await this.#git(primary.realPath, [
        "worktree",
        "add",
        "--detach",
        target,
        await this.#checkoutBase(primary.realPath, ws, base),
      ]);
    }
    // Never take over a directory just because it has the expected name.
    const tree = await this.#assertRepoRoot({ ...ws, root: target });
    if (tree.commonDir !== primary.commonDir)
      throw Error("WORKSPACE_GIT_NOT_REPO");
    const { stdout } = await this.#git(primary.realPath, [
      "worktree",
      "list",
      "--porcelain",
      "-z",
    ]);
    const entry = stdout.split("\0\0").find((record) => {
      const location = record.split("\0", 1)[0];
      return (
        location.startsWith("worktree ") &&
        matchesDirectory(location.slice(9), tree)
      );
    });
    if (!entry) throw Error("WORKSPACE_GIT_NOT_REPO");
    const prefix = "branch refs/heads/";
    const branch =
      entry
        .split("\0")
        .find((item) => item.startsWith(prefix))
        ?.slice(prefix.length) ?? null;
    if (branch) assertAgentBranch(ws, agentId, branch, ws.git.baseBranch || "");
    const occupied = stdout
      .split("\0")
      .filter((item) => item.startsWith(prefix))
      .map((item) => item.slice(prefix.length));
    return { ...tree, branch, occupied };
  }

  /** @param {string} cwd @param {Workspace} ws @param {string} base */
  async #checkoutBase(cwd, ws, base) {
    const tracking = `refs/remotes/${ws.git.remote}/${base}`;
    if (
      ws.git.autoSyncBase &&
      (
        await this.#git(cwd, ["show-ref", "--verify", "--quiet", tracking], {
          allowFailure: true,
        })
      ).ok
    )
      return tracking;
    return `refs/heads/${base}`;
  }

  /**
   * @param {string} cwd
   * @param {import("./policy.mjs").SharedWorkspaceConfig} ws
   */
  async #resolveBaseBranch(cwd, ws) {
    if (ws.git.baseBranch) return ws.git.baseBranch;
    const sym = await this.#git(
      cwd,
      ["symbolic-ref", "--short", `refs/remotes/${ws.git.remote}/HEAD`],
      { allowFailure: true },
    );
    if (sym.ok && sym.stdout.trim()) {
      const prefix = `${ws.git.remote}/`;
      const raw = sym.stdout.trim();
      return raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
    }
    for (const candidate of ["main", "master"]) {
      const ref = await this.#git(
        cwd,
        ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`],
        { allowFailure: true },
      );
      if (ref.ok) return candidate;
    }
    return "main";
  }

  /** @param {string} cwd */
  async #currentBranch(cwd) {
    const res = await this.#git(
      cwd,
      ["symbolic-ref", "--quiet", "--short", "HEAD"],
      { allowFailure: true },
    );
    if (res.ok && res.stdout.trim()) return res.stdout.trim();
    return null;
  }

  /**
   * Unstages paths, falling back to `git rm --cached` when HEAD is unborn.
   * @param {string} cwd
   * @param {string[]} stagePaths
   */
  async #unstage(cwd, stagePaths) {
    const res = await this.#git(
      cwd,
      ["reset", "-q", "HEAD", "--", ...stagePaths],
      { allowFailure: true },
    );
    if (!res.ok) {
      await this.#git(cwd, ["rm", "--cached", "-q", "--", ...stagePaths], {
        allowFailure: true,
      });
    }
  }

  /**
   * @param {string} cwd
   * @param {import("./policy.mjs").SharedWorkspaceConfig} ws
   */
  async #remoteInfo(cwd, ws) {
    const res = await this.#git(cwd, ["remote", "get-url", ws.git.remote], {
      allowFailure: true,
    });
    if (!res.ok || !res.stdout.trim()) {
      return { url: null, github: null, localBare: false };
    }
    const url = res.stdout.trim();
    const github = parseGithubRemoteUrl(url);
    let localBare = false;
    if (!github && isLocalBareRemote(url)) {
      try {
        this.workspaces.validateRoot(url);
        localBare = true;
      } catch {
        localBare = false;
      }
    }
    return {
      url,
      github,
      localBare,
    };
  }

  /** @param {import("./policy.mjs").WorkspaceGitConfig} gitConfig @param {string|null} agentId @param {string} repository */
  async #credential(gitConfig, agentId, repository) {
    // Only the admin console has no agent id. Never publish as the admin when a binding is missing.
    if (gitConfig.useRoleApps && agentId !== null)
      return this.appTokens.get(
        this.fetchGithub,
        this.#app(agentId),
        repository,
      );
    if (gitConfig.auth === "gh") {
      try {
        const { stdout } = await execFileAsync(
          "gh",
          ["auth", "token", "--hostname", "github.com"],
          { timeout: 5000, maxBuffer: 16384, encoding: "utf8" },
        );
        if (stdout.trim()) return stdout.trim();
      } catch {
        // Never leak subprocess output or keychain diagnostics.
      }
      throw Error("WORKSPACE_GIT_AUTH_UNAVAILABLE");
    }
    const token = process.env[gitConfig.tokenEnv];
    if (!token) throw Error("WORKSPACE_GIT_AUTH_UNAVAILABLE");
    return token;
  }

  /** @param {string} agentId */
  #app(agentId) {
    return roleApp(this.runtime.installationRoot, agentId);
  }

  /** @param {import("./policy.mjs").WorkspaceGitConfig} config @param {string} agentId */
  #authorEmail(config, agentId) {
    return config.useRoleApps
      ? botEmail(this.#app(agentId))
      : `${agentId}@workspace.local`;
  }

  // The log may contain both legacy and App commits from the same role.
  #authorEmails() {
    const emails = new Set();
    for (const a of this.runtime.config.agents) {
      try {
        emails.add(botEmail(this.#app(a.id)));
      } catch {
        /* No local binding for this role. */
      }
    }
    return emails;
  }

  get fetchGithub() {
    return this.runtime.workspaceGithubFetch || fetch;
  }

  /** Use the same fixed GitHub origin for fetch and non-forced push.
   * @param {import("./policy.mjs").WorkspaceGitConfig} config @param {string|null} agentId @param {string} repository */
  async #networkOptions(config, agentId, repository) {
    const token = await this.#credential(config, agentId, repository);
    return this.#httpsOptions(token);
  }

  /** @param {string} token */
  #httpsOptions(token) {
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    return {
      network: true,
      env: {
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_1: "credential.helper",
        GIT_CONFIG_VALUE_1: "",
        GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
      },
    };
  }

  /** @param {Workspace} ws */
  projectCredential(ws) {
    return this.#credential(ws.git, null, "");
  }

  /** @param {Workspace} ws @param {string} repo @param {string} token */
  async cloneProject(ws, repo, token) {
    const url = `https://github.com/${repo}.git`;
    // Git may report success while the initial commit is still unavailable.
    // Publish only a complete checkout so the same request can try again.
    const parent = path.dirname(ws.root);
    const staging = fs.mkdtempSync(path.join(parent, ".checkout-"));
    try {
      await this.#git(
        parent,
        ["clone", "--no-recurse-submodules", "--no-tags", "--", url, staging],
        this.#httpsOptions(token),
      );
      const { realPath } = await this.#assertRepoRoot({ ...ws, root: staging });
      await this.#git(realPath, ["rev-parse", "--verify", "HEAD^{commit}"]);
      if (fs.lstatSync(ws.root, { throwIfNoEntry: false }))
        throw Error("WORKSPACE_PATH_DENIED");
      fs.renameSync(staging, ws.root);
    } catch (cause) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw cause;
    }
  }

  /** @param {Workspace} ws */
  #syncEnabled(ws) {
    const r = this.runtime;
    return (
      ws.enabled &&
      ws.git.enabled &&
      ws.git.autoSyncBase &&
      r.config.mode === "live" &&
      !r.config.globalPaused &&
      !r.closed &&
      !r.maintenance.active &&
      r.config.sharedWorkspaces.includes(ws)
    );
  }

  tick() {
    const r = this.runtime;
    if (this.polling || r.now() < this.nextPoll) return;
    const targets = /** @type {Workspace[]} */ (
      r.config.sharedWorkspaces
    ).filter((ws) => this.#syncEnabled(ws));
    if (!targets.length) return;
    this.nextPoll = r.now() + 180_000;
    this.polling = true;
    r.trackJob(
      this.#poll(targets).finally(() => {
        this.polling = false;
      }),
      "workspace-base",
    );
  }

  /** @param {Workspace[]} targets */
  async #poll(targets) {
    for (const ws of targets) {
      try {
        await this.workspaces.acquire(ws.id, async () => {
          if (!this.#syncEnabled(ws)) return;
          const { realPath } = await this.#assertRepoRoot(ws);
          const base = await this.#resolveBaseBranch(realPath, ws);
          await this.#refreshBase(ws, realPath, base, null);
        });
      } catch {
        // Report only the outcome. Git diagnostics can include private URLs.
        this.syncResults.set(ws, {
          status: "failed",
          checkedAt: this.workspaces.nowIso(),
        });
      }
    }
  }

  /** @param {string} cwd */
  async #porcelain(cwd) {
    return (await this.#git(cwd, ["status", "--porcelain=v1", "-z", "-uall"]))
      .stdout;
  }

  /** @param {string} cwd */
  async #dirty(cwd) {
    return Boolean(await this.#porcelain(cwd));
  }

  /** @param {string} cwd @param {string|null} branch @param {string} commit */
  async #fastForward(cwd, branch, commit) {
    if ((await this.#currentBranch(cwd)) !== branch)
      throw Error("WORKSPACE_GIT_SYNC_REQUIRED");
    await this.#git(cwd, [
      "-c",
      "merge.autoStash=false",
      "merge",
      "--ff-only",
      "--no-edit",
      "--no-overwrite-ignore",
      commit,
    ]);
  }

  /** @param {string} cwd @param {string|null} branch @param {string} commit */
  async #advanceDraft(cwd, branch, commit) {
    const head = (await this.#git(cwd, ["rev-parse", "HEAD"])).stdout.trim();
    if (head === commit) return { status: "current" };
    const common = (
      await this.#git(cwd, ["merge-base", head, commit], {
        allowFailure: true,
      })
    ).stdout.trim();
    if (common === commit) return { status: "current" };
    if (!common) return { status: "blocked" };
    const porcelain = await this.#porcelain(cwd);
    if (porcelain || common !== head)
      return {
        status: porcelain ? "dirty" : "diverged",
        common,
        head,
        porcelain,
      };
    await this.#fastForward(cwd, branch, commit);
    return { status: "updated" };
  }

  /** Compare each side with its fork point so a local-only edit never looks like a change on main.
   * @param {string} cwd @param {string} commit @param {string} common @param {string} head @param {string} porcelain
   */
  async #overlap(cwd, commit, common, head, porcelain) {
    const changed = async (/** @type {string} */ ref) => {
      const diff = await this.#git(cwd, [
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        common,
        ref,
        "--",
      ]);
      return diff.stdout.split("\0").filter((p) => p && isSafeGitPath(p));
    };
    const local = new Set(common === head ? [] : await changed(head));
    for (const file of parsePorcelainZ(porcelain)) {
      local.add(file.path);
      if (file.origPath) local.add(file.origPath);
    }
    const files = (await changed(commit)).filter((p) => local.has(p));
    return { overlapFiles: files.slice(0, 8), overlapCount: files.length };
  }

  /** The tracking ref is shared. Only advance existing role checkouts, never the owner's local branch.
   * @param {Workspace} ws @param {string} cwd @param {string} base @param {string} commit
   */
  async #advanceRoleTrees(ws, cwd, base, commit) {
    let status = "fetched";
    for (const { id } of this.runtime.config.agents) {
      if (ws.roles.length && !ws.roles.includes(id)) continue;
      if (!fs.existsSync(path.join(cwd + "-worktrees", id))) continue;
      if (!this.#syncEnabled(ws)) break;
      try {
        const tree = await this.roleRoot(ws, id);
        const result = await this.#advanceDraft(
          tree.realPath,
          tree.branch,
          commit,
        );
        if (result.status === "current" || result.status === "updated")
          continue;
        await this.workspaces.feedback.baseUpdate(
          ws,
          id,
          base,
          commit,
          async () => ({
            reason: result.status,
            branch: tree.branch,
            ...(result.common &&
              (await this.#overlap(
                tree.realPath,
                commit,
                result.common,
                result.head,
                result.porcelain,
              ))),
          }),
        );
      } catch {
        // One unavailable checkout must not hold back the other authors or expose Git diagnostics.
        status = "partial";
        await this.workspaces.feedback.baseUpdate(
          ws,
          id,
          base,
          commit,
          async () => ({ reason: "blocked" }),
        );
      }
    }
    return status;
  }

  /** The background task uses workspace authentication. A branch request always uses its own role.
   * @param {Workspace} ws @param {string} cwd @param {string} base @param {any} actor
   */
  async #refreshBase(ws, cwd, base, actor) {
    if (!this.#syncEnabled(ws)) throw Error("WORKSPACE_GIT_SYNC_REQUIRED");
    const remote = await this.#remoteInfo(cwd, ws);
    if (!remote.url || (!remote.github && !remote.localBare))
      throw Error("WORKSPACE_GIT_REMOTE_UNSUPPORTED");
    const localRef = `refs/heads/${base}`;
    const tracking = `refs/remotes/${ws.git.remote}/${base}`;
    await this.#git(cwd, ["check-ref-format", localRef]);
    await this.#git(cwd, ["check-ref-format", tracking]);
    const url = remote.github
      ? `https://github.com/${remote.github.fullName}.git`
      : remote.url;
    const options = remote.github
      ? await this.#networkOptions(
          ws.git,
          actor?.id ?? null,
          remote.github.fullName,
        )
      : { allowFileProtocol: true };
    await this.#git(
      cwd,
      [
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        url,
        `${localRef}:${tracking}`,
      ],
      options,
    );
    const commit = (
      await this.#git(cwd, ["rev-parse", "--verify", `${tracking}^{commit}`])
    ).stdout.trim();
    if (actor) this.runtime.assertActive(actor.ctx);
    if (!this.#syncEnabled(ws)) throw Error("WORKSPACE_GIT_SYNC_REQUIRED");
    const status = ws.git.roleWorktrees
      ? actor
        ? "fetched"
        : await this.#advanceRoleTrees(ws, cwd, base, commit)
      : await this.#advanceBase(cwd, base, localRef, commit);
    const result = { status, commit, checkedAt: this.workspaces.nowIso() };
    this.syncResults.set(ws, result);
    return result;
  }

  /** @param {string} cwd @param {string} base @param {string} localRef @param {string} commit */
  async #advanceBase(cwd, base, localRef, commit) {
    const local = (
      await this.#git(cwd, ["rev-parse", "--verify", "--quiet", localRef], {
        allowFailure: true,
      })
    ).stdout.trim();
    if (local === commit) return "current";
    if (
      local &&
      !(
        await this.#git(cwd, ["merge-base", "--is-ancestor", local, commit], {
          allowFailure: true,
        })
      ).ok
    )
      return (
        await this.#git(cwd, ["merge-base", "--is-ancestor", commit, local], {
          allowFailure: true,
        })
      ).ok
        ? "ahead"
        : "diverged";
    if ((await this.#currentBranch(cwd)) === base) {
      if (await this.#dirty(cwd)) return "dirty";
      await this.#fastForward(cwd, base, commit);
    } else {
      // Never move the branch underneath another checkout, or replace a concurrent local commit.
      const list = await this.#git(cwd, [
        "worktree",
        "list",
        "--porcelain",
        "-z",
      ]);
      if (list.stdout.split("\0").includes("branch " + localRef))
        return "in_use";
      await this.#git(cwd, ["update-ref", localRef, commit, local]);
    }
    return "updated";
  }

  /** Keep the shared checkout usable while the author considers a resolution.
   * @param {{ws:import("./policy.mjs").SharedWorkspaceConfig,actor:any,cwd:string,baseBranch:string,pr:any,repository:string,get:(path:string)=>Promise<any>,payload:any,finish:Function}} input
   */
  async #syncPull({
    ws,
    actor,
    cwd,
    baseBranch,
    pr,
    repository,
    get,
    payload,
    finish,
  }) {
    const branch = pr.head.ref;
    const info = {
      action: "pr_sync",
      workspaceId: ws.id,
      number: pr.number,
      branch,
      baseBranch,
    };
    if (
      pr.state !== "open" ||
      pr.merged ||
      pr.base.ref !== baseBranch ||
      !/^[0-9a-f]{40}$/.test(pr.head.sha)
    )
      throw Error("WORKSPACE_GIT_SYNC_REQUIRED");
    assertAgentBranch(ws, actor.id, branch, baseBranch);
    if ((await this.#currentBranch(cwd)) !== branch)
      return {
        ...info,
        status: "switch_branch",
        slug: branch.split("/").at(-1),
        notice: "先用 branch 切回自己的 PR 分支。",
      };
    const head = (await this.#git(cwd, ["rev-parse", "HEAD"])).stdout.trim();
    if (await this.#dirty(cwd))
      return {
        ...info,
        status: "dirty",
        notice:
          "工作区有未提交改动，请先核对归属、保存自己的修改，保留协作者的工作。",
      };
    if (
      !(
        await this.#git(
          cwd,
          ["merge-base", "--is-ancestor", pr.head.sha, head],
          { allowFailure: true },
        )
      ).ok
    )
      throw Error("WORKSPACE_GIT_SYNC_REQUIRED");
    // A pull's base.sha can still point at the commit from when it was opened.
    const base = (await get(`branches/${encodeURIComponent(baseBranch)}`))
      ?.commit?.sha;
    if (!/^[0-9a-f]{40}$/.test(base)) throw Error("WORKSPACE_GIT_PR_FAILED");
    if (
      !(
        await this.#git(cwd, ["cat-file", "-e", `${base}^{commit}`], {
          allowFailure: true,
        })
      ).ok
    )
      await this.#git(
        cwd,
        [
          "fetch",
          "--no-tags",
          "--no-recurse-submodules",
          "--no-write-fetch-head",
          `https://github.com/${repository}.git`,
          `refs/heads/${baseBranch}`,
        ],
        await this.#networkOptions(ws.git, actor.id, repository),
      );
    if (
      (
        await this.#git(cwd, ["merge-base", "--is-ancestor", base, head], {
          allowFailure: true,
        })
      ).ok
    )
      return { ...info, status: "up_to_date", commit: head };

    const plan = await this.#mergeTree(cwd, head, base);
    const preview = fingerprintOf({ head, base, paths: plan.paths });
    const pending = await this.#resolveConflicts(
      { ws, actor, cwd, info, payload, preview },
      [plan],
    );
    if (pending) return pending;
    const commit = await this.#mergeCommit(
      ws,
      actor,
      cwd,
      plan.tree,
      head,
      base,
      baseBranch,
      branch,
    );
    if (
      (await this.#currentBranch(cwd)) !== branch ||
      (await this.#git(cwd, ["rev-parse", "HEAD"])).stdout.trim() !== head ||
      (await this.#dirty(cwd))
    )
      throw Error("WORKSPACE_GIT_SYNC_REQUIRED");
    this.runtime.assertActive(actor.ctx);
    await this.#fastForward(cwd, branch, commit);
    return finish(
      {
        ...info,
        status: "synced",
        commit,
        notice: "已在自己的本地分支同步，请检查后自行决定是否 push 更新原 PR。",
      },
      {
        relPath: `PR#${pr.number}`,
        action: "git_pr_sync",
        summary: `向 ${branch} 同步 ${baseBranch}`,
      },
    );
  }

  /** A draft tree has no parent commits. Supply its fork point explicitly, without a WIP commit.
   * @param {string} cwd @param {string} source @param {string} base @param {string} [common]
   * @returns {Promise<MergePlan>}
   */
  async #mergeTree(cwd, source, base, common) {
    const merged = await this.#git(
      cwd,
      [
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--no-messages",
        "-z",
        ...(common ? [`--merge-base=${common}`] : []),
        source,
        base,
      ],
      { allowFailure: true },
    );
    const [initial, ...paths] = merged.stdout.split("\0").filter(Boolean);
    if (
      !/^[0-9a-f]{40}$/.test(initial) ||
      (!merged.ok && (merged.code !== 1 || !paths.length))
    )
      throw Error("WORKSPACE_GIT_COMMAND_FAILED");
    return { tree: initial, paths, source };
  }

  /** Preview all layers before applying any of them. Only ambiguous paths need a layer in the reply.
   * @param {{ws:Workspace,actor:any,cwd:string,info:any,payload:any,preview:string}} input
   * @param {MergePlan[]} plans
   */
  async #resolveConflicts({ ws, actor, cwd, info, payload, preview }, plans) {
    /** @type {Array<{path:string, mode:string, text:string, layer?:string, targets:MergePlan[]}>} */
    const conflicts = [];
    let remaining = MAX_DIFF_CHARS;
    for (const plan of plans) {
      for (const p of plan.paths) {
        normalizeRelPath(p);
        const entry = (
          await this.#git(cwd, [
            "--literal-pathspecs",
            "ls-tree",
            "-z",
            plan.tree,
            "--",
            p,
          ])
        ).stdout;
        const file = /^(100644|100755) blob ([a-f0-9]{40})\t/.exec(entry);
        if (!file) throw Error("WORKSPACE_PATH_DENIED");
        const raw = (await this.#git(cwd, ["cat-file", "blob", file[2]]))
          .stdout;
        // Git labels the same conflicting text with a different tree ID for an unrelated new file.
        const text = plan.layer
          ? raw
              .replaceAll(`<<<<<<< ${plan.source}\n`, "<<<<<<< 我的版本\n")
              .replaceAll(`>>>>>>> ${info.baseSha}\n`, ">>>>>>> 主线\n")
          : raw;
        const same = conflicts.find(
          (c) => c.path === p && c.mode === file[1] && c.text === text,
        );
        if (same) {
          same.targets.push(plan);
          continue;
        }
        if (
          !decodeWorkspaceText(p, Buffer.from(text)).isText ||
          text.includes("\uFFFD") ||
          Buffer.byteLength(text) > ws.maxFileBytes
        )
          throw Error("WORKSPACE_PATH_DENIED");
        if (!payload.resolutions && text.length > remaining)
          return {
            ...info,
            status: "needs_admin",
            notice: "冲突内容超出可完整展示的范围，请管理员协助。",
          };
        remaining -= text.length;
        conflicts.push({
          path: p,
          mode: file[1],
          text,
          layer: plan.layer,
          targets: [plan],
        });
      }
    }
    if (payload.resolutions || payload.preview) {
      if (
        payload.preview !== preview ||
        payload.resolutions?.length !== conflicts.length
      )
        throw Error("WORKSPACE_GIT_SYNC_REQUIRED");
    } else if (conflicts.length) {
      return {
        ...info,
        status: "conflict",
        preview,
        conflicts: conflicts.map(({ path, mode, text, layer }) => ({
          path,
          mode,
          text,
          ...(layer && { layer }),
        })),
        notice:
          `工作区未改动。冲突标记上方是自己的内容，下方是主线。可自行取舍，重用 ${info.action} 和 preview，传 resolutions 数组，每项包含 path 和解决后完整 text。` +
          (info.action === "sync_base"
            ? "同一路径有多个版本时分别带回 layer。branch 是已提交版本，staged 是暂存稿，draft 是工作稿。"
            : ""),
      };
    }
    for (const plan of plans) {
      if (!plan.paths.length) continue;
      // The preview may cover both the index and a newer draft of the same file.
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qq-merge-"));
      try {
        const env = { GIT_INDEX_FILE: path.join(tmp, "index") };
        await this.#git(cwd, ["read-tree", plan.tree], { env });
        for (const file of conflicts.filter((f) => f.targets.includes(plan))) {
          const matches = payload.resolutions.filter(
            (/** @type {{path:string,layer?:string}} */ item) =>
              item.path === file.path &&
              (item.layer === file.layer ||
                (!item.layer &&
                  conflicts.filter((f) => f.path === file.path).length === 1)),
          );
          if (matches.length !== 1) throw Error("WORKSPACE_GIT_SYNC_REQUIRED");
          const text = String(matches[0].text);
          if (
            Buffer.byteLength(text) > ws.maxFileBytes ||
            text.includes("\0") ||
            /^(<<<<<<< |>>>>>>> )/m.test(text)
          )
            throw Error("INVALID_REQUEST");
          this.runtime.assertSafeOutput(actor.ctx, text);
          const tempFile = path.join(tmp, "resolution");
          fs.writeFileSync(tempFile, text, { mode: 0o600 });
          const blob = (
            await this.#git(cwd, [
              "hash-object",
              "-w",
              "--no-filters",
              tempFile,
            ])
          ).stdout.trim();
          await this.#git(
            cwd,
            ["update-index", "--cacheinfo", file.mode, blob, file.path],
            { env },
          );
        }
        plan.tree = (
          await this.#git(cwd, ["write-tree"], { env })
        ).stdout.trim();
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  }

  /** @param {Workspace} ws @param {any} actor @param {string} cwd @param {string} tree @param {string} head
   * @param {string} base @param {string} baseBranch @param {string} branch
   */
  async #mergeCommit(ws, actor, cwd, tree, head, base, baseBranch, branch) {
    return (
      await this.#git(cwd, [
        "-c",
        `user.name=${actor.name}`,
        "-c",
        `user.email=${this.#authorEmail(ws.git, actor.id)}`,
        "commit-tree",
        tree,
        "-p",
        head,
        "-p",
        base,
        "-m",
        `Sync ${baseBranch} into ${branch}`,
      ])
    ).stdout.trim();
  }

  /** @param {Workspace} ws @param {string} cwd @param {string} base @param {any} actor */
  async #refreshForAuthor(ws, cwd, base, actor) {
    try {
      return await this.#refreshBase(ws, cwd, base, actor);
    } catch (error) {
      this.syncResults.set(ws, {
        status: "failed",
        checkedAt: this.workspaces.nowIso(),
      });
      throw error;
    }
  }

  /** Keep drafts, including new files, out of both the real index and the branch history.
   * @param {string} cwd @param {NodeJS.ProcessEnv} env
   */
  async #draftTrees(cwd, env) {
    const staged = (await this.#git(cwd, ["write-tree"])).stdout.trim();
    const changes = parsePorcelainZ(await this.#porcelain(cwd));
    const files = changes
      .filter((f) => f.workTreeStatus !== " ")
      .map((f) => f.path);
    await this.#git(cwd, ["read-tree", staged], { env });
    if (files.length)
      await this.#git(
        cwd,
        ["--literal-pathspecs", "add", "-A", "--", ...files],
        { env },
      );
    const draft = (await this.#git(cwd, ["write-tree"], { env })).stdout.trim();
    return { staged, draft };
  }

  /** @param {{ws:Workspace,actor:any,cwd:string,branch:string|null,baseBranch:string,payload:any,finish:Function}} input */
  async #syncBase({ ws, actor, cwd, branch, baseBranch, payload, finish }) {
    if (branch) assertAgentBranch(ws, actor.id, branch, baseBranch);
    const { commit: base } = await this.#refreshForAuthor(
      ws,
      cwd,
      baseBranch,
      actor,
    );
    const info = {
      workspaceId: ws.id,
      action: "sync_base",
      branch,
      baseBranch,
      baseSha: base,
    };
    const head = (await this.#git(cwd, ["rev-parse", "HEAD"])).stdout.trim();
    const common = (
      await this.#git(cwd, ["merge-base", head, base])
    ).stdout.trim();
    if (common === base) return { ...info, status: "up_to_date", commit: head };

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qq-draft-"));
    try {
      const env = { GIT_INDEX_FILE: path.join(tmp, "index") };
      const committed = (
        await this.#git(cwd, ["rev-parse", "HEAD^{tree}"])
      ).stdout.trim();
      const { staged, draft } = await this.#draftTrees(cwd, env);
      // Only merge distinct versions. Usually there is just a fast-forward and one working draft.
      /** @type {Map<string,MergePlan>} */
      const plans = new Map();
      for (const [layer, tree] of Object.entries({
        branch: committed,
        staged,
        draft,
      })) {
        if (plans.has(tree)) continue;
        const plan =
          tree === committed && common === head
            ? {
                tree: (
                  await this.#git(cwd, ["rev-parse", base + "^{tree}"])
                ).stdout.trim(),
                paths: [],
              }
            : await this.#mergeTree(
                cwd,
                tree === committed ? head : tree,
                base,
                tree === committed ? undefined : common,
              );
        plans.set(tree, { ...plan, layer });
      }
      const preview = fingerprintOf({
        workspaceId: ws.id,
        agentId: actor.id,
        branch,
        head,
        base,
        staged,
        draft,
      });
      const pending = await this.#resolveConflicts(
        { ws, actor, cwd, info, payload, preview },
        [...plans.values()],
      );
      if (pending) return pending;

      const [branchPlan, indexPlan, draftPlan] = [committed, staged, draft].map(
        (tree) => /** @type {MergePlan} */ (plans.get(tree)),
      );
      const commit =
        common === head
          ? base
          : await this.#mergeCommit(
              ws,
              actor,
              cwd,
              branchPlan.tree,
              head,
              base,
              baseBranch,
              branch ?? "HEAD",
            );
      const current = await this.#draftTrees(cwd, env);
      if (
        current.staged !== staged ||
        current.draft !== draft ||
        (await this.#currentBranch(cwd)) !== branch ||
        (await this.#git(cwd, ["rev-parse", "HEAD"])).stdout.trim() !== head ||
        !this.#syncEnabled(ws)
      )
        throw Error("WORKSPACE_GIT_SYNC_REQUIRED");
      this.runtime.assertActive(actor.ctx);
      if (committed === staged && staged === draft) {
        await this.#fastForward(cwd, branch, commit);
      } else {
        // read-tree -u can overwrite ignored files. Never replace a path outside our draft snapshot.
        const added = await this.#git(cwd, [
          "diff-tree",
          "-r",
          "-z",
          "--no-renames",
          "--name-only",
          "--diff-filter=A",
          draft,
          draftPlan.tree,
        ]);
        if (
          added.stdout
            .split("\0")
            .some(
              (p) =>
                p && fs.lstatSync(path.join(cwd, p), { throwIfNoEntry: false }),
            )
        )
          return {
            ...info,
            status: "needs_admin",
            notice:
              "主线新增的路径已在本地被占用。保留了原稿，请先核对被忽略的文件。",
          };
        // A temporary index built from a tree has no stat data for staged-only files.
        await this.#git(cwd, ["update-index", "--refresh"], { env });
        // Roll back only the layers already advanced if Git refuses to move the index or ref.
        const checkout = (
          /** @type {string} */ from,
          /** @type {string} */ to,
        ) => this.#git(cwd, ["read-tree", "-m", "-u", from, to], { env });
        const index = (/** @type {string} */ from, /** @type {string} */ to) =>
          this.#git(cwd, ["read-tree", "-m", "-i", from, to]);
        await checkout(draft, draftPlan.tree);
        try {
          await index(staged, indexPlan.tree);
          try {
            await this.#git(cwd, [
              "update-ref",
              "--no-deref",
              branch ? "refs/heads/" + branch : "HEAD",
              commit,
              head,
            ]);
          } catch (error) {
            await index(indexPlan.tree, staged);
            throw error;
          }
        } catch (error) {
          await checkout(draftPlan.tree, draft);
          throw error;
        }
      }
      return finish(
        {
          ...info,
          status: "synced",
          commit,
          notice:
            "已在你的工作树同步主线，未推送、未提 PR。用 status 核对草稿，何时提交和提 PR 由你决定。",
        },
        {
          relPath: branch ?? "HEAD",
          action: "git_sync_base",
          summary: `向自己的工作树同步 ${baseBranch}`,
        },
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  /** @param {import("./policy.mjs").SharedWorkspaceConfig} ws @param {string} repository @param {number} number @param {string|null} agentId */
  async #pull(ws, repository, number, agentId) {
    const token = await this.#credential(ws.git, agentId, repository);
    /** @param {string} endpoint */
    const get = (endpoint) =>
      requestGithub(
        this.fetchGithub,
        token,
        "GET",
        `/repos/${repository}/${endpoint}`,
      );
    const pr = await get(`pulls/${number}`);
    if (pr?.number !== number || !["open", "closed"].includes(pr.state))
      throw Error("WORKSPACE_GIT_PR_FAILED");
    return {
      pr,
      get,
      repository,
      post: /** @param {string} endpoint @param {unknown} body */ (
        endpoint,
        body,
      ) =>
        requestGithub(
          this.fetchGithub,
          token,
          "POST",
          `/repos/${repository}/${endpoint}`,
          body,
        ),
    };
  }

  /** @param {import("./policy.mjs").SharedWorkspaceConfig} ws @param {string} repository
   * @param {import("./pull-feedback.mjs").Submission} sub */
  async #ownedPull(ws, repository, sub) {
    if (
      sub.repository &&
      sub.repository.toLowerCase() !== repository.toLowerCase()
    )
      throw Error("WORKSPACE_GIT_PR_NOT_OWNED");
    const result = await this.#pull(ws, repository, sub.number, sub.agentId);
    const { pr } = result;
    if (
      !pr.head?.ref ||
      (sub.head && sub.head !== pr.head.ref) ||
      pr.head.repo?.full_name?.toLowerCase() !== repository.toLowerCase()
    )
      throw Error("WORKSPACE_GIT_PR_NOT_OWNED");
    assertAgentBranch(ws, sub.agentId, pr.head.ref, pr.base?.ref);
    return result;
  }

  /** @param {import("./policy.mjs").SharedWorkspaceConfig} ws @param {import("./pull-feedback.mjs").Submission} sub */
  async pollPull(ws, sub) {
    const root = await this.#assertRepoRoot(ws);
    const { github } = await this.#remoteInfo(root.realPath, ws);
    if (!github) throw Error("WORKSPACE_GIT_REMOTE_UNSUPPORTED");
    if (
      sub.following &&
      sub.repository?.toLowerCase() !== github.fullName.toLowerCase()
    )
      throw Error("WORKSPACE_GIT_REMOTE_UNSUPPORTED");
    const { pr, get, repository } = sub.following
      ? await this.#pull(ws, github.fullName, sub.number, sub.agentId)
      : await this.#ownedPull(ws, github.fullName, sub);
    return { pr, repository, ...(await readDiscussion(get, pr)) };
  }

  /**
   * Filters a `git diff` response so sensitive files never appear in output.
   * @param {string} cwd
   * @param {string[]} baseArgs
   */
  async #safeDiff(cwd, baseArgs) {
    const names = await this.#git(cwd, [...baseArgs, "--name-only", "-z"], {
      allowFailure: true,
    });
    if (!names.ok) return { text: "", truncated: false };
    const safePaths = names.stdout
      .split("\0")
      .filter((p) => p && isSafeGitPath(p));
    if (!safePaths.length) return { text: "", truncated: false };
    const diff = await this.#git(cwd, [...baseArgs, "--", ...safePaths], {
      allowFailure: true,
    });
    return boundText(diff.stdout);
  }

  /**
   * @param {import("./service.mjs").WorkspaceCaller} actor
   * @param {string} workspaceId
   * @param {{
   *   kind: "status" | "diff" | "log" | "show" | "branches" | "pr_list" | "pr_view" | "pr_inbox" | "pr_files",
   *   path?: string,
   *   view?: "patch" | "text",
   *   ref?: string,
   *   staged?: boolean,
   *   againstBase?: boolean,
   *   state?: "open" | "closed" | "all",
   *   pullNumber?: number,
   *   offset?: number,
   *   limit?: number,
   * }} input
   */
  async read(actor, workspaceId, input) {
    const ws = this.workspaces.resolveWorkspace(actor, workspaceId);
    if (
      actor.type === "agent" &&
      ws.git.roleWorktrees &&
      !input.kind.startsWith("pr_")
    )
      return this.workspaces.acquire(
        ws.id,
        async () =>
          this.#read(actor, ws, input, await this.roleRoot(ws, actor.id)),
        { signal: actor.ctx?.controller?.signal },
      );
    return this.#read(actor, ws, input, await this.#assertRepoRoot(ws));
  }

  /** @param {import("./service.mjs").WorkspaceCaller} actor
   * @param {Workspace} ws
   * @param {Parameters<SharedWorkspaceGit["read"]>[2]} input
   * @param {{realPath:string,branch?:string|null}} root
   */
  async #read(actor, ws, input, root) {
    const managed = root.branch !== undefined;
    const cwd = root.realPath;
    const baseBranch = await this.#resolveBaseBranch(cwd, ws);
    const currentBranch = managed
      ? root.branch
      : await this.#currentBranch(cwd);
    const remote = await this.#remoteInfo(cwd, ws);

    if (input.kind === "status") {
      const changes = parsePorcelainZ(await this.#porcelain(cwd));
      /** @type {number | null} */
      let ahead = null;
      /** @type {number | null} */
      let behind = null;
      const baseSync = this.syncResults.get(ws);
      let hasUpstream = false;
      if (currentBranch) {
        let ab = await this.#git(
          cwd,
          ["rev-list", "--left-right", "--count", `HEAD...@{upstream}`],
          { allowFailure: true },
        );
        if (!ab.ok) {
          ab = await this.#git(
            cwd,
            [
              "rev-list",
              "--left-right",
              "--count",
              `HEAD...refs/remotes/${ws.git.remote}/${currentBranch}`,
            ],
            { allowFailure: true },
          );
        }
        if (ab.ok && ab.stdout.trim()) {
          const [a, b] = ab.stdout.trim().split(/\s+/).map(Number);
          if (Number.isFinite(a) && Number.isFinite(b)) {
            ahead = a;
            behind = b;
            hasUpstream = true;
          }
        }
      }
      let githubLogin;
      if (ws.git.useRoleApps && actor.type === "agent") {
        try {
          githubLogin = this.#app(actor.id).slug + "[bot]";
        } catch {
          githubLogin = null;
        }
      }
      return {
        workspaceId: ws.id,
        ...(githubLogin !== undefined && { githubLogin }),
        kind: "status",
        ...(managed && { roleWorktree: true }),
        ...(managed &&
          ws.git.autoSyncBase &&
          baseSync?.commit && {
            baseIncluded: (
              await this.#git(
                cwd,
                ["merge-base", "--is-ancestor", baseSync.commit, "HEAD"],
                { allowFailure: true },
              )
            ).ok,
          }),
        branch: currentBranch,
        baseBranch,
        remote: ws.git.remote,
        remoteRepo: remote.github?.fullName ?? null,
        hasRemote: Boolean(remote.url),
        ...(ws.git.autoSyncBase && {
          baseSync: baseSync ?? { status: "pending" },
        }),
        hasUpstream,
        clean: changes.length === 0,
        changes,
        ahead,
        behind,
        allowCommit: ws.git.allowCommit,
        allowPushAndPr: ws.git.allowPushAndPr,
        branchPrefix: ws.git.branchPrefix,
      };
    }

    if (input.kind === "diff") {
      /** @type {string[]} */
      const args = ["diff", "--no-color"];
      if (input.staged) args.push("--cached");
      else if (input.againstBase) {
        const ref = managed
          ? await this.#checkoutBase(cwd, ws, baseBranch)
          : baseBranch;
        args.push(`${ref}...HEAD`);
      }
      const result = await this.#safeDiff(cwd, args);
      return {
        workspaceId: ws.id,
        kind: "diff",
        branch: currentBranch,
        baseBranch,
        staged: Boolean(input.staged),
        againstBase: Boolean(input.againstBase),
        diff: result.text,
        truncated: result.truncated,
      };
    }

    if (input.kind === "log") {
      const safeOffset = Math.max(0, input.offset ?? 0);
      const safeLimit = Math.min(Math.max(1, input.limit ?? 20), 50);
      const format = `%H${LOG_SEP}%h${LOG_SEP}%an${LOG_SEP}%ae${LOG_SEP}%aI${LOG_SEP}%s${LOG_END}`;
      const log = await this.#git(
        cwd,
        [
          "log",
          `--format=${format}`,
          `--skip=${safeOffset}`,
          `-n`,
          `${safeLimit + 1}`,
        ],
        { allowFailure: true },
      );
      if (!log.ok) {
        return {
          workspaceId: ws.id,
          kind: "log",
          items: [],
          offset: safeOffset,
          nextOffset: null,
        };
      }
      const rawRecords = log.stdout
        .split(LOG_END)
        .map((r) => r.trim())
        .filter(Boolean);
      const hasMore = rawRecords.length > safeLimit;
      const agents = this.#authorEmails();
      const items = rawRecords.slice(0, safeLimit).map((rec) => {
        const [hash, shortHash, authorName, authorEmail, at, subject] =
          rec.split(LOG_SEP);
        const isAgent =
          authorEmail?.endsWith("@workspace.local") || agents.has(authorEmail);
        return {
          hash,
          shortHash,
          author: {
            type: isAgent ? "agent" : "administrator",
            name: authorName || (isAgent ? authorEmail : "管理员"),
          },
          at,
          subject,
        };
      });
      return {
        workspaceId: ws.id,
        kind: "log",
        branch: currentBranch,
        items,
        offset: safeOffset,
        nextOffset: hasMore ? safeOffset + safeLimit : null,
      };
    }

    if (input.kind === "show") {
      const ref = String(input.ref || "").trim();
      if (!HEX_REF_RE.test(ref)) throw Error("INVALID_REQUEST");
      const meta = await this.#git(cwd, [
        "show",
        "--no-patch",
        `--format=%H${LOG_SEP}%an${LOG_SEP}%ae${LOG_SEP}%aI${LOG_SEP}%s`,
        ref,
      ]);
      const [hash, authorName, authorEmail, at, subject] = meta.stdout
        .trim()
        .split(LOG_SEP);
      const isAgent =
        authorEmail?.endsWith("@workspace.local") ||
        this.#authorEmails().has(authorEmail);
      const diff = await this.#safeDiff(cwd, [
        "diff-tree",
        "--diff-merges=first-parent",
        "--no-commit-id",
        "-r",
        "-p",
        "--root",
        "--no-color",
        ref,
      ]);
      return {
        workspaceId: ws.id,
        kind: "show",
        hash,
        author: {
          type: isAgent ? "agent" : "administrator",
          name: authorName || (isAgent ? authorEmail : "管理员"),
        },
        at,
        subject,
        diff: diff.text,
        truncated: diff.truncated,
      };
    }

    if (input.kind === "branches") {
      const res = await this.#git(cwd, [
        "for-each-ref",
        "--format=%(refname:short)",
        "refs/heads",
      ]);
      const branches = res.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      return {
        workspaceId: ws.id,
        kind: "branches",
        current: currentBranch,
        baseBranch,
        branches,
      };
    }

    if (input.kind === "pr_inbox") {
      if (
        actor.type !== "agent" ||
        (!remote.github &&
          !(remote.localBare && ws.git.roleWorktrees && ws.git.autoSyncBase))
      )
        throw Error("WORKSPACE_ACCESS_DENIED");
      return {
        workspaceId: ws.id,
        kind: input.kind,
        ...this.workspaces.feedback.list(ws, actor.id, {
          ...input,
          includePulls: Boolean(remote.github),
        }),
      };
    }
    const participants =
      remote.github && ws.git.allowPeerReview && ws.git.allowPushAndPr
        ? this.workspaces.feedback.participants(
            ws,
            remote.github.fullName,
            actor.id,
          )
        : null;
    const details = (/** @type {any} */ pr) => {
      if (!participants) return {};
      const { owner, watch } = participants(pr.number);
      return {
        headSha: pr.head?.sha,
        authorAgentId: owner?.agentId ?? null,
        following: owner?.agentId === actor.id || Boolean(watch?.following),
      };
    };
    if (input.kind === "pr_list") {
      if (!remote.github) throw Error("WORKSPACE_GIT_REMOTE_UNSUPPORTED");
      const state = input.state || "open";
      const page = Math.max(1, (input.offset ?? 0) + 1);
      const limit = Math.min(Math.max(1, input.limit ?? 15), 30);
      const query = new URLSearchParams({
        state,
        per_page: String(limit),
        page: String(page),
        sort: "updated",
        direction: "desc",
      });
      const rows = await requestGithub(
        this.fetchGithub,
        await this.#credential(ws.git, actor.id, remote.github.fullName),
        "GET",
        `/repos/${remote.github.owner}/${remote.github.repo}/pulls?${query.toString()}`,
      );
      const items = (Array.isArray(rows) ? rows : []).map((pr) => ({
        number: pr.number,
        ...details(pr),
        title: pr.title,
        state: pr.state,
        merged: Boolean(pr.merged_at),
        draft: Boolean(pr.draft),
        url: pr.html_url,
        head: pr.head?.ref ?? "",
        base: pr.base?.ref ?? "",
        author: pr.user?.login ?? "",
        updatedAt: pr.updated_at,
      }));
      return {
        workspaceId: ws.id,
        kind: "pr_list",
        repository: remote.github.fullName,
        state,
        items,
      };
    }

    if (input.kind === "pr_view" || input.kind === "pr_files") {
      if (input.kind === "pr_files" && !participants)
        throw Error("WORKSPACE_GIT_PEER_DISABLED");
      if (!remote.github) throw Error("WORKSPACE_GIT_REMOTE_UNSUPPORTED");
      const num = input.pullNumber;
      if (!Number.isSafeInteger(num) || !num || num < 1)
        throw Error("INVALID_REQUEST");
      const { pr, get } = await this.#pull(
        ws,
        remote.github.fullName,
        num,
        actor.id,
      );
      if (input.kind === "pr_files") return pullFiles(get, pr, ws, input);
      const { feedback, unavailable } = await readDiscussion(get, pr);
      const bodyBound = boundText(String(pr.body || ""), 8000);
      return {
        workspaceId: ws.id,
        kind: "pr_view",
        repository: remote.github.fullName,
        number: pr.number,
        ...details(pr),
        title: pr.title,
        body: bodyBound.text,
        bodyTruncated: bodyBound.truncated,
        state: pr.state,
        merged: Boolean(pr.merged),
        mergedAt: pr.merged_at,
        closedAt: pr.closed_at,
        mergeable: pr.mergeable ?? null,
        conflict:
          pr.state !== "open"
            ? false
            : pr.mergeable == null
              ? null
              : !pr.mergeable,
        ...discussionPage(feedback, input.offset, input.limit),
        unavailable,
        draft: Boolean(pr.draft),
        url: pr.html_url,
        head: pr.head?.ref ?? "",
        base: pr.base?.ref ?? "",
        author: pr.user?.login ?? "",
        createdAt: pr.created_at,
        updatedAt: pr.updated_at,
      };
    }

    throw Error("INVALID_ACTION");
  }

  /**
   * @param {import("./service.mjs").WorkspaceCaller} actor
   * @param {string} workspaceId
   * @param {any} input
   */
  async contribute(actor, workspaceId, input) {
    if (actor.type !== "agent") throw Error("WORKSPACE_ACCESS_DENIED");
    const ws = this.workspaces.resolveWorkspace(actor, workspaceId);
    if (!ws.git?.enabled) throw Error("WORKSPACE_GIT_DISABLED");
    const {
      requestId = ["pr_create", "pr_reply", "pr_review", "pr_follow"].includes(
        input.action,
      )
        ? randomUUID()
        : undefined,
      ...payload
    } = input;
    const actorKey = `agent:${actor.id}`;
    const fingerprint = fingerprintOf({
      workspaceId: ws.id,
      gitContribute: true,
      ...payload,
    });

    if (typeof payload.slug === "string")
      this.runtime.assertSafeOutput(actor.ctx, payload.slug);
    if (typeof payload.message === "string")
      this.runtime.assertSafeOutput(actor.ctx, payload.message);
    if (typeof payload.title === "string")
      this.runtime.assertSafeOutput(actor.ctx, payload.title);
    if (typeof payload.body === "string")
      this.runtime.assertSafeOutput(actor.ctx, payload.body);

    return this.workspaces.acquire(
      ws.id,
      async () => {
        if (requestId) {
          const existing = this.workspaces.store.getReceipt(
            ws.id,
            actorKey,
            requestId,
          );
          if (existing) {
            if (existing.fingerprint !== fingerprint)
              throw Error("WORKSPACE_REQUEST_CONFLICT");
            return { ...JSON.parse(existing.result_json), replayed: true };
          }
        }
        if (
          payload.action === "sync_base" &&
          !(ws.git.roleWorktrees && ws.git.autoSyncBase && ws.git.allowCommit)
        )
          throw Error("WORKSPACE_GIT_CONTRIBUTE_DISABLED");
        const tree =
          ws.git.roleWorktrees &&
          !["pr_reply", "pr_review", "pr_follow"].includes(payload.action)
            ? await this.roleRoot(ws, actor.id)
            : null;
        const cwd = (tree ?? (await this.#assertRepoRoot(ws))).realPath;
        const baseBranch = await this.#resolveBaseBranch(cwd, ws);
        const nowIso = this.workspaces.nowIso();
        const actorRef = { type: actor.type, id: actor.id, name: actor.name };
        if (payload.reviewers?.length && !ws.git.allowPeerReview)
          throw Error("WORKSPACE_GIT_PEER_DISABLED");
        const invitation = invitations(
          this.workspaces.reviewers(ws, actor.id),
          payload,
        );

        /** @param {any} result @param {any} editMeta */
        const finish = (result, editMeta) => {
          const editId = randomUUID();
          const finalResult = { ...result, editId };
          this.workspaces.store.commitEdit({
            id: editId,
            workspaceId: ws.id,
            relPath: editMeta.relPath,
            action: editMeta.action,
            actor: actorRef,
            summary: editMeta.summary,
            invitations: this.workspaces.feedback.invitations(
              ws,
              actor.name,
              result,
              editMeta.pr,
              invitation,
            ),
            diffText: editMeta.diffText ?? null,
            conversation: actor.conversation,
            requestId: requestId ?? null,
            createdAt: nowIso,
            ...(requestId
              ? {
                  receipt: {
                    actorKey,
                    requestId,
                    fingerprint,
                    result: finalResult,
                  },
                }
              : {}),
          });
          return finalResult;
        };

        if (payload.action === "sync_base" && tree)
          return this.#syncBase({
            ws,
            actor,
            cwd,
            branch: tree.branch,
            baseBranch,
            payload,
            finish,
          });
        if (payload.action === "branch") {
          if (!ws.git.allowCommit && !ws.git.allowPushAndPr)
            throw Error("WORKSPACE_GIT_CONTRIBUTE_DISABLED");
          const slug = String(payload.slug || "").trim();
          if (!SLUG_RE.test(slug)) throw Error("WORKSPACE_GIT_BRANCH_DENIED");
          const targetBranch = `${ws.git.branchPrefix}${actor.id}/${slug}`;
          assertAgentBranch(ws, actor.id, targetBranch, baseBranch);
          if (
            tree &&
            tree.branch !== targetBranch &&
            tree.occupied.includes(targetBranch)
          )
            return {
              workspaceId: ws.id,
              action: "branch",
              status: "in_use",
              notice:
                "此分支已在别处打开。新稿可换一个 slug，续改原稿请等分支释放。",
            };
          const exists = await this.#git(
            cwd,
            ["show-ref", "--verify", "--quiet", `refs/heads/${targetBranch}`],
            { allowFailure: true },
          );
          let sync;
          let fastForwarded = false;
          if (ws.git.autoSyncBase)
            sync = await this.#refreshForAuthor(ws, cwd, baseBranch, actor);
          let keptDraft = false;
          if (sync || ws.git.roleWorktrees) {
            const dirty = await this.#dirty(cwd);
            // An author may have written first in a fresh detached checkout.
            keptDraft = dirty && !exists.ok && tree?.branch === null;
            if (dirty && !keptDraft)
              return {
                workspaceId: ws.id,
                action: "branch",
                status: "dirty",
                ...(sync && { baseSync: sync }),
                notice:
                  tree?.branch === null
                    ? "请用新的 slug 给当前草稿开分支，再提交修改。"
                    : tree
                      ? "保留了你的草稿。请先用 status 核对并提交当前修改，再换分支。"
                      : "未切换分支。请先核对 status，保留他人的改动，待工作区干净后重试。",
              };
            this.runtime.assertActive(actor.ctx);
            const checkout = ["checkout", "--no-overwrite-ignore"];
            if (exists.ok) {
              await this.#git(cwd, [...checkout, targetBranch]);
              if (sync)
                fastForwarded =
                  (await this.#advanceDraft(cwd, targetBranch, sync.commit))
                    .status === "updated";
            } else {
              const start = keptDraft
                ? "HEAD"
                : (sync?.commit ?? "refs/heads/" + baseBranch);
              await this.#git(cwd, [...checkout, "-b", targetBranch, start]);
            }
          } else if (exists.ok) {
            await this.#git(cwd, ["checkout", targetBranch]);
          } else {
            const hasBase = await this.#git(
              cwd,
              ["show-ref", "--verify", "--quiet", `refs/heads/${baseBranch}`],
              { allowFailure: true },
            );
            const args = hasBase.ok
              ? ["checkout", "-b", targetBranch, baseBranch]
              : ["checkout", "-b", targetBranch];
            await this.#git(cwd, args);
          }
          return finish(
            {
              workspaceId: ws.id,
              action: "branch",
              branch: targetBranch,
              baseBranch,
              existed: exists.ok,
              ...(sync && { baseSync: sync, fastForwarded }),
              ...(keptDraft && { keptDraft }),
            },
            {
              relPath: ".git-branch",
              action: "git_branch",
              summary: `切换协作分支 ${targetBranch}`,
            },
          );
        }

        if (payload.action === "commit") {
          if (!ws.git.allowCommit)
            throw Error("WORKSPACE_GIT_CONTRIBUTE_DISABLED");
          const branch = await this.#currentBranch(cwd);
          assertAgentBranch(ws, actor.id, branch || "", baseBranch);
          const st = await this.#git(cwd, [
            "status",
            "--porcelain=v1",
            "-z",
            "-uall",
          ]);
          const changes = parsePorcelainZ(st.stdout);
          const workTreeDirty = new Set(
            changes.filter((c) => c.workTreeStatus !== " ").map((c) => c.path),
          );
          /** @type {string[]} */
          let commitPaths;
          /** @type {string[]} */
          let addPaths;
          if (Array.isArray(payload.paths) && payload.paths.length > 0) {
            commitPaths = [
              ...new Set(
                payload.paths.map((/** @type {string} */ p) =>
                  normalizeRelPath(p),
                ),
              ),
            ];
            addPaths = commitPaths.filter((p) => workTreeDirty.has(p));
          } else {
            const pathSet = new Set();
            for (const c of changes) {
              if (c.origPath) pathSet.add(c.origPath);
              pathSet.add(c.path);
            }
            commitPaths = [...pathSet];
            addPaths = [...new Set([...workTreeDirty])];
          }
          if (!commitPaths.length)
            throw Error("WORKSPACE_GIT_NOTHING_TO_COMMIT");
          for (const p of commitPaths) {
            if (p.split("/").some((seg) => isSensitiveWorkspaceEntry(seg))) {
              throw Error("WORKSPACE_PATH_DENIED");
            }
          }
          const authorEmail = this.#authorEmail(ws.git, actor.id);
          if (addPaths.length > 0) {
            await this.#git(cwd, ["add", "--", ...addPaths]);
          }
          const stagedDiff = await this.#git(cwd, [
            "diff",
            "--cached",
            "--no-color",
            "--",
            ...commitPaths,
          ]);
          if (!stagedDiff.stdout.trim()) {
            await this.#unstage(cwd, commitPaths);
            throw Error("WORKSPACE_GIT_NOTHING_TO_COMMIT");
          }
          try {
            this.runtime.assertSafeOutput(actor.ctx, stagedDiff.stdout);
          } catch (error) {
            await this.#unstage(cwd, commitPaths);
            throw error;
          }
          const message = String(payload.message || "").trim();
          if (!message) throw Error("INVALID_REQUEST");
          await this.#git(cwd, [
            "-c",
            `user.name=${actor.name}`,
            "-c",
            `user.email=${authorEmail}`,
            "commit",
            "--no-verify",
            `--author=${actor.name} <${authorEmail}>`,
            "-m",
            message,
            "--",
            ...commitPaths,
          ]);
          const head = await this.#git(cwd, ["rev-parse", "HEAD"]);
          const diffBound = boundText(stagedDiff.stdout, MAX_DIFF_CHARS);
          return finish(
            {
              workspaceId: ws.id,
              action: "commit",
              branch,
              commit: head.stdout.trim(),
              paths: commitPaths,
              message,
            },
            {
              relPath: commitPaths[0],
              action: "git_commit",
              summary: `[${branch}] ${message}`,
              diffText: diffBound.text,
            },
          );
        }

        if (payload.action === "push") {
          if (!ws.git.allowPushAndPr)
            throw Error("WORKSPACE_GIT_PUSH_DISABLED");
          const branch = await this.#currentBranch(cwd);
          assertAgentBranch(ws, actor.id, branch || "", baseBranch);
          const remote = await this.#remoteInfo(cwd, ws);
          if (!remote.url || (!remote.github && !remote.localBare)) {
            throw Error("WORKSPACE_GIT_REMOTE_UNSUPPORTED");
          }
          const refspec = `refs/heads/${branch}:refs/heads/${branch}`;
          if (remote.github) {
            const pushUrl = `https://github.com/${remote.github.fullName}.git`;
            await this.#git(
              cwd,
              ["push", pushUrl, refspec],
              await this.#networkOptions(
                ws.git,
                actor.id,
                remote.github.fullName,
              ),
            );
            // Track the pushed remote ref locally without persisting any credential in git config.
            const head = await this.#git(
              cwd,
              ["rev-parse", `refs/heads/${branch}`],
              { allowFailure: true },
            );
            if (head.ok && head.stdout.trim()) {
              await this.#git(
                cwd,
                [
                  "update-ref",
                  `refs/remotes/${ws.git.remote}/${branch}`,
                  head.stdout.trim(),
                ],
                { allowFailure: true },
              );
            }
            await this.#git(
              cwd,
              ["config", `branch.${branch}.remote`, ws.git.remote],
              { allowFailure: true },
            );
            await this.#git(
              cwd,
              ["config", `branch.${branch}.merge`, `refs/heads/${branch}`],
              { allowFailure: true },
            );
          } else {
            // Only enable file transport for an explicit administrator-configured
            // absolute local bare remote (never for arbitrary GitHub pushes or submodules).
            await this.#git(
              cwd,
              ["push", "--set-upstream", ws.git.remote, refspec],
              {
                allowFileProtocol: true,
              },
            );
          }
          return finish(
            {
              workspaceId: ws.id,
              action: "push",
              branch,
              remote: ws.git.remote,
              remoteRepo: remote.github?.fullName ?? null,
            },
            {
              relPath: branch || ".git-push",
              action: "git_push",
              summary: `推送分支 ${branch} 至 ${remote.github?.fullName || ws.git.remote}`,
            },
          );
        }

        if (
          ["pr_reply", "pr_sync", "pr_review", "pr_follow"].includes(
            payload.action,
          )
        ) {
          if (!ws.git.allowPushAndPr)
            throw Error("WORKSPACE_GIT_PUSH_DISABLED");
          const num = payload.pullNumber;
          const { github } = await this.#remoteInfo(cwd, ws);
          if (!github) throw Error("WORKSPACE_GIT_REMOTE_UNSUPPORTED");
          const { owner, watch } = this.workspaces.feedback.participants(
            ws,
            github.fullName,
            actor.id,
          )(num);
          const mine = owner?.agentId === actor.id;
          if (
            !mine &&
            (payload.action === "pr_sync" ||
              (!ws.git.allowPeerReview && payload.action === "pr_reply"))
          )
            throw Error("WORKSPACE_GIT_PR_NOT_OWNED");
          if (["pr_review", "pr_follow"].includes(payload.action)) {
            if (!ws.git.allowPeerReview)
              throw Error("WORKSPACE_GIT_PEER_DISABLED");
            if (mine) throw Error("INVALID_REQUEST");
          }
          const { pr, get, repository, post } =
            mine && owner
              ? await this.#ownedPull(ws, github.fullName, owner)
              : await this.#pull(ws, github.fullName, num, actor.id);
          if (payload.action === "pr_sync") {
            if (!ws.git.allowCommit)
              throw Error("WORKSPACE_GIT_CONTRIBUTE_DISABLED");
            return this.#syncPull({
              ws,
              actor,
              cwd,
              baseBranch,
              pr,
              repository,
              get,
              payload,
              finish,
            });
          }
          const following = payload.follow ?? watch?.following ?? true;
          const info = {
            workspaceId: ws.id,
            repository,
            number: num,
            ...(!mine && {
              following,
              ...(watch?.following !== following && { followChanged: true }),
              headSha: pr.head.sha,
              pullState: pr.merged ? "merged" : pr.state,
            }),
          };
          if (payload.action === "pr_follow") {
            this.runtime.assertActive(actor.ctx);
            return finish(
              { ...info, action: "pr_follow" },
              {
                relPath: `PR#${num}`,
                action: "git_pr_follow",
                summary: `${following ? "关注" : "取消关注"} PR #${num}`,
              },
            );
          }
          const signature = `— ${actor.name} (\`${actor.id}\`)`;
          const body = invitation.body
            ? `${invitation.body}\n\n${signature}`
            : "";
          this.runtime.assertSafeOutput(actor.ctx, body);
          if (payload.action === "pr_review") {
            if (!payload.body && !payload.comments?.length)
              throw Error("INVALID_REQUEST");
            if (
              pr.state !== "open" ||
              !pr.head?.sha ||
              (payload.comments?.length && !payload.headSha) ||
              (payload.headSha && payload.headSha !== pr.head.sha)
            )
              throw Error("WORKSPACE_GIT_REVIEW_STALE");
            const comments = invitation.comments?.map((comment) => {
              const text = ws.git.useRoleApps
                ? comment.body
                : `${comment.body}\n\n${signature}`;
              this.runtime.assertSafeOutput(actor.ctx, text);
              return {
                path: normalizeRelPath(comment.path),
                line: comment.line,
                side: "RIGHT",
                body: text,
              };
            });
            this.runtime.assertActive(actor.ctx);
            const review = await post(`pulls/${num}/reviews`, {
              event: "COMMENT",
              commit_id: pr.head.sha,
              ...(body && { body }),
              comments,
            });
            if (
              !Number.isSafeInteger(review?.id) ||
              review.state !== "COMMENTED"
            )
              throw Error("WORKSPACE_GIT_REPLY_UNCONFIRMED");
            return finish(
              {
                ...info,
                action: "pr_review",
                type: "review",
                reviewId: review.id,
                url: review.html_url,
                invited: invitation.invited,
              },
              {
                relPath: `PR#${num}`,
                action: "git_pr_review",
                summary: `审阅 PR #${num}`,
                pr,
              },
            );
          }
          let endpoint = `issues/${num}/comments`;
          const type = payload.replyTo ? "inline" : "comment";
          if (payload.replyTo) {
            const { feedback, unavailable } = await readDiscussion(
              get,
              pr,
              true,
            );
            if (unavailable.includes("inline"))
              throw Error("WORKSPACE_GIT_PR_FAILED");
            const target = feedback.find(
              (item) => item.type === "inline" && item.id === payload.replyTo,
            );
            if (!target) throw Error("RECORD_NOT_FOUND");
            endpoint = `pulls/${num}/comments/${target.replyTo}/replies`;
          }
          this.runtime.assertActive(actor.ctx);
          const reply = await post(endpoint, { body });
          if (!Number.isSafeInteger(reply?.id))
            throw Error("WORKSPACE_GIT_REPLY_UNCONFIRMED");
          return finish(
            {
              ...info,
              action: "pr_reply",
              invited: invitation.invited,
              commentId: reply.id,
              type,
              url: reply.html_url,
            },
            {
              relPath: `PR#${num}`,
              action: "git_pr_reply",
              pr,
              summary: `回复 PR #${num}`,
            },
          );
        }

        if (payload.action === "pr_create") {
          if (!ws.git.allowPushAndPr)
            throw Error("WORKSPACE_GIT_PUSH_DISABLED");
          const branch = await this.#currentBranch(cwd);
          assertAgentBranch(ws, actor.id, branch || "", baseBranch);
          const remote = await this.#remoteInfo(cwd, ws);
          if (!remote.github) throw Error("WORKSPACE_GIT_REMOTE_UNSUPPORTED");
          const title = String(payload.title || "").trim();
          const rawBody = invitation.body.trim();
          if (!title) throw Error("INVALID_REQUEST");
          const footer = `由角色 **${actor.name}** (\`${actor.id}\`) 在共享工作区提交，等待管理员审阅与合并。`;
          const fullBody = rawBody ? `${rawBody}\n\n---\n${footer}` : footer;
          this.runtime.assertSafeOutput(actor.ctx, fullBody);
          const token = await this.#credential(
            ws.git,
            actor.id,
            remote.github.fullName,
          );
          this.runtime.assertActive(actor.ctx);
          const pr = await requestGithub(
            this.fetchGithub,
            token,
            "POST",
            `/repos/${remote.github.owner}/${remote.github.repo}/pulls`,
            {
              title,
              body: fullBody,
              head: branch,
              base: baseBranch,
              draft: Boolean(payload.draft),
            },
          );
          return finish(
            {
              workspaceId: ws.id,
              action: "pr_create",
              invited: invitation.invited,
              repository: remote.github.fullName,
              number: pr.number,
              url: pr.html_url,
              title: pr.title,
              state: pr.state,
              head: branch,
              base: baseBranch,
              draft: Boolean(pr.draft),
              private: Boolean(pr.head?.repo?.private),
              notice:
                "PR 已创建，等待管理员审阅和合并。可用 pr_view 看反馈、pr_reply 回复，向原分支 push 继续修改。角色无法自行合并 PR。",
            },
            {
              relPath: `PR#${pr.number}`,
              action: "git_pr_create",
              pr,
              summary: `创建 PR #${pr.number}：${title}`,
            },
          );
        }

        throw Error("INVALID_ACTION");
      },
      { signal: actor.ctx?.controller?.signal },
    );
  }
}
