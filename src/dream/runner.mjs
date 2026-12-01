// @ts-check
import { cognitionEvidenceLineage } from "./lineage.mjs";
import { commitStory } from "./story.mjs";
import { dreamDaily, dreamPaused } from "./scheduler.mjs";
import { setImmediate } from "node:timers/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { resolveFunctionalAgent } from "../core/functional-agents.mjs";
import { resolveFunctionalContract } from "../core/functional-contracts.mjs";
import { prepared } from "../core/recall-boundary.mjs";
import { knownErrorCodes } from "../core/error-codes.mjs";
import {
  DREAM_LIST,
  DREAM_SUBMIT,
  DREAM_STORY,
  isDreamKind,
} from "../tools/names.mjs";
import {
  dreamEvidenceId,
  readDreamEvidence,
  recordDreamSources,
  cognitivePartitions,
  dreamSources,
  visibleSource,
} from "./source-filter.mjs";
import {
  commitDream,
  failDream,
  listCognitions,
  planDreamPatch,
  recoverDreamRuns,
  startDream,
  storedEvidence,
  visibleCognitionEvidence,
} from "./store.mjs";

/** @typedef {{signal?:AbortSignal,idempotencyKey?:string,mode?:"nap"|"deep"|"long"|"imaginative",trigger?:"manual"|"idle"|"rhythm-sleep"|"rest"|"threshold",queuedId?:string}} RunOptions */
/** @typedef {import("./store.mjs").Snapshot} Snapshot */
/** @typedef {import("./source-filter.mjs").DreamSource} Source */

export class DreamRunner {
  /** @type {Map<string, object>} */
  #active = new Map();
  /** @type {Map<string,{id:string,mode:"nap"|"deep"|"long"|"imaginative"}>} */
  #manual = new Map();
  /** @type {WeakMap<object, {snapshot:Snapshot,patch?:unknown, acknowledgeStory:()=>void}>} */
  #invocations = new WeakMap();

  /** @param {any} runtime */
  constructor(runtime) {
    this.runtime = runtime;
    recoverDreamRuns(runtime.memory.db, runtime.now());
  }

  /** @param {string} agentId */
  busy(agentId) {
    return this.#active.has(agentId) || this.#manual.has(agentId);
  }

  get concurrency() {
    return Math.min(
      ...this.runtime.config.agents
        .filter(
          (/** @type {any} */ role) =>
            role.dream.enabled &&
            (role.dream.cognitive.enabled || role.dream.imaginative.enabled),
        )
        .map(
          (/** @type {any} */ role) => role.dream.budget.maxGlobalConcurrency,
        ),
    );
  }

  get backgroundSlot() {
    return this.#active.size < this.concurrency && this.#manual.size === 0;
  }

  /** @param {string} agentId @param {"nap"|"deep"|"long"|"imaginative"} mode */
  trigger(agentId, mode) {
    const runtime = this.runtime,
      role = runtime.agent(agentId),
      db = runtime.memory.db;
    if (
      !role.dream.enabled ||
      !(mode === "imaginative"
        ? role.dream.imaginative.enabled
        : role.dream.cognitive.enabled) ||
      dreamPaused(runtime, role)
    )
      throw Error("DREAM_DISABLED");
    const blockers = runtime.blockers(role, "@dream", {
      runtimeKind: "dream-cognitive",
    });
    if (blockers.length) throw Error(blockers[0]);
    if (this.busy(agentId)) throw Error("DREAM_ALREADY_RUNNING");
    const daily = dreamDaily(runtime, role);
    if (
      daily.used >= role.dream.budget.maxRunsPerDay ||
      (mode === "imaginative" &&
        daily.imaginativeUsed >= role.dream.imaginative.dailyMax)
    )
      throw Error("DREAM_BUDGET_EXCEEDED");
    const id = randomUUID(),
      time = new Date(runtime.now()).toISOString();
    prepared(
      db,
      `INSERT INTO dream_runs(run_id,agent_id,mode,trigger,idempotency_key,status,snapshot_version,cursor_start,cursor_end,prompt_version,created_at)
      VALUES(?,?,?,'manual',?,'QUEUED',0,0,0,'1',?)`,
    ).run(id, agentId, mode, id, time);
    this.#manual.set(agentId, { id, mode });
    this.drainManual();
    return {
      runId: id,
      status: prepared(db, "SELECT status FROM dream_runs WHERE run_id=?").get(
        id,
      )?.status,
    };
  }

  /** @param {string} agentId */
  pause(agentId) {
    const runtime = this.runtime;
    const pending = this.#manual.get(agentId);
    if (pending) {
      this.#manual.delete(agentId);
      failDream(
        runtime.memory.db,
        pending.id,
        "CANCELLED",
        "DREAM_DISABLED",
        runtime.now(),
      );
    }
    for (const ctx of runtime.capabilities.values())
      if (isDreamKind(ctx.runtimeKind) && ctx.agentId === agentId)
        ctx.controller.abort(Error("DREAM_DISABLED"));
  }

  drainManual() {
    const runtime = this.runtime;
    if (
      runtime.closed ||
      runtime.maintenance.active ||
      runtime.config.globalPaused ||
      runtime.config.mode !== "live"
    )
      return;
    for (const [agentId, pending] of this.#manual) {
      if (this.#active.size >= this.concurrency) break;
      this.#manual.delete(agentId);
      void this.run(agentId, {
        mode: pending.mode,
        queuedId: pending.id,
      }).catch((/** @type {unknown} */ error) => {
        const code =
          error instanceof Error && knownErrorCodes.has(error.message)
            ? error.message
            : "DREAM_INTERRUPTED";
        failDream(
          runtime.memory.db,
          pending.id,
          "CANCELLED",
          code,
          runtime.now(),
        );
      });
    }
  }

  /** @param {string} agentId @param {RunOptions} [options] */
  run(agentId, options) {
    return this.runtime.trackWork(this.execute(agentId, options));
  }

  /** @param {string} agentId @param {RunOptions} [options] */
  async execute(
    agentId,
    { signal, idempotencyKey, mode = "nap", trigger = "manual", queuedId } = {},
  ) {
    const runtime = this.runtime;
    const role = runtime.agent(agentId);
    const kind =
      mode === "imaginative" ? "dream-imaginative" : "dream-cognitive";
    const profile = resolveFunctionalAgent(
      role,
      "@dream",
      kind,
      runtime.config,
    );
    if (
      !profile ||
      (profile.kind !== "dream-cognitive" &&
        profile.kind !== "dream-imaginative")
    )
      throw Error("DREAM_DISABLED");
    const config = runtime.config;
    const { definition, backend } = profile;
    const controller = new AbortController();
    const deadline = Date.now() + definition.timeoutMs;
    const current = () => {
      controller.signal.throwIfAborted();
      if (Date.now() >= deadline) throw Error("DREAM_INTERRUPTED");
      if (config !== runtime.config) throw Error("DREAM_INTERRUPTED");
      if (dreamPaused(runtime, role)) throw Error("DREAM_DISABLED");
      const blockers = runtime.blockers(role, "@dream", ctx);
      if (blockers.length) throw Error(blockers[0]);
    };
    const ctx = {
      runtimeKind: kind,
      agentId,
      conversation: "@dream",
      functionalAgent: profile,
      controller,
      expires: deadline,
      assertCurrent: current,
      token: randomBytes(32).toString("base64url"),
      inputEpoch: randomUUID(),
      allowedTools: definition.tools,
      privateRead: new Set(),
      fingerprints: new Map(),
      maxOps: role.dream.cognitive.maxOpsPerRun,
      requiresInputSubmission: true,
      grants: new Set(),
    };
    signal?.throwIfAborted();
    current();
    if (!["nap", "deep", "long", "imaginative"].includes(mode))
      throw Error("DREAM_MODE_MISMATCH");
    if (this.busy(agentId)) throw Error("DREAM_ALREADY_RUNNING");
    if (idempotencyKey) {
      const previous = prepared(
        runtime.memory.db,
        "SELECT run_id,status FROM dream_runs WHERE agent_id=? AND idempotency_key=?",
      ).get(agentId, idempotencyKey);
      if (previous) return { status: previous.status, runId: previous.run_id };
    }
    const daily = dreamDaily(runtime, role);
    if (
      this.#active.size >= this.concurrency ||
      (!queuedId && !this.backgroundSlot) ||
      daily.used >= role.dream.budget.maxRunsPerDay ||
      (mode === "imaginative" &&
        daily.imaginativeUsed >= role.dream.imaginative.dailyMax)
    )
      throw Error("DREAM_BUDGET_EXCEEDED");
    const { previous, snapshot } = startDream(runtime, agentId, {
      backendId: definition.backendId,
      model: definition.model,
      batchSize: role.dream.cognitive.maxEventsPerBatch,
      idempotencyKey,
      mode,
      trigger,
      queuedId,
    });
    if (previous) return { status: previous.status, runId: previous.run_id };
    let acknowledgeStory = () => {};
    const storyReceipt =
      mode === "imaginative"
        ? new Promise((resolve) => {
            acknowledgeStory = () => resolve(undefined);
          })
        : null;
    const invocation = {
      snapshot,
      patch: /** @type {unknown} */ (undefined),
      acknowledgeStory,
    };
    this.#active.set(agentId, invocation);
    this.#invocations.set(ctx, invocation);
    runtime.capabilities.set(ctx.token, ctx);
    const abort = () => controller.abort(Error("DREAM_INTERRUPTED"));
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, definition.timeoutMs);
    const stopped = new Promise((_, reject) => {
      controller.signal.addEventListener(
        "abort",
        () => reject(Error("DREAM_INTERRUPTED")),
        { once: true },
      );
    });
    const execute = async () => {
      const lease = backend.functionalAgentOnly
        ? runtime.backendConnections.acquireFunctionalBackend(role, definition)
        : null;
      const adapter =
        lease?.backend ??
        runtime.backendFactory(
          {
            ...backend,
            model: definition.model,
            effort: definition.effort,
            toolServers: [],
          },
          role,
        );
      if (!lease && backend.type === "dsh")
        adapter.reservedEndpoint = (/** @type {string} */ url) =>
          runtime.backendConnections.reservedEndpoint(url);
      try {
        const contract = resolveFunctionalContract(profile);
        await adapter.run({
          ...contract.createExchange(runtime, ctx, { profile, snapshot, mode }),
          onUsage: (
            /** @type {{source:string,contextTokens:number,cumulativeTokens?:number}} */ usage,
          ) => {
            if (
              controller.signal.aborted ||
              !["measured", "estimated"].includes(usage.source) ||
              !Number.isFinite(usage.contextTokens) ||
              usage.contextTokens < 0
            )
              return;
            const current = {
              source: usage.source,
              contextTokens: usage.contextTokens,
              ...(Number.isFinite(usage.cumulativeTokens) && {
                cumulativeTokens: usage.cumulativeTokens,
              }),
            };
            prepared(
              runtime.memory.db,
              "UPDATE dream_runs SET usage_json=? WHERE run_id=? AND status='RUNNING'",
            ).run(JSON.stringify(current), snapshot.runId);
          },
          signal: controller.signal,
          ...(lease && { modelSelection: lease.modelSelection }),
        });
        // The MCP relay can acknowledge its final stdout frame just after
        // the model reports completion. Keep the capability until both settle.
        if (storyReceipt && invocation.patch)
          await Promise.race([storyReceipt, stopped]);
      } finally {
        if (lease) await lease.release();
        else await adapter.close?.();
      }
    };
    const native = runtime.trackWork(execute()).finally(() => {
      this.#active.delete(agentId);
      this.drainManual();
    });
    try {
      await Promise.race([native, stopped]);
      current();
      if (!invocation.patch) throw Error("DREAM_INVALID_PATCH");
      return mode === "imaginative"
        ? commitStory(
            runtime,
            snapshot,
            /** @type {import("./story.mjs").StoryPatch} */ (invocation.patch),
          )
        : commitDream(runtime, snapshot, invocation.patch, ctx);
    } catch (error) {
      const code =
        error instanceof Error && knownErrorCodes.has(error.message)
          ? error.message
          : "DREAM_INTERRUPTED";
      const status =
        signal?.aborted || dreamPaused(runtime, role) ? "CANCELLED" : "FAILED";
      failDream(runtime.memory.db, snapshot.runId, status, code, runtime.now());
      return { status, runId: snapshot.runId, errorCode: code };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      abort();
      this.#invocations.delete(ctx);
      runtime.closeFunctionalContext(ctx);
    }
  }

  /** @param {any} ctx @param {string} name @param {any} args */
  async call(ctx, name, args) {
    const runtime = this.runtime;
    runtime.assertActive(ctx);
    const invocation = this.#invocations.get(ctx);
    if (!invocation) throw Error("FUNCTIONAL_AGENT_STALE");
    if (ctx.backendInputEpoch !== ctx.inputEpoch)
      throw Error("BACKEND_INPUT_NOT_SUBMITTED");
    const { snapshot } = invocation;
    if (ctx.runtimeKind === "dream-imaginative") {
      if (name !== DREAM_STORY) throw Error("TOOL_DISABLED");
      if (invocation.patch)
        throw Error("FUNCTIONAL_AGENT_RESULT_ALREADY_SUBMITTED");
      invocation.patch = args;
      const accepted = { status: "accepted" };
      runtime.stageToolOutput(ctx, accepted, [
        {
          value: accepted,
          expected: accepted,
          commit: invocation.acknowledgeStory,
        },
      ]);
      return accepted;
    }
    const sources = dreamSources(runtime, ctx, snapshot.cursorEnd);
    if (name === DREAM_SUBMIT) {
      if (invocation.patch)
        throw Error("FUNCTIONAL_AGENT_RESULT_ALREADY_SUBMITTED");
      planDreamPatch(runtime, snapshot, args, ctx);
      invocation.patch = args;
      return { status: "accepted" };
    }
    if (name === DREAM_LIST) {
      const db = runtime.memory.db;
      const list = () => {
        const detailed = Boolean(args.correctionId || args.query?.trim());
        const limit = detailed
          ? Math.min(args.limit ?? 4, 6)
          : (args.limit ?? 10);
        const correction = args.correctionId
          ? reviewCorrection(db, sources, snapshot.agentId, args.correctionId)
          : null;
        const rows = correction
          ? listCorrectionCognitions(db, snapshot.agentId, correction.refs, {
              ...args,
              limit: limit + 1,
            })
          : listCognitions(db, snapshot.agentId, { ...args, limit: limit + 1 });
        const selected = rows
          .slice(0, limit)
          .filter((row) => visibleCognitionEvidence(db, row, sources.read));
        return {
          items: selected.map((row) => ({
            id: row.id,
            version: row.version,
            scopeId: row.scope_id,
            category: row.category,
            subjectKey: row.subject_key,
            content: row.content,
            epistemicStatus: row.epistemic_status,
            confidence: row.confidence,
            importance: row.importance,
            status: row.status,
            fromPrivate: !!row.from_private,
            ...(detailed && reviewCognition(db, sources, row)),
          })),
          ...(correction && { correction: correction.visible }),
          nextOffset: rows.length > limit ? (args.offset ?? 0) + limit : null,
        };
      };
      const result = list();
      runtime.stageToolOutput(ctx, result, [
        {
          value: result,
          expected: result,
          current: () => {
            runtime.assertActive(ctx);
            return isDeepStrictEqual(result, list());
          },
        },
      ]);
      return result;
    }

    /** @param {Source[]} records @param {object} result @param {boolean} [pinned] */
    const present = (records, result, pinned = false) => {
      /** @param {Source} item */
      const current = (item) =>
        item.fingerprint ===
        sources.read(item.id, pinned ? item.revision : undefined)?.fingerprint;
      runtime.stageToolOutput(ctx, result, [
        {
          value: result,
          expected: JSON.parse(JSON.stringify(result)),
          current: () => {
            runtime.assertActive(ctx);
            return records.every(current);
          },
          commit: () => recordDreamSources(ctx, records, pinned),
        },
      ]);
      return result;
    };
    /** @param {string} id */
    const read = (id) => {
      const item = readDreamEvidence(sources.read, id);
      if (!item)
        throw Error(
          item === null
            ? "RECALL_SOURCE_NOT_ALLOWED"
            : "DREAM_EVIDENCE_NOT_FOUND",
        );
      return item;
    };
    if (name === "memory_read") {
      const item = read(args.id);
      const offset = args.offset ?? 0,
        end = offset + (args.maxChars ?? 1600);
      return present(
        end > offset && offset < item.text.length ? [item] : [],
        {
          ...visibleSource(item, 0),
          text: item.text.slice(offset, end),
          offset,
          truncated: end < item.text.length,
          nextOffset: end < item.text.length ? end : null,
        },
        args.id !== item.id,
      );
    }
    if (name === "memory_related") {
      const source = read(args.id);
      if (source.type !== "event") return { anchorId: source.id, items: [] };
      const related = runtime.memory
        .bind(snapshot.agentId)
        .related(args, "@dream");
      const pairs = related.items.flatMap(
        (
          /** @type {{record:{id:string},links?:{toId:string|null,relation:string}[]}} */ item,
        ) => {
          const record = sources.read(item.record.id);
          if (!record) return [];
          const links = (item.links || [])
            .filter(({ toId }) => toId && sources.read(toId))
            .map(({ toId, relation }) => ({ toId, relation }));
          return [
            { record, visible: { ...visibleSource(record, 400), links } },
          ];
        },
      );
      return present(
        pairs.map((/** @type {{record:Source}} */ item) => item.record),
        {
          anchorId: source.id,
          items: pairs.map(
            (/** @type {{visible:object}} */ item) => item.visible,
          ),
          nextAfterSeq:
            related.nextAfterSeq <= snapshot.cursorEnd.events
              ? related.nextAfterSeq
              : null,
        },
      );
    }
    if (name !== "memory_search") throw Error("TOOL_DISABLED");
    const needle = (args.query ?? "").toLowerCase();
    const limit = args.limit ?? 10,
      offset = args.offset ?? 0;
    /** @type {Source[]} */
    const matches = [];
    let seen = 0;
    for (const partition of cognitivePartitions(runtime)) {
      let after = 0;
      const batchSize = 50;
      for (;;) {
        let count = 0;
        for (const { item, seq } of sources.scan(
          partition,
          after,
          batchSize,
          needle,
        )) {
          count++;
          after = seq;
          if (
            !item ||
            (args.scopeId &&
              !item.sourceScopes.includes(args.scopeId) &&
              item.scopeId !== args.scopeId)
          )
            continue;
          if (seen++ < offset) continue;
          matches.push(item);
          if (matches.length > limit) break;
        }
        if (matches.length > limit || count < batchSize) break;
        await setImmediate(undefined, { signal: ctx.controller.signal });
        runtime.assertActive(ctx);
      }
      if (matches.length > limit) break;
    }
    const shown = matches.slice(0, limit);
    return present(shown, {
      items: shown.map((item) => visibleSource(item, 400)),
      nextOffset: matches.length > limit ? offset + limit : null,
    });
  }
}

/** @typedef {ReturnType<typeof dreamSources>} DreamSources */
/** @typedef {Parameters<typeof listCognitions>[0]} Database */
/** @typedef {Parameters<typeof storedEvidence>[1]} Cognition */
/** @typedef {{id:string,type:string,revision?:number}} ReviewRef */

/** @param {Database} db @param {DreamSources} sources @param {string} agentId @param {string} id */
function reviewCorrection(db, sources, agentId, id) {
  const source = sources.read(id);
  if (source?.type !== "correction") throw Error("DREAM_EVIDENCE_NOT_FOUND");
  const record = prepared(
    db,
    "SELECT value FROM memory_corrections WHERE agent_id=? AND id=?",
  ).get(agentId, id);
  const value = JSON.parse(String(record?.value));
  const original = sources.read(value.sourceId);
  const targets = /** @type {ReviewRef[]} */ (value.targets ?? []);
  const refs = targets.filter(
    ({ type }) => type === "event" || type === "diary",
  );
  if (value.supersedes) refs.push({ id: value.supersedes, type: "correction" });
  return {
    refs,
    visible: {
      id,
      scope: String(value.scope ?? "").slice(0, 180),
      text: source.text.slice(0, 500),
      original: original
        ? { id: original.id, text: original.text.slice(0, 300) }
        : null,
    },
  };
}

/** @param {Database} db @param {string} agentId @param {ReviewRef[]} refs @param {{scopeId?:string,category?:string,status?:string,query?:string,offset?:number,limit:number}} args */
function listCorrectionCognitions(db, agentId, refs, args) {
  return /** @type {Cognition[]} */ (
    prepared(
      db,
      `WITH affected AS (
      SELECT DISTINCT e.cognition_id, e.cognition_version
      FROM json_each($refs) t
      JOIN cognition_evidence e ON e.agent_id=$agent AND e.source_id=json_extract(t.value,'$.id')
        AND e.source_type=json_extract(t.value,'$.type')
        AND (e.source_type!='diary' OR e.source_revision=json_extract(t.value,'$.revision'))
    )
    SELECT c.* FROM affected a JOIN cognitions c
      ON c.agent_id=$agent AND c.id=a.cognition_id AND c.version=a.cognition_version
    WHERE (($status IS NULL AND c.status!='archived') OR c.status=$status)
      AND ($scope IS NULL OR c.scope_id=$scope)
      AND ($category IS NULL OR c.category=$category)
      AND ($query IS NULL OR instr(lower(c.subject_key),lower($query))>0 OR instr(lower(c.content),lower($query))>0)
    ORDER BY c.importance DESC,c.updated_at DESC,c.id
    LIMIT $limit OFFSET $offset`,
    ).all({
      $agent: agentId,
      $refs: JSON.stringify(refs),
      $scope: args.scopeId ?? null,
      $category: args.category ?? null,
      $status: args.status ?? null,
      $query: args.query ?? null,
      $limit: args.limit,
      $offset: args.offset ?? 0,
    })
  );
}

/** @param {Database} db @param {DreamSources} sources @param {Cognition} row */
function reviewCognition(db, sources, row) {
  const revision = prepared(
    db,
    "SELECT reason FROM cognition_revisions WHERE agent_id=? AND cognition_id=? AND version=?",
  ).get(row.agent_id, row.id, row.version);
  const refs = storedEvidence(db, row);
  const result = {
    reason: String(revision?.reason ?? "").slice(0, 300),
    evidenceIds: refs
      .slice(0, 8)
      .map((ref) => dreamEvidenceId(ref.source_id, ref.source_revision)),
  };
  const { groups, mixed, partial } = cognitionEvidenceLineage(
    sources,
    refs.slice(0, 4),
  );
  const roots = [
    ...groups.map(({ root }) => root),
    ...mixed.flatMap(({ roots }) => roots),
    ...partial.flatMap(({ roots }) => roots),
  ];
  const eventIds = [
    ...new Set(
      roots.filter(({ type }) => type === "event").map(({ id }) => id),
    ),
  ].slice(0, 2);
  return {
    ...result,
    originals: eventIds.flatMap((id) => {
      const source = sources.read(id);
      return source ? [{ id, text: source.text.slice(0, 200) }] : [];
    }),
  };
}
