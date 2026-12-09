// @ts-check
/**
 * @typedef {{instruction:string, inputs?:string[], previousSummary?:string, session?:string, signal:AbortSignal, reportCheck:(name:string, exitCode:number)=>void}} ProjectWorkOptions
 * @typedef {{workId:string, attempt:number}} Attempt
 * @typedef {{run:(options:ProjectWorkOptions)=>Promise<ReturnType<typeof projectWorkResult>>, interrupt:()=>void|Promise<void>}} NativeSession
 * @typedef {{method:string, params?:any}} NativeNotification
 * @typedef {import("./index.mjs").ProjectWorkIsolation} ProjectWorkIsolation
 * @typedef {import("./index.mjs").ProjectWorkLease} ProjectWorkLease
 */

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
        ? result.summary.trim().slice(0, 300)
        : "";
    if (Array.isArray(result?.artifacts))
      return { summary, artifacts: result.artifacts, session };
    return { summary, text, session };
  }
}

/** @param {Pick<ProjectWorkOptions, "instruction"|"inputs"|"previousSummary">} options */
export function projectWorkPrompt({ instruction, inputs, previousSummary }) {
  return [
    "在当前项目目录完成任务。使用相对路径。只用本地工具与检查。",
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
  // This is only used for an explicit missing-session response before prompt admission.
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
 * @param {ProjectWorkIsolation} isolation
 * @param {import("./session-contract.mjs").BackendConfig} backend
 * @param {import("./session-contract.mjs").BackendAgent} role
 * @param {(lease:ProjectWorkLease)=>NativeSession} createSession
 */
export function nativeProjectWorkRunner(
  isolation,
  backend,
  role,
  createSession,
) {
  const qualification = isolation?.qualify(backend, role);
  if (
    !qualification?.signature ||
    qualification.toolNetwork !== "offline" ||
    qualification.toolFilesystem !== "project" ||
    qualification.termination !== "execution-unit"
  )
    return undefined;
  /** @type {Map<string, Promise<{session:NativeSession, lease:ProjectWorkLease}>>} */
  const active = new Map();
  /** @param {Attempt} attemptIdentity */
  const scope = ({ workId, attempt }) => ({
    backend: backend.type,
    agentId: role.id,
    workId,
    attempt,
    ...(qualification.executionOwner && {
      executionOwner: qualification.executionOwner,
    }),
  });
  return {
    signature: qualification.signature,
    executionOwner: qualification.executionOwner,
    tracksDshLaunch: qualification.tracksDshLaunch,
    /** @param {ProjectWorkOptions & Attempt & {cwd:string, beforeDshLaunch?:()=>void}} options */
    async run(options) {
      const target = scope(options);
      if (active.has(target.workId)) throw Error("PROJECT_WORK_BUSY");
      const opened = Promise.resolve().then(async () => {
        options.signal.throwIfAborted();
        const lease = options.beforeDshLaunch
          ? await isolation.open(
              target,
              options.cwd,
              options.signal,
              options.beforeDshLaunch,
            )
          : await isolation.open(target, options.cwd, options.signal);
        return { session: createSession(lease), lease };
      });
      active.set(target.workId, opened);
      const { session, lease } = await opened;
      options.signal.throwIfAborted();
      const detach = lease.observeChecks?.(options.reportCheck);
      try {
        return await session.run(options);
      } finally {
        detach?.();
      }
    },
    /** @param {Attempt} run @param {AbortSignal} signal */
    async quiesce(run, signal) {
      const target = scope(run);
      const opening = active.get(target.workId);
      // A pending launch can create a writer after an early absence check.
      const opened = await opening?.catch(() => undefined);
      if (signal.aborted) return false;
      if (opened) {
        // The protocol interrupt is advisory. Only the supervisor can prove
        // that the owned execution unit has disappeared, including descendants.
        const interrupt = Promise.resolve()
          .then(() => opened.session.interrupt())
          .catch(() => {});
        await Promise.race([
          interrupt,
          new Promise((resolve) => {
            const timer = setTimeout(resolve, 1500);
            interrupt.then(() => clearTimeout(timer));
          }),
        ]);
      }
      const quiet = await isolation.stopAndVerify(target, signal);
      if (quiet === true) active.delete(target.workId);
      return quiet === true;
    },
  };
}
