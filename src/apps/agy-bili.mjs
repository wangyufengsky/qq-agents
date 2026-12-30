// @ts-check
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildChildEnv } from "../core/child-env.mjs";
import { contentIdentity } from "./urls.mjs";

/** @typedef {(name:string, args:Record<string,unknown>)=>Promise<any>} BiliCall */
export const accountEntries = ["history", "toview", "fav"];

/** @param {string} reader */
export function biliEntries(reader) {
  return {
    ...(reader === "agy-bili-account" && {
      history: { semantic: "watch-history", pagination: false },
      toview: { semantic: "watch-later", pagination: true },
      fav: { semantic: "favorites", pagination: true },
    }),
    ...(reader?.startsWith("agy-bili") && {
      user: { semantic: "uploader-videos", pagination: true },
    }),
  };
}

/** @param {any} job @param {string} reader */
export function checkBiliJob(job, reader) {
  const bili = job.platform === "bilibili";
  const account = accountEntries.includes(job.entry);
  if (account && (!bili || reader !== "agy-bili-account"))
    throw Error("APP_PERMISSION_DISABLED");
  if (job.sort || job.entry === "user") {
    if (!bili || !reader?.startsWith("agy-bili"))
      throw Error("APP_ENTRY_UNSUPPORTED");
  }
  if (
    bili &&
    (job.board || job.entry === "user") &&
    (!["user", "fav"].includes(job.entry) ||
      !/^[1-9]\d{0,14}$/.test(job.board || ""))
  )
    throw Error("APP_ENTRY_UNSUPPORTED");
}

/** @param {any} job */
export function usesAgy(job) {
  return (
    job.platform === "bilibili" &&
    job.reader?.startsWith("agy-bili") &&
    (["search", "status", "comments"].includes(job.operation) ||
      (job.operation === "browse" && job.entry !== "following") ||
      (job.operation === "read" &&
        contentIdentity(job.url, "bilibili").kind === "video-metadata"))
  );
}

// Use one short-lived client per operation. Never publish the plugin's login,
// file export, or arbitrary list selectors as tools in a model session.
/** @template T @param {(call:BiliCall)=>Promise<T>} run @param {AbortSignal} signal */
export async function withAgy(run, signal) {
  const env = {
    ...buildChildEnv("agy-bili"),
    AGY_BILI_VAULT: "0",
    AGY_BILI_HOME: path.join(homedir(), ".agy-bili"),
  };
  const command = process.env.QQ_AGY_BILI_CLI || "agy-bili";
  let version;
  try {
    version = await promisify(execFile)(command, ["--version"], {
      env,
      signal,
      timeout: 8000,
      maxBuffer: 4096,
      windowsHide: true,
    });
  } catch {
    signal.throwIfAborted();
    throw Error("APP_BACKEND_MISSING");
  }
  if (version.stdout.trim() !== "agy-bili v0.9.0")
    throw Error("APP_AGY_VERSION_UNTESTED");
  const transport = new StdioClientTransport({
    command,
    args: ["mcp"],
    env,
    stderr: "ignore",
  });
  const client = new Client({ name: "qq-agents-bilibili", version: "1" });
  try {
    await client.connect(transport, { signal, timeout: 10000 });
    return await run(async (name, args) => {
      signal.throwIfAborted();
      const r = await client.callTool({ name, arguments: args }, undefined, {
        signal,
        timeout: 45000,
      });
      const raw = /** @type {{result?:unknown}|undefined} */ (
        r.structuredContent
      )?.result;
      if (r.isError || typeof raw !== "string" || raw.length > 2 * 1024 * 1024)
        throw Error("APP_RESPONSE_INVALID");
      const data = JSON.parse(raw);
      if (data?.ok === false || data?.error_code) {
        if (data.error_code === "AUTH_REQUIRED")
          throw Error("APP_LOGIN_REQUIRED");
        if (
          ["BILI_412", "BILI_RISK_352", "RATE_LIMITED"].includes(
            data.error_code,
          )
        )
          throw Error("APP_RATE_LIMITED");
        throw Error("APP_UPSTREAM_FAILED");
      }
      return data;
    });
  } finally {
    await client.close().catch(() => {});
  }
}

/** @param {any} job @param {BiliCall} call */
export async function agyRead(job, call) {
  const { operation, entry, board, sort } = job;
  const limit = Math.min(20, job.backendLimit || job.limit || 5);
  const page = job.cursor?.page || 1;
  if (operation === "status") {
    const status = await call("bili_login", { action: "status" });
    if (status.logged_in && status.remote_valid == null)
      throw Error("APP_UPSTREAM_FAILED");
    return {
      status: "checked",
      loggedIn: status.remote_valid === true && status.logged_in === true,
    };
  }
  if (operation === "comments") {
    const data = await call("bili_comments", {
      url: job.url,
      sort: sort || "hot",
      limit,
      include_replies: true,
      replies_per_comment: 3,
    });
    return {
      coverage: "sampled-comments",
      next: null,
      items: [...(data.pinned || []), ...data.comments]
        .slice(0, limit)
        .map((/** @type {any} */ row) => ({
          rpid: row.rpid,
          author: row.author,
          time: row.time,
          content: [
            row.content,
            ...(row.top_replies || [])
              .slice(0, 3)
              .map(
                (/** @type {any} */ reply) =>
                  "回复 · " + reply.author + "：" + reply.content,
              ),
          ].join("\n"),
        })),
    };
  }
  if (operation === "read") {
    const data = await call("bili_extract", { url: job.url, overview: true });
    if (data.bvid !== contentIdentity(job.url, "bilibili").id)
      throw Error("APP_RESPONSE_INVALID");
    return {
      coverage: "video-metadata",
      next: null,
      items: [
        {
          title: data.title,
          author: data.uploader,
          description: data.desc,
          publishedAt: data.pubdate,
          cover: data.cover,
          mid: data.uploader_mid,
        },
      ],
    };
  }
  const search = operation === "search";
  const source =
    entry === "hot" ? "popular" : entry === "ranking" ? "rank" : entry;
  if (
    !search &&
    !["popular", "rank", "user", ...accountEntries].includes(source)
  )
    throw Error("APP_ENTRY_UNSUPPORTED");
  const data = search
    ? await call("bili_search", {
        keyword: job.query,
        sort: sort || "relevance",
        limit,
        page,
      })
    : await call("bili_list", {
        source,
        limit,
        page,
        ...(board && { target: board }),
      });
  if (entry === "fav" && !board) {
    const list = data.total_folders === 0 ? [] : data.folders;
    const folders = list
      .slice((page - 1) * limit, page * limit)
      .map((/** @type {any} */ f) => ({
        board: String(f.media_id),
        title: String(f.title).slice(0, 200),
        count: f.media_count,
      }));
    return {
      folders,
      items: [],
      coverage: "favorite-folders",
      next: page * limit < list.length ? { page: page + 1 } : null,
    };
  }
  // MCP compacts empty arrays on the wire. Missing lists only indicate an end with an explicit zero count.
  const rows =
    (search ? data.results : data.videos) ??
    (data.returned_count === 0 ? [] : null);
  if (
    !Array.isArray(rows) ||
    rows.some((row) => row.bvid && !/^BV[A-Za-z0-9]{10}$/.test(row.bvid))
  )
    throw Error("APP_RESPONSE_INVALID");
  const entries = /** @type {Record<string,{semantic:string}>} */ (
    biliEntries(job.reader)
  );
  const coverage = search
    ? "search-results"
    : source === "popular"
      ? "popular-list"
      : source === "rank"
        ? "ranking"
        : entries[entry].semantic;
  const total = data.total_count ?? data.total_results;
  const more =
    entry !== "history" &&
    rows.length >= limit &&
    (total == null || page * limit < total);
  return {
    coverage,
    next: more ? { page: page + 1 } : null,
    items: rows
      .filter((row) => row.bvid)
      .slice(0, limit)
      .map((/** @type {any} */ row) => ({
        url: "https://www.bilibili.com/video/" + row.bvid,
        title: row.title,
        author: row.author || row.uploader,
        publishedAt: row.pubdate,
        cover: row.cover,
        mid: row.mid,
        description: row.desc,
        truncated: row.desc?.endsWith("..."),
      })),
  };
}
