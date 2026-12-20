import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { projectWorkTimeoutMs } from "../backends/project-work-native.mjs";
import { canActInWorld } from "../gaia/society-role.mjs";
import { remixInput, webSelection } from "./project-work-preview.mjs";
import { ProjectWorkStore } from "../memory/project-work.mjs";
import {
  projectWorkBackend,
  PROJECT_WORK_PREFIX,
} from "./functional-agents.mjs";
import { currentHumanRequest } from "./input-progress.mjs";
import { allowed } from "./policy.mjs";
import { knownErrorCodes } from "./error-codes.mjs";
import { recallBoundary } from "./recall-boundary.mjs";
import { restrictedSources } from "./protected-mind.mjs";
import { containsCredential } from "./secrets.mjs";
import { visitSpeechId, WORLD } from "./world-scope.mjs";
import { snapshotRoot } from "../tools/files.mjs";

const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fileId = z.string().regex(/^[a-f0-9]{64}$/);
const maxArtifacts = 30;
const subjectConversation = "@subject";

function workDayFormatter(role) {
  const timeZone =
    role.behavior.rhythm.timezone ||
    role.behavior.proactive.timezone ||
    "Asia/Shanghai";
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
}

function inboxConversation(origin) {
  if (origin.channel === "qq") return origin.conversation;
  if (origin.channel === "subject" || origin.channel === "world")
    return subjectConversation;
}

export const projectWorkTask = z.strictObject({
  projectId: z.uuid(),
  parentRunId: z.uuid().optional(),
  instruction: z.string().trim().min(1).max(4000),
  inputs: z.array(fileId).max(5).default([]),
  remix: z
    .strictObject({
      id: z.string().min(1).max(128),
      version: z.number().int().positive(),
    })
    .optional(),
  requestId: z.string().min(1).max(200),
});
const workOutput = z.object({
  summary: z.string().trim().optional().catch(undefined),
  artifacts: z.array(z.unknown()).optional().catch(undefined),
  text: z.string().optional().catch(undefined),
  presentedPaths: z.array(z.string()).optional(),
  session: z.string().min(1).max(400).optional(),
});

export class ProjectWork {
  constructor(runtime, runnerFor, { timeoutMs = projectWorkTimeoutMs } = {}) {
    this.runtime = runtime;
    this.store = new ProjectWorkStore(runtime.memory);
    this.runnerFor = runnerFor;
    this.timeoutMs = timeoutMs;
    this.active = new Map();
    this.pendingStops = new Map();
    const { file } = runtime.memory;
    this.root = path.join(
      file === ":memory:" ? runtime.installationRoot : path.dirname(file),
      "project-work",
    );
    this.verifiedOrigins = new WeakMap();
  }

  consoleOrigin(agentId) {
    this.runtime.agent(agentId);
    return this.issue(
      {
        agentId,
        channel: "console",
        conversation: "@project-console",
        requester: "administrator",
      },
      undefined,
      { quotaExempt: true },
    );
  }

  qqOrigin(ctx, { submit = false, sourceEventId } = {}) {
    const r = this.runtime;
    const role = r.assertActive(ctx);
    const conversation = ctx.conversation;
    const group = conversation.startsWith("group:");
    if (!allowed(role, conversation, r.config))
      throw Error("PROJECT_WORK_DENIED");
    const requests = [];
    if (submit)
      for (const id of sourceEventId === undefined
        ? (ctx.requestEvents ?? [])
        : [sourceEventId]) {
        const row = currentHumanRequest(r, ctx, id);
        if (row && (group || conversation === `private:${row.sender_id}`))
          requests.push({
            requester: row.sender_id,
            administrator: role.ownerIds.includes(row.sender_id),
          });
      }
    return this.conversationOrigin(ctx, role, "qq", requests, sourceEventId);
  }

  subjectOrigin(ctx) {
    const r = this.runtime;
    const role = r.assertActive(ctx);
    if (
      ctx.conversation !== subjectConversation ||
      ctx.functionalAgent?.kind !== "subject" ||
      r.running.get(`${role.id}|${subjectConversation}`) !== ctx
    )
      throw Error("PROJECT_WORK_DENIED");
    return this.issue(
      {
        agentId: role.id,
        channel: "subject",
        conversation: subjectConversation,
        requester: role.id,
      },
      ctx,
    );
  }

  worldOrigin(ctx, { submit = false, sourceEventId } = {}) {
    const r = this.runtime;
    const role = r.assertActive(ctx);
    const turn = ctx.worldTurn;
    if (ctx.conversation !== WORLD || !turn?.presented)
      throw Error("PROJECT_WORK_DENIED");
    r.worldResidents.assertVisit(ctx);
    const requests = [];
    if (submit)
      for (const item of turn.heard) {
        const id = visitSpeechId(item, turn.presence);
        if (!id || (sourceEventId !== undefined && id !== sourceEventId))
          continue;
        const administrator = item.speaker?.administrator === true;
        requests.push({
          requester: administrator ? "administrator" : item.speaker?.agentId,
          administrator,
        });
      }
    return this.conversationOrigin(ctx, role, "world", requests, sourceEventId);
  }

  conversationOrigin(ctx, role, channel, requests, sourceEventId) {
    if (sourceEventId !== undefined && !requests.length)
      throw Error("PROJECT_WORK_DENIED");
    const requesters = new Set(requests.map(({ requester }) => requester));
    const quotaExempt =
      requests.length > 0 &&
      requests.every(({ administrator }) => administrator);
    return this.issue(
      {
        agentId: role.id,
        channel,
        conversation: ctx.conversation,
        requester: (requesters.size === 1 && requests[0].requester) || role.id,
        ...(sourceEventId !== undefined && { sourceEventId }),
      },
      ctx,
      {
        quotaExempt,
        administratorSourceAvailable:
          sourceEventId === undefined &&
          (channel === "world" || ctx.conversation.startsWith("group:")) &&
          !quotaExempt &&
          requests.some(({ administrator }) => administrator),
      },
    );
  }

  issue(
    data,
    ctx,
    { quotaExempt = false, administratorSourceAvailable = false } = {},
  ) {
    const origin = Object.freeze(data);
    this.verifiedOrigins.set(origin, {
      ctx,
      quotaExempt,
      administratorSourceAvailable,
    });
    return origin;
  }

  project(origin, projectId) {
    if (!this.verifiedOrigins.has(origin)) throw Error("PROJECT_WORK_DENIED");
    const project = this.runtime.memory
      .bind(origin.agentId)
      .identity.project(projectId);
    if (!project || project.activity) throw Error("RECORD_NOT_FOUND");
    return project;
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
      r.reconfiguringAgents.has(role.id) ||
      (origin.channel === "subject" &&
        r.memory.bind(role.id).state(subjectConversation).paused)
    )
      return false;
    return (
      origin.channel === "console" ||
      origin.channel === "world" ||
      r.writable(role, origin.conversation)
    );
  }

  backend(agentId) {
    const role = this.runtime.agent(agentId);
    const config = projectWorkBackend(role, this.runtime.config);
    const runner = config && this.runnerFor?.(config, role);
    return (
      runner && {
        runner,
        type: config.type,
        signature: hash([config, runner.signature]),
        // Native cancellation depends on the host, independently of the model.
        ...(config.type === "dsh" &&
          config.dshMode !== "cli" && {
            dshHost: hash(
              config.recovery?.dshInstance ??
                config.baseUrl?.replace(/\/$/, "") ??
                `auto:${config.id}`,
            ),
          }),
      }
    );
  }

  webPreview(ctx, projectId) {
    if (!ctx || !["@world", "@subject"].includes(ctx.conversation)) return;
    const r = this.runtime,
      role = r.agent(ctx.agentId);
    if (
      !role.files.enabled ||
      !ctx.allowedTools?.includes("project_work") ||
      !r.toolsForContext(role, ctx).includes("project_work") ||
      !canActInWorld(r, ctx)
    )
      return;
    // The most recent order can be a note or a failed edit. Look only at
    // this resident's registered, still readable project deliveries.
    for (const run of this.store.artifactRuns(role.id, projectId)) {
      const selection = webSelection(this, run);
      if (!selection) continue;
      const { entry, paths } = selection;
      return {
        draft: {
          action: "web.preview",
          projectId,
          workId: run.workId,
          entry,
          files: [],
        },
        needs: ["name", "description", "placeId"],
        hint: "入口 entry 单列，也能换成同单其他 HTML。files 只选愿意向访客公开的其他文件。预览后再决定是否发布。",
        paths,
      };
    }
  }

  view(origin, projectId) {
    const project = this.project(origin, projectId);
    const { agentId } = origin;
    const latest = this.store.latest(agentId, projectId);
    const role = this.runtime.agent(agentId);
    const supported = !!this.backend(agentId) && role.files.enabled;
    const view = {
      supported,
      canSubmit: supported && project.status === "active",
      dailyQuota: this.store.dailyQuota(
        agentId,
        workDayFormatter(role).format(this.runtime.now()),
        role.workDailyLimit,
      ),
      latest: latest ? this.result(latest) : null,
    };
    if (origin.channel !== "console") {
      const webPreview = this.webPreview(
        this.verifiedOrigins.get(origin)?.ctx,
        projectId,
      );
      return webPreview ? { webPreview, ...view } : view;
    }
    const timeline = this.store.projectRuns(agentId, projectId).map((run) => ({
      ...this.result(run),
      startedAt: run.startedAt,
      scope:
        run.origin.channel === "qq"
          ? run.origin.conversation.startsWith("group:")
            ? "group"
            : "private"
          : run.origin.channel,
    }));
    let featured = null;
    for (const run of this.store.artifactRuns(agentId, projectId)) {
      const result = this.result(run);
      if (result.artifacts.length) {
        featured = result;
        break;
      }
    }
    return {
      ...view,
      busyElsewhere: this.store.occupied(agentId, projectId, latest?.workId),
      timeline,
      featured,
    };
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
    return {
      workId,
      projectId,
      state,
      createdAt,
      finishedAt,
      startedAt: run.startedAt,
      firstDisconnectAt: run.firstDisconnectAt,
      ...(state === "running" && {
        deadlineAt: run.startedAt + this.timeoutMs,
        ...this.active.get(workId)?.progress,
      }),
      summary: run.summary,
      ...(run.derivedFrom && { derivedFrom: run.derivedFrom }),
      artifacts:
        run.deliveryState === "registered"
          ? (run.artifacts ?? []).filter(({ fileId }) => {
              try {
                return this.publicFile(run.agentId, fileId);
              } catch {
                return false;
              }
            })
          : [],
      resetSession,
      checks,
      changes,
      artifactFailures,
      errorCode: run.errorCode,
      deliveryState: run.deliveryState,
      historyOnly: !!run.historyOnly,
      canStop:
        this.active.has(workId) ||
        (!!run.nativeSession && !this.pendingStops.has(workId)),
    };
  }

  publicFile(agentId, id) {
    const meta = this.runtime.files.metadata(agentId, id);
    return (
      !meta.protectionUnknown &&
      !meta.protectedPeerQzoneTargets?.length &&
      recallBoundary(
        this.runtime,
        { agentId, conversation: subjectConversation },
        {
          publicOnly: true,
        },
      ).sourcesAllowed(meta)
    );
  }

  checkWorkspaceInputs(agentId, inputs) {
    for (const id of inputs) {
      try {
        if (this.publicFile(agentId, id)) continue;
      } catch (error) {
        if (
          error?.message === "FILE_REMOVED_PROTECTED" &&
          this.runtime.files.wasDeletedByAgent(agentId, id)
        )
          continue;
      }
      throw Error("RECALL_SOURCE_NOT_ALLOWED");
    }
  }

  submit(origin, input) {
    const task = projectWorkTask.parse(input);
    const project = this.project(origin, task.projectId);
    const r = this.runtime;
    if (project.status !== "active") throw Error("PROJECT_WORK_DISABLED");
    if (!this.canExecute(origin)) throw Error("PAUSED");
    const { ctx, quotaExempt, administratorSourceAvailable } =
      this.verifiedOrigins.get(origin);
    if (ctx && restrictedSources(r, ctx).restricted)
      throw Error("RECALL_SOURCE_NOT_ALLOWED");
    if (containsCredential(task.instruction))
      throw Error("SENSITIVE_OUTPUT_BLOCKED");
    const backend = this.backend(origin.agentId);
    if (!backend) throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
    const role = r.agent(origin.agentId);
    if (!r.files || !role.files.enabled)
      throw Error("FILE_PERMISSION_DISABLED");
    for (const id of task.inputs)
      if (!this.publicFile(origin.agentId, id))
        throw Error("RECALL_SOURCE_NOT_ALLOWED");
    const previous = task.parentRunId
      ? this.store.get(origin.agentId, task.parentRunId)
      : this.store.latest(origin.agentId, project.id);
    if (task.parentRunId && previous?.projectId !== project.id)
      throw Error("PROJECT_WORK_DENIED");
    let copy;
    if (
      task.remix &&
      (!["world", "subject"].includes(origin.channel) || !canActInWorld(r, ctx))
    )
      throw Error("PROJECT_WORK_DENIED");
    const world = task.remix ? r.gaia.worldFor(origin.agentId) : undefined;
    const createdAt = r.now();
    const { run, repeat } = this.store.admit(
      {
        workId: randomUUID(),
        agentId: origin.agentId,
        projectId: project.id,
        origin,
        parentRunId: previous?.workId,
        ...(!previous?.historyOnly &&
          previous?.derivedFrom && { derivedFrom: previous.derivedFrom }),
        requestId: task.requestId,
        requestHash: hash(task),
        instruction: task.instruction,
        inputs: [...new Set(task.inputs)],
        configSignature: backend.signature,
        dshHost: backend.dshHost,
        backend: backend.type,
        state: "queued",
        attempt: 1,
        createdAt,
        quotaDay: workDayFormatter(role).format(createdAt),
        quotaExempt,
        deliveryState: "none",
      },
      role.workDailyLimit,
      administratorSourceAvailable,
      task.remix
        ? (work) => {
            copy = world.readSnapshot(() => remixInput(world.db, task.remix));
            work.derivedFrom = copy.source;
          }
        : undefined,
    );

    if (!repeat) {
      const controller = new AbortController();
      this.active.set(run.workId, { run, controller });
      r.trackWork(
        Promise.resolve()
          .then(() => this.execute(run, backend, previous, controller, copy))
          .finally(() => this.active.delete(run.workId)),
      );
    }
    return { workId: run.workId, state: run.state, repeat };
  }

  stop(origin, projectId, workId) {
    this.project(origin, projectId);
    const run = this.store.get(origin.agentId, workId);
    if (run?.projectId !== projectId) throw Error("PROJECT_WORK_DENIED");
    const active = this.active.get(workId);
    active?.controller.abort();
    if (this.pendingStops.has(workId))
      return { state: run.state, stopping: true };
    if (!active && run.nativeSession)
      return this.runtime
        .trackWork(this.stopRecoveredSession(run))
        .then(() => ({
          state: run.state,
          stopping: !!this.store.get(run.agentId, workId)?.nativeSession,
        }));
    return { state: run.state, stopping: !!active };
  }

  cancel(agentId, conversation) {
    for (const { run, controller } of this.active.values())
      if (
        (!agentId || run.agentId === agentId) &&
        (!conversation || run.origin.conversation === conversation)
      )
        controller.abort();
  }

  recheck() {
    for (const { run, controller } of this.active.values())
      if (!this.canRun(run)) controller.abort();
  }

  canRun(run) {
    try {
      return (
        this.canExecute(run.origin) &&
        this.runtime.agent(run.agentId).files.enabled &&
        this.backend(run.agentId)?.signature === run.configSignature
      );
    } catch {
      return false;
    }
  }

  close() {
    this.cancel();
  }

  async recover() {
    const now = this.runtime.now();
    // Fix legacy attribution before recovery reads rows it may write back.
    for (const role of this.runtime.config.agents) {
      const { format } = workDayFormatter(role);
      this.store.backfillQuota(
        role.id,
        format(now),
        format,
        ({ channel, requester }) =>
          channel === "console" ||
          channel === "world" ||
          (channel === "qq" && role.ownerIds.includes(requester)),
      );
    }
    const stops = [];
    for (const run of this.store.pending()) {
      if (this.active.has(run.workId)) continue;
      if (run.occupied) {
        if (run.state === "queued") this.finish(run, "stopped");
        else
          this.finish(run, "interrupted", { nativeSession: run.nativeSession });
      } else if (run.deliveryState === "pending") {
        this.registerResult(run);
      }
      if (run.nativeSession) stops.push(this.stopRecoveredSession(run));
    }
    const inboxes = this.runtime.memory.db
      .prepare(
        `SELECT agent_id,conversation FROM runtime
      WHERE (conversation LIKE 'private:%' OR conversation LIKE 'group:%')
      AND json_array_length(value,'$.projectWorkInbox') > 0`,
      )
      .all();
    for (const { agent_id: agentId, conversation } of inboxes)
      if (this.inbox({ agentId, conversation }).length)
        this.wakeInbox(agentId, conversation);
    await Promise.all(stops);
  }

  stopRecoveredSession(run) {
    const earlier = this.pendingStops.get(run.workId);
    if (earlier) return earlier;
    const stopping = this.recoverNativeStop(run).finally(() =>
      this.pendingStops.delete(run.workId),
    );
    this.pendingStops.set(run.workId, stopping);
    return stopping;
  }

  async recoverNativeStop(run) {
    const signal = AbortSignal.timeout(8000);
    try {
      const backend = this.backend(run.agentId);
      if (!backend?.runner.recover) return;
      const sameHost = run.dshHost
        ? backend.dshHost === run.dshHost
        : backend.signature === run.configSignature;
      if (!sameHost) return;
      await withAbort(
        () =>
          backend.runner.recover(
            run.nativeSession,
            signal,
            this.workspaceDirectory(
              run.agentId,
              run.workspaceId ?? run.projectId,
            ),
          ),
        signal,
      );
      this.clearNativeStop(run);
    } catch {
      // Keep the original session ID available for another cancellation.
    }
  }

  clearNativeStop(run) {
    const latest = this.store.get(run.agentId, run.workId);
    if (
      latest?.state === "interrupted" &&
      latest.attempt === run.attempt &&
      latest.nativeSession === run.nativeSession
    ) {
      delete latest.nativeSession;
      this.store.update(latest, { from: latest.state, occupied: false });
    }
  }

  workspaceDirectory(agentId, directoryId) {
    if (
      !/^[a-z\d][a-z\d_-]*$/i.test(agentId) ||
      !z.uuid().safeParse(directoryId).success
    )
      throw Error("PROJECT_WORK_WORKSPACE_UNVERIFIED");
    return path.join(this.root, agentId, directoryId, "files");
  }

  cwd(run) {
    return this.workspaceDirectory(run.agentId, run.projectId);
  }

  prepareWorkspace(run, previousRuns) {
    const cwd = this.cwd(run);
    for (const directory of [
      this.root,
      path.join(this.root, run.agentId),
      path.dirname(cwd),
    ]) {
      const entry = fs.lstatSync(directory, { throwIfNoEntry: false });
      if (!entry) fs.mkdirSync(directory, { mode: 0o700 });
      else if (!entry.isDirectory())
        throw Error("PROJECT_WORK_WORKSPACE_UNVERIFIED");
    }
    const current = fs.lstatSync(cwd, { throwIfNoEntry: false });
    if (current?.isDirectory()) return true;
    if (current) throw Error("PROJECT_WORK_WORKSPACE_UNVERIFIED");

    // Seed the shared directory once from the latest available local worktree.
    for (const prior of previousRuns) {
      if (!prior.workspaceId || prior.historyOnly) continue;
      const legacy = this.workspaceDirectory(run.agentId, prior.workspaceId);
      if (
        !fs
          .lstatSync(path.dirname(legacy), { throwIfNoEntry: false })
          ?.isDirectory() ||
        !fs.lstatSync(legacy, { throwIfNoEntry: false })?.isDirectory()
      )
        continue;
      const seedInputs = new Set();
      for (const source of previousRuns) {
        if (
          source.historyOnly ||
          source.workspaceId !== prior.workspaceId ||
          !source.inputs?.length
        )
          continue;
        if (
          source.state === "done" ||
          fs
            .lstatSync(path.join(legacy, `inputs-${source.workId}`), {
              throwIfNoEntry: false,
            })
            ?.isDirectory()
        )
          for (const id of source.inputs) seedInputs.add(id);
      }
      this.checkWorkspaceInputs(run.agentId, seedInputs);
      this.recordWorkspaceInputs(run, [...seedInputs]);
      const staging = fs.mkdtempSync(path.join(path.dirname(cwd), ".restore-"));
      try {
        fs.cpSync(legacy, staging, {
          recursive: true,
          verbatimSymlinks: true,
          filter: (source) => {
            const relative = path.relative(legacy, source);
            return (
              !managedInputDirectory(relative) ||
              !fs.lstatSync(source).isDirectory()
            );
          },
        });
        fs.renameSync(staging, cwd);
      } finally {
        fs.rmSync(staging, { recursive: true, force: true });
      }
      return false;
    }
    fs.mkdirSync(cwd, { mode: 0o700 });
    return false;
  }

  recordWorkspaceInputs(run, inputs) {
    if (!inputs.length) return;
    run.materializedInputs = [
      ...new Set([...(run.materializedInputs ?? []), ...inputs]),
    ];
    if (!this.store.update(run, { from: "running", occupied: true }))
      throw Error("PROJECT_WORK_DENIED");
  }

  materialize(run, cwd, copy) {
    const r = this.runtime;
    if (!this.canRun(run)) throw Error("PROJECT_WORK_DENIED");
    const inputs = [];
    if (run.inputs.length || copy) {
      const dir = path.join(cwd, `inputs-${run.workId}`);
      fs.mkdirSync(dir, { mode: 0o700 });
      for (const id of run.inputs) {
        if (!this.publicFile(run.agentId, id))
          throw Error("RECALL_SOURCE_NOT_ALLOWED");
        const { meta, buffer } = r.files.read(
          run.agentId,
          id,
          r.agent(run.agentId).files.maxBytes,
        );
        // Persist the explicit copy before writing it into the shared directory.
        this.recordWorkspaceInputs(run, [id]);
        const filename = `${inputs.length + 1}-${meta.name}`;
        fs.writeFileSync(path.join(dir, filename), buffer, {
          flag: "wx",
          mode: 0o600,
        });
        inputs.push(`inputs-${run.workId}/${filename}`);
      }
      // This directory belongs to this one work order. Only its published files are copied.
      for (const file of copy?.files ?? []) {
        const filename = path.join(dir, "website", file.path);
        fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
        fs.writeFileSync(filename, file.data, { flag: "wx", mode: 0o600 });
        inputs.push(`inputs-${run.workId}/website/${file.path}`);
      }
    }
    return inputs;
  }

  async execute(run, { runner, signature }, previous, controller, copy) {
    const signal = controller.signal;
    if (signal.aborted || !this.canRun(run)) return this.finish(run, "stopped");
    const cwd = this.cwd(run);
    const running = { ...run, state: "running", startedAt: this.runtime.now() };
    if (!this.store.update(running, { from: run.state, occupied: true }))
      return;
    const active = this.active.get(run.workId);
    if (active) {
      active.run = running;
      active.progress = {
        phase: "starting",
        lastActivityAt: running.startedAt,
      };
    }
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    timeout.unref();
    let started = false;
    let result;
    let before, workspace, priorInputs;
    let errorCode;
    let resetSession = false;
    let unconfirmedStop;
    const checks = [];
    try {
      const previousRuns = this.store.workspaceRuns(run);
      const reusedWorkspace = this.prepareWorkspace(running, previousRuns);
      workspace = snapshotRoot(cwd);
      priorInputs = new Set(
        previousRuns
          .filter((prior) => !prior.workspaceId && !prior.historyOnly)
          .flatMap((prior) => prior.materializedInputs ?? []),
      );
      for (const prior of previousRuns) {
        if (
          !prior.nativeSession ||
          prior.occupied ||
          prior.historyOnly ||
          prior.workspaceId
        )
          continue;
        await withAbort(() => this.stopRecoveredSession(prior), signal);
        if (this.store.get(run.agentId, prior.workId)?.nativeSession)
          throw Error("PROJECT_WORK_BUSY");
      }
      snapshotRoot(cwd, workspace);
      this.checkWorkspaceInputs(
        run.agentId,
        new Set([...priorInputs, ...(running.materializedInputs ?? [])]),
      );
      const inputs = this.materialize(running, cwd, copy);
      before = observeWorkspace(cwd, workspace);
      const options = {
        workId: run.workId,
        agentId: run.agentId,
        attempt: run.attempt,
        conversation: `${PROJECT_WORK_PREFIX}${run.workId}`,
        cwd: workspace.realPath,
        inputs,
        instruction: run.instruction,
        signal,
        timeoutMs: this.timeoutMs,
        onProgress: (phase) => {
          if (!active || signal.aborted) return;
          const now = this.runtime.now();
          active.progress = { phase, lastActivityAt: now };
          if (
            phase === "reconnecting" &&
            running.firstDisconnectAt === undefined
          ) {
            running.firstDisconnectAt = now;
            this.store.update(running, { from: "running", occupied: true });
          }
        },
        onSession: (nativeSession) => {
          signal.throwIfAborted();
          running.nativeSession = nativeSession;
          if (!this.store.update(running, { from: "running", occupied: true }))
            throw Error("PROJECT_WORK_DENIED");
        },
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
      let session;
      for (const prior of reusedWorkspace ? previousRuns : []) {
        if (prior.state === "interrupted") break;
        if (
          prior.historyOnly ||
          prior.workspaceId ||
          prior.occupied ||
          !prior.session
        )
          continue;
        if (prior.configSignature === signature) session = prior.session;
        break;
      }
      resetSession = !!previous && !session;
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
          signal.aborted
        )
          throw error;
        const stopping = stopRunner(runner, running);
        if (!(await waitForStop(stopping))) {
          unconfirmedStop = stopping;
          throw error;
        }
        delete running.nativeSession;
        resetSession = true;
        session = undefined;
        checks.length = 0;
        result = await withAbort(
          () => runner.run({ ...options, session }),
          signal,
        );
      }
      result = workOutput.parse(result);
    } catch (error) {
      if (knownErrorCodes.has(error?.message)) errorCode = error.message;
      result = undefined;
    } finally {
      clearTimeout(timeout);
    }
    if (started) {
      const stopping = unconfirmedStop ?? stopRunner(runner, running);
      if (unconfirmedStop || !(await waitForStop(stopping))) {
        this.finish(running, "interrupted", {
          errorCode,
          ...(timedOut && { summary: "工作已超时，尚未确认后端停止。" }),
          nativeSession: running.nativeSession,
        });
        if (running.nativeSession) {
          const completion = stopping
            .then((stopped) => {
              if (stopped) this.clearNativeStop(running);
            })
            .finally(() => this.pendingStops.delete(run.workId));
          this.pendingStops.set(run.workId, completion);
          this.runtime.trackWork(completion);
        }
        return;
      }
    }
    const stopResult = timedOut ? { summary: "工作超时，已停止。" } : {};
    if (signal.aborted || !this.canRun(running))
      return this.finish(running, "stopped", stopResult);
    if (!result) return this.finish(running, "failed", { errorCode });
    try {
      await withAbort(
        () =>
          this.runtime.files.acquire(
            run.agentId,
            () => {
              if (signal.aborted || !this.canRun(running))
                return this.finish(running, "stopped");
              try {
                this.checkWorkspaceInputs(
                  run.agentId,
                  new Set([
                    ...priorInputs,
                    ...(running.materializedInputs ?? []),
                  ]),
                );
              } catch (error) {
                return this.finish(running, "failed", {
                  errorCode: error.message,
                });
              }
              let after;
              try {
                after = observeWorkspace(cwd, workspace);
              } catch {
                return this.finish(running, "done", {
                  checks,
                  summary: safeSummary(result.summary),
                  artifactFailures: [
                    { code: "PROJECT_WORK_WORKSPACE_UNVERIFIED" },
                  ],
                });
              }
              const changes = workspaceChanges(before, after);
              const candidates = result.artifacts?.length
                ? result.artifacts
                : [...after.keys()].filter(
                    (name) =>
                      after.get(name) !== before.get(name) &&
                      mentioned(result.text, name),
                  );
              this.finish(running, "done", {
                candidates: result.presentedPaths?.length
                  ? [...new Set([...result.presentedPaths, ...candidates])]
                  : candidates,
                changes,
                checks,
                summary: safeSummary(result.summary),
                workspace,
                resetSession,
                session: result.session,
              });
            },
            { wait: true, signal },
          ),
        signal,
      );
    } catch {
      this.finish(running, signal.aborted ? "stopped" : "failed");
    }
  }

  finish(run, state, result = {}) {
    const r = this.runtime;
    const {
      occupied: _occupied,
      nativeSession: _nativeSession,
      ...record
    } = run;
    const summaries = {
      done: "工作完成。",
      stopped: "工作已停止。",
      failed:
        result.errorCode === "RECALL_SOURCE_NOT_ALLOWED"
          ? "工作区包含受保护或无法核验的输入。"
          : ({
              PROJECT_WORK_BACKEND_CANCELLED: "后端已取消本轮工作。",
              PROJECT_WORK_BACKEND_FAILED: "后端报告本轮执行失败。",
              PROJECT_WORK_RESULT_INVALID: "后端返回的交付结果不完整。",
            }[result.errorCode] ?? "工作未能完成。"),
      interrupted: result.nativeSession
        ? "框架未能确认后端已停止，项目文件已保留。"
        : "工作已中断，项目文件已保留。",
    };
    const { candidates = [], workspace, ...details } = result;
    const finished = {
      ...record,
      ...details,
      state,
      finishedAt: r.now(),
      summary: details.summary ?? summaries[state],
      deliveryState:
        run.deliveryState === "none" ? "pending" : run.deliveryState,
      artifacts: [],
    };
    const updated = r.memory.transaction(() => {
      if (!this.store.update(finished, { from: run.state, occupied: false }))
        return false;
      const seen = new Set();
      const historical = candidates.length ? this.store.workspaceRuns(run) : [];
      const artifactFailures = [];
      for (const [index, candidate] of candidates.entries()) {
        const relativePath =
          typeof candidate === "string"
            ? candidate.replace(/^\.\//, "")
            : candidate;
        if (seen.has(relativePath)) continue;
        seen.add(relativePath);
        let meta, name;
        try {
          if (
            typeof relativePath !== "string" ||
            !relativePath ||
            relativePath.length > 240
          )
            throw Error("INVALID_FILE_NAME");
          if (
            relativePath.includes("/") &&
            managedInputDirectory(relativePath.split("/")[0])
          )
            throw Error("FILE_PATH_DENIED");
          if (finished.artifacts.length >= maxArtifacts)
            throw Error("PROJECT_WORK_ARTIFACT_LIMIT");
          const policy = r.agent(run.agentId).files;
          const snapshot = r.files.snapshot(
            this.cwd(run),
            relativePath,
            policy.maxBytes,
            workspace,
          );
          name = snapshot.name;
          meta = r.files.put(run.agentId, snapshot.buffer, name, policy, {
            kind: "project-work",
            runId: run.workId,
          });
          if (!this.publicFile(run.agentId, meta.fileId))
            throw Error("RECALL_SOURCE_NOT_ALLOWED");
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
        const preceding = historical.find(
          (prior) =>
            prior.deliveryState === "registered" &&
            prior.artifacts?.some(
              (artifact) => artifact.relativePath === relativePath,
            ),
        );
        const priorVersion =
          preceding?.artifacts.find(
            (artifact) => artifact.relativePath === relativePath,
          ).version ?? 0;
        const delivery = {
          fileId: meta.fileId,
          name,
          relativePath,
          version: priorVersion + 1,
        };
        finished.artifacts.push(delivery);
      }
      if (artifactFailures.length) finished.artifactFailures = artifactFailures;
      this.store.update(finished, { from: state, occupied: false });
      if (finished.state === "done") {
        const identity = r.memory.bind(run.agentId).identity;
        const project = identity.project(run.projectId);
        if (project && !["done", "dropped"].includes(project.status))
          identity.saveProject(
            {
              id: project.id,
              expectedRevision: project.revision,
              homeSnapshotProvenance: project.homeSnapshotProvenance,
              progress:
                finished.summary.split(/[。！？\n]/, 1)[0].slice(0, 300) ||
                finished.summary.slice(0, 300),
              workRunId: run.workId,
            },
            { now: r.now() },
          );
      }
      return true;
    });
    if (updated) this.registerResult(finished);
  }

  registerResult(run) {
    if (run.deliveryState !== "pending") return;
    const r = this.runtime;
    const registered = r.memory.transaction(() => {
      const latest = this.store.get(run.agentId, run.workId);
      if (latest?.deliveryState !== "pending") return false;
      const conversation = inboxConversation(run.origin);
      if (conversation) {
        const memory = r.memory.bind(run.agentId);
        const state = memory.state(conversation);
        state.projectWorkInbox = [
          ...new Set([...(state.projectWorkInbox ?? []), run.workId]),
        ];
        memory.setState(conversation, state);
      }
      return this.store.update(
        { ...latest, deliveryState: "registered" },
        { from: latest.state, occupied: false },
      );
    });
    if (registered && run.origin.channel === "qq")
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
        inboxConversation(run.origin) !== ctx.conversation ||
        run.deliveryState !== "registered"
      )
        return [];
      const { projectId, state, summary, artifacts, artifactFailures } =
        this.result(run);
      return [{ id, projectId, state, summary, artifacts, artifactFailures }];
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

function stopRunner(runner, run) {
  return Promise.resolve()
    .then(() => runner.quiesce(run))
    .then(
      (stopped) => stopped !== false,
      () => false,
    );
}

function waitForStop(stopping) {
  const signal = AbortSignal.timeout(10000);
  return withAbort(() => stopping, signal).catch(() => false);
}

function safeSummary(summary) {
  return summary && !containsCredential(summary)
    ? summary.slice(0, 2000)
    : "工作完成。";
}

function managedInputDirectory(name) {
  return (
    name.startsWith("inputs-") && z.uuid().safeParse(name.slice(7)).success
  );
}

function observeWorkspace(cwd, workspace) {
  snapshotRoot(cwd, workspace);
  const result = new Map();
  const directories = [""];
  while (directories.length) {
    const dir = directories.pop();
    const directory = path.join(cwd, dir);
    if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory())
      continue;
    for (const entry of fs.readdirSync(directory, {
      withFileTypes: true,
    })) {
      if (
        entry.name.startsWith(".") ||
        entry.name === "node_modules" ||
        (!dir && entry.isDirectory() && managedInputDirectory(entry.name)) ||
        entry.name.includes("\\") ||
        Array.from(entry.name).some((part) => part.charCodeAt(0) < 32)
      )
        continue;
      const name = dir ? `${dir}/${entry.name}` : entry.name;
      if (name.length > 240) continue;
      if (result.size + directories.length >= 3000) {
        snapshotRoot(cwd, workspace);
        return result;
      }
      if (entry.isDirectory()) directories.push(name);
      else if (entry.isFile()) {
        const { size, mtimeMs, ino } = fs.lstatSync(path.join(cwd, name));
        result.set(name, `${size}:${mtimeMs}:${ino}`);
      }
    }
  }
  snapshotRoot(cwd, workspace);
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
  // Han prose need not be separated by spaces. A separator in a longer path
  // or an extension still prevents a match with just the basename.
  const pathChar = String.raw`[\p{L}\p{N}._:/\\%~-]`;
  const boundary = `(?<![/\\\\]\\p{Script=Han}+)(?:(?<=\\p{Script=Han})|(?<!${pathChar}))`;
  return new RegExp(
    `${boundary}(?:\\./)?${RegExp.escape(name)}(?:(?=\\p{Script=Han})|(?!${pathChar})|(?=\\.(?:\\s|$)))`,
    "u",
  ).test(text);
}
