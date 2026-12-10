import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { ProjectWorkStore } from "../memory/project-work.mjs";
import { hasRecallNotice, recallAnnotation } from "../memory/recalls.mjs";
import {
  isProjectWork,
  projectWorkBackend,
  PROJECT_WORK_PREFIX,
} from "./functional-agents.mjs";
import { currentHumanRequest, humanInput } from "./input-progress.mjs";
import { liveInput } from "./live-input.mjs";
import { allowed } from "./policy.mjs";
import { knownErrorCodes } from "./error-codes.mjs";
import { prepared, recallBoundary } from "./recall-boundary.mjs";
import { restrictedSources } from "./protected-mind.mjs";
import { containsCredential } from "./secrets.mjs";
import { quotedMessage, references } from "./person-cards.mjs";
import { WORLD } from "./world-scope.mjs";
import { residentSpeechWasPresented } from "../gaia/resident-signals.mjs";

const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fileId = z.string().regex(/^[a-f0-9]{64}$/);
const maxArtifactBytes = 2 * 1024 * 1024;
const maxArtifacts = 5;
const subjectConversation = "@subject";
const autonomousWindowMs = 24 * 60 * 60_000;
const autonomousTimeMs = 5 * 60_000;
const autonomousRuns = 2;
const autonomousCooldownMs = 60 * 60_000;
const qqId = z.string().regex(/^\d{1,20}$/);
const inputAccount = ({ payload }) => {
  const { accountId, raw } = JSON.parse(payload);
  return String(accountId ?? raw?.self_id);
};
export const projectWorkGroups = z
  .array(
    z.strictObject({
      groupId: qqId,
      operatorIds: z.array(qqId).max(20).default([]),
    }),
  )
  .max(20)
  .refine(
    (groups) =>
      new Set(groups.map(({ groupId }) => groupId)).size === groups.length,
  );

function directGroupMessage(row) {
  const segments = JSON.parse(row.payload).segments;
  if (
    !Array.isArray(segments) ||
    segments.some(({ type }) =>
      ["reply", "forward", "node", "quote"].includes(type),
    )
  )
    return false;
  const text = segments
    .filter(({ type }) => type === "text")
    .map(({ data }) => data?.text)
    .join("")
    .trim();
  return (
    Boolean(text) &&
    !/^[“”"'「『\s]*(?:主人|群主|管理员)\s*(?:说|让|请我|要求|转述)/.test(text)
  );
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
  requestId: z.string().min(1).max(200),
});
const workOutput = z.object({
  summary: z.string().trim().optional().catch(undefined),
  artifacts: z.array(z.unknown()).optional().catch(undefined),
  text: z.string().optional().catch(undefined),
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
    return this.issue({
      agentId,
      channel: "console",
      conversation: "@project-console",
      requester: "administrator",
    });
  }

  qqOrigin(ctx, sourceEventId, extraSourceIds = [], projectId) {
    const role = this.runtime.assertActive(ctx);
    const ids = [...new Set([sourceEventId, ...extraSourceIds])];
    const rows = ids.map((id) => currentHumanRequest(this.runtime, ctx, id));
    const [row] = rows;
    const group = ctx.conversation.startsWith("group:");
    if (
      !row ||
      (group
        ? ids.length !== 1 || !directGroupMessage(row)
        : ctx.conversation !== `private:${row.sender_id}` ||
          !role.ownerIds.includes(row.sender_id))
    )
      throw Error("PROJECT_WORK_DENIED");
    const connection = this.runtime.connection(row.connection_id);
    if (
      rows.some((source) => {
        if (
          !source ||
          source.sender_id !== row.sender_id ||
          source.connection_id !== row.connection_id
        )
          return true;
        return inputAccount(source) !== connection.accountId;
      })
    )
      throw Error("PROJECT_WORK_DENIED");
    return this.issue(
      {
        agentId: role.id,
        channel: "qq",
        conversation: row.conversation,
        requester: row.sender_id,
        sourceEventId: row.id,
        sourceEventIds: Object.freeze(ids),
        connectionId: row.connection_id,
        accountId: connection.accountId,
        ...(group && { projectId }),
      },
      ctx,
    );
  }

  groupGranted(role, origin) {
    const group = this.runtime.memory
      .bind(role.id)
      .identity.project(origin.projectId)
      ?.work?.groups?.find(
        ({ groupId }) => origin.conversation === `group:${groupId}`,
      );
    return (
      group &&
      (role.ownerIds.includes(origin.requester) ||
        group.operatorIds.includes(origin.requester))
    );
  }

  subjectOrigin(ctx) {
    const r = this.runtime;
    const role = r.assertActive(ctx);
    if (
      ctx.conversation !== subjectConversation ||
      ctx.functionalAgent?.kind !== "subject" ||
      !ctx.projectWorkOpportunity ||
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

  worldOrigin(ctx, sourceId) {
    const r = this.runtime;
    const role = r.assertActive(ctx);
    const turn = ctx.worldTurn;
    if (
      ctx.conversation !== WORLD ||
      !turn?.presented ||
      !turn.heard.some(
        ({ eventSeq, placeId, visitEpoch, speaker }) =>
          sourceId === `heard:${eventSeq}` &&
          placeId === turn.presence.placeId &&
          visitEpoch === turn.presence.visitEpoch &&
          speaker?.administrator === true,
      )
    )
      throw Error("PROJECT_WORK_DENIED");
    r.worldResidents.assertVisit(ctx);
    const { worldId, generation } = turn.presence;
    const row = prepared(
      r.memory.db,
      `SELECT id FROM events WHERE agent_id=? AND conversation=? AND dedupe=?`,
    ).get(
      role.id,
      WORLD,
      `gaia-resident:${worldId}:${generation}:${sourceId.slice(6)}`,
    );
    if (!row) throw Error("PROJECT_WORK_DENIED");
    return this.issue(
      {
        agentId: role.id,
        channel: "world",
        conversation: WORLD,
        requester: "administrator",
        worldId,
        residentGeneration: generation,
        sourceEventId: row.id,
        sourceEventIds: Object.freeze([row.id]),
      },
      ctx,
    );
  }

  worldSource(origin) {
    const r = this.runtime;
    const presence = r.worldResidents.presence(origin.agentId);
    if (
      presence?.worldId !== origin.worldId ||
      presence?.generation !== origin.residentGeneration
    )
      return false;
    const row = prepared(
      r.memory.db,
      `SELECT * FROM events WHERE agent_id=? AND conversation=? AND id=?
        AND kind='gaia.heard' AND origin='gaia' AND sender_id='@administrator'`,
    ).get(origin.agentId, WORLD, origin.sourceEventId);
    if (!row || row.status === "recalled") return false;
    const payload = JSON.parse(row.payload);
    return (
      payload.worldId === origin.worldId &&
      payload.generation === origin.residentGeneration &&
      payload.speaker?.administrator === true &&
      r.gaia.readHistory((db) =>
        residentSpeechWasPresented(db, origin.agentId, payload, row.body),
      )
    );
  }

  issue(data, ctx) {
    const origin = Object.freeze({
      ...data,
      generation: this.runtime.home.generation(data.agentId),
    });
    this.verifiedOrigins.set(origin, ctx);
    return origin;
  }

  key(origin) {
    const { sourceEventId: _, sourceEventIds: __, ...scope } = origin;
    return hash(scope);
  }

  current(origin) {
    const r = this.runtime;
    try {
      const role = r.agent(origin.agentId);
      if (r.home.generation(role.id) !== origin.generation) return false;
      if (origin.channel === "console")
        return origin.conversation === "@project-console";
      if (origin.channel === "subject")
        return (
          origin.conversation === subjectConversation &&
          origin.requester === role.id
        );
      if (origin.channel === "world")
        return origin.conversation === WORLD && this.worldSource(origin);
      const group = origin.conversation.startsWith("group:");
      if (
        origin.channel !== "qq" ||
        role.connectionId !== origin.connectionId ||
        r.connection(role.connectionId).accountId !== origin.accountId ||
        (group
          ? !this.groupGranted(role, origin)
          : origin.conversation !== `private:${origin.requester}` ||
            !role.ownerIds.includes(origin.requester)) ||
        !allowed(role, origin.conversation, r.config)
      )
        return false;
      const boundary = recallBoundary(r, origin, { publicOnly: true });
      return (origin.sourceEventIds ?? [origin.sourceEventId]).every((id) => {
        const row = liveInput(r, role.id, origin.conversation, id);
        if (
          !row ||
          row.sender_id !== origin.requester ||
          (group && !directGroupMessage(row))
        )
          return false;
        const payload = JSON.parse(row.payload);
        return (
          inputAccount(row) === origin.accountId &&
          boundary.allowed({
            id: row.id,
            conversation: row.conversation,
            payload,
          })
        );
      });
    } catch {
      return false;
    }
  }

  project(origin, projectId) {
    if (
      !this.verifiedOrigins.has(origin) ||
      (origin.projectId && origin.projectId !== projectId) ||
      !this.current(origin)
    )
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
    return (
      project?.status === "active" &&
      project.work?.enabled === true &&
      !project.activity
    );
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
      origin.channel === "console" || r.writable(role, origin.conversation)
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
      }
    );
  }

  allowsConversation(agentId, conversation) {
    if (conversation.startsWith("private:")) return true;
    return this.runtime.memory
      .bind(agentId)
      .identity.projects()
      .some(
        (project) =>
          project.status === "active" &&
          project.work?.enabled &&
          (conversation === subjectConversation ||
            conversation === WORLD ||
            project.work.groups?.some(
              ({ groupId }) => conversation === `group:${groupId}`,
            )),
      );
  }

  view(origin, projectId) {
    const project = this.project(origin, projectId);
    const originKey = this.key(origin);
    const latest = this.store.latest(origin.agentId, projectId, originKey);
    const consoleView = origin.channel === "console";
    const history = consoleView
      ? this.store.projectRuns(origin.agentId, projectId)
      : [];
    const timeline = history.map((run) => {
      const scope =
        run.origin.channel !== "qq"
          ? run.origin.channel
          : run.origin.conversation.startsWith("group:")
            ? "group"
            : "private";
      const result = run.originKey === originKey ? this.result(run) : null;
      return {
        scope,
        createdAt: run.createdAt,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        state: run.state,
        ...(result && {
          workId: run.workId,
          summary: result.summary,
          changes: result.changes,
          checks: result.checks,
        }),
      };
    });
    let featured = null;
    if (consoleView)
      for (const run of this.store.artifactRuns(
        origin.agentId,
        projectId,
        originKey,
      )) {
        const candidate = this.result(run);
        if (candidate.artifacts.length) {
          featured = candidate;
          break;
        }
      }
    return {
      enabled: project.work?.enabled === true,
      revision: project.revision,
      supported: !!this.backend(origin.agentId),
      latest: latest ? this.result(latest) : null,
      ...(consoleView && {
        groups: project.work?.groups ?? [],
        busyElsewhere: this.store.occupied(
          origin.agentId,
          projectId,
          latest?.workId,
        ),
        timeline,
        featured,
      }),
    };
  }

  setEnabled(origin, projectId, enabled, expectedRevision, groups) {
    if (origin.channel !== "console" || typeof enabled !== "boolean")
      throw Error("PROJECT_WORK_DENIED");
    const project = this.project(origin, projectId);
    const result = this.runtime.memory
      .bind(origin.agentId)
      .identity.saveProject(
        {
          id: project.id,
          work: {
            ...project.work,
            enabled,
            ...(groups !== undefined && {
              groups: projectWorkGroups.parse(groups),
            }),
          },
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
    this.recheck();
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
    const readable = this.resultAllowed(run);
    return {
      workId,
      projectId,
      state,
      createdAt,
      finishedAt,
      summary: readable ? run.summary : undefined,
      artifacts:
        readable && run.deliveryState === "registered"
          ? (run.artifacts ?? []).filter(({ fileId }) => {
              try {
                const file = this.runtime.files.metadata(run.agentId, fileId);
                return (
                  this.store
                    .deliveries(run.agentId, fileId)
                    .some((grant) => grant.runId === run.workId) &&
                  recallBoundary(this.runtime, run.origin).sourcesAllowed(file)
                );
              } catch {
                return false;
              }
            })
          : [],
      ...(readable && {
        resetSession,
        checks,
        changes,
        artifactFailures,
        errorCode: run.errorCode,
      }),
      deliveryState: run.deliveryState,
      historyOnly: !!run.historyOnly,
      canStop:
        this.active.has(workId) ||
        (!!run.nativeSession && !this.pendingStops.has(workId)),
    };
  }

  recordReadSources(ctx, eventIds) {
    if (!ctx.projectWorkReadIds) return;
    const runtime = this.runtime;
    const event = prepared(
      runtime.memory.db,
      `SELECT id FROM events WHERE agent_id=? AND conversation=? AND id=?
        AND (connection_id='' OR connection_id IS NULL OR connection_id=?)`,
    );
    const connectionId = runtime.agent(ctx.agentId).connectionId;
    for (const id of eventIds)
      if (
        typeof id === "string" &&
        event.get(ctx.agentId, ctx.conversation, id, connectionId)
      )
        ctx.projectWorkReadIds.add(id);
  }

  contextEventIds(origin) {
    if (origin.channel === "console") return [];
    const r = this.runtime;
    const ctx = this.verifiedOrigins.get(origin);
    if (!ctx) throw Error("PROJECT_WORK_DENIED");
    r.assertActive(ctx);
    // An independent executor has no protected-work or same-chat exception.
    if (restrictedSources(r, ctx).restricted)
      throw Error("RECALL_SOURCE_NOT_ALLOWED");
    if (origin.channel === "qq" && origin.conversation.startsWith("group:")) {
      const role = r.agent(origin.agentId);
      const batch = new Set([
        ...ctx.requestEvents,
        ...(ctx.groupInputEvents ?? []),
      ]);
      if (ctx.groupWakeInputStartSeq <= ctx.sourceStartSeq) {
        const incoming = prepared(
          r.memory.db,
          `SELECT id FROM events
           WHERE agent_id=? AND connection_id=? AND conversation=?
             AND seq BETWEEN ? AND ? AND kind='message.received'
             AND origin='live' AND direction='in'`,
        );
        for (const { id } of incoming.iterate(
          role.id,
          origin.connectionId,
          origin.conversation,
          ctx.groupWakeInputStartSeq,
          ctx.sourceStartSeq,
        ))
          batch.add(id);
      }
      for (const id of batch) {
        if (id === origin.sourceEventId) continue;
        const member = humanInput(r, ctx, id);
        if (
          !member ||
          inputAccount(member) !== origin.accountId ||
          !this.groupGranted(role, { ...origin, requester: member.sender_id })
        )
          throw Error("PROJECT_WORK_DENIED");
      }
    }
    const { agentId, conversation } = origin;
    const db = r.memory.db;
    const event = prepared(
      db,
      "SELECT * FROM events WHERE agent_id=? AND conversation=? AND id=?",
    );
    const ids = new Set(ctx.projectWorkReadIds);
    for (const id of origin.sourceEventIds ?? []) {
      const request = event.get(agentId, conversation, id);
      if (!request) throw Error("PROJECT_WORK_DENIED");
      if (origin.channel !== "qq") continue;
      for (const messageId of references(request).replies) {
        const quoted = quotedMessage(db, request, messageId);
        if (quoted) ids.add(quoted.id);
      }
    }
    return [...ids];
  }

  sourcesCurrent({ origin, readSet, contextEventIds = [] }) {
    if (!Array.isArray(readSet) || !Array.isArray(contextEventIds))
      return false;
    const r = this.runtime;
    const db = r.memory.db;
    const boundary = recallBoundary(r, origin, { publicOnly: true });
    const event = prepared(
      db,
      "SELECT * FROM events WHERE agent_id=? AND id=?",
    );
    const eventCurrent = (id) => {
      const row = event.get(origin.agentId, id);
      return (
        row &&
        row.status !== "recalled" &&
        row.conversation === origin.conversation &&
        !(row.kind === "message.received" && hasRecallNotice(db, row)) &&
        !recallAnnotation(db, origin.agentId, id).recalled &&
        boundary.sourcesAllowed({
          id: row.id,
          conversation: row.conversation,
          payload: JSON.parse(row.payload),
        })
      );
    };
    return (
      readSet.every(
        ({ conversation, eventId, sourceEventId, recordId }) =>
          (!conversation ||
            conversation === origin.conversation ||
            isProjectWork(conversation)) &&
          [eventId, sourceEventId, recordId]
            .filter(Boolean)
            .every(eventCurrent),
      ) && contextEventIds.every(eventCurrent)
    );
  }

  fileAllowed(ctx, meta) {
    const relations = this.store.deliveries(ctx.agentId, meta.fileId);
    if (!relations.length)
      return !(meta.sources ?? []).some(({ kind }) => kind === "project-work");
    return relations.some((relation) => this.deliveryRun(ctx, relation));
  }

  deliveryRun(ctx, relation, verifyInputs = true) {
    const run = this.store.get(ctx.agentId, relation.runId);
    if (
      run?.deliveryState === "registered" &&
      run.origin.conversation === ctx.conversation &&
      this.currentRun(run) &&
      this.runtime.agent(run.agentId).files.enabled &&
      this.sourcesCurrent(run) &&
      (!verifyInputs || this.inputsCurrent(run))
    )
      return run;
  }

  resultAllowed(run) {
    return (
      this.currentRun(run) &&
      this.runtime.agent(run.agentId).files.enabled &&
      this.sourcesCurrent(run) &&
      this.inputsCurrent(run)
    );
  }

  autonomousDeadline(run) {
    const now = this.runtime.now();
    const since = now - autonomousWindowMs;
    const recent = this.store.autonomousRuns(run.agentId, run.projectId, since);
    if (
      recent.filter(({ createdAt }) => createdAt > since).length >=
        autonomousRuns ||
      recent.some(
        ({ createdAt, finishedAt }) =>
          (finishedAt ?? createdAt) + autonomousCooldownMs > now,
      )
    )
      throw Error("PROJECT_WORK_AUTONOMY_LIMIT");
    const used = recent.reduce((ms, earlier) => {
      const start = Object.hasOwn(earlier, "executionStartedAt")
        ? earlier.executionStartedAt
        : earlier.executionPhase !== "preparing"
          ? earlier.startedAt
          : undefined;
      if (start == null) return ms;
      // A lost executor can only be charged up to the original reservation.
      const end =
        earlier.executionFinishedAt ??
        Math.min(earlier.finishedAt ?? now, earlier.deadline ?? now);
      return ms + Math.max(0, Math.min(now, end) - Math.max(start, since));
    }, 0);
    const remaining = autonomousTimeMs - used;
    if (remaining <= 0) throw Error("PROJECT_WORK_AUTONOMY_LIMIT");
    return now + Math.min(remaining, this.timeoutMs);
  }

  submit(origin, input) {
    const request = projectWorkTask.parse(input);
    const project = this.project(origin, request.projectId);
    // Group execution uses only the authenticated utterance for instructions,
    // even when the chat model has recall from another conversation.
    const task =
      origin.channel === "qq" && origin.conversation.startsWith("group:")
        ? {
            ...request,
            instruction: liveInput(
              this.runtime,
              origin.agentId,
              origin.conversation,
              origin.sourceEventId,
            ).body.trim(),
          }
        : request;
    const r = this.runtime;
    if (!project.work?.enabled || project.status !== "active")
      throw Error("PROJECT_WORK_DISABLED");
    if (!this.canExecute(origin)) throw Error("PAUSED");
    const turnEventIds = this.contextEventIds(origin);
    if (!task.instruction || task.instruction.length > 4000)
      throw Error("INVALID_REQUEST");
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
    if (previous?.occupied) throw Error("PROJECT_WORK_BUSY");
    const reuseWorkspace = previous && previous.state !== "interrupted";
    if (reuseWorkspace || previous?.historyOnly) this.assertWorkspace(previous);
    if (previous && !this.inputsCurrent(previous))
      throw Error("PROJECT_WORK_INPUTS_REVOKED");
    const inputs = [...new Set(task.inputs)].map((id) =>
      this.input(origin, id),
    );
    const inputReceipts = [
      ...new Map(
        [
          ...inputs.map((meta) => {
            const grants = this.store.deliveries(origin.agentId, meta.fileId);
            const grant = grants.find((entry) =>
              this.deliveryRun(origin, entry),
            );
            if (
              !grant &&
              (grants.length ||
                meta.sources.some(({ kind }) => kind === "project-work"))
            )
              throw Error("RECALL_SOURCE_NOT_ALLOWED");
            return {
              fileId: meta.fileId,
              sourceKeys: meta.sources.map(hash),
              grantRunId: grant?.runId,
            };
          }),
          ...(previous?.inputReceipts ?? []),
        ].map((item) => [item.fileId, item]),
      ).values(),
    ];
    const readSet = combineSources(
      previous?.readSet ?? [],
      ...inputs.map((meta) => meta.sources),
      (
        origin.sourceEventIds ??
        (origin.sourceEventId ? [origin.sourceEventId] : [])
      ).map((eventId) => ({ conversation: origin.conversation, eventId })),
    );
    // Keep actual turn reads and quotes with the run, outside the limit on
    // model-selected requests and file sources inherited by file metadata.
    const contextEventIds = [
      ...new Set([...(previous?.contextEventIds ?? []), ...turnEventIds]),
    ];
    if (
      readSet.length > 90 ||
      !this.sourcesCurrent({ origin, readSet, contextEventIds })
    )
      throw Error("RECALL_SOURCE_NOT_ALLOWED");
    const workId = randomUUID();
    const { run, repeat } = this.store.admit(
      {
        workId,
        agentId: origin.agentId,
        projectId: project.id,
        origin,
        originKey,
        parentRunId: previous?.workId,
        workspaceId: reuseWorkspace ? previous.workspaceId : workId,
        workspaceGeneration: reuseWorkspace
          ? previous.workspaceGeneration
          : randomUUID(),
        requestId: task.requestId,
        requestHash: hash(task),
        instruction: task.instruction,
        inputs: task.inputs,
        inputReceipts,
        readSet,
        contextEventIds,
        configSignature: backend.signature,
        backend: backend.type,
        state: "queued",
        attempt: 1,
        createdAt: r.now(),
        deliveryState: "none",
      },
      origin.channel === "subject"
        ? (record) => {
            record.deadline = this.autonomousDeadline(record);
          }
        : undefined,
    );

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
        this.currentRun(run) &&
        this.canExecute(run.origin) &&
        (!run.deadline ||
          run.executionFinishedAt != null ||
          run.deadline > this.runtime.now()) &&
        this.runtime.agent(run.agentId).files.enabled &&
        this.backend(run.agentId)?.signature === run.configSignature &&
        this.sourcesCurrent(run) &&
        this.inputsCurrent(run)
      );
    } catch {
      return false;
    }
  }

  close() {
    this.cancel();
  }

  async recover() {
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

  async stopRecoveredSession(run) {
    const signal = AbortSignal.timeout(8000);
    try {
      const backend = this.backend(run.agentId);
      if (backend?.signature !== run.configSignature || !backend.runner.recover)
        return;
      await withAbort(
        () =>
          backend.runner.recover(
            run.nativeSession,
            signal,
            run.workspaceId ? this.cwd(run) : undefined,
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

  cwd(run) {
    if (
      !/^[a-z\d][a-z\d_-]*$/i.test(run.agentId) ||
      !z.uuid().safeParse(run.workspaceId).success
    )
      throw Error("PROJECT_WORK_WORKSPACE_UNVERIFIED");
    return path.join(this.root, run.agentId, run.workspaceId, "files");
  }

  workspaceOwner(run) {
    return JSON.stringify([
      run.agentId,
      run.projectId,
      run.originKey,
      run.workspaceId,
      run.workspaceGeneration,
    ]);
  }

  assertWorkspace(run) {
    if (run.historyOnly || !run.workspaceGeneration)
      throw Error("PROJECT_WORK_WORKSPACE_UNVERIFIED");
    const cwd = this.cwd(run);
    const unit = path.dirname(cwd);
    const marker = path.join(unit, "owner.json");
    for (const directory of [this.root, path.dirname(unit), unit, cwd]) {
      const entry = fs.lstatSync(directory, { throwIfNoEntry: false });
      if (!entry) throw Error("PROJECT_WORK_WORKSPACE_MISSING");
      if (!entry.isDirectory())
        throw Error("PROJECT_WORK_WORKSPACE_UNVERIFIED");
    }
    if (
      !fs.lstatSync(marker, { throwIfNoEntry: false })?.isFile() ||
      fs.readFileSync(marker, "utf8") !== this.workspaceOwner(run)
    )
      throw Error("PROJECT_WORK_WORKSPACE_UNVERIFIED");
    return cwd;
  }

  prepareWorkspace(run) {
    if (run.workspaceId === run.workId || !run.parentRunId) {
      for (const dir of [this.root, path.join(this.root, run.agentId)]) {
        if (!fs.lstatSync(dir, { throwIfNoEntry: false }))
          fs.mkdirSync(dir, { mode: 0o700 });
        if (!fs.lstatSync(dir).isDirectory())
          throw Error("PROJECT_WORK_WORKSPACE_UNVERIFIED");
      }
      const cwd = this.cwd(run);
      const unit = path.dirname(cwd);
      fs.mkdirSync(unit, { mode: 0o700 });
      fs.writeFileSync(
        path.join(unit, "owner.json"),
        this.workspaceOwner(run),
        {
          flag: "wx",
          mode: 0o600,
          flush: true,
        },
      );
      fs.mkdirSync(cwd, { mode: 0o700 });
    }
    return this.assertWorkspace(run);
  }

  input(origin, id) {
    const meta = this.runtime.files.metadata(origin.agentId, id);
    if (
      !this.runtime.agent(origin.agentId).files.enabled ||
      !recallBoundary(this.runtime, origin, {
        publicOnly: true,
      }).sourcesAllowed(meta) ||
      meta.protectionUnknown ||
      meta.protectedPeerQzoneTargets?.length ||
      meta.bytes >
        Math.min(
          maxArtifactBytes,
          this.runtime.agent(origin.agentId).files.maxBytes,
        )
    )
      throw Error("RECALL_SOURCE_NOT_ALLOWED");
    return meta;
  }

  inputsCurrent(run) {
    try {
      // Follow saved grants explicitly. Calling the general file authorizer
      // here would resolve a result back through its own content hash.
      const visiting = new Set();
      const checked = new Set();
      const pending = [{ run, leaving: false }];
      while (pending.length) {
        const { run: current, leaving } = pending.pop();
        if (leaving) {
          visiting.delete(current.workId);
          checked.add(current.workId);
          continue;
        }
        if (checked.has(current.workId)) continue;
        if (visiting.has(current.workId)) return false;
        visiting.add(current.workId);
        pending.push({ run: current, leaving: true });
        if (!Array.isArray(current.inputReceipts)) return false;
        for (const {
          fileId,
          sourceKeys,
          sources,
          grantRunId,
        } of current.inputReceipts) {
          const meta = this.input(current.origin, fileId);
          const legacy = !Array.isArray(sourceKeys);
          const admitted = legacy
            ? meta.sources.findIndex(
                (_, i) => hash(meta.sources.slice(0, i + 1)) === sources,
              )
            : -1;
          const currentKeys = new Set(meta.sources.map(hash));
          if (
            legacy
              ? admitted < 0 && hash([]) !== sources
              : !sourceKeys.every((key) => currentKeys.has(key))
          )
            return false;
          const legacyGrants = legacy
            ? meta.sources
                .slice(0, admitted + 1)
                .filter(({ kind }) => kind === "project-work")
                .map(({ runId }) => runId)
            : [];
          const grants = grantRunId ? [grantRunId] : legacyGrants;
          if (grants.length) {
            const producer = this.store
              .deliveries(current.agentId, fileId)
              .filter((entry) => grants.includes(entry.runId))
              .map((entry) => this.deliveryRun(current.origin, entry, false))
              .find(Boolean);
            if (!producer) return false;
            pending.push({ run: producer, leaving: false });
          }
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  materialize(run, cwd) {
    const r = this.runtime;
    if (!this.canRun(run)) throw Error("PROJECT_WORK_DENIED");
    const inputs = [];
    if (run.inputs.length) {
      const dir = path.join(cwd, `inputs-${run.workId}`);
      fs.mkdirSync(dir, { mode: 0o700 });
      for (const id of [...new Set(run.inputs)]) {
        const { meta, buffer } = r.files.read(
          run.agentId,
          id,
          maxArtifactBytes,
        );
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
    if (signal.aborted || !this.canRun(run)) return this.finish(run, "stopped");
    const cwd = this.cwd(run);
    const running = {
      ...run,
      state: "running",
      startedAt: this.runtime.now(),
      ...(run.deadline && { executionStartedAt: null }),
    };
    if (!this.store.update(running, { from: run.state, occupied: true }))
      return;
    const active = this.active.get(run.workId);
    if (active) active.run = running;
    let timedOut = false;
    const timeout = setTimeout(
      () => {
        timedOut = true;
        controller.abort();
      },
      run.deadline
        ? Math.max(
            1,
            Math.min(this.timeoutMs, run.deadline - this.runtime.now()),
          )
        : this.timeoutMs,
    );
    timeout.unref();
    let started = false;
    let result;
    let before;
    let errorCode;
    let resetSession = false;
    let unconfirmedStop;
    const checks = [];
    try {
      this.prepareWorkspace(run);
      const inputs = this.materialize(run, cwd);
      before = observeWorkspace(cwd);
      const options = {
        workId: run.workId,
        agentId: run.agentId,
        attempt: run.attempt,
        conversation: `${PROJECT_WORK_PREFIX}${run.workId}`,
        cwd: fs.realpathSync(cwd),
        inputs,
        instruction: run.instruction,
        signal,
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
      const safe =
        previous &&
        this.store
          .workspaceRuns(run)
          .find(
            (prior) => prior.session && !prior.occupied && !prior.historyOnly,
          );
      let session =
        safe?.configSignature === signature ? safe.session : undefined;
      resetSession =
        (previous && previous.workspaceId !== run.workspaceId) ||
        (!!safe && !session);
      if (run.deadline) {
        running.executionStartedAt = this.runtime.now();
        if (
          !this.store.update(running, { from: running.state, occupied: true })
        )
          throw Error("PROJECT_WORK_DENIED");
      }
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
      if (started && run.deadline) {
        running.executionFinishedAt = Math.min(
          this.runtime.now(),
          run.deadline,
        );
        this.store.update(running, { from: running.state, occupied: true });
      }
    }
    if (started) {
      const stopping = unconfirmedStop ?? stopRunner(runner, running);
      if (unconfirmedStop || !(await waitForStop(stopping))) {
        this.finish(running, "interrupted", {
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
              this.assertWorkspace(run);
              const after = observeWorkspace(cwd);
              const changes = workspaceChanges(before, after);
              const candidates = result.artifacts?.length
                ? result.artifacts
                : [...after.keys()].filter(
                    (name) =>
                      after.get(name) !== before.get(name) &&
                      mentioned(result.text, name),
                  );
              const summary =
                result.summary && !containsCredential(result.summary)
                  ? result.summary.replace(/\s+/g, " ").slice(0, 300)
                  : "工作完成。";
              this.finish(running, "done", {
                candidates,
                changes,
                checks,
                summary,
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
      failed: "工作未能完成。",
      interrupted: "工作已中断，原目录保留。继续会开启新的工作区。",
    };
    const { candidates = [], ...details } = result;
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
      // Reserve the terminal transition before writing any artifact. Orphan
      // content after a failed transaction has a marker but no delivery grant.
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
          if (relativePath.startsWith("inputs-") && relativePath.includes("/"))
            throw Error("FILE_PATH_DENIED");
          if (finished.artifacts.length >= maxArtifacts)
            throw Error("PROJECT_WORK_ARTIFACT_LIMIT");
          const policy = r.agent(run.agentId).files;
          const snapshot = r.files.snapshot(
            this.cwd(run),
            relativePath,
            Math.min(maxArtifactBytes, policy.maxBytes),
          );
          name = snapshot.name;
          meta = r.files.put(
            run.agentId,
            snapshot.buffer,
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
        if (!finished.artifacts.some((entry) => entry.fileId === meta.fileId))
          this.store.addDelivery({
            ...delivery,
            agentId: run.agentId,
            runId: run.workId,
            origin: run.origin,
          });
        finished.artifacts.push(delivery);
      }
      if (artifactFailures.length) finished.artifactFailures = artifactFailures;
      if (candidates.length && !finished.artifacts.length) {
        finished.state = "failed";
        finished.summary = "工作完成，但附件未能登记。";
      }
      this.store.update(finished, { from: state, occupied: false });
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
    if (updated) this.registerResult(finished);
  }

  registerResult(run) {
    if (run.deliveryState !== "pending") return;
    const r = this.runtime;
    const registered = r.memory.transaction(() => {
      const latest = this.store.get(run.agentId, run.workId);
      if (latest?.deliveryState !== "pending") return false;
      const authorised = this.resultAllowed(latest);
      const conversation = inboxConversation(run.origin);
      if (authorised && conversation) {
        const memory = r.memory.bind(run.agentId);
        const state = memory.state(conversation);
        state.projectWorkInbox = [
          ...new Set([...(state.projectWorkInbox ?? []), run.workId]),
        ];
        memory.setState(conversation, state);
      }
      const updated = this.store.update(
        { ...latest, deliveryState: authorised ? "registered" : "withheld" },
        { from: latest.state, occupied: false },
      );
      return updated && authorised;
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
        run.deliveryState !== "registered" ||
        !this.resultAllowed(run)
      )
        return [];
      if (ctx.conversation === subjectConversation)
        return [
          {
            id,
            projectId: run.projectId,
            state: run.state,
            summary:
              run.origin.channel === "world"
                ? run.state === "done"
                  ? "现场交给我的作品做好了。"
                  : "现场交给我的工作已结束。"
                : run.summary,
          },
        ];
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
  // Han prose need not be separated by spaces. A separator in a longer path
  // or an extension still prevents a match with just the basename.
  const pathChar = String.raw`[\p{L}\p{N}._:/\\%~-]`;
  const boundary = `(?<![/\\\\]\\p{Script=Han}+)(?:(?<=\\p{Script=Han})|(?<!${pathChar}))`;
  return new RegExp(
    `${boundary}(?:\\./)?${RegExp.escape(name)}(?:(?=\\p{Script=Han})|(?!${pathChar})|(?=\\.(?:\\s|$)))`,
    "u",
  ).test(text);
}
