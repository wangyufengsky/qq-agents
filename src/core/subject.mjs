import { recovery, reserve, settle } from "./stamina.mjs";
import { WORLD } from "./world-scope.mjs";
import { dispatchWorldProposalFeedback } from "./world-proposal-dispatch.mjs";
import { DESKTOP_CONVERSATION } from "../home/desktop-decision.mjs";
import { needsSubjectReview } from "./subject-inbox-sources.mjs";
import { refreshAgentRhythm, rhythmStatus, sleepWindow } from "./rhythm.mjs";
import {
  roleRest,
  settleRoleRest,
  subjectInboxEnabled,
  subjectEnabled,
} from "./role-rest.mjs";
import { randomUUID } from "node:crypto";
import { residentLifeMode } from "../gaia/life-policy.mjs";
import { resolveFunctionalAgent } from "./functional-agents.mjs";
import { allowed, inSilence } from "./config.mjs";
import { SUBJECT } from "./lifecycle.mjs";
import { freezeEvidence } from "../memory/evidence.mjs";
import { mergeProtection } from "../memory/protection.mjs";
import { contextProtection, trackMindRecords } from "./protected-mind.mjs";
import { recallBoundary } from "./recall-boundary.mjs";
import { liveInput } from "./live-input.mjs";
const terminal = new Set([
  "completed",
  "cancelled",
  "expired",
  "failed",
  "unknown",
]);
const norm = (s) => s.trim().toLocaleLowerCase().replace(/\s+/g, " ");
export class SubjectCoordinator {
  constructor(runtime) {
    this.runtime = runtime;
    for (const a of runtime.config.agents) {
      const m = runtime.memory.bind(a.id);
      const state = m.state(SUBJECT);
      if (state.activityCursor === undefined) {
        const pending = (state.opportunities || [])
          .map(
            (o) =>
              m.db
                .prepare("SELECT seq FROM events WHERE agent_id=? AND id=?")
                .get(a.id, o.id)?.seq,
          )
          .filter(Number.isSafeInteger);
        const latest =
          m.db
            .prepare("SELECT MAX(seq) AS seq FROM events WHERE agent_id=?")
            .get(a.id).seq || 0;
        m.setState(SUBJECT, {
          ...state,
          activityCursor: pending.length ? Math.min(...pending) - 1 : latest,
          opportunities: undefined,
        });
      }
      m.store.transaction(() => {
        const contacts = [];
        for (const original of m.identity.list("intentions")) {
          let i = original;
          if (!Number.isSafeInteger(i.createdAfterSeq))
            i = this.save(a.id, {
              ...i,
              createdAfterSeq: Number.isSafeInteger(i.handoffSeq)
                ? i.handoffSeq
                : this.incomingCeiling(a.id, i.target),
              creationBaselineOrigin: "legacy-recovery",
            });
          const delivery = m.delivery("intent:" + i.id);
          if (delivery && !i.reminder) {
            const at =
              i.contactChargedAt ??
              (Date.parse(delivery.created_at) || runtime.now());
            i = this.save(a.id, { ...i, contactChargedAt: at });
            contacts.push(at);
            const target = m.state(i.target);
            m.setState(i.target, {
              ...target,
              proactiveCooldownUntil: Math.max(
                target.proactiveCooldownUntil || 0,
                at +
                  (i.expectsResponse
                    ? a.subject.unansweredCooldownMs
                    : a.subject.contactCooldownMs),
              ),
              replyCheckAt:
                Math.max(
                  target.proactiveCooldownUntil || 0,
                  at +
                    (i.expectsResponse
                      ? a.subject.unansweredCooldownMs
                      : a.subject.contactCooldownMs),
                ) > runtime.now()
                  ? null
                  : target.replyCheckAt,
            });
          }
          if (["handedoff", "selected"].includes(i.status)) {
            this.transition(
              a.id,
              i,
              delivery
                ? delivery.status === "sent"
                  ? i.expectsResponse
                    ? "awaiting-response"
                    : "completed"
                  : delivery.status === "failed"
                    ? "failed"
                    : "unknown"
                : "waiting",
              "process-recovery",
              {
                eligibleAt:
                  runtime.now() +
                  (i.reminder ? 0 : a.subject.contactCooldownMs),
                ...(delivery
                  ? {
                      deliveryId: delivery.request_id,
                      sentAt:
                        delivery.status === "sent"
                          ? Date.parse(delivery.updated_at)
                          : null,
                    }
                  : {}),
              },
            );
          }
        }
        const subject = m.state(SUBJECT);
        // The process owns at most one autonomous turn per role. An interrupted
        // turn did not complete, even if its input was already acknowledged.
        if (subject.stamina?.pending)
          settle(
            recovery(a, m, subject, runtime.now()).stamina,
            undefined,
            a.subject.staminaRules,
          );
        m.setState(SUBJECT, {
          ...subject,
          contacts: contacts.filter((t) => t > runtime.now() - 86400000),
          lastContactAt: Math.max(subject.lastContactAt || 0, ...contacts),
        });
      });
    }
  }
  memory(id) {
    return this.runtime.memory.bind(id);
  }
  incomingCeiling(id, conversation) {
    return (
      this.memory(id)
        .db.prepare(
          "SELECT MAX(seq) AS seq FROM events WHERE agent_id=? AND conversation=? AND direction='in'",
        )
        .get(id, conversation).seq || 0
    );
  }
  contactOpportunity(a, target, item) {
    const r = this.runtime,
      m = this.memory(a.id),
      s = m.state(SUBJECT),
      now = r.now();
    return (
      this.internalAllowed(a) &&
      !roleRest(r, a) &&
      !r.subjectInbox.focus(a) &&
      rhythmStatus(r, a, true).state !== "sleeping" &&
      this.targetAllowed(a, target) &&
      r.writable(a, target) &&
      !!r.transports.get(a.connectionId)?.connected &&
      (item?.reminder
        ? item.reminder.wakeStartedAt != null &&
          !r.subjectExecution.busy(a.id) &&
          this.reminderAllowed(a, item)
        : (m.state(target).proactiveCooldownUntil || 0) <= now &&
          (s.lastContactAt || 0) + a.subject.contactCooldownMs <= now &&
          (s.contacts || []).filter((t) => t > now - 86400000).length <
            a.subject.maxContactsPerDay)
    );
  }
  save(id, value) {
    return this.memory(id).identity.put("intentions", value);
  }
  enabled(a, worldLife = false) {
    return (
      subjectEnabled(a) ||
      (worldLife &&
        this.lifeAvailable(a) &&
        residentLifeMode(this.runtime.config.gaia, a.id) === "world")
    );
  }
  refill(a) {
    const m = this.memory(a.id),
      state = m.state(SUBJECT);
    recovery(a, m, state, this.runtime.now());
    m.setState(SUBJECT, state);
  }
  reviewCandidates(m, now) {
    return m.identity
      .list("self_candidates")
      .filter(
        (c) =>
          ["pending", "observing"].includes(c.status) && c.reviewAfter <= now,
      )
      .map((c) => c.id);
  }
  opportunityEntry(a, state, worldOnly = false) {
    const { idleEntry, normalCost } = a.subject.staminaRules;
    if (
      !worldOnly &&
      (state.nextCheckNote ||
        this.pendingActivities(a.id) ||
        this.reviewCandidates(this.memory(a.id), this.runtime.now()).length)
    )
      return normalCost;
    return this.runtime.gaiaLife.hasDueSchedule(a, !worldOnly)
      ? normalCost
      : idleEntry;
  }
  checkStatus(a, worldLife = false) {
    const r = this.runtime,
      now = r.now(),
      m = this.memory(a.id),
      s = m.state(SUBJECT);
    const stamina = recovery(a, m, s, now).status();
    m.setState(SUBJECT, s);
    const worldOnly = worldLife && !this.enabled(a);
    const entry = this.opportunityEntry(a, s, worldOnly);
    const dueAt = Math.max(
      worldOnly
        ? (m.state(WORLD).worldAutonomyAt ?? now)
        : (s.nextCheckAt ?? now + a.subject.intervalMs),
      entry === stamina.idleEntry ? stamina.idleReadyAt : stamina.readyAt,
      stamina.restUntil,
    );
    const nextEligibleAt = sleepWindow(a.behavior, dueAt)?.end ?? dueAt;
    let state;
    if (r.closed || r.config.mode !== "live") state = "inactive";
    else if (!this.enabled(a, worldLife)) state = "disabled";
    else if (r.config.globalPaused || a.paused) state = "paused";
    else if (
      !worldLife &&
      !a.subject.offlineReview &&
      !r.transports.get(a.connectionId)?.connected
    )
      state = "offline";
    else if (!a.subject.reviewInSilence && inSilence(a, r.clock()))
      state = "silenced";
    else if (r.backendConnections.blocked.has(a.id)) state = "recovering";
    else if (r.running.has(a.id + "|" + SUBJECT)) state = "running";
    else if (r.running.has(a.id + "|" + WORLD)) state = "world-running";
    else if (stamina.recoveryMode !== "awake") state = stamina.recoveryMode;
    else if (roleRest(r, a)) state = "rest-pending";
    else if (stamina.amount < stamina.normalCost) state = "depleted";
    else state = nextEligibleAt > now ? "waiting" : "due";
    return {
      state,
      ...stamina,
      entry,
      worldOnly,
      nextEligibleAt: [
        "depleted",
        "waiting",
        "due",
        "sleeping",
        "resting",
      ].includes(state)
        ? nextEligibleAt
        : null,
    };
  }
  scheduleNextWake(ctx, { minutes, note }) {
    const r = this.runtime,
      a = r.assertActive(ctx);
    if (ctx.conversation !== SUBJECT) throw Error("TOOL_DISABLED");
    r.assertSafeOutput(ctx, note);
    const m = this.memory(a.id),
      state = m.state(SUBJECT),
      nextCheckAt = r.now() + minutes * 60000;
    m.setState(SUBJECT, { ...state, nextCheckAt, nextCheckNote: note });
    return { nextCheckAt };
  }
  canAct(a, minimum = a.subject.staminaRules.normalCost) {
    const m = this.memory(a.id),
      state = m.state(SUBJECT);
    if (state.stamina?.pending) return false;
    // The scheduler polls each second. Only a shortfall needs a projection.
    return (
      !state.stamina ||
      state.stamina.amount >= minimum ||
      recovery(a, m, state, this.runtime.now()).stamina.amount >= minimum
    );
  }
  reserveStamina(
    a,
    kind,
    minimum = a.subject.staminaRules.normalCost,
    update = () => {},
  ) {
    const m = this.memory(a.id);
    const apply = () => {
      const state = m.state(SUBJECT),
        now = this.runtime.now();
      const { stamina } = recovery(a, m, state, now);
      if (!reserve(stamina, kind, minimum, a.subject.staminaRules.normalCost))
        return false;
      update(state, now);
      m.setState(SUBJECT, state);
      return true;
    };
    // Life already holds the queue's immediate transaction.
    return m.db.isTransaction ? apply() : m.store.transaction(apply);
  }
  settleStamina(a, calls) {
    const m = this.memory(a.id);
    m.store.transaction(() => {
      const state = m.state(SUBJECT);
      const current =
        this.runtime.config.agents.find((agent) => agent.id === a.id) ?? a;
      settle(
        recovery(current, m, state, this.runtime.now()).stamina,
        calls,
        a.subject.staminaRules,
      );
      m.setState(SUBJECT, state);
    });
  }
  lifeAvailable(a) {
    const r = this.runtime;
    return (
      !!residentLifeMode(r.config.gaia, a.id) &&
      a.tools.includes("gaia_observe") &&
      (resolveFunctionalAgent(a, SUBJECT)?.definition.tools?.includes(
        "gaia_observe",
      ) ??
        true)
    );
  }
  // A turn already paid for by another source does not compete with future notes.
  canReadExhibitionTodos(a, ctx) {
    const r = this.runtime;
    const tools = resolveFunctionalAgent(a, ctx.conversation)?.definition.tools;
    return (
      ["gaia_observe", "gaia_act"].every(
        (tool) => a.tools.includes(tool) && (!tools || tools.includes(tool)),
      ) &&
      r.writable(a, ctx.conversation, ctx) &&
      !roleRest(r, a) &&
      rhythmStatus(r, a, false).state !== "sleeping"
    );
  }
  lifeHasPriority(a, activeContext, { persistRhythm = true } = {}) {
    const r = this.runtime;
    if (
      !this.lifeAvailable(a) ||
      !r.writable(a, SUBJECT, activeContext || { gaiaLifeId: true }) ||
      roleRest(r, a) ||
      rhythmStatus(r, a, persistRhythm).state === "sleeping" ||
      r.dreams.busy(a.id) ||
      r.games.busy(a.backendId) ||
      [...r.running.values()].some(
        (ctx) => ctx !== activeContext && ctx.agentId === a.id,
      ) ||
      [...r.capabilities.values()].some(
        (ctx) => ctx.agentId === a.id && ctx.runtimeKind === "desktop",
      )
    )
      return false;
    const mem = this.memory(a.id),
      state = mem.state(SUBJECT),
      now = r.now();
    const budget = state.gaiaLifeBudget;
    const reserved =
      activeContext?.gaiaLifeId && activeContext.gaiaLifeId === budget?.id
        ? budget
        : undefined;
    // The reservation advances the ordinary cadence. Its due note is already
    // part of this input, but a replacement appointment still takes priority.
    const deliveringNote =
      reserved?.note === state.nextCheckNote &&
      reserved?.nextCheckAt === state.nextCheckAt;
    if (
      (!activeContext && !this.canAct(a)) ||
      (state.nextCheckNote && state.nextCheckAt > now && !deliveringNote)
    )
      return false;
    if (!r.transports.get(a.connectionId)?.connected) return true;
    const since = reserved?.incomingSeq ?? null;
    const { batchWindowMs, batchMaxMs } = a.behavior;
    // Use the QQ batch's own debounce limit. A rhythm or rate-limit delay
    // beyond that limit can wait, unless new input arrived during reservation.
    const waiting = mem.db
      .prepare(
        `WITH batches AS (
        SELECT conversation,value,
          COALESCE(json_extract(value,'$.wakeDueAt'),0) AS due,
          json_extract(value,'$.wakeBatchAt')+:batchLimit AS normalDeadline
        FROM runtime WHERE agent_id=:agent
          AND (conversation LIKE 'group:%' OR conversation LIKE 'private:%')
          AND json_array_length(value,'$.pendingWakes')>0
      )
      SELECT conversation FROM batches
      WHERE due<=:now OR ((due<=normalDeadline OR :since IS NOT NULL) AND EXISTS (
        SELECT 1 FROM json_each(batches.value,'$.pendingWakes') AS wake
        WHERE json_extract(wake.value,'$.seq')>0
          AND (due<=normalDeadline OR json_extract(wake.value,'$.seq')>:since)
          AND json_extract(wake.value,'$.taskRunId') IS NULL
          AND json_extract(wake.value,'$.intentId') IS NULL
          AND json_extract(wake.value,'$.recall') IS NULL
      ))`,
      )
      .all({
        agent: a.id,
        now,
        since,
        batchLimit: Math.max(batchWindowMs, batchMaxMs),
      });
    return !waiting.some(({ conversation }) => r.writable(a, conversation));
  }
  dispatchLife(a) {
    const r = this.runtime;
    if (
      !this.lifeAvailable(a) ||
      residentLifeMode(r.config.gaia, a.id) === "world" ||
      r.faults.has("gaia-life:" + a.id) ||
      r.subjectExecution.busy(a.id)
    )
      return false;
    const candidate = r.gaiaLife.next(a);
    if (!candidate || !this.lifeHasPriority(a)) return false;
    r.trackJob(
      r.wake(a.id, SUBJECT, {
        reasons: [{ reason: "gaia-life", candidateId: candidate.id }],
      }),
      a.id,
    );
    return true;
  }
  beginLife(a, id) {
    if (!this.lifeHasPriority(a)) return;
    let note;
    const candidate = this.runtime.gaiaLife.begin(a, id, () =>
      this.reserveStamina(
        a,
        "world",
        a.subject.staminaRules.normalCost,
        (state, now) => {
          note = state.nextCheckNote;
          const nextCheckAt = Math.max(
            state.nextCheckAt || 0,
            now + a.subject.intervalMs,
          );
          state.gaiaLifeBudget = {
            id,
            incomingSeq: state.lastActivitySeq || 0,
            ...(note && { note }),
            nextCheckAt,
            priorNextCheckAt: state.nextCheckAt,
          };
          state.nextCheckAt = nextCheckAt;
        },
      ),
    );
    return candidate && { ...candidate, ...(note && { nextCheckNote: note }) };
  }
  submitLife(agentId, id, turnId) {
    return this.runtime.gaiaLife.submitted(agentId, id, turnId, () =>
      this.settleLifeBudget(agentId, id, "submitted"),
    );
  }
  finishLife(agentId, id, turnId, outcome) {
    return this.runtime.gaiaLife.finish(agentId, id, turnId, outcome, () =>
      this.settleLifeBudget(agentId, id, outcome),
    );
  }
  settleLifeBudget(agentId, id, outcome) {
    // Queue acknowledgement consumes the appointment, not the stamina hold.
    const memory = this.memory(agentId);
    const { gaiaLifeBudget: budget, ...state } = memory.state(SUBJECT);
    if (budget?.id !== id) return;
    const sameAppointment =
      state.nextCheckAt === budget.nextCheckAt &&
      state.nextCheckNote === budget.note;
    if (sameAppointment && outcome === "submitted") delete state.nextCheckNote;
    if (sameAppointment && outcome === "not-submitted") {
      if (budget.priorNextCheckAt === undefined) delete state.nextCheckAt;
      else state.nextCheckAt = budget.priorNextCheckAt;
    }
    memory.setState(SUBJECT, state);
  }
  beginOpportunity(a) {
    const r = this.runtime,
      state = this.memory(a.id).state(SUBJECT);
    if (
      !state.nextCheckAt ||
      state.nextCheckAt > r.now() ||
      roleRest(r, a) ||
      rhythmStatus(r, a, true).state === "sleeping"
    )
      return null;
    if (
      !this.reserveStamina(
        a,
        "subject",
        this.opportunityEntry(a, state),
        (s, now) => {
          delete s.nextCheckNote;
          s.nextCheckAt = now + a.subject.intervalMs;
          s.lastOpportunityAt = now;
        },
      )
    )
      return null;
    return { nextCheckNote: state.nextCheckNote };
  }
  internalAllowed(a, worldLife = false) {
    const r = this.runtime;
    return (
      !r.closed &&
      r.config.mode === "live" &&
      !r.config.globalPaused &&
      !a.paused &&
      this.enabled(a, worldLife) &&
      (worldLife
        ? this.lifeAvailable(a)
        : a.subject.offlineReview ||
          r.transports.get(a.connectionId)?.connected) &&
      (a.subject.reviewInSilence || !inSilence(a, r.clock()))
    );
  }
  targetAllowed(a, target) {
    if (!allowed(a, target, this.runtime.config)) return false;
    const [kind, id] = target.split(":");
    const peers = this.runtime.config.connections
      .filter((c) => c.id !== a.connectionId)
      .map((c) => c.accountId);
    return kind === "group"
      ? a.subject.groups.includes(id)
      : a.subject.users.includes(id) ||
          (a.subject.owners && a.ownerIds.includes(id)) ||
          (a.subject.peers && peers.includes(id));
  }
  // Who free time may reach, labelled so the model knows who each target is.
  reachableTargets(a) {
    const c = this.runtime.config,
      peers = c.agents
        .filter((p) => p.id !== a.id)
        .map((p) => ({
          name: p.name,
          accountId: c.connections.find((x) => x.id === p.connectionId)
            ?.accountId,
        }))
        .filter((p) => p.accountId);
    const seen = new Set();
    return [
      ...(a.subject.owners ? a.ownerIds : []).map((id) => ({
        target: "private:" + id,
        who: "owner",
      })),
      ...(a.subject.peers ? peers : []).map((p) => ({
        target: "private:" + p.accountId,
        who: "peer",
        name: p.name,
      })),
      ...a.subject.users.map((id) => ({
        target: "private:" + id,
        who: "user",
      })),
      ...a.subject.groups.map((id) => ({
        target: "group:" + id,
        who: "group",
      })),
    ].filter(
      (x) =>
        !seen.has(x.target) &&
        seen.add(x.target) &&
        this.targetAllowed(a, x.target),
    );
  }
  transition(agentId, item, status, reason, extra = {}) {
    return this.save(agentId, {
      ...item,
      ...extra,
      status,
      revision: item.revision + 1,
      history: [...item.history, { status, reason, at: this.runtime.now() }],
    });
  }
  reminderSource(a, target, eventId) {
    const r = this.runtime;
    const row = liveInput(r, a.id, target, eventId);
    return row &&
      a.ownerIds.includes(row.sender_id) &&
      row.sender_id !== r.connection(a.connectionId).accountId &&
      !JSON.parse(row.payload).redacted
      ? row
      : null;
  }
  reminderAllowed(a, item, ctx) {
    const r = this.runtime;
    return (
      subjectInboxEnabled(a) &&
      this.canAutoDisclose(a, item) &&
      !roleRest(r, a) &&
      rhythmStatus(r, a, true).state !== "sleeping" &&
      this.targetAllowed(a, item.target) &&
      r.writable(a, item.target, ctx) &&
      !!this.reminderSource(a, item.target, item.reminder.eventId)
    );
  }
  approveReminder(ctx, item) {
    const r = this.runtime,
      a = r.agent(ctx.agentId),
      m = this.memory(a.id),
      now = r.now();
    const { dueAt, expiresAt } = item.reminder;
    const { eventId, note } = item.proposal;
    if (expiresAt <= now) throw Error("SUBJECT_REMINDER_EXPIRED");
    if (!this.reminderSource(a, item.source, eventId))
      throw Error("SUBJECT_REMINDER_SOURCE_DENIED");
    const reminders = m.identity.list("intentions").filter((i) => i.reminder);
    if (reminders.some((i) => i.reminder.eventId === eventId))
      throw Error("SUBJECT_REMINDER_ALREADY_PLANNED");
    if (reminders.some((i) => !terminal.has(i.status) && i.expiresAt > now))
      throw Error("SUBJECT_REMINDER_PENDING");
    return this.create(
      ctx,
      {
        target: item.source,
        topic: "管理员托付的提醒",
        reason: note,
        background:
          "这是已批准的定时提醒。结合原始托付，在本会话送达一次简短提醒。",
        evidence: [eventId],
        eligibleAt: dueAt,
        expiresAt,
        expectsResponse: false,
      },
      { eventId, dueAt },
    );
  }
  beginReminder(a, id) {
    const m = this.memory(a.id),
      item = m.identity.get("intentions", id),
      now = this.runtime.now();
    if (
      !item?.reminder ||
      item.status !== "waiting" ||
      item.reminder.wakeStartedAt != null ||
      item.eligibleAt > now ||
      item.expiresAt <= now ||
      !this.reminderAllowed(a, item)
    )
      return null;
    m.store.transaction(() => {
      this.save(a.id, {
        ...item,
        reminder: { ...item.reminder, wakeStartedAt: now },
      });
    });
    return {
      target: item.target,
      note: item.reason,
      eventId: item.reminder.eventId,
      instruction:
        "管理员托付的提醒已到期，框架会把已批准的提醒交回来源 QQ 会话投递。",
    };
  }
  create(ctx, args, reminder) {
    const r = this.runtime,
      a = r.agent(ctx.agentId),
      m = this.memory(a.id),
      now = r.now();
    if (!this.targetAllowed(a, args.target))
      throw Error("PROACTIVE_TARGET_NOT_ENABLED");
    const proof = freezeEvidence(m, args.evidence || [], now, {
      allowProtected: true,
    });
    if (
      args.expiresAt <= now ||
      args.expiresAt > now + 7 * 86400000 ||
      (args.eligibleAt || now) >= args.expiresAt
    )
      throw Error("INVALID_INTENT_TIME");
    const duplicate = m.identity
      .list("intentions")
      .find(
        (i) =>
          !reminder &&
          !i.reminder &&
          !terminal.has(i.status) &&
          norm(i.topic) === norm(args.topic),
      );
    if (duplicate) {
      recallBoundary(r, ctx).assert(duplicate);
      trackMindRecords(r, ctx, [duplicate], "intent");
      return { ...duplicate, duplicate: true };
    }
    const i = {
      id: randomUUID(),
      revision: 1,
      status: "waiting",
      createdAt: now,
      createdIn: ctx.conversation,
      ...args,
      ...(reminder && { reminder }),
      createdAfterSeq: this.incomingCeiling(a.id, args.target),
      eligibleAt: args.eligibleAt || now,
      evidence: args.evidence || [],
      history: [{ status: "waiting", at: now }],
      ...mergeProtection(
        contextProtection(r, ctx),
        ...proof.references.map((ref) => ref.metadata),
      ),
    };
    if (subjectInboxEnabled(a) && needsSubjectReview(i))
      i.subjectReview = { reviewAt: now };
    const saved = this.save(a.id, i);
    trackMindRecords(r, ctx, [saved], "intent");
    return saved;
  }
  update(ctx, args) {
    const m = this.memory(ctx.agentId);
    let i = m.identity.get("intentions", args.id);
    if (i.revision !== args.expectedRevision) throw Error("REVISION_CONFLICT");
    if (terminal.has(i.status)) throw Error("INTENT_CLOSED");
    if (
      ctx.conversation !== SUBJECT &&
      ctx.conversation !== i.createdIn &&
      ctx.conversation !== i.target
    )
      throw Error("INTENT_SCOPE");
    i = { ...i, ...mergeProtection(i, contextProtection(this.runtime, ctx)) };
    trackMindRecords(this.runtime, ctx, [i], "intent");
    if (args.action === "cancel")
      return this.transition(ctx.agentId, i, "cancelled", args.reason);
    if (i.reminder || !["waiting", "deferred"].includes(i.status))
      throw Error("INTENT_ALREADY_HANDED_OFF");
    const now = this.runtime.now(),
      eligibleAt =
        args.eligibleAt ||
        now + this.runtime.agent(ctx.agentId).subject.contactCooldownMs;
    if (eligibleAt >= i.expiresAt) throw Error("INVALID_INTENT_TIME");
    return this.transition(ctx.agentId, i, "deferred", args.reason, {
      eligibleAt,
    });
  }
  decide(ctx, args) {
    const r = this.runtime,
      m = this.memory(ctx.agentId);
    let i = m.identity.get("intentions", args.id);
    if (ctx.conversation !== i.target) throw Error("TARGET_CHAT_REQUIRED");
    if (i.revision !== args.expectedRevision) throw Error("REVISION_CONFLICT");
    i = { ...i, ...mergeProtection(i, contextProtection(r, ctx)) };
    trackMindRecords(r, ctx, [i], "intent");
    if (args.action === "complete" && i.reminder) throw Error("INTENT_STATE");
    if (args.action === "complete") {
      if (
        !["awaiting-response", "handedoff", "deferred", "waiting"].includes(
          i.status,
        )
      )
        throw Error("INTENT_STATE");
      const records = (args.evidence || []).map((id) =>
        m.db
          .prepare("SELECT * FROM events WHERE agent_id=? AND id=?")
          .get(ctx.agentId, id),
      );
      if (
        !records.length ||
        records.some(
          (e) =>
            !e ||
            e.conversation !== i.target ||
            e.direction !== "in" ||
            !Number.isSafeInteger(i.createdAfterSeq) ||
            e.seq <= Math.max(i.createdAfterSeq, i.handoffSeq || 0),
        )
      )
        throw Error("INTENT_RESPONSE_EVIDENCE_REQUIRED");
      const proof = freezeEvidence(m, args.evidence, r.now(), {
        allowProtected: true,
      });
      i = {
        ...i,
        ...mergeProtection(i, ...proof.references.map((ref) => ref.metadata)),
      };
      return this.transition(ctx.agentId, i, "completed", args.reason, {
        responseEvidence: args.evidence,
      });
    }
    if (i.status !== "handedoff" || !ctx.intentIds?.includes(i.id))
      throw Error("INTENT_NOT_IN_TURN");
    if (args.action === "send") {
      r.assertDisclosure(ctx);
      this.assertFresh(ctx, i);
      if (ctx.activeIntentId && ctx.activeIntentId !== i.id)
        throw Error("ONE_INTENT_PER_TURN");
      ctx.activeIntentId = i.id;
      return this.transition(ctx.agentId, i, "selected", args.reason);
    }
    if (args.action === "cancel" || i.reminder)
      return this.transition(ctx.agentId, i, "cancelled", args.reason);
    return this.transition(ctx.agentId, i, "deferred", args.reason, {
      eligibleAt: r.now() + r.agent(ctx.agentId).subject.contactCooldownMs,
    });
  }
  assertFresh(ctx, item) {
    const r = this.runtime,
      a = r.agent(ctx.agentId),
      m = this.memory(a.id),
      i = item || m.identity.get("intentions", ctx.activeIntentId);
    if (m.corrections.blocksIntent(i.id))
      throw Error("INTENT_CORRECTION_REVIEW_REQUIRED");
    if (
      !this.enabled(a) ||
      !this.targetAllowed(a, i.target) ||
      !r.writable(a, i.target, ctx) ||
      i.expiresAt <= r.now() ||
      (i.reminder && !this.reminderAllowed(a, i, ctx)) ||
      !["handedoff", "selected"].includes(i.status)
    )
      throw Error("INTENT_NO_LONGER_ALLOWED");
    if (
      (m.state(i.target).lastReceivedSeq || 0) !== (ctx.intentSnapshotSeq || 0)
    )
      throw Error("INTENT_STALE_REFRESH_REQUIRED");
    return i;
  }
  beforeDelivery(ctx, evidence = ctx) {
    if (
      ctx.conversation === SUBJECT ||
      ctx.conversation === DESKTOP_CONVERSATION
    )
      throw Error("SUBJECT_CANNOT_SEND_QQ");
    if (ctx.intentOnly && !ctx.activeIntentId)
      throw Error("INTENT_DECISION_REQUIRED");
    if (!ctx.activeIntentId) return null;
    const i = this.assertFresh(ctx);
    trackMindRecords(this.runtime, evidence, [i], "intent");
    if (i.reminder) return i;
    const s = this.memory(ctx.agentId).state(SUBJECT),
      a = this.runtime.agent(ctx.agentId),
      now = this.runtime.now();
    if (
      (this.memory(ctx.agentId).state(i.target).proactiveCooldownUntil || 0) >
        now ||
      (s.lastContactAt || 0) + a.subject.contactCooldownMs > now
    )
      throw Error("PROACTIVE_COOLDOWN");
    if (
      (s.contacts || []).filter((t) => t > now - 86400000).length >=
      a.subject.maxContactsPerDay
    )
      throw Error("SUBJECT_CONTACT_BUDGET");
    return i;
  }
  delivered(ctx, status) {
    if (!ctx.activeIntentId) return;
    const m = this.memory(ctx.agentId),
      i = m.identity.get("intentions", ctx.activeIntentId),
      now = this.runtime.now();
    this.transition(
      ctx.agentId,
      i,
      status === "sent"
        ? i.expectsResponse
          ? "awaiting-response"
          : "completed"
        : status,
      "outbox receipt",
      { deliveryId: "intent:" + i.id, sentAt: status === "sent" ? now : null },
    );
  }
  reserveContact(ctx, item) {
    if (!item || item.reminder || item.contactChargedAt !== undefined) return;
    const m = this.memory(ctx.agentId),
      now = this.runtime.now(),
      a = this.runtime.agent(ctx.agentId);
    // Called in the same SQLite transaction as the outbox reservation, before network I/O.
    // An unknown receipt still represents a contact attempt and must consume its budget.
    this.save(ctx.agentId, { ...item, contactChargedAt: now });
    const s = m.state(SUBJECT);
    m.setState(SUBJECT, {
      ...s,
      lastContactAt: now,
      contacts: [...(s.contacts || []).filter((t) => t > now - 86400000), now],
    });
    const c = m.state(item.target);
    m.setState(item.target, {
      ...c,
      proactiveCooldownUntil:
        now +
        (item.expectsResponse
          ? a.subject.unansweredCooldownMs
          : a.subject.contactCooldownMs),
      replyCheckAt: null,
    });
  }

  begin(ctx, reasons) {
    const m = this.memory(ctx.agentId);
    ctx.intentIds = reasons
      .filter(
        (x) =>
          x.intentId &&
          recallBoundary(this.runtime, ctx).allowed(
            m.identity.get("intentions", x.intentId),
          ),
      )
      .map((x) => x.intentId);
    for (const reason of reasons)
      if (reason.subjectReminderId && ctx.conversation === SUBJECT) {
        ctx.privateRead.add(`context:${reason.target}`);
        ctx.privateRead.add(reason.eventId);
      }
    ctx.intentOnly =
      reasons.some((r) => r.intentId) &&
      reasons.every((r) => r.intentId || r.reason === "memoryRecall");
    ctx.intentSnapshotSeq = m.state(ctx.conversation).lastReceivedSeq || 0;
    ctx.activityThroughSeq = Math.max(
      0,
      ...reasons.flatMap((r) => (r.activities || []).map((e) => e.seq)),
    );
  }
  trackForTurn(ctx) {
    const records = (ctx.intentIds || []).map((id) =>
      this.memory(ctx.agentId).identity.get("intentions", id),
    );
    if (records.some((i) => i.target !== ctx.conversation))
      throw Error("TARGET_CHAT_REQUIRED");
    trackMindRecords(
      this.runtime,
      ctx,
      recallBoundary(this.runtime, ctx).rows(records),
      "intent",
    );
  }
  canAutoDisclose(agent, item) {
    return (
      !item.protectedOperations &&
      !item.protectedRepositories?.length &&
      !item.protectedSocialSources?.length
    );
  }
  finish(ctx, outcome) {
    const m = this.memory(ctx.agentId),
      a = this.runtime.config.agents.find((a) => a.id === ctx.agentId);
    if (
      ctx.conversation === SUBJECT &&
      ["sent", "completed-no-send"].includes(outcome)
    ) {
      const s = m.state(SUBJECT);
      m.setState(SUBJECT, {
        ...s,
        activityCursor: Math.max(
          s.activityCursor || 0,
          ctx.activityThroughSeq || 0,
        ),
      });
    }
    if (!a) return;
    for (const id of ctx.intentIds || []) {
      const i = m.identity.get("intentions", id);
      if (["handedoff", "selected"].includes(i.status))
        this.transition(
          a.id,
          i,
          i.reminder ? "cancelled" : "deferred",
          "target turn ended without delivery",
          { eligibleAt: this.runtime.now() + a.subject.contactCooldownMs },
        );
    }
  }
  tick() {
    const r = this.runtime,
      now = r.now();
    for (const a of r.config.agents) {
      if (this.enabled(a) && settleRoleRest(r, a)) refreshAgentRhythm(r, a);
      const m = this.memory(a.id);
      // Terminal intentions accumulate forever; the 1 Hz tick only needs open ones.
      const open = m.db
        .prepare(
          `SELECT value FROM intentions WHERE agent_id=? AND json_extract(value,'$.status') NOT IN (${[...terminal].map(() => "?").join(",")}) ORDER BY rowid DESC`,
        )
        .all(a.id, ...terminal)
        .map((row) => JSON.parse(row.value));
      for (const i of open) {
        if (!terminal.has(i.status) && i.expiresAt <= now)
          this.transition(a.id, i, "expired", "validity elapsed");
        else if (
          ["waiting", "deferred"].includes(i.status) &&
          i.eligibleAt <= now &&
          !(
            (subjectInboxEnabled(a) || i.subjectReview) &&
            needsSubjectReview(i)
          ) &&
          this.canAutoDisclose(a, i) &&
          this.contactOpportunity(a, i.target, i)
        ) {
          const c = m.state(i.target);
          if (r.running.has(a.id + "|" + i.target)) continue;
          const handed = this.transition(
            a.id,
            i,
            "handedoff",
            "target opportunity",
            { handoffSeq: c.lastReceivedSeq || 0 },
          );
          r.conversations.request(a.id, i.target, "intent", {
            intentId: i.id,
            instruction: JSON.stringify(handed),
            immediate: true,
          });
        }
      }
      if (this.lifeAvailable(a)) {
        try {
          r.gaiaLife.tick(a);
          r.faults.delete("gaia-life:" + a.id);
        } catch (error) {
          r.faults.set("gaia-life:" + a.id, "GAIA_LIFE_UNAVAILABLE");
          r.diagnostics.report(error, {
            component: "gaia-life",
            agentId: a.id,
          });
        }
      }
      if (subjectInboxEnabled(a)) r.subjectInbox.worldProposals.pollRunning(a);
      if (r.subjectInbox.dispatch(a) || dispatchWorldProposalFeedback(r, a))
        continue;
      if (!r.writable(a, SUBJECT)) {
        this.dispatchLife(a);
        continue;
      }
      if (
        !r.writable(a, SUBJECT) ||
        roleRest(r, a) ||
        rhythmStatus(r, a, true).state === "sleeping" ||
        r.running.has(a.id + "|" + SUBJECT) ||
        r.subjectExecution?.busy(a.id) ||
        r.games.busy(a.backendId)
      )
        continue;
      const s = m.state(SUBJECT);
      const reminder = open.find(
        (i) =>
          i.reminder &&
          i.reminder.wakeStartedAt == null &&
          i.status === "waiting" &&
          i.eligibleAt <= now &&
          i.expiresAt > now &&
          this.reminderAllowed(a, i),
      );
      if (reminder) {
        r.trackJob(
          r.wake(a.id, SUBJECT, {
            reasons: [
              { reason: "subject-reminder", subjectReminderId: reminder.id },
            ],
          }),
          a.id,
        );
        continue;
      }
      if (
        r.config.desktopHome?.enabled === true &&
        r.desktopRoleMailbox.pending(a.id, SUBJECT).length &&
        (this.nextRoleMailWake?.get(a.id) ?? 0) <= now
      ) {
        // A provider that fails before submitting input leaves its mail pending.
        // Let ordinary subject triggers continue between retries.
        (this.nextRoleMailWake ??= new Map()).set(a.id, now + 30_000);
        r.trackJob(
          r.wake(a.id, SUBJECT, { reasons: [{ reason: "desktop-role-mail" }] }),
          a.id,
        );
        continue;
      }
      if (this.dispatchLife(a)) continue;
      if (!s.nextCheckAt) {
        m.setState(SUBJECT, { ...s, nextCheckAt: now + a.subject.intervalMs });
        continue;
      }
      if (s.nextCheckAt > now) continue;
      if (!this.canAct(a, this.opportunityEntry(a, s))) continue;
      // Busy chats outpace one batch an hour; reading the oldest first left
      // free time a day behind. Show the newest and let older rows be skipped.
      const activities = m.db
        .prepare(
          "SELECT id,seq,conversation,kind,occurred_at AS occurredAt FROM events WHERE agent_id=? AND direction='in' AND seq>? ORDER BY seq DESC LIMIT 20",
        )
        .all(a.id, s.activityCursor || 0)
        .reverse();
      const pending = this.pendingActivities(a.id);
      const candidates = this.reviewCandidates(m, now);
      r.trackJob(
        r.wake(a.id, SUBJECT, {
          reasons: [
            {
              reason: "subject-opportunity",
              ...(this.lifeAvailable(a) && {
                worldOpportunity:
                  "可以使用 gaia_observe 看看所在地，自行决定探索、继续意愿、独处或休息。",
              }),
              candidateIds: candidates,
              activities,
              activityOverflow: Math.max(0, pending - activities.length),
              instruction:
                "空闲时间开始。activities 是上次空闲以来最新的一批来信原始记录 ID（按时间先后），需要时按 ID 回查；更早的 activityOverflow 条没有列出，不必补读，仍在事件库里可按会话检索。候选与未完成意图可按需读取；没有到期候选不必专门回顾人格。",
            },
          ],
        }),
        a.id,
      );
    }
  }
  pendingActivities(agentId) {
    const m = this.memory(agentId);
    return m.db
      .prepare(
        "SELECT COUNT(*) AS n FROM events WHERE agent_id=? AND direction='in' AND seq>?",
      )
      .get(agentId, m.state(SUBJECT).activityCursor || 0).n;
  }
}
