import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { ProjectWorkStore } from "../memory/project-work.mjs";
import { hasRecallNotice } from "../memory/recalls.mjs";
import {
  isProjectWork,
  projectWorkBackend,
  PROJECT_WORK_PREFIX,
} from "./functional-agents.mjs";
import { currentHumanRequest } from "./input-progress.mjs";
import { liveInput } from "./live-input.mjs";
import { allowed } from "./policy.mjs";
import { knownErrorCodes } from "./error-codes.mjs";
import { recallBoundary } from "./recall-boundary.mjs";
import { containsCredential } from "./secrets.mjs";

const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fileId = z.string().regex(/^[a-f0-9]{64}$/);
const maxArtifactBytes = 2 * 1024 * 1024;
const maxArtifacts = 5;
export const projectWorkTask = z.strictObject({
  projectId: z.uuid(),
  parentRunId: z.uuid().optional(),
  instruction: z.string().trim().min(1).max(4000),
  inputs: z.array(fileId).max(5).default([]),
  requestId: z.string().min(1).max(200),
});
const workOutput = z.object({
  summary: z.string().trim().optional().catch(undefined),
  artifacts: z.array(z.unknown()).optional().catch(undefined),
  text: z.string().max(8192).optional().catch(undefined),
  session: z.string().min(1).max(400).optional(),
});

function combineSources(...lists) {
  return [
    ...new Map(
      lists.flat().map((source) => [JSON.stringify(source), source]),
    ).values(),
  ];
}

export class ProjectWork {
  constructor(runtime, runnerFor, { timeoutMs = 300000 } = {}) {
    this.runtime = runtime;
    this.store = new ProjectWorkStore(runtime.memory);
    this.runnerFor = runnerFor;
    this.timeoutMs = timeoutMs;
    this.active = new Map();
    this.verifiedOrigins = new WeakSet();
  }

  consoleOrigin(agentId) {
    this.runtime.agent(agentId);
    return this.issue({
      agentId,
      channel: "console",
      conversation: "@project-console",
      requester: "administrator",
    });
  }

  qqOrigin(ctx, sourceEventId) {
    const role = this.runtime.assertActive(ctx);
    const row = currentHumanRequest(this.runtime, ctx, sourceEventId);
    if (
      !row ||
      ctx.conversation !== `private:${row.sender_id}` ||
      !role.ownerIds.includes(row.sender_id)
    )
      throw Error("PROJECT_WORK_DENIED");
    const connection = this.runtime.connection(row.connection_id);
    const payload = JSON.parse(row.payload);
    if (
      String(payload.accountId ?? payload.raw?.self_id) !== connection.accountId
    )
      throw Error("PROJECT_WORK_DENIED");
    return this.issue({
      agentId: role.id,
      channel: "qq",
      conversation: row.conversation,
      requester: row.sender_id,
      sourceEventId: row.id,
      connectionId: row.connection_id,
      accountId: connection.accountId,
    });
  }

  issue(data) {
    const origin = Object.freeze({
      ...data,
      generation: this.runtime.home.generation(data.agentId),
    });
    this.verifiedOrigins.add(origin);
    return origin;
  }

  key(origin) {
    const { sourceEventId: _, ...scope } = origin;
    return hash(scope);
  }

  current(origin) {
    const r = this.runtime;
    try {
      const role = r.agent(origin.agentId);
      if (r.home.generation(role.id) !== origin.generation) return false;
      if (origin.channel === "console")
        return origin.conversation === "@project-console";
      if (
        origin.channel !== "qq" ||
        role.connectionId !== origin.connectionId ||
        r.connection(role.connectionId).accountId !== origin.accountId ||
        origin.conversation !== `private:${origin.requester}` ||
        !role.ownerIds.includes(origin.requester) ||
        !allowed(role, origin.conversation, r.config)
      )
        return false;
      const row = liveInput(
        r,
        role.id,
        origin.conversation,
        origin.sourceEventId,
      );
      if (!row || row.sender_id !== origin.requester) return false;
      const payload = JSON.parse(row.payload);
      return (
        String(payload.accountId ?? payload.raw?.self_id) === origin.accountId
      );
    } catch {
      return false;
    }
  }

  project(origin, projectId) {
    if (!this.verifiedOrigins.has(origin) || !this.current(origin))
      throw Error("PROJECT_WORK_DENIED");
    const project = this.runtime.memory
      .bind(origin.agentId)
      .identity.project(projectId);
    if (!project || project.activity) throw Error("RECORD_NOT_FOUND");
    return project;
  }

  currentRun(run) {
    if (!this.current(run.origin)) return false;
    const project = this.runtime.memory
      .bind(run.agentId)
      .identity.project(run.projectId);
    return project?.work?.enabled === true && !project.activity;
  }

  canExecute(origin) {
    const r = this.runtime;
    const role = r.agent(origin.agentId);
    if (
      r.closed ||
      r.updateMaintenance ||
      r.maintenance.active ||
      r.config.mode !== "live" ||
      r.config.globalPaused ||
      role.paused ||
      r.reconfiguringAgents.has(role.id)
    )
      return false;
    return (
      origin.channel === "console" || r.writable(role, origin.conversation)
    );
  }

  backend(agentId) {
    const role = this.runtime.agent(agentId);
    const config = projectWorkBackend(role, this.runtime.config);
    const runner = config && this.runnerFor?.(config, role);
    return runner && { runner, signature: hash([config, runner.signature]) };
  }

  view(origin, projectId) {
    const project = this.project(origin, projectId);
    const latest = this.store.latest(
      origin.agentId,
      projectId,
      this.key(origin),
    );
    return {
      enabled: project.work?.enabled === true,
      revision: project.revision,
      supported: !!this.backend(origin.agentId),
      latest: latest ? this.result(latest) : null,
    };
  }

  setEnabled(origin, projectId, enabled, expectedRevision) {
    if (origin.channel !== "console" || typeof enabled !== "boolean")
      throw Error("PROJECT_WORK_DENIED");
    const project = this.project(origin, projectId);
    const result = this.runtime.memory
      .bind(origin.agentId)
      .identity.saveProject(
        {
          id: project.id,
          work: { enabled },
          expectedRevision,
          homeSnapshotProvenance: project.homeSnapshotProvenance,
        },
        { now: this.runtime.now() },
      );
    if (!enabled) {
      for (const { run, controller } of this.active.values())
        if (run.agentId === origin.agentId && run.projectId === projectId)
          controller.abort();
    }
    return { enabled, revision: result.revision };
  }

  result(run) {
    const {
      workId,
      projectId,
      state,
      createdAt,
      finishedAt,
      resetSession,
      checks,
      changes,
      artifactFailures,
    } = run;
    const readable =
      this.currentRun(run) && this.sourcesCurrent(run.origin, run.readSet);
    return {
      workId,
      projectId,
      state,
      createdAt,
      finishedAt,
      summary: readable ? run.summary : undefined,
      artifacts: readable
        ? (run.artifacts ?? []).filter(({ fileId }) => {
            try {
              const file = this.runtime.files.metadata(run.agentId, fileId);
              return recallBoundary(this.runtime, run.origin).allowed(file);
            } catch {
              return false;
            }
          })
        : [],
      ...(readable && { resetSession, checks, changes, artifactFailures }),
      deliveryState: run.deliveryState,
      canStop: this.active.has(workId),
    };
  }

  sourcesCurrent(origin, sources = []) {
    const db = this.runtime.memory.db;
    return sources.every((source) => {
      if (
        source.conversation &&
        source.conversation !== origin.conversation &&
        !isProjectWork(source.conversation)
      )
        return false;
      for (const id of [
        source.eventId,
        source.sourceEventId,
        source.recordId,
      ].filter(Boolean)) {
        const row = db
          .prepare("SELECT * FROM events WHERE agent_id=? AND id=?")
          .get(origin.agentId, id);
        if (
          !row ||
          row.status === "recalled" ||
          row.conversation !== origin.conversation ||
          (row.kind === "message.received" && hasRecallNotice(db, row))
        )
          return false;
      }
      return true;
    });
  }

  fileAllowed(ctx, meta) {
    const relations = this.store.deliveries(ctx.agentId, meta.fileId);
    if (!relations.length)
      return !(meta.sources ?? []).some(({ kind }) => kind === "project-work");
    return relations.some((relation) => {
      const run = this.store.get(ctx.agentId, relation.runId);
      return (
        run &&
        run.origin.conversation === ctx.conversation &&
        this.currentRun(run) &&
        this.sourcesCurrent(run.origin, relation.sources)
      );
    });
  }

  submit(origin, input) {
    const task = projectWorkTask.parse(input);
    const project = this.project(origin, task.projectId);
    const r = this.runtime;
    if (!project.work?.enabled || project.status !== "active")
      throw Error("PROJECT_WORK_DISABLED");
    if (!this.canExecute(origin)) throw Error("PAUSED");
    if (
      origin.channel === "qq" &&
      !liveInput(
        r,
        origin.agentId,
        origin.conversation,
        origin.sourceEventId,
      )?.body.includes(task.instruction)
    )
      throw Error("PROJECT_WORK_DENIED");
    if (containsCredential(task.instruction))
      throw Error("SENSITIVE_OUTPUT_BLOCKED");
    const originKey = this.key(origin);
    const previous =
      task.parentRunId && this.store.get(origin.agentId, task.parentRunId);
    if (
      task.parentRunId &&
      (!previous ||
        previous.originKey !== originKey ||
        previous.projectId !== project.id ||
        !this.currentRun(previous))
    )
      throw Error("PROJECT_WORK_DENIED");
    const latest = this.store.latest(origin.agentId, project.id, originKey);
    if (
      previous &&
      latest?.workId !== previous.workId &&
      latest?.requestId !== task.requestId
    )
      throw Error("PROJECT_WORK_DENIED");
    const backend = this.backend(origin.agentId);
    if (!backend) throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
    if (!r.files || !r.agent(origin.agentId).files.enabled)
      throw Error("FILE_PERMISSION_DISABLED");
    const inputs = [...new Set(task.inputs)].map((id) =>
      r.files.metadata(origin.agentId, id),
    );
    const boundary = recallBoundary(r, origin, { publicOnly: true });
    for (const meta of inputs) {
      boundary.assert(meta);
      if (
        meta.protectionUnknown ||
        meta.protectedPeerQzoneTargets?.length ||
        meta.bytes > maxArtifactBytes
      )
        throw Error("RECALL_SOURCE_NOT_ALLOWED");
    }
    const readSet = combineSources(
      previous?.readSet ?? [],
      ...inputs.map((meta) => meta.sources),
      origin.sourceEventId
        ? [{ conversation: origin.conversation, eventId: origin.sourceEventId }]
        : [],
    );
    if (readSet.length > 90 || !this.sourcesCurrent(origin, readSet))
      throw Error("RECALL_SOURCE_NOT_ALLOWED");
    const workId = randomUUID();
    const { run, repeat } = this.store.admit({
      workId,
      agentId: origin.agentId,
      projectId: project.id,
      origin,
      originKey,
      parentRunId: previous?.workId,
      workspaceId: previous?.workspaceId ?? workId,
      requestId: task.requestId,
      requestHash: hash(task),
      instruction: task.instruction,
      inputs: task.inputs,
      readSet,
      configSignature: backend.signature,
      state: "queued",
      attempt: 1,
      createdAt: r.now(),
      deliveryState: "none",
    });
    if (!repeat) {
      const controller = new AbortController();
      this.active.set(run.workId, { run, controller });
      r.trackWork(
        Promise.resolve()
          .then(() => this.execute(run, backend, previous, controller))
          .finally(() => this.active.delete(run.workId)),
      );
    }
    return { workId: run.workId, state: run.state, repeat };
  }

  stop(origin, projectId, workId) {
    this.project(origin, projectId);
    const run = this.store.get(origin.agentId, workId);
    if (
      !run ||
      run.projectId !== projectId ||
      run.originKey !== this.key(origin)
    )
      throw Error("PROJECT_WORK_DENIED");
    this.active.get(workId)?.controller.abort();
    return { state: run.state, stopping: this.active.has(workId) };
  }

  close() {
    for (const { controller } of this.active.values()) controller.abort();
  }

  async recover() {
    for (const run of this.store.pending()) {
      if (run.state === "queued") {
        this.finish(run, "stopped", false);
      } else if (run.occupied) {
        const previousState = run.state;
        let backend;
        try {
          backend = this.backend(run.agentId);
        } catch {
          /* A removed role has no runner. */
        }
        const quiet =
          backend?.signature === run.configSignature &&
          (await quietRunner(backend.runner, run));
        this.finish(
          { ...run, state: previousState },
          previousState === "stopped" ? "stopped" : "interrupted",
          !quiet,
        );
      } else if (run.deliveryState === "pending") {
        this.registerResult(run);
      }
    }
    const inboxes = this.runtime.memory.db
      .prepare(
        `SELECT agent_id,conversation FROM runtime WHERE conversation LIKE 'private:%'
      AND json_array_length(value,'$.projectWorkInbox') > 0`,
      )
      .all();
    for (const { agent_id: agentId, conversation } of inboxes)
      if (this.inbox({ agentId, conversation }).length)
        this.wakeInbox(agentId, conversation);
  }

  cwd(run) {
    return path.join(
      this.runtime.installationRoot,
      "project-work",
      run.agentId,
      run.workspaceId,
    );
  }

  materialize(run, cwd) {
    const r = this.runtime;
    const boundary = recallBoundary(r, run.origin, { publicOnly: true });
    if (!this.currentRun(run) || !this.sourcesCurrent(run.origin, run.readSet))
      throw Error("PROJECT_WORK_DENIED");
    const inputs = [];
    if (run.inputs.length) {
      const admittedSources = new Set(
        run.readSet.map((source) => JSON.stringify(source)),
      );
      const dir = path.join(cwd, `inputs-${run.workId}`);
      fs.mkdirSync(dir, { mode: 0o700 });
      for (const id of [...new Set(run.inputs)]) {
        const { meta, buffer } = r.files.read(
          run.agentId,
          id,
          maxArtifactBytes,
        );
        boundary.assert(meta);
        if (
          meta.protectionUnknown ||
          meta.protectedPeerQzoneTargets?.length ||
          meta.sources.some(
            (source) => !admittedSources.has(JSON.stringify(source)),
          )
        )
          throw Error("RECALL_SOURCE_NOT_ALLOWED");
        const filename = `${inputs.length + 1}-${meta.name}`;
        fs.writeFileSync(path.join(dir, filename), buffer, {
          flag: "wx",
          mode: 0o600,
        });
        inputs.push(`inputs-${run.workId}/${filename}`);
      }
    }
    return inputs;
  }

  async execute(run, { runner, signature }, previous, controller) {
    const signal = controller.signal;
    if (signal.aborted || !this.currentRun(run) || !this.canExecute(run.origin))
      return this.finish(run, "stopped", false);
    const cwd = this.cwd(run);
    const running = { ...run, state: "running" };
    if (!this.store.update(running, { from: run.state, occupied: true }))
      return;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    timeout.unref();
    let started = false;
    let result;
    let before;
    let resetSession = false;
    const checks = [];
    try {
      fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
      const inputs = this.materialize(run, cwd);
      before = observeWorkspace(cwd);
      const options = {
        workId: run.workId,
        agentId: run.agentId,
        attempt: run.attempt,
        conversation: `${PROJECT_WORK_PREFIX}${run.workId}`,
        cwd,
        inputs,
        instruction: run.instruction,
        signal,
        previousSummary: previous?.summary,
        reportCheck: (name, exitCode) => {
          if (
            !signal.aborted &&
            checks.length < 10 &&
            /^[a-z][a-z0-9_-]{0,39}$/.test(name) &&
            Number.isInteger(exitCode)
          )
            checks.push({ name, exitCode });
        },
      };
      let session =
        previous?.configSignature === signature ? previous.session : undefined;
      resetSession = !!previous?.session && !session;
      started = true;
      try {
        result = await withAbort(
          () => runner.run({ ...options, session }),
          signal,
        );
      } catch (error) {
        if (
          !session ||
          error?.code !== "PROJECT_WORK_RESUME_REJECTED" ||
          error.inputSubmitted !== false ||
          signal.aborted ||
          !(await quietRunner(runner, running))
        )
          throw error;
        resetSession = true;
        session = undefined;
        checks.length = 0;
        result = await withAbort(
          () => runner.run({ ...options, session }),
          signal,
        );
      }
      result = workOutput.parse(result);
    } catch {
      result = undefined;
    } finally {
      clearTimeout(timeout);
    }
    const quiet = !started || (await quietRunner(runner, running));
    const stopResult = timedOut ? { summary: "工作超时，已请求停止。" } : {};
    if (!quiet)
      return this.finish(
        running,
        signal.aborted ? "stopped" : "interrupted",
        true,
        stopResult,
      );
    if (signal.aborted || !this.currentRun(run) || !this.canExecute(run.origin))
      return this.finish(running, "stopped", false, stopResult);
    if (!result) return this.finish(running, "failed", false);
    try {
      await this.runtime.files.acquire(run.agentId, () => {
        if (
          signal.aborted ||
          !this.currentRun(run) ||
          !this.canExecute(run.origin)
        )
          return this.finish(running, "stopped", false);
        if (!this.sourcesCurrent(run.origin, run.readSet))
          return this.finish(running, "failed", false);
        const after = observeWorkspace(cwd);
        const changes = workspaceChanges(before, after);
        const candidates =
          result.artifacts ??
          [...after.keys()].filter(
            (name) =>
              after.get(name) !== before.get(name) &&
              mentioned(result.text, name),
          );
        const summary =
          result.summary &&
          !/[\\/]|[\r\n]/.test(result.summary) &&
          !containsCredential(result.summary)
            ? result.summary.slice(0, 300)
            : "工作完成。";
        this.finish(running, "done", false, {
          candidates,
          changes,
          checks,
          summary,
          resetSession,
          session: result.session,
        });
      });
    } catch {
      this.finish(running, "failed", false);
    }
  }

  finish(run, state, occupied, result = {}) {
    const r = this.runtime;
    const summaries = {
      done: "工作完成。",
      stopped: "工作已停止。",
      failed: "工作未能完成。",
      interrupted: "工作已中断，等待确认执行是否退出。",
    };
    const { candidates = [], ...details } = result;
    const finished = {
      ...run,
      ...details,
      state,
      finishedAt: r.now(),
      summary: details.summary ?? summaries[state],
      deliveryState:
        run.deliveryState === "none" ? "pending" : run.deliveryState,
      artifacts: [],
    };
    const updated = r.memory.transaction(() => {
      // Reserve the terminal transition before writing any artifact. Orphan
      // content after a failed transaction has a marker but no delivery grant.
      if (!this.store.update(finished, { from: run.state, occupied }))
        return false;
      const seen = new Set();
      const artifactFailures = [];
      for (const [index, relativePath] of candidates.entries()) {
        if (seen.has(relativePath)) continue;
        seen.add(relativePath);
        let meta;
        try {
          if (
            typeof relativePath !== "string" ||
            !relativePath ||
            relativePath.length > 240
          )
            throw Error("INVALID_FILE_NAME");
          if (relativePath.startsWith("inputs-") && relativePath.includes("/"))
            throw Error("FILE_PATH_DENIED");
          if (finished.artifacts.length >= maxArtifacts)
            throw Error("PROJECT_WORK_ARTIFACT_LIMIT");
          const policy = r.agent(run.agentId).files;
          const { name, buffer } = r.files.snapshot(
            this.cwd(run),
            relativePath,
            Math.min(maxArtifactBytes, policy.maxBytes),
          );
          meta = r.files.put(
            run.agentId,
            buffer,
            name,
            policy,
            { kind: "project-work", runId: run.workId },
            false,
            [],
            [],
            { inheritedSources: run.readSet },
          );
        } catch (error) {
          if (artifactFailures.length < 40) {
            const code =
              error?.code === "ENOENT" ? "FILE_NOT_FOUND" : error?.message;
            artifactFailures.push({
              item: index + 1,
              code: knownErrorCodes.has(code) ? code : "FILE_IO_ERROR",
            });
          }
          continue;
        }
        if (finished.artifacts.some((entry) => entry.fileId === meta.fileId))
          continue;
        const prior =
          run.parentRunId && this.store.get(run.agentId, run.parentRunId);
        const priorVersion =
          prior?.artifacts?.find((artifact) => artifact.name === meta.name)
            ?.version ?? 0;
        const delivery = {
          fileId: meta.fileId,
          name: meta.name,
          version: priorVersion + 1,
        };
        this.store.addDelivery({
          ...delivery,
          agentId: run.agentId,
          runId: run.workId,
          origin: run.origin,
          sources: run.readSet,
        });
        finished.artifacts.push(delivery);
      }
      if (artifactFailures.length) finished.artifactFailures = artifactFailures;
      if (candidates.length && !finished.artifacts.length) {
        finished.state = "failed";
        finished.summary = "工作完成，但附件未能登记。";
      }
      this.store.update(finished, { from: state, occupied });
      if (finished.state === "done") {
        const identity = r.memory.bind(run.agentId).identity;
        const project = identity.project(run.projectId);
        if (project?.status === "active")
          identity.saveProject(
            {
              id: project.id,
              expectedRevision: project.revision,
              homeSnapshotProvenance: project.homeSnapshotProvenance,
              progress: "已完成一轮项目工作。",
              workRunId: run.workId,
            },
            { now: r.now() },
          );
      }
      return true;
    });
    if (updated) this.registerResult(finished, occupied);
  }

  registerResult(run, occupied = false) {
    if (run.deliveryState !== "pending") return;
    const r = this.runtime;
    const authorised =
      this.currentRun(run) && this.sourcesCurrent(run.origin, run.readSet);
    const registered = r.memory.transaction(() => {
      const latest = this.store.get(run.agentId, run.workId);
      if (latest?.deliveryState !== "pending") return false;
      if (authorised && run.origin.channel === "qq") {
        const memory = r.memory.bind(run.agentId);
        const state = memory.state(run.origin.conversation);
        state.projectWorkInbox = [
          ...new Set([...(state.projectWorkInbox ?? []), run.workId]),
        ];
        memory.setState(run.origin.conversation, state);
      }
      return this.store.update(
        { ...latest, deliveryState: authorised ? "registered" : "withheld" },
        { from: latest.state, occupied },
      );
    });
    if (registered && authorised && run.origin.channel === "qq")
      this.wakeInbox(run.agentId, run.origin.conversation);
  }

  wakeInbox(agentId, conversation) {
    const r = this.runtime;
    r.trackWork(
      Promise.resolve()
        .then(() =>
          r.conversations.request(agentId, conversation, "project-work", {
            immediate: true,
          }),
        )
        .catch(() => {}),
    );
  }

  inbox(ctx) {
    const state = this.runtime.memory.bind(ctx.agentId).state(ctx.conversation);
    return (state.projectWorkInbox ?? []).flatMap((id) => {
      const run = this.store.get(ctx.agentId, id);
      if (
        !run ||
        run.origin.channel !== "qq" ||
        run.origin.conversation !== ctx.conversation ||
        !this.currentRun(run) ||
        !this.sourcesCurrent(run.origin, run.readSet)
      )
        return [];
      const { summary, artifacts, artifactFailures, resetSession } =
        this.result(run);
      return [{ id, summary, artifacts, artifactFailures, resetSession }];
    });
  }

  acknowledge(ctx, ids) {
    if (!ids?.length) return;
    const memory = this.runtime.memory.bind(ctx.agentId);
    const state = memory.state(ctx.conversation);
    state.projectWorkInbox = (state.projectWorkInbox ?? []).filter(
      (id) => !ids.includes(id),
    );
    memory.setState(ctx.conversation, state);
  }
}

async function withAbort(operation, signal) {
  signal.throwIfAborted();
  let abort;
  const stopped = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return operation();
      }),
      stopped,
    ]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function quietRunner(runner, run) {
  const signal = AbortSignal.timeout(10000);
  return withAbort(() => runner.quiesce(run, signal), signal).then(
    (quiet) => quiet === true,
    () => false,
  );
}

function observeWorkspace(cwd) {
  const result = new Map();
  const directories = [""];
  while (directories.length) {
    const dir = directories.pop();
    for (const entry of fs.readdirSync(path.join(cwd, dir), {
      withFileTypes: true,
    })) {
      if (
        entry.name.startsWith(".") ||
        entry.name.startsWith("inputs-") ||
        entry.name.includes("\\") ||
        Array.from(entry.name).some((part) => part.charCodeAt(0) < 32)
      )
        continue;
      const name = dir ? `${dir}/${entry.name}` : entry.name;
      if (name.length > 240) continue;
      if (result.size + directories.length >= 200) return result;
      if (entry.isDirectory()) directories.push(name);
      else if (entry.isFile()) {
        const { size, mtimeMs, ino } = fs.lstatSync(path.join(cwd, name));
        result.set(name, `${size}:${mtimeMs}:${ino}`);
      }
    }
  }
  return result;
}

function workspaceChanges(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((name) => before.get(name) !== after.get(name))
    .sort()
    .slice(0, 40);
}

function mentioned(text, name) {
  if (!text?.includes(name)) return false;
  // Match whole relative paths, not a basename inside another path or a URL.
  const pathChar = String.raw`[\p{L}\p{N}._:/\\%~-]`;
  return new RegExp(
    `(?<!${pathChar})${RegExp.escape(name)}(?:(?!${pathChar})|(?=\\.(?:\\s|$)))`,
    "u",
  ).test(text);
}
