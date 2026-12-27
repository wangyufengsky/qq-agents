// @ts-check
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { isSensitiveWorkspaceEntry, normalizeRelPath } from "./service.mjs";

const execFileAsync = promisify(execFile);
const MAX_DIFF_CHARS = 16000;
const MAX_BUFFER = 2 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30000;
const GH_API_ORIGIN = "https://api.github.com";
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

export class SharedWorkspaceGit {
  /** @param {import("./service.mjs").SharedWorkspaceService} workspaces */
  constructor(workspaces) {
    this.workspaces = workspaces;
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
      ["rev-parse", "--show-toplevel"],
      { allowFailure: true },
    );
    if (!top.ok || !top.stdout.trim()) throw Error("WORKSPACE_GIT_NOT_REPO");
    let topStat;
    try {
      const realTop = fs.realpathSync(top.stdout.trim());
      topStat = fs.lstatSync(realTop, { bigint: true });
    } catch (error) {
      throw Error("WORKSPACE_GIT_NOT_REPO", { cause: error });
    }
    // Compare device/inode instead of raw path strings because Windows 8.3 short
    // paths and drive-letter casing can differ between Node realpath and Git output.
    if (
      !topStat.isDirectory() ||
      topStat.dev !== rootSnap.dev ||
      topStat.ino !== rootSnap.ino
    ) {
      throw Error("WORKSPACE_GIT_NOT_REPO");
    }
    return rootSnap;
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

  /** @param {import("./policy.mjs").WorkspaceGitConfig} gitConfig */
  async #credential(gitConfig) {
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

  /**
   * @param {import("./policy.mjs").WorkspaceGitConfig} gitConfig
   * @param {"GET" | "POST"} method
   * @param {string} endpoint
   * @param {unknown} [body]
   */
  async #githubRequest(gitConfig, method, endpoint, body) {
    const token = await this.#credential(gitConfig);
    const url = new URL(endpoint, GH_API_ORIGIN);
    if (url.origin !== GH_API_ORIGIN)
      throw Error("WORKSPACE_GIT_REMOTE_UNSUPPORTED");
    const fetchFn = this.runtime.workspaceGithubFetch || fetch;
    let response;
    try {
      response = await fetchFn(url.href, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "qq-agents-shared-workspace",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      throw Error("WORKSPACE_GIT_PR_FAILED", { cause: error });
    }
    /** @type {any} */
    let payload;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw Error("WORKSPACE_GIT_AUTH_UNAVAILABLE");
      }
      if (
        method === "POST" &&
        response.status === 422 &&
        typeof payload?.message === "string" &&
        /pull request already exists/i.test(payload.message)
      ) {
        throw Error("WORKSPACE_GIT_PR_EXISTS");
      }
      if (
        method === "POST" &&
        response.status === 422 &&
        Array.isArray(payload?.errors) &&
        payload.errors.some(
          (/** @type {any} */ e) =>
            typeof e?.message === "string" &&
            /pull request already exists/i.test(e.message),
        )
      ) {
        throw Error("WORKSPACE_GIT_PR_EXISTS");
      }
      throw Error("WORKSPACE_GIT_PR_FAILED");
    }
    return payload;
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
   *   kind: "status" | "diff" | "log" | "show" | "branches" | "pr_list" | "pr_view",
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
    const rootSnap = await this.#assertRepoRoot(ws);
    const cwd = rootSnap.realPath;
    const baseBranch = await this.#resolveBaseBranch(cwd, ws);
    const currentBranch = await this.#currentBranch(cwd);
    const remote = await this.#remoteInfo(cwd, ws);

    if (input.kind === "status") {
      const st = await this.#git(cwd, [
        "status",
        "--porcelain=v1",
        "-z",
        "-uall",
      ]);
      const changes = parsePorcelainZ(st.stdout);
      /** @type {number | null} */
      let ahead = null;
      /** @type {number | null} */
      let behind = null;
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
      return {
        workspaceId: ws.id,
        kind: "status",
        branch: currentBranch,
        baseBranch,
        remote: ws.git.remote,
        remoteRepo: remote.github?.fullName ?? null,
        hasRemote: Boolean(remote.url),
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
      else if (input.againstBase) args.push(`${baseBranch}...HEAD`);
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
      const items = rawRecords.slice(0, safeLimit).map((rec) => {
        const [hash, shortHash, authorName, authorEmail, at, subject] =
          rec.split(LOG_SEP);
        const isAgent = Boolean(authorEmail?.endsWith("@workspace.local"));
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
      const isAgent = Boolean(authorEmail?.endsWith("@workspace.local"));
      const diff = await this.#safeDiff(cwd, [
        "diff-tree",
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
      const rows = await this.#githubRequest(
        ws.git,
        "GET",
        `/repos/${remote.github.owner}/${remote.github.repo}/pulls?${query.toString()}`,
      );
      const items = (Array.isArray(rows) ? rows : []).map((pr) => ({
        number: pr.number,
        title: pr.title,
        state: pr.state,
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

    if (input.kind === "pr_view") {
      if (!remote.github) throw Error("WORKSPACE_GIT_REMOTE_UNSUPPORTED");
      const num = input.pullNumber;
      if (!Number.isSafeInteger(num) || !num || num < 1)
        throw Error("INVALID_REQUEST");
      const pr = await this.#githubRequest(
        ws.git,
        "GET",
        `/repos/${remote.github.owner}/${remote.github.repo}/pulls/${num}`,
      );
      const bodyBound = boundText(String(pr.body || ""), 8000);
      return {
        workspaceId: ws.id,
        kind: "pr_view",
        repository: remote.github.fullName,
        number: pr.number,
        title: pr.title,
        body: bodyBound.text,
        bodyTruncated: bodyBound.truncated,
        state: pr.state,
        merged: Boolean(pr.merged),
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
    const { requestId, ...payload } = input;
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
        const rootSnap = await this.#assertRepoRoot(ws);
        const cwd = rootSnap.realPath;
        const baseBranch = await this.#resolveBaseBranch(cwd, ws);
        const nowIso = this.workspaces.nowIso();
        const actorRef = { type: actor.type, id: actor.id, name: actor.name };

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

        if (payload.action === "branch") {
          if (!ws.git.allowCommit && !ws.git.allowPushAndPr)
            throw Error("WORKSPACE_GIT_CONTRIBUTE_DISABLED");
          const slug = String(payload.slug || "").trim();
          if (!SLUG_RE.test(slug)) throw Error("WORKSPACE_GIT_BRANCH_DENIED");
          const targetBranch = `${ws.git.branchPrefix}${actor.id}/${slug}`;
          assertAgentBranch(ws, actor.id, targetBranch, baseBranch);
          const exists = await this.#git(
            cwd,
            ["show-ref", "--verify", "--quiet", `refs/heads/${targetBranch}`],
            { allowFailure: true },
          );
          if (exists.ok) {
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
          const authorEmail = `${actor.id}@workspace.local`;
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
            const token = await this.#credential(ws.git);
            const basic = Buffer.from(`x-access-token:${token}`).toString(
              "base64",
            );
            const pushUrl = `https://github.com/${remote.github.owner}/${remote.github.repo}.git`;
            await this.#git(cwd, ["push", pushUrl, refspec], {
              network: true,
              env: {
                GIT_CONFIG_COUNT: "1",
                GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
                GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
              },
            });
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

        if (payload.action === "pr_create") {
          if (!ws.git.allowPushAndPr)
            throw Error("WORKSPACE_GIT_PUSH_DISABLED");
          const branch = await this.#currentBranch(cwd);
          assertAgentBranch(ws, actor.id, branch || "", baseBranch);
          const remote = await this.#remoteInfo(cwd, ws);
          if (!remote.github) throw Error("WORKSPACE_GIT_REMOTE_UNSUPPORTED");
          const title = String(payload.title || "").trim();
          const rawBody = String(payload.body || "").trim();
          if (!title) throw Error("INVALID_REQUEST");
          const footer = `由角色 **${actor.name}** (\`${actor.id}\`) 在共享工作区提交，等待管理员审阅与合并。`;
          const fullBody = rawBody ? `${rawBody}\n\n---\n${footer}` : footer;
          const pr = await this.#githubRequest(
            ws.git,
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
              repository: remote.github.fullName,
              number: pr.number,
              url: pr.html_url,
              title: pr.title,
              state: pr.state,
              head: branch,
              base: baseBranch,
              draft: Boolean(pr.draft),
              private: Boolean(pr.head?.repo?.private),
              notice: "PR 已创建，等待管理员审阅和合并；角色无法自行合并 PR。",
            },
            {
              relPath: `PR#${pr.number}`,
              action: "git_pr_create",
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
