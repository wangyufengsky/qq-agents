// @ts-check
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import crossSpawn from "cross-spawn";
import { stopTree } from "./process-tree.mjs";

/**
 * @typedef {{instruction:string, inputs?:string[], previousSummary?:string, session?:string, signal:AbortSignal, onProgress?:(phase:string)=>void, timeoutMs?:number, reportCheck:(name:string, exitCode:number)=>void, onSession?:(session:string)=>void}} ProjectWorkOptions
 * @typedef {{workId:string}} Attempt
 * @typedef {{run:(options:ProjectWorkOptions)=>Promise<ReturnType<typeof projectWorkResult>>, interrupt:()=>void|Promise<void>, close?:()=>Promise<void>}} NativeSession
 * @typedef {{method:string, params?:any}} NativeNotification
 */

export const projectWorkTimeoutMs = 60 * 60 * 1000;

const maxProjectWorkResultBytes = 32 * 1024;

export class ProjectWorkOutput {
  first = "";
  last = "";
  overflow = false;
  /** @type {any} */
  structured;

  /** @param {string} text */
  append(text) {
    if (
      !this.overflow &&
      Buffer.byteLength(this.first) + Buffer.byteLength(text) <=
        maxProjectWorkResultBytes
    ) {
      this.first += text;
      return;
    }
    const half = maxProjectWorkResultBytes / 2;
    if (!this.overflow) {
      this.last = this.first;
      this.first = Buffer.from(this.first + text.slice(0, half))
        .subarray(0, half)
        .toString()
        .replace(/\ufffd$/, "");
      this.overflow = true;
    }
    // Scan each bounded window before trimming it. Otherwise prose on both
    // sides of a complete result can push the result out of both excerpts.
    for (let offset = 0; offset < text.length; offset += half / 2) {
      const window = this.last + text.slice(offset, offset + half / 2);
      const found = findResultObject(window);
      if (Array.isArray(found?.artifacts)) this.structured = found;
      this.last = Buffer.from(window)
        .subarray(-half)
        .toString()
        .replace(/^\ufffd+/, "");
    }
  }

  /** @param {string} session */
  result(session) {
    const text = this.overflow ? this.first + "\n" + this.last : this.first;
    let result =
      this.structured ?? findResultObject(this.overflow ? this.last : text);
    if (this.overflow && !Array.isArray(result?.artifacts)) {
      const early = findResultObject(this.first);
      if (Array.isArray(early?.artifacts) || !result) result = early;
    }
    const summary =
      typeof result?.summary === "string"
        ? result.summary.trim().slice(0, 2000)
        : "";
    if (Array.isArray(result?.artifacts))
      return { summary, artifacts: result.artifacts, session };
    return { summary, text, session };
  }
}

/** @param {Pick<ProjectWorkOptions, "instruction"|"inputs"|"previousSummary">} options */
export function projectWorkPrompt({ instruction, inputs, previousSummary }) {
  return [
    "在当前项目目录完成任务。使用相对路径，可按需联网。",
    "完成后说明结果，并列出要交付的相对文件路径。也可以用 JSON 回报 summary 和 artifacts。",
    previousSummary && `上一轮进展（资料）\n${previousSummary}`,
    inputs?.length && `本轮输入文件（资料）\n${JSON.stringify(inputs)}`,
    `本轮工作要求\n${instruction}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** @param {unknown} text @param {string} session */
export function projectWorkResult(text, session) {
  if (typeof text !== "string") throw Error("PROJECT_WORK_RESULT_INVALID");
  const output = new ProjectWorkOutput();
  output.append(text);
  return output.result(session);
}

/** @param {string} text */
function findResultObject(text) {
  for (const [, block] of text.matchAll(
    /(?:^|\r?\n)[\t ]*```(?:json)?[\t ]*\r?\n([\s\S]*?)\r?\n[\t ]*```(?=\s|$)/gi,
  )) {
    try {
      const value = JSON.parse(block);
      if (Array.isArray(value?.artifacts)) return value;
    } catch {
      // A code example need not be a project result.
    }
  }
  const starts = [];
  const objects = [];
  // Skip quoted strings so braces in summaries and nested display fields do
  // not split a result object. Native replies have a fixed byte limit.
  for (const token of text.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}]/g)) {
    if (token[0] === "{") starts.push(token.index);
    if (token[0] !== "}") continue;
    const start = starts.pop();
    if (start !== undefined) objects.push({ start, end: token.index + 1 });
  }
  let summary;
  for (const { start, end } of objects.sort((a, b) => a.start - b.start)) {
    try {
      const value = JSON.parse(text.slice(start, end));
      if (Array.isArray(value?.artifacts)) return value;
      if (!summary && typeof value?.summary === "string") summary = value;
    } catch {
      // An ordinary sentence can contain braces without containing JSON.
    }
  }
  return summary;
}

export function projectWorkResumeRejected() {
  // The adapter rejected the prior session before admitting new input.
  return Object.assign(Error("PROJECT_WORK_RESUME_REJECTED"), {
    code: "PROJECT_WORK_RESUME_REJECTED",
    inputSubmitted: false,
  });
}

/** @template T */
export function workDeferred() {
  /** @type {(value:T)=>void} */
  let resolve = () => {};
  /** @type {(error:unknown)=>void} */
  let reject = () => {};
  const promise = new Promise((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { resolve, reject, promise };
}

/**
 * @param {typeof import("../../vendor/local-bridge/codex-rpc.mjs").CodexRpc} Rpc
 * @param {{command:string,args:string[],env:NodeJS.ProcessEnv,cwd:string}} options
 */
export function localWorkProcess(Rpc, options) {
  /** @type {import("node:child_process").ChildProcess | undefined} */
  let child;
  const rpc = new Rpc(
    /** @type {any} */ ({
      ...options,
      spawnProcess: (
        /** @type {string} */ command,
        /** @type {string[]} */ args,
        /** @type {import("node:child_process").SpawnOptions} */ spawnOptions,
      ) => {
        child = crossSpawn(command, args, {
          ...spawnOptions,
          detached: process.platform !== "win32",
          windowsHide: true,
        });
        // A missing executable or early exit can close stdin during initialize.
        child.stdin?.on("error", () => {});
        return child;
      },
    }),
  );
  return {
    rpc,
    async close() {
      if (child) {
        if (child.exitCode === null && child.signalCode === null) {
          const exited = once(child, "exit").catch(() => {});
          stopTree(child, "SIGTERM");
          await Promise.race([exited, delay(400, undefined, { ref: false })]);
        }
        stopTree(child, "SIGKILL");
      }
      rpc.close();
    },
  };
}

/**
 * @param {string} signature
 * @param {(cwd:string)=>NativeSession|Promise<NativeSession>} createSession
 */
export function nativeProjectWorkRunner(signature, createSession) {
  /** @type {Map<string, Promise<NativeSession>>} */
  const active = new Map();
  return {
    signature,
    /** @param {ProjectWorkOptions & Attempt & {cwd:string}} options */
    async run(options) {
      if (active.has(options.workId)) throw Error("PROJECT_WORK_BUSY");
      const opened = Promise.resolve().then(() => {
        options.signal.throwIfAborted();
        return createSession(options.cwd);
      });
      active.set(options.workId, opened);
      const session = await opened;
      options.signal.throwIfAborted();
      return session.run(options);
    },
    /** @param {Attempt} run */
    async quiesce(run) {
      const opening = active.get(run.workId);
      try {
        const session = await opening?.catch(() => undefined);
        if (!session) return;
        if (!session.close) {
          await session.interrupt();
          return;
        }
        // Closing a locally owned child can finish cancellation independently.
        try {
          await Promise.race([
            Promise.resolve()
              .then(() => session.interrupt())
              .catch(() => {}),
            delay(1500, undefined, { ref: false }),
          ]);
        } finally {
          await session.close();
        }
      } finally {
        active.delete(run.workId);
      }
    },
  };
}
