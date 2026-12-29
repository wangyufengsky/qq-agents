// @ts-check
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { openNoFollow } from "../core/no-follow.mjs";
import { recallBoundary } from "../core/recall-boundary.mjs";
import { snapshotRoot } from "../tools/files.mjs";
import { unifiedDiff } from "./diff.mjs";
import { SharedWorkspaceGit } from "./git.mjs";
import { reviewers } from "./peer-review.mjs";
import { PullFeedback } from "./pull-feedback.mjs";
import { workspaceProject } from "./project.mjs";
import {
  accessibleWorkspaces,
  canCreateWorkspace,
  workspaceAllows,
} from "./policy.mjs";
import {
  SharedWorkspaceStore,
  WORKSPACE_SNAPSHOT_MAX_BYTES,
} from "./store.mjs";

const ADMIN_ACTOR = Object.freeze({
  type: /** @type {const} */ ("administrator"),
  id: null,
  name: "管理员",
});

const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".csv",
  ".tsv",
  ".xml",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".py",
  ".rb",
  ".go",
  ".rs",
  ".java",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".sh",
  ".sql",
  ".svg",
  ".log",
  ".vue",
  ".svelte",
]);

const SENSITIVE_NAME_RE =
  /^(?:\.env(?:\..+)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.htpasswd|\.ssh|\.aws|\.gnupg|\.DS_Store|id_rsa|id_ed25519|admin-token|relay-token|secrets\.json|credentials\.json)$/i;
const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx)$/i;
const TEMP_FILE_RE = /^\.qq-ws-.*\.tmp$/;
const SEARCH_RESULTS = 20;
const SEARCH_COUNT_LIMIT = 10000;
const SEARCH_CONTEXT_LINES = 2;
const SEARCH_CONTEXT_CHARS = 300;
const DEFAULT_MAX_CHARS = 8000;
const MIN_MAX_CHARS = 512;
const MAX_MAX_CHARS = 16000;
const MAX_DIFF_CHARS = 16000;
const MAX_DIR_LIMIT = 200;

/** @param {Buffer} buffer */
const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

/** @param {unknown} value */
const fingerprintOf = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** @param {string} base @param {string} target */
function isInside(base, target) {
  const rel = path.relative(base, target);
  return Boolean(
    rel &&
    rel !== ".." &&
    !rel.startsWith(".." + path.sep) &&
    !path.isAbsolute(rel),
  );
}

/** @param {string} a @param {string} b */
function overlaps(a, b) {
  return a === b || isInside(a, b) || isInside(b, a);
}

/** @param {string} filePath */
function resolveExistingRealPath(filePath) {
  let current = path.resolve(filePath);
  /** @type {string[]} */
  const suffix = [];
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return suffix.length ? path.join(real, ...suffix.reverse()) : real;
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") {
        return path.resolve(filePath);
      }
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(filePath);
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

/** @param {string} name */
export function isSensitiveWorkspaceEntry(name) {
  if (!name) return true;
  if (name.toLowerCase() === ".git") return true;
  if (TEMP_FILE_RE.test(name)) return true;
  if (SENSITIVE_NAME_RE.test(name)) return true;
  if (SENSITIVE_EXT_RE.test(name)) return true;
  return false;
}

/**
 * Normalizes and validates a POSIX-style relative path inside a workspace.
 * @param {string} raw
 * @param {{allowEmpty?: boolean}} [options]
 * @returns {string}
 */
export function normalizeRelPath(raw, { allowEmpty = false } = {}) {
  if (typeof raw !== "string") throw Error("WORKSPACE_PATH_DENIED");
  if (raw.includes("\0") || raw.includes("\\"))
    throw Error("WORKSPACE_PATH_DENIED");
  if (allowEmpty && (raw === "" || raw === ".")) return "";
  if (!raw || path.isAbsolute(raw) || /^[a-z]:/i.test(raw))
    throw Error("WORKSPACE_PATH_DENIED");
  const trimmed = raw.replace(/\/+$/, "");
  if (!trimmed) {
    if (allowEmpty) return "";
    throw Error("WORKSPACE_PATH_DENIED");
  }
  const parts = trimmed.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..")
      throw Error("WORKSPACE_PATH_DENIED");
    if (isSensitiveWorkspaceEntry(part)) throw Error("WORKSPACE_PATH_DENIED");
    // eslint-disable-next-line no-control-regex -- reject control characters in paths
    if (/[\x00-\x1f\x7f]/.test(part)) throw Error("WORKSPACE_PATH_DENIED");
  }
  return parts.join("/");
}

/**
 * @param {string} relPath
 * @param {Buffer} buffer
 * @returns {{isText: true, text: string} | {isText: false, text: null}}
 */
export function decodeWorkspaceText(relPath, buffer) {
  const ext = path.extname(relPath).toLowerCase();
  if (!TEXT_EXTENSIONS.has(ext)) return { isText: false, text: null };
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    if (text.includes("\0")) return { isText: false, text: null };
    return { isText: true, text };
  } catch {
    return { isText: false, text: null };
  }
}

/** @param {string} relPath @returns {"markdown" | "text"} */
const textFormat = (relPath) =>
  /\.(?:md|markdown)$/i.test(relPath) ? "markdown" : "text";

/**
 * @param {string} relPath
 * @param {string} text
 * @param {{offset?: number, maxChars?: number}} [options]
 */
export function pageText(
  relPath,
  text,
  { offset = 0, maxChars = DEFAULT_MAX_CHARS } = {},
) {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(maxChars) ||
    maxChars < MIN_MAX_CHARS ||
    maxChars > MAX_MAX_CHARS
  )
    throw Error("WORKSPACE_RANGE_INVALID");
  const safeOffset = Math.min(offset, text.length);
  const graphemes = new Intl.Segmenter("und", {
    granularity: "grapheme",
  }).segment(text);
  let from =
    safeOffset < text.length
      ? (graphemes.containing(safeOffset)?.index ?? safeOffset)
      : safeOffset;
  const format = textFormat(relPath);
  const markdown = format === "markdown";
  /** @param {number} at */
  const fenceLine = (at) => {
    if (at === 0) return 0;
    const start = text.lastIndexOf("\n", Math.max(0, at - 1)) + 1;
    return /^[ \t]*```/.test(text.slice(start, start + 100)) ? start : at;
  };
  if (markdown) from = fenceLine(from);
  let end = Math.min(text.length, from + maxChars);
  if (end < text.length) end = graphemes.containing(end)?.index ?? end;
  if (markdown && end < text.length) end = Math.max(from, fenceLine(end));
  if (end === from && from < text.length)
    throw Error("FILE_TEXT_CLUSTER_TOO_LONG");
  const prefix = text.slice(0, from);
  const codeFence = (prefix.match(/^[ \t]*```.*$/gm) || []).length % 2 === 1;
  return {
    format,
    codeFence,
    text: text.slice(from, end),
    offset: from,
    totalChars: text.length,
    nextOffset: end < text.length ? end : null,
  };
}

/**
 * Literal case-insensitive search without regex backtracking.
 * @param {string} text
 * @param {string} query
 * @param {number} offset
 */
function searchText(text, query, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw Error("WORKSPACE_RANGE_INVALID");
  if (typeof query !== "string" || !query.length || query.length > 200)
    throw Error("FILE_SEARCH_QUERY_INVALID");
  const from = Math.min(offset, text.length);
  const needle = query.toLowerCase();
  const haystack = text.toLowerCase();
  /** @type {Array<{offset: number, line: number, context: string, contextOffset: number}>} */
  const matches = [];
  let matchCount = 0;
  let matchCountLimited = false;
  /** @type {number | null} */
  let nextOffset = null;
  let cursor = from;
  let lineStarts;
  while (cursor <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, cursor);
    if (idx < 0) break;
    matchCount++;
    if (matchCount >= SEARCH_COUNT_LIMIT) {
      matchCountLimited = true;
      break;
    }
    if (matches.length < SEARCH_RESULTS) {
      if (!lineStarts) {
        lineStarts = [0];
        for (let i = 0; i < text.length; i++) {
          if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
        }
      }
      // Binary search for line number (1-indexed).
      let lo = 0;
      let hi = lineStarts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (lineStarts[mid] <= idx) lo = mid;
        else hi = mid - 1;
      }
      const lineIdx = lo;
      const startLine = Math.max(0, lineIdx - SEARCH_CONTEXT_LINES);
      const endLine = Math.min(
        lineStarts.length - 1,
        lineIdx + SEARCH_CONTEXT_LINES,
      );
      let ctxStart = lineStarts[startLine];
      let ctxEnd =
        endLine + 1 < lineStarts.length
          ? lineStarts[endLine + 1] - 1
          : text.length;
      if (idx - ctxStart > SEARCH_CONTEXT_CHARS)
        ctxStart = idx - SEARCH_CONTEXT_CHARS;
      if (ctxEnd - (idx + query.length) > SEARCH_CONTEXT_CHARS)
        ctxEnd = idx + query.length + SEARCH_CONTEXT_CHARS;
      matches.push({
        offset: idx,
        line: lineIdx + 1,
        contextOffset: ctxStart,
        context: text.slice(ctxStart, ctxEnd),
      });
    } else if (nextOffset === null) {
      nextOffset = idx;
    }
    cursor = idx + Math.max(1, needle.length);
  }
  return {
    query,
    offset: from,
    totalChars: text.length,
    matchCount,
    matchCountLimited,
    matches,
    truncated: nextOffset !== null,
    nextOffset,
  };
}

/** @param {string} file @param {number} maxBytes */
function readRegularFile(file, maxBytes) {
  let fd;
  try {
    fd = openNoFollow(file);
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    if (code === "ENOENT")
      throw Error("WORKSPACE_FILE_NOT_FOUND", { cause: error });
    if (
      code === "ELOOP" ||
      /** @type {Error} */ (error).message === "FILE_PATH_DENIED"
    )
      throw Error("WORKSPACE_PATH_DENIED", { cause: error });
    throw Error("WORKSPACE_IO_ERROR", { cause: error });
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1)
      throw Error("WORKSPACE_PATH_DENIED");
    if (stat.size > maxBytes) throw Error("WORKSPACE_TOO_LARGE");
    /** @type {Buffer[]} */
    const chunks = [];
    let count = 0;
    for (;;) {
      const chunk = Buffer.alloc(Math.min(65536, maxBytes + 1 - count));
      const read = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (!read) break;
      count += read;
      if (count > maxBytes) throw Error("WORKSPACE_TOO_LARGE");
      chunks.push(chunk.subarray(0, read));
    }
    return Buffer.concat(chunks);
  } finally {
    fs.closeSync(fd);
  }
}

export class WorkspaceConflictError extends Error {
  /**
   * @param {string} latestEtag
   * @param {{type: string, name: string}} lastActor
   */
  constructor(latestEtag, lastActor) {
    super("WORKSPACE_REVISION_CONFLICT");
    this.latestEtag = latestEtag;
    this.lastActor = { type: lastActor.type, name: lastActor.name };
  }
}

/**
 * @typedef {{
 *   type: "agent",
 *   id: string,
 *   name: string,
 *   conversation: string,
 *   ctx: any,
 * } | {
 *   type: "administrator",
 *   id: null,
 *   name: string,
 *   conversation: string,
 * }} WorkspaceCaller
 */

/** @typedef {import("./policy.mjs").SharedWorkspaceConfig} SharedWorkspaceConfig */

export class SharedWorkspaceService {
  /** @param {any} runtime */
  constructor(runtime) {
    this.runtime = runtime;
    this.store = new SharedWorkspaceStore(runtime.memory.db);
    /** @type {Map<string, Promise<unknown>>} */
    this.locks = new Map();
    this.git = new SharedWorkspaceGit(this);
    this.feedback = new PullFeedback(this);
  }

  /** @param {Extract<WorkspaceCaller,{type:"agent"}>} actor @param {Parameters<typeof workspaceProject>[2]} input */
  project(actor, input) {
    return this.acquire(
      "@projects",
      () => workspaceProject(this, actor, input),
      { signal: actor.ctx.controller.signal },
    );
  }

  /** @param {string} root @param {string} id */
  projectRoot(root, id) {
    const snap = this.validateRoot(root);
    const destination = path.join(snap.realPath, id);
    if (
      this.runtime.installationRoot &&
      overlaps(
        destination,
        resolveExistingRealPath(this.runtime.installationRoot),
      )
    )
      throw Error("WORKSPACE_PATH_DENIED");
    for (const ws of this.#configured) {
      const existing = resolveExistingRealPath(ws.root);
      if (
        overlaps(existing, destination) ||
        (ws.git.roleWorktrees && overlaps(existing + "-worktrees", destination))
      )
        throw Error("WORKSPACE_PATH_DENIED");
    }
    return snap;
  }

  /** @returns {SharedWorkspaceConfig[]} */
  get #configured() {
    return Array.isArray(this.runtime.config?.sharedWorkspaces)
      ? this.runtime.config.sharedWorkspaces
      : [];
  }

  /** @returns {string} */
  nowIso() {
    return this.#nowIso();
  }

  /**
   * @param {WorkspaceCaller} actor
   * @param {string} workspaceId
   * @returns {SharedWorkspaceConfig}
   */
  resolveWorkspace(actor, workspaceId) {
    return this.#resolveWorkspace(actor, workspaceId);
  }

  /** @returns {string} */
  #nowIso() {
    const ms =
      typeof this.runtime.now === "function" ? this.runtime.now() : Date.now();
    return new Date(ms).toISOString();
  }

  /**
   * @param {string} root
   * @param {{realPath: string, dev: bigint, ino: bigint}} [expected]
   */
  validateRoot(root, expected) {
    if (!root || typeof root !== "string" || !path.isAbsolute(root))
      throw Error("WORKSPACE_PATH_DENIED");
    let snap;
    try {
      snap = snapshotRoot(root, expected);
    } catch {
      throw Error("WORKSPACE_PATH_DENIED");
    }
    this.assertAllowedRoot(snap.realPath);
    return snap;
  }

  /** Also check the destination before letting Git create a worktree.
   * @param {string} realRoot
   */
  assertAllowedRoot(realRoot) {
    const home = resolveExistingRealPath(os.homedir());
    const forbiddenExact = [
      path.parse(realRoot).root,
      home,
      path.dirname(home),
    ];
    if (forbiddenExact.includes(realRoot)) throw Error("WORKSPACE_PATH_DENIED");

    /** @type {Array<string | undefined>} */
    const protectedDirs = [
      this.runtime.memory?.file && this.runtime.memory.file !== ":memory:"
        ? path.dirname(this.runtime.memory.file)
        : undefined,
      this.runtime.files?.root,
      this.runtime.installationRoot &&
        path.join(this.runtime.installationRoot, "github-apps"),
      this.runtime.projectWork?.root,
    ];
    for (const dir of protectedDirs) {
      if (!dir) continue;
      const realProtected = resolveExistingRealPath(dir);
      if (overlaps(realRoot, realProtected))
        throw Error("WORKSPACE_PATH_DENIED");
    }
  }

  /** @param {SharedWorkspaceConfig} ws @param {WorkspaceCaller} actor */
  async #fileRoot(ws, actor) {
    if (actor.type === "agent" && ws.git.enabled && ws.git.roleWorktrees) {
      const snap = await this.git.roleRoot(ws, actor.id);
      this.runtime.assertActive(actor.ctx);
      return { ...snap, root: snap.realPath, stateId: ws.id + ":" + actor.id };
    }
    return { ...this.validateRoot(ws.root), root: ws.root, stateId: ws.id };
  }

  /**
   * @param {WorkspaceCaller} actor
   * @param {string} workspaceId
   * @returns {SharedWorkspaceConfig}
   */
  #resolveWorkspace(actor, workspaceId) {
    const ws = this.#configured.find((item) => item.id === workspaceId);
    if (!ws) throw Error("WORKSPACE_NOT_FOUND");
    if (
      actor.type === "agent" &&
      !workspaceAllows(ws, actor.id, actor.conversation)
    )
      throw Error("WORKSPACE_ACCESS_DENIED");
    return ws;
  }

  /**
   * @param {{realPath: string, dev: bigint, ino: bigint}} rootSnap
   * @param {string} relPath
   * @param {{allowMissing?: boolean}} [options]
   */
  #resolveSafeTarget(rootSnap, relPath, { allowMissing = false } = {}) {
    const target = relPath
      ? path.resolve(rootSnap.realPath, relPath)
      : rootSnap.realPath;
    if (relPath && !isInside(rootSnap.realPath, target))
      throw Error("WORKSPACE_PATH_DENIED");
    if (!relPath) return { target, exists: true, stat: fs.lstatSync(target) };
    const parts = relPath.split("/");
    let current = rootSnap.realPath;
    /** @type {fs.Stats | null} */
    let leafStat = null;
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]);
      let stat;
      try {
        stat = fs.lstatSync(current);
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") {
          if (allowMissing) return { target, exists: false, stat: null };
          throw Error("WORKSPACE_FILE_NOT_FOUND", { cause: error });
        }
        throw Error("WORKSPACE_IO_ERROR", { cause: error });
      }
      if (stat.isSymbolicLink()) throw Error("WORKSPACE_PATH_DENIED");
      const real = fs.realpathSync(current);
      if (!isInside(rootSnap.realPath, real))
        throw Error("WORKSPACE_PATH_DENIED");
      if (i < parts.length - 1 && !stat.isDirectory())
        throw Error("WORKSPACE_PATH_DENIED");
      leafStat = stat;
    }
    return { target, exists: true, stat: leafStat };
  }

  /**
   * Serializes mutating and reconciling operations per workspace.
   * @template T
   * @param {string} workspaceId
   * @param {() => Promise<T> | T} operation
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<T>}
   */
  async acquire(workspaceId, operation, { signal } = {}) {
    while (this.locks.has(workspaceId)) {
      signal?.throwIfAborted();
      await this.locks.get(workspaceId);
    }
    signal?.throwIfAborted();
    /** @type {(value?: unknown) => void} */
    let resolve = () => {};
    const promise = new Promise((r) => {
      resolve = r;
    });
    this.locks.set(workspaceId, promise);
    try {
      return await operation();
    } finally {
      this.locks.delete(workspaceId);
      resolve(undefined);
    }
  }

  /**
   * Compares an on-disk regular file against SQLite state and records any
   * out-of-band change to the original directory as an administrator edit.
   * @param {SharedWorkspaceConfig} ws
   * @param {{realPath: string, dev: bigint, ino: bigint, stateId:string}} rootSnap
   * @param {string} relPath
   * @returns {{
   *   exists: boolean,
   *   buffer: Buffer | null,
   *   sha256: string | null,
   *   bytes: number,
   *   isText: boolean,
   *   text: string | null,
   *   state: import("./store.mjs").WorkspaceStateRow | undefined,
   * }}
   */
  #reconcileFile(ws, rootSnap, relPath) {
    const resolved = this.#resolveSafeTarget(rootSnap, relPath, {
      allowMissing: true,
    });
    const managed = rootSnap.stateId !== ws.id;
    const stored = this.store.getState(rootSnap.stateId, relPath);
    if (!resolved.exists) {
      if (stored && managed) {
        this.store.deleteState(rootSnap.stateId, relPath);
      } else if (stored) {
        const diffText =
          stored.is_text && typeof stored.snapshot_text === "string"
            ? unifiedDiff(stored.snapshot_text, "", {
                maxChars: MAX_DIFF_CHARS,
              })
            : null;
        this.store.commitEdit({
          workspaceId: ws.id,
          relPath,
          action: "external_delete",
          actor: ADMIN_ACTOR,
          summary: "管理员（本机目录移除）",
          beforeSha256: stored.sha256,
          afterSha256: null,
          diffText,
          conversation: "@local",
          createdAt: this.#nowIso(),
          stateOp: { kind: "delete" },
        });
      }
      return {
        exists: false,
        buffer: null,
        sha256: null,
        bytes: 0,
        isText: false,
        text: null,
        state: undefined,
      };
    }
    if (!resolved.stat || !resolved.stat.isFile() || resolved.stat.nlink !== 1)
      throw Error("WORKSPACE_PATH_DENIED");
    const buffer = readRegularFile(resolved.target, ws.maxFileBytes);
    const digest = sha256(buffer);
    const decoded = decodeWorkspaceText(relPath, buffer);
    // A checkout or fast-forward is not an edit made by the administrator.
    const file = {
      exists: true,
      buffer,
      sha256: digest,
      bytes: buffer.length,
      isText: decoded.isText,
      text: decoded.text,
    };
    if (managed)
      return { ...file, state: stored?.sha256 === digest ? stored : undefined };
    if (!stored) {
      const diffText = decoded.isText
        ? unifiedDiff("", decoded.text, { maxChars: MAX_DIFF_CHARS })
        : null;
      const nowIso = this.#nowIso();
      this.store.commitEdit({
        workspaceId: ws.id,
        relPath,
        action: "external_create",
        actor: ADMIN_ACTOR,
        summary: "管理员（本机目录新增）",
        beforeSha256: null,
        afterSha256: digest,
        diffText,
        conversation: "@local",
        createdAt: nowIso,
        stateOp: {
          kind: "upsert",
          sha256: digest,
          bytes: buffer.length,
          isText: decoded.isText,
          snapshotText: decoded.text,
        },
      });
    } else if (stored.sha256 !== digest) {
      const diffText =
        decoded.isText &&
        stored.is_text &&
        typeof stored.snapshot_text === "string"
          ? unifiedDiff(stored.snapshot_text, decoded.text, {
              maxChars: MAX_DIFF_CHARS,
            })
          : null;
      const nowIso = this.#nowIso();
      this.store.commitEdit({
        workspaceId: ws.id,
        relPath,
        action: "external_edit",
        actor: ADMIN_ACTOR,
        summary: "管理员（本机目录更新）",
        beforeSha256: stored.sha256,
        afterSha256: digest,
        diffText,
        conversation: "@local",
        createdAt: nowIso,
        stateOp: {
          kind: "upsert",
          sha256: digest,
          bytes: buffer.length,
          isText: decoded.isText,
          snapshotText: decoded.text,
        },
      });
    }
    return { ...file, state: this.store.getState(ws.id, relPath) };
  }

  /**
   * @param {string} root
   * @param {{realPath: string, dev: bigint, ino: bigint}} rootSnap
   * @param {string} target
   * @param {Buffer} buffer
   */
  #writeAtomic(root, rootSnap, target, buffer) {
    const parent = path.dirname(target);
    const parentRel = path.relative(rootSnap.realPath, parent);
    if (parentRel && parentRel !== ".") {
      const normalizedParent = normalizeRelPath(
        parentRel.split(path.sep).join("/"),
      );
      let current = rootSnap.realPath;
      for (const part of normalizedParent.split("/")) {
        current = path.join(current, part);
        try {
          const stat = fs.lstatSync(current);
          if (stat.isSymbolicLink() || !stat.isDirectory())
            throw Error("WORKSPACE_PATH_DENIED");
        } catch (error) {
          if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT")
            throw error;
          fs.mkdirSync(current, { mode: 0o755 });
        }
      }
    }
    // Verify root & parent weren't swapped before rename.
    this.validateRoot(root, rootSnap);
    const parentReal = fs.realpathSync(parent);
    if (
      parentReal !== rootSnap.realPath &&
      !isInside(rootSnap.realPath, parentReal)
    )
      throw Error("WORKSPACE_PATH_DENIED");
    const temp = path.join(parent, `.qq-ws-${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temp, buffer, { flag: "wx", mode: 0o644 });
      this.validateRoot(root, rootSnap);
      fs.renameSync(temp, target);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("WORKSPACE_"))
        throw error;
      throw Error("WORKSPACE_IO_ERROR", { cause: error });
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  /** @param {SharedWorkspaceConfig} ws @param {string|null} sender */
  reviewers(ws, sender) {
    return reviewers(ws, this.runtime.config.agents, sender).filter((agent) =>
      this.runtime.toolsFor(agent, "@subject").includes("workspace_git_read"),
    );
  }

  /** @param {WorkspaceCaller} actor */
  listWorkspaces(actor) {
    const list =
      actor.type === "administrator"
        ? this.#configured
        : accessibleWorkspaces(
            this.runtime.config,
            actor.id,
            actor.conversation,
          );
    return {
      ...(actor.type === "agent" &&
        canCreateWorkspace(
          this.runtime.config,
          actor.id,
          actor.conversation,
        ) && {
          creation: {
            private: true,
            roles: this.runtime.config.workspaceCreation.roles,
          },
        }),
      workspaces: list.map((ws) => {
        let rootValid;
        try {
          this.validateRoot(ws.root);
          rootValid = true;
        } catch {
          rootValid = false;
        }
        const latest = this.store.latestEdit(ws.id);
        return {
          id: ws.id,
          name: ws.name,
          description: ws.description,
          ...(ws.maintainerId && { maintainerId: ws.maintainerId }),
          enabled: ws.enabled,
          roles: ws.roles,
          scopes: ws.scopes,
          allowDelete: ws.allowDelete,
          allowImportAsset: ws.allowImportAsset,
          maxFileBytes: ws.maxFileBytes,
          git: {
            enabled: ws.git.enabled,
            allowCommit: ws.git.allowCommit,
            allowPushAndPr: ws.git.allowPushAndPr,
            ...(ws.git.allowPeerReview && {
              allowPeerReview: true,
              ...(actor.type === "agent" && {
                reviewers: this.reviewers(ws, actor.id).map(({ id, name }) => ({
                  id,
                  name,
                })),
              }),
            }),
            branchPrefix: ws.git.branchPrefix,
            ...(ws.git.baseBranch ? { baseBranch: ws.git.baseBranch } : {}),
            remote: ws.git.remote,
            auth: ws.git.auth,
            ...(ws.git.autoSyncBase && { autoSyncBase: true }),
            ...(ws.git.useRoleApps && { useRoleApps: true }),
            ...(ws.git.enabled &&
              ws.git.roleWorktrees && { roleWorktrees: true }),
            ...(actor.type === "administrator"
              ? { tokenEnv: ws.git.tokenEnv }
              : {}),
          },
          rootValid,
          ...(actor.type === "administrator" ? { root: ws.root } : {}),
          latestEdit: latest
            ? {
                path: latest.rel_path,
                action: latest.action,
                actor: {
                  type: latest.actor_type,
                  id: latest.actor_id,
                  name: latest.actor_name,
                },
                summary: latest.summary,
                createdAt: latest.created_at,
              }
            : null,
        };
      }),
    };
  }

  /**
   * @param {WorkspaceCaller} actor
   * @param {string} workspaceId
   * @param {string} [relPath]
   * @param {{offset?: number, limit?: number}} [options]
   */
  async listDir(
    actor,
    workspaceId,
    relPath = "",
    { offset = 0, limit = 50 } = {},
  ) {
    const ws = this.#resolveWorkspace(actor, workspaceId);
    const dirRel = normalizeRelPath(relPath, { allowEmpty: true });
    const safeOffset = Math.max(0, offset);
    const safeLimit = Math.min(Math.max(1, limit), MAX_DIR_LIMIT);
    return this.acquire(
      ws.id,
      async () => {
        const rootSnap = await this.#fileRoot(ws, actor);
        const resolved = this.#resolveSafeTarget(rootSnap, dirRel);
        if (!resolved.stat || !resolved.stat.isDirectory())
          throw Error("WORKSPACE_PATH_DENIED");
        /** @type {fs.Dirent[]} */
        let dirents;
        try {
          dirents = fs.readdirSync(resolved.target, { withFileTypes: true });
        } catch {
          throw Error("WORKSPACE_IO_ERROR");
        }
        const seenFiles = new Set();
        /** @type {Array<{name: string, path: string, kind: "dir" | "file", bytes: number | null, isText: boolean, etag: string | null, lastActor: {type: string, id: string | null, name: string} | null, updatedAt: string | null}>} */
        const entries = [];
        for (const entry of dirents) {
          if (entry.isSymbolicLink()) continue;
          if (isSensitiveWorkspaceEntry(entry.name)) continue;
          const childRel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
          let childStat;
          try {
            childStat = fs.lstatSync(path.join(resolved.target, entry.name));
          } catch {
            continue;
          }
          if (childStat.isSymbolicLink()) continue;
          if (childStat.isDirectory()) {
            entries.push({
              name: entry.name,
              path: childRel,
              kind: "dir",
              bytes: null,
              isText: false,
              etag: null,
              lastActor: null,
              updatedAt: childStat.mtime.toISOString(),
            });
          } else if (childStat.isFile() && childStat.nlink === 1) {
            seenFiles.add(childRel);
            const ext = path.extname(entry.name).toLowerCase();
            if (childStat.size <= ws.maxFileBytes) {
              const info = this.#reconcileFile(ws, rootSnap, childRel);
              entries.push({
                name: entry.name,
                path: childRel,
                kind: "file",
                bytes: info.bytes,
                isText: info.isText,
                etag: info.sha256,
                lastActor: info.state
                  ? {
                      type: info.state.last_actor_type,
                      id: info.state.last_actor_id,
                      name: info.state.last_actor_name,
                    }
                  : null,
                updatedAt:
                  info.state?.updated_at ?? childStat.mtime.toISOString(),
              });
            } else {
              const stored = this.store.getState(rootSnap.stateId, childRel);
              entries.push({
                name: entry.name,
                path: childRel,
                kind: "file",
                bytes: childStat.size,
                isText: TEXT_EXTENSIONS.has(ext),
                etag: stored?.sha256 ?? null,
                lastActor: stored
                  ? {
                      type: stored.last_actor_type,
                      id: stored.last_actor_id,
                      name: stored.last_actor_name,
                    }
                  : null,
                updatedAt: stored?.updated_at ?? childStat.mtime.toISOString(),
              });
            }
          }
        }
        // Detect tracked files that vanished directly in this directory.
        for (const state of this.store.listDirectStates(
          rootSnap.stateId,
          dirRel,
        )) {
          if (!seenFiles.has(state.rel_path)) {
            this.#reconcileFile(ws, rootSnap, state.rel_path);
          }
        }
        entries.sort((a, b) => {
          if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        const items = entries.slice(safeOffset, safeOffset + safeLimit);
        const nextOffset =
          safeOffset + items.length < entries.length
            ? safeOffset + items.length
            : null;
        return {
          workspaceId: ws.id,
          name: ws.name,
          description: ws.description,
          path: dirRel,
          items,
          total: entries.length,
          offset: safeOffset,
          nextOffset,
        };
      },
      {
        signal:
          actor.type === "agent" ? actor.ctx?.controller?.signal : undefined,
      },
    );
  }

  /**
   * @param {WorkspaceCaller} actor
   * @param {string} workspaceId
   * @param {string} relPath
   * @param {{offset?: number, maxChars?: number, query?: string}} [options]
   */
  async readFile(
    actor,
    workspaceId,
    relPath,
    { offset = 0, maxChars = DEFAULT_MAX_CHARS, query } = {},
  ) {
    const ws = this.#resolveWorkspace(actor, workspaceId);
    const normalized = normalizeRelPath(relPath);
    return this.acquire(
      ws.id,
      async () => {
        const rootSnap = await this.#fileRoot(ws, actor);
        const info = this.#reconcileFile(ws, rootSnap, normalized);
        if (!info.exists) throw Error("WORKSPACE_FILE_NOT_FOUND");
        const lastActor = info.state
          ? {
              type: info.state.last_actor_type,
              id: info.state.last_actor_id,
              name: info.state.last_actor_name,
            }
          : null;
        const updatedAt = info.state?.updated_at ?? null;
        if (query !== undefined) {
          if (!info.isText || info.text === null)
            throw Error("WORKSPACE_NOT_TEXT");
          return {
            workspaceId: ws.id,
            path: normalized,
            etag: info.sha256,
            bytes: info.bytes,
            isText: true,
            lastActor,
            updatedAt,
            contentRead: true,
            ...searchText(info.text, query, offset),
          };
        }
        if (!info.isText || info.text === null) {
          return {
            workspaceId: ws.id,
            path: normalized,
            etag: info.sha256,
            bytes: info.bytes,
            isText: false,
            lastActor,
            updatedAt,
            contentRead: false,
          };
        }
        return {
          workspaceId: ws.id,
          path: normalized,
          etag: info.sha256,
          bytes: info.bytes,
          isText: true,
          lastActor,
          updatedAt,
          contentRead: true,
          ...pageText(normalized, info.text, { offset, maxChars }),
        };
      },
      {
        signal:
          actor.type === "agent" ? actor.ctx?.controller?.signal : undefined,
      },
    );
  }

  /**
   * @param {WorkspaceCaller} actor
   * @param {string} workspaceId
   * @param {any} input
   */
  async write(actor, workspaceId, input) {
    const ws = this.#resolveWorkspace(actor, workspaceId);
    const { requestId, ...payload } = input;
    const actorKey =
      actor.type === "agent" ? `agent:${actor.id}` : "administrator";
    const fingerprint = fingerprintOf({ workspaceId: ws.id, ...payload });

    if (actor.type === "agent") {
      /** @type {string[]} */
      const checks = [];
      if (typeof payload.path === "string") checks.push(payload.path);
      if (typeof payload.toPath === "string") checks.push(payload.toPath);
      if (typeof payload.summary === "string") checks.push(payload.summary);
      if (typeof payload.text === "string") checks.push(payload.text);
      if (typeof payload.newText === "string") checks.push(payload.newText);
      for (const value of checks) {
        this.runtime.assertSafeOutput(actor.ctx, value);
      }
    }

    return this.acquire(
      ws.id,
      async () => {
        if (requestId) {
          const existing = this.store.getReceipt(ws.id, actorKey, requestId);
          if (existing) {
            if (existing.fingerprint !== fingerprint)
              throw Error("WORKSPACE_REQUEST_CONFLICT");
            return { ...JSON.parse(existing.result_json), replayed: true };
          }
        }
        const rootSnap = await this.#fileRoot(ws, actor);
        const nowIso = this.#nowIso();
        const actorRef = { type: actor.type, id: actor.id, name: actor.name };
        const summary =
          typeof payload.summary === "string" && payload.summary.trim()
            ? payload.summary.trim()
            : actor.type === "administrator"
              ? "管理员编辑"
              : `${actor.name} 更新`;

        /** @param {any} result @param {any} commitArgs */
        const finish = (result, commitArgs) => {
          const editId = randomUUID();
          const finalResult = { ...result, editId };
          this.store.commitEdit({
            ...commitArgs,
            stateId: rootSnap.stateId,
            id: editId,
            workspaceId: ws.id,
            actor: actorRef,
            summary,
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

        if (payload.action === "mkdir") {
          const relPath = normalizeRelPath(payload.path);
          const resolved = this.#resolveSafeTarget(rootSnap, relPath, {
            allowMissing: true,
          });
          if (resolved.exists) {
            if (resolved.stat?.isDirectory()) {
              return {
                workspaceId: ws.id,
                path: relPath,
                action: "mkdir",
                existed: true,
              };
            }
            throw Error("WORKSPACE_FILE_EXISTS");
          }
          let current = rootSnap.realPath;
          for (const part of relPath.split("/")) {
            current = path.join(current, part);
            try {
              const stat = fs.lstatSync(current);
              if (stat.isSymbolicLink() || !stat.isDirectory())
                throw Error("WORKSPACE_PATH_DENIED");
            } catch (error) {
              if (
                /** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT"
              )
                throw error;
              fs.mkdirSync(current, { mode: 0o755 });
            }
          }
          this.validateRoot(rootSnap.root, rootSnap);
          const result = { workspaceId: ws.id, path: relPath, action: "mkdir" };
          return finish(result, { relPath, action: "mkdir" });
        }

        if (payload.action === "create") {
          const relPath = normalizeRelPath(payload.path);
          if (!TEXT_EXTENSIONS.has(path.extname(relPath).toLowerCase()))
            throw Error("WORKSPACE_NOT_TEXT");
          const buffer = Buffer.from(payload.text, "utf8");
          if (buffer.length > ws.maxFileBytes)
            throw Error("WORKSPACE_TOO_LARGE");
          if (payload.text.includes("\0")) throw Error("WORKSPACE_NOT_TEXT");
          const resolved = this.#resolveSafeTarget(rootSnap, relPath, {
            allowMissing: true,
          });
          if (resolved.exists) throw Error("WORKSPACE_FILE_EXISTS");
          const digest = sha256(buffer);
          this.#writeAtomic(rootSnap.root, rootSnap, resolved.target, buffer);
          const diffText = unifiedDiff("", payload.text, {
            maxChars: MAX_DIFF_CHARS,
          });
          const result = {
            workspaceId: ws.id,
            path: relPath,
            action: "create",
            etag: digest,
            bytes: buffer.length,
            actor: actorRef,
            updatedAt: nowIso,
          };
          return finish(result, {
            relPath,
            action: "create",
            beforeSha256: null,
            afterSha256: digest,
            diffText,
            stateOp: {
              kind: "upsert",
              sha256: digest,
              bytes: buffer.length,
              isText: true,
              snapshotText: payload.text,
            },
          });
        }

        if (payload.action === "edit" || payload.action === "patch") {
          const relPath = normalizeRelPath(payload.path);
          const info = this.#reconcileFile(ws, rootSnap, relPath);
          if (!info.exists) throw Error("WORKSPACE_FILE_NOT_FOUND");
          if (!info.isText || info.text === null)
            throw Error("WORKSPACE_NOT_TEXT");
          if (payload.baseEtag !== info.sha256) {
            throw new WorkspaceConflictError(info.sha256 || "", {
              type: info.state?.last_actor_type ?? ADMIN_ACTOR.type,
              name: info.state?.last_actor_name ?? ADMIN_ACTOR.name,
            });
          }
          let nextText;
          if (payload.action === "edit") {
            nextText = payload.text;
          } else {
            const idx = info.text.indexOf(payload.oldText);
            if (idx < 0) throw Error("WORKSPACE_PATCH_NOT_FOUND");
            if (info.text.indexOf(payload.oldText, idx + 1) >= 0)
              throw Error("WORKSPACE_PATCH_AMBIGUOUS");
            nextText =
              info.text.slice(0, idx) +
              payload.newText +
              info.text.slice(idx + payload.oldText.length);
          }
          if (nextText.includes("\0")) throw Error("WORKSPACE_NOT_TEXT");
          const buffer = Buffer.from(nextText, "utf8");
          if (buffer.length > ws.maxFileBytes)
            throw Error("WORKSPACE_TOO_LARGE");
          const nextDigest = sha256(buffer);
          if (nextDigest === info.sha256) {
            return {
              workspaceId: ws.id,
              path: relPath,
              action: payload.action,
              etag: nextDigest,
              bytes: buffer.length,
              unchanged: true,
              actor: info.state
                ? {
                    type: info.state.last_actor_type,
                    id: info.state.last_actor_id,
                    name: info.state.last_actor_name,
                  }
                : actorRef,
              updatedAt: info.state?.updated_at ?? nowIso,
            };
          }
          const resolved = this.#resolveSafeTarget(rootSnap, relPath);
          this.#writeAtomic(rootSnap.root, rootSnap, resolved.target, buffer);
          const diffText = unifiedDiff(info.text, nextText, {
            maxChars: MAX_DIFF_CHARS,
          });
          const result = {
            workspaceId: ws.id,
            path: relPath,
            action: payload.action,
            etag: nextDigest,
            beforeEtag: info.sha256,
            bytes: buffer.length,
            actor: actorRef,
            updatedAt: nowIso,
          };
          return finish(result, {
            relPath,
            action: payload.action,
            beforeSha256: info.sha256,
            afterSha256: nextDigest,
            diffText,
            stateOp: {
              kind: "upsert",
              sha256: nextDigest,
              bytes: buffer.length,
              isText: true,
              snapshotText: nextText,
            },
          });
        }

        if (payload.action === "rename") {
          const fromRel = normalizeRelPath(payload.path);
          const toRel = normalizeRelPath(payload.toPath);
          if (fromRel === toRel) throw Error("WORKSPACE_PATH_DENIED");
          const fromResolved = this.#resolveSafeTarget(rootSnap, fromRel);
          const toResolved = this.#resolveSafeTarget(rootSnap, toRel, {
            allowMissing: true,
          });
          if (toResolved.exists) throw Error("WORKSPACE_FILE_EXISTS");
          // Reconcile any stale DB states at the destination path or subtree
          // (e.g. files deleted out-of-band on disk) so commitEdit rename never hits PK conflicts.
          for (const stale of this.store.listSubtreeStates(
            rootSnap.stateId,
            toRel,
          )) {
            const staleInfo = this.#reconcileFile(ws, rootSnap, stale.rel_path);
            if (staleInfo.exists) throw Error("WORKSPACE_FILE_EXISTS");
          }
          if (fromResolved.stat?.isDirectory()) {
            if (isInside(fromResolved.target, toResolved.target))
              throw Error("WORKSPACE_PATH_DENIED");
          } else if (fromResolved.stat?.isFile()) {
            const info = this.#reconcileFile(ws, rootSnap, fromRel);
            if (payload.baseEtag && payload.baseEtag !== info.sha256) {
              throw new WorkspaceConflictError(info.sha256 || "", {
                type: info.state?.last_actor_type ?? ADMIN_ACTOR.type,
                name: info.state?.last_actor_name ?? ADMIN_ACTOR.name,
              });
            }
          } else {
            throw Error("WORKSPACE_PATH_DENIED");
          }
          // Ensure destination parent exists and stays inside root.
          const toParent = path.dirname(toResolved.target);
          const toParentRel = path.relative(rootSnap.realPath, toParent);
          if (toParentRel && toParentRel !== ".") {
            let current = rootSnap.realPath;
            for (const part of toParentRel.split(path.sep)) {
              current = path.join(current, part);
              try {
                const stat = fs.lstatSync(current);
                if (stat.isSymbolicLink() || !stat.isDirectory())
                  throw Error("WORKSPACE_PATH_DENIED");
              } catch (error) {
                if (
                  /** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT"
                )
                  throw error;
                fs.mkdirSync(current, { mode: 0o755 });
              }
            }
          }
          this.validateRoot(rootSnap.root, rootSnap);
          try {
            fs.renameSync(fromResolved.target, toResolved.target);
          } catch {
            throw Error("WORKSPACE_IO_ERROR");
          }
          const result = {
            workspaceId: ws.id,
            path: fromRel,
            toPath: toRel,
            action: "rename",
            actor: actorRef,
            updatedAt: nowIso,
          };
          return finish(result, {
            relPath: toRel,
            action: "rename",
            diffText: `rename from ${fromRel}\nrename to ${toRel}`,
            stateOp: { kind: "rename", fromPath: fromRel, toPath: toRel },
          });
        }

        if (payload.action === "import_asset") {
          if (actor.type !== "agent") throw Error("WORKSPACE_ACCESS_DENIED");
          if (!ws.allowImportAsset) throw Error("WORKSPACE_IMPORT_DISABLED");
          const agent = this.runtime.assertActive(actor.ctx);
          if (!agent.files?.enabled) throw Error("FILE_PERMISSION_DISABLED");
          if (!this.runtime.files) throw Error("FILE_LIBRARY_UNAVAILABLE");
          const relPath = normalizeRelPath(payload.path);
          const resolved = this.#resolveSafeTarget(rootSnap, relPath, {
            allowMissing: true,
          });
          if (resolved.exists) throw Error("WORKSPACE_FILE_EXISTS");
          const meta = this.runtime.files.metadata(agent.id, payload.fileId);
          recallBoundary(this.runtime, actor.ctx, { publicOnly: true }).assert(
            meta,
          );
          if (
            meta.protectedOperations ||
            meta.protectedRepositories?.length ||
            meta.protectedPeerQzoneTargets?.length ||
            meta.protectionUnknown
          )
            throw Error("WORKSPACE_SOURCE_DENIED");
          if (meta.bytes > ws.maxFileBytes) throw Error("WORKSPACE_TOO_LARGE");
          const { buffer } = this.runtime.files.read(
            agent.id,
            payload.fileId,
            ws.maxFileBytes,
          );
          const digest = sha256(buffer);
          const decoded = decodeWorkspaceText(relPath, buffer);
          this.#writeAtomic(rootSnap.root, rootSnap, resolved.target, buffer);
          const diffText =
            decoded.isText &&
            decoded.text.length <= WORKSPACE_SNAPSHOT_MAX_BYTES
              ? unifiedDiff("", decoded.text, { maxChars: MAX_DIFF_CHARS })
              : null;
          const result = {
            workspaceId: ws.id,
            path: relPath,
            action: "import_asset",
            etag: digest,
            bytes: buffer.length,
            isText: decoded.isText,
            actor: actorRef,
            updatedAt: nowIso,
          };
          return finish(result, {
            relPath,
            action: "import_asset",
            beforeSha256: null,
            afterSha256: digest,
            diffText,
            stateOp: {
              kind: "upsert",
              sha256: digest,
              bytes: buffer.length,
              isText: decoded.isText,
              snapshotText: decoded.text,
            },
          });
        }

        throw Error("INVALID_ACTION");
      },
      {
        signal:
          actor.type === "agent" ? actor.ctx?.controller?.signal : undefined,
      },
    );
  }

  /**
   * @param {WorkspaceCaller} actor
   * @param {string} workspaceId
   * @param {{path: string, baseEtag?: string, summary?: string, requestId?: string}} input
   */
  async deleteFile(actor, workspaceId, input) {
    const ws = this.#resolveWorkspace(actor, workspaceId);
    if (actor.type === "agent" && !ws.allowDelete)
      throw Error("WORKSPACE_DELETE_DISABLED");
    const relPath = normalizeRelPath(input.path);
    const actorKey =
      actor.type === "agent" ? `agent:${actor.id}` : "administrator";
    const fingerprint = fingerprintOf({
      workspaceId: ws.id,
      action: "delete",
      path: relPath,
      baseEtag: input.baseEtag ?? null,
      summary: input.summary ?? "",
    });
    if (actor.type === "agent") {
      this.runtime.assertSafeOutput(actor.ctx, relPath);
      if (input.summary)
        this.runtime.assertSafeOutput(actor.ctx, input.summary);
    }
    return this.acquire(
      ws.id,
      async () => {
        if (input.requestId) {
          const existing = this.store.getReceipt(
            ws.id,
            actorKey,
            input.requestId,
          );
          if (existing) {
            if (existing.fingerprint !== fingerprint)
              throw Error("WORKSPACE_REQUEST_CONFLICT");
            return { ...JSON.parse(existing.result_json), replayed: true };
          }
        }
        const rootSnap = await this.#fileRoot(ws, actor);
        const info = this.#reconcileFile(ws, rootSnap, relPath);
        if (!info.exists) throw Error("WORKSPACE_FILE_NOT_FOUND");
        if (actor.type === "agent" && input.baseEtag !== info.sha256) {
          throw new WorkspaceConflictError(info.sha256 || "", {
            type: info.state?.last_actor_type ?? ADMIN_ACTOR.type,
            name: info.state?.last_actor_name ?? ADMIN_ACTOR.name,
          });
        }
        if (
          actor.type === "administrator" &&
          input.baseEtag &&
          input.baseEtag !== info.sha256
        ) {
          throw new WorkspaceConflictError(info.sha256 || "", {
            type: info.state?.last_actor_type ?? ADMIN_ACTOR.type,
            name: info.state?.last_actor_name ?? ADMIN_ACTOR.name,
          });
        }
        const resolved = this.#resolveSafeTarget(rootSnap, relPath);
        if (!resolved.stat?.isFile()) throw Error("WORKSPACE_PATH_DENIED");
        this.validateRoot(rootSnap.root, rootSnap);
        try {
          fs.unlinkSync(resolved.target);
        } catch {
          throw Error("WORKSPACE_IO_ERROR");
        }
        const diffText =
          info.isText && info.text !== null
            ? unifiedDiff(info.text, "", { maxChars: MAX_DIFF_CHARS })
            : null;
        const nowIso = this.#nowIso();
        const actorRef = { type: actor.type, id: actor.id, name: actor.name };
        const summary =
          input.summary?.trim() ||
          (actor.type === "administrator"
            ? "管理员删除"
            : `${actor.name} 删除`);
        const editId = randomUUID();
        const result = {
          workspaceId: ws.id,
          path: relPath,
          action: "delete",
          removed: true,
          actor: actorRef,
          updatedAt: nowIso,
          editId,
        };
        this.store.commitEdit({
          id: editId,
          workspaceId: ws.id,
          stateId: rootSnap.stateId,
          relPath,
          action: "delete",
          actor: actorRef,
          summary,
          beforeSha256: info.sha256,
          afterSha256: null,
          diffText,
          conversation: actor.conversation,
          requestId: input.requestId ?? null,
          createdAt: nowIso,
          stateOp: { kind: "delete" },
          ...(input.requestId
            ? {
                receipt: {
                  actorKey,
                  requestId: input.requestId,
                  fingerprint,
                  result,
                },
              }
            : {}),
        });
        return result;
      },
      {
        signal:
          actor.type === "agent" ? actor.ctx?.controller?.signal : undefined,
      },
    );
  }

  /**
   * @param {WorkspaceCaller} actor
   * @param {string} workspaceId
   * @param {{path?: string, offset?: number, limit?: number, includeDiff?: boolean}} [options]
   */
  history(
    actor,
    workspaceId,
    { path: relPath, offset = 0, limit = 20, includeDiff = true } = {},
  ) {
    const ws = this.#resolveWorkspace(actor, workspaceId);
    const normalized = relPath ? normalizeRelPath(relPath) : undefined;
    return {
      workspaceId: ws.id,
      ...this.store.listEdits(ws.id, {
        relPath: normalized,
        offset,
        limit,
        includeDiff,
      }),
    };
  }

  /**
   * Compact summary for `@subject` materials. Never includes file contents or chat text.
   * @param {string} agentId
   */
  subjectSummary(agentId) {
    const list = accessibleWorkspaces(this.runtime.config, agentId, "@subject");
    if (!list.length) return [];
    return list.map((ws) => {
      const recent = this.store
        .listEdits(ws.id, { limit: 3, includeDiff: false })
        .items.map((item) => ({
          path: item.path,
          action: item.action,
          actor: item.actor.name,
          summary: item.summary,
          at: item.createdAt,
        }));
      return {
        id: ws.id,
        name: ws.name,
        ...(ws.maintainerId && { maintainerId: ws.maintainerId }),
        description:
          ws.description.length > 200
            ? ws.description.slice(0, 200) + "…"
            : ws.description,
        allowDelete: ws.allowDelete,
        ...(ws.git.enabled &&
          ws.git.roleWorktrees && {
            worktreeHint:
              "文件和分支在你自己的工作树中，开新稿前看 status，用 branch 选分支。",
          }),
        ...(ws.git.enabled &&
          ws.git.allowPeerReview &&
          ws.git.allowPushAndPr && {
            reviewers: this.reviewers(ws, agentId).map(({ id, name }) => ({
              id,
              name,
            })),
            reviewHint: "可用 pr_list 看同伴的新稿，自行决定是否审阅。",
          }),
        recentEdits: recent,
      };
    });
  }
}
