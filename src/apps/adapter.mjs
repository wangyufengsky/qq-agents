import { spawn } from "node:child_process";
import { buildChildEnv } from "../core/child-env.mjs";
import { fileURLToPath } from "node:url";
import { withBrowserLock } from "../../vendor/social-reader/browser-lock.mjs";
import {
  agyRead,
  biliEntries,
  usesAgy,
  withAgy,
  checkBiliJob,
} from "./agy-bili.mjs";
import { appInfo } from "./urls.mjs";
export const APP_CAPABILITIES = {
  bilibili: {
    browse: {
      following: { semantic: "following-timeline", pagination: true },
      hot: { semantic: "popular-list", pagination: true },
      ranking: { semantic: "ranking", pagination: false },
    },
    search: "page",
    read: true,
    comments: "sample",
    recommendations: false,
  },
  zhihu: {
    browse: {
      recommend: { semantic: "personalized-recommendations", pagination: true },
      hot: { semantic: "hot-list", pagination: false },
    },
    search: "cursor",
    read: true,
    comments: "sample",
  },
  xiaohongshu: {
    browse: {
      recommend: {
        semantic: "personalized-recommendations",
        pagination: "scroll",
      },
    },
    search: "first-page",
    read: true,
    comments: "sample",
  },
  tieba: {
    browse: {
      hot: { semantic: "hot-topics", pagination: false },
      board: { semantic: "forum-posts", pagination: true },
    },
    search: "first-page",
    read: true,
    comments: "page",
  },
  heybox: {
    browse: {
      recommend: {
        semantic: "recommendations-account-dependent",
        pagination: true,
      },
      board: { semantic: "forum-posts", pagination: true },
    },
    search: "scroll",
    read: true,
    comments: "offset",
  },
};
export function browseEntries(platform, reader) {
  const entries = APP_CAPABILITIES[platform]?.browse;
  return platform === "bilibili" && reader?.startsWith("agy-bili")
    ? {
        ...entries,
        ranking: { ...entries.ranking, pagination: true },
        ...biliEntries(reader),
      }
    : entries;
}
export class AppAdapter {
  constructor({ run, lockOptions = {}, plugin = withAgy } = {}) {
    this.plugin = plugin;
    this.run = run || this.child;
    this.lockOptions = lockOptions;
    this.probes = new Map();
  }
  async child(job, signal) {
    return new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [fileURLToPath(new URL("./opencli-runner.mjs", import.meta.url))],
        {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...buildChildEnv("app-reader"), NO_COLOR: "1" },
          signal,
        },
      );
      let output = "",
        bytes = 0;
      const timeout = setTimeout(() => child.kill("SIGTERM"), 60000);
      child.stdout.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > (job.operation === "screenshot" ? 12 : 2) * 1024 * 1024) {
          child.kill();
          reject(Error("APP_OUTPUT_LIMIT"));
        } else output += chunk;
      });
      child.stderr.on("data", () => {});
      child.on("error", () => {
        clearTimeout(timeout);
        reject(Error("APP_BACKEND_FAILED"));
      });
      child.on("close", () => {
        clearTimeout(timeout);
        try {
          const v = JSON.parse(output);
          if (!v.ok) throw Error(v.error);
          resolve(v.result);
        } catch (e) {
          reject(
            Error(
              /^APP_[A-Z_]+$/.test(e.message)
                ? e.message
                : "APP_BACKEND_FAILED",
            ),
          );
        }
      });
      child.stdin.end(JSON.stringify(job));
    });
  }
  async perform(job, { signal } = {}) {
    appInfo(job.platform);
    checkBiliJob(job, job.reader);
    if (
      job.operation === "browse" &&
      !Object.hasOwn(browseEntries(job.platform, job.reader), job.entry)
    )
      throw Error("APP_ENTRY_UNSUPPORTED");
    const agy = usesAgy(job);
    const key = agy ? "agy-bili" : job.platform;
    try {
      const deadline = AbortSignal.timeout(60000);
      const result = agy
        ? await this.plugin(
            (call) => agyRead(job, call),
            signal ? AbortSignal.any([signal, deadline]) : deadline,
          )
        : await withBrowserLock(() => this.run(job, signal), {
            ...this.lockOptions,
            signal,
          });
      this.probes.set(key, {
        at: new Date().toISOString(),
        operation: job.operation,
        status: job.operation === "status" ? result.status || "checked" : "ok",
        ...(job.operation === "status" ? { loggedIn: result.loggedIn } : {}),
      });
      return result;
    } catch (error) {
      const code = /^APP_[A-Z_]+$/.test(error.message)
        ? error.message
        : "APP_BACKEND_FAILED";
      this.probes.set(key, {
        at: new Date().toISOString(),
        operation: job.operation,
        status: code,
      });
      // eslint-disable-next-line preserve-caught-error -- only the sanitized APP_* code may leave; the upstream error text must not.
      throw Error(code);
    }
  }
  capabilities(reader = "opencli") {
    return Object.entries(APP_CAPABILITIES).map(([platform, value]) => ({
      ...appInfo(platform),
      ...value,
      ...(platform === "bilibili" && {
        reader,
        browse: browseEntries(platform, reader),
        ...(reader.startsWith("agy-bili") && {
          videoActions: ["transcript", "danmaku", "peaks", "slides"],
          searchSort: ["relevance", "latest", "views", "danmaku", "favorites"],
          commentSort: ["hot", "latest"],
          accountLists: reader === "agy-bili-account",
        }),
      }),
      lastProbe: this.probes.get(
        platform === "bilibili" && reader.startsWith("agy-bili")
          ? "agy-bili"
          : platform,
      ) || { status: "not-tested" },
      sharedAccountNotice:
        "同一平台账号的推荐可能受两个 AI 的浏览共同影响；本程序按主体隔离记录和意图。",
      videoUnderstanding: false,
      platformWrites: false,
      screenshots: "content-page-viewport",
    }));
  }
}
