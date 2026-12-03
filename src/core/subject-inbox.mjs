import { WORLD } from "./world-scope.mjs";
import { DESKTOP_CONVERSATION } from "../home/desktop-decision.mjs";
import {
  isDesktopToolContext,
  desktopRoleToolsEnabled,
} from "../tools/desktop-policy.mjs";
import { desktopProjectReadable } from "../tools/activities.mjs";
import { createHash } from "node:crypto";
import { homeRequestId } from "../home/policy.mjs";
import {
  contactItems,
  needsSubjectReview,
  roomItems,
  sourceFeedback,
} from "./subject-inbox-sources.mjs";
import { isDeepStrictEqual } from "node:util";
import { allowed } from "./config.mjs";
import { contextProtection, trackMindRecords } from "./protected-mind.mjs";
import { recallBoundary } from "./recall-boundary.mjs";
import { presentationVersion } from "./input-review.mjs";
import {
  beginRoleRest,
  roleRest,
  roleTurnBusy,
  subjectInboxEnabled,
} from "./role-rest.mjs";
import { rhythmStatus } from "./rhythm.mjs";
import {
  WorldProposalInbox,
  worldSourceReceipt,
} from "./world-proposal-inbox.mjs";
import {
  requestWorldProposalDispatch,
  confirmSubjectFeedback,
} from "./world-proposal-dispatch.mjs";

const SUBJECT = "@subject";
const INBOX = "@subject-inbox";
const BATCH = 8;
const BACKLOG_SLOTS = 2;
const LIMIT = 64;
const DAY = 86400000;
const REMINDER_GRACE_MS = 15 * 60000;
const chat = /^(group|private):\d+$/;
const reminderExpired = (item, now) =>
  item.reminder != null && item.reminder.expiresAt <= now;

export class SubjectInbox {
  constructor(runtime) {
    this.runtime = runtime;
    this.worldProposals = new WorldProposalInbox(runtime);
  }
  state(agentId) {
    return this.runtime.memory.bind(agentId).state(INBOX);
  }
  save(agentId, state) {
    this.runtime.memory.bind(agentId).setState(INBOX, state);
  }
  sourceAllowed(agent, source, unifiedDesktop = false) {
    if (source === SUBJECT)
      return this.runtime.worldResidents.enabled(agent.id);
    if (source === WORLD) return this.runtime.worldResidents.enabled(agent.id);
    return source === DESKTOP_CONVERSATION
      ? unifiedDesktop
        ? this.runtime.config.desktopHome.enabled === true
        : desktopRoleToolsEnabled(this.runtime.config, agent)
      : allowed(agent, source, this.runtime.config);
  }
  assertScope(ctx, subject) {
    const a = this.runtime.assertActive(ctx);
    if (
      !subjectInboxEnabled(a) ||
      (subject
        ? ctx.conversation !== SUBJECT && !ctx.worldTurn
        : ctx.conversation !== SUBJECT &&
          !ctx.worldTurn &&
          !chat.test(ctx.conversation) &&
          !(
            isDesktopToolContext(ctx) &&
            this.sourceAllowed(a, ctx.conversation, ctx.desktopUnified)
          )) ||
      ctx.intentOnly ||
      ctx.scheduleRunId
    )
      throw Error("TOOL_DISABLED");
    return a;
  }
  assertSource(a, ctx, record = {}) {
    if (
      !this.runtime.subject.canAutoDisclose(
        a,
        contextProtection(this.runtime, ctx),
      ) ||
      !this.runtime.subject.canAutoDisclose(a, record) ||
      !recallBoundary(this.runtime, ctx).allowed(record)
    )
      throw Error("SUBJECT_INBOX_SOURCE_DENIED");
  }
  reference(a, item) {
    const identity = this.runtime.memory.bind(a.id).identity;
    if (item.proposal.kind !== "handoff") return null;
    const { reference } = item.proposal;
    if (reference.type === "project") return identity.project(reference.id);
    return identity.notes(item.source).find((note) => note.id === reference.id);
  }
  assertReference(a, ctx, item, reference) {
    if (!reference) throw Error("RECORD_NOT_FOUND");
    if (
      item.source === DESKTOP_CONVERSATION &&
      item.proposal.reference.type === "project" &&
      !desktopProjectReadable(this.runtime, ctx, reference)
    )
      throw Error("SUBJECT_INBOX_SOURCE_DENIED");
    this.assertSource(a, ctx, reference);
  }
  take(ctx, a, item) {
    const reference = this.reference(a, item);
    this.assertReference(a, ctx, item, reference);
    ctx.privateRead.add(`context:${item.source}`);
    trackMindRecords(this.runtime, ctx, [reference]);
    return reference;
  }
  submit(ctx, { requestId, proposal, usefulUntil, identityGeneration }) {
    const a = this.assertScope(ctx, false),
      now = this.runtime.now();
    this.assertSource(a, ctx);
    if (
      ((ctx.worldTurn || ctx.conversation === SUBJECT) &&
        proposal.kind !== "world-action") ||
      (isDesktopToolContext(ctx) &&
        !["contact", "handoff", "world-action"].includes(proposal.kind))
    )
      throw Error("TOOL_DISABLED");
    const state = this.state(a.id);
    const items = (state.items || []).filter(
      (item) => item.status !== "pending" || !reminderExpired(item, now),
    );
    const id = `${ctx.conversation}/${requestId}`;
    const old = items.find((item) => item.id === id);
    if (proposal.kind === "world-action") {
      if (identityGeneration !== undefined) throw Error("INVALID_REQUEST");
      if (
        old ||
        (a.home?.intents?.enabled &&
          this.runtime.home.rooms.intents.inboxRequestExists(
            a.id,
            ctx.conversation,
            requestId,
          ))
      )
        throw Error("IDEMPOTENCY_CONFLICT");
      const receipt = this.worldProposals.submit(
        ctx,
        a,
        { requestId, proposal, usefulUntil },
        items.filter((item) => item.status === "pending").length,
      );
      requestWorldProposalDispatch(this.runtime, a.id);
      return receipt;
    }
    if (this.worldProposals.hasRequest(a, ctx.conversation, requestId))
      throw Error("IDEMPOTENCY_CONFLICT");
    if (
      proposal.kind === "room_scene_patch" ||
      proposal.kind === "room_publish"
    ) {
      if (
        !identityGeneration ||
        usefulUntil !== undefined ||
        !homeRequestId.safeParse(requestId).success
      )
        throw Error("INVALID_REQUEST");
      if (old) throw Error("IDEMPOTENCY_CONFLICT");
      const result = this.runtime.home.rooms.tool(ctx, "room_intent_submit", {
        requestId,
        identityGeneration,
        proposal,
      });
      return { ...result, id: `room:${result.intentId}` };
    }
    if (identityGeneration !== undefined) throw Error("INVALID_REQUEST");
    if (proposal.kind === "social") this.assertSocial(a, proposal.target);
    this.runtime.assertSafeOutput(ctx, JSON.stringify(proposal));
    if (
      a.home?.enabled &&
      this.runtime.home.rooms.intents.inboxRequestExists(
        a.id,
        ctx.conversation,
        requestId,
      )
    )
      throw Error("IDEMPOTENCY_CONFLICT");
    if (old) {
      if (
        !isDeepStrictEqual(old.proposal, proposal) ||
        old.usefulUntil !== usefulUntil
      )
        throw Error("IDEMPOTENCY_CONFLICT");
      return { id, status: old.status, duplicate: true };
    }
    if (
      items.filter((item) => item.status === "pending").length +
        this.worldProposals.pending(a).length >=
      LIMIT
    )
      throw Error("SUBJECT_INBOX_FULL");
    if (
      proposal.kind === "contact" &&
      !this.runtime.subject.targetAllowed(a, proposal.target)
    )
      throw Error("PROACTIVE_TARGET_NOT_ENABLED");
    let reminder;
    if (proposal.kind === "reminder") {
      const r = this.runtime;
      const row = r.subject.reminderSource(
        a,
        ctx.conversation,
        proposal.eventId,
      );
      const version = presentationVersion(r, ctx, proposal.eventId);
      if (
        !row ||
        !version ||
        ctx.presentedInput?.get(proposal.eventId) !== version
      )
        throw Error("SUBJECT_REMINDER_SOURCE_DENIED");
      this.assertSource(
        a,
        ctx,
        r.memory.bind(a.id).event(row, ctx.conversation),
      );
      if (!r.subject.targetAllowed(a, ctx.conversation))
        throw Error("PROACTIVE_TARGET_NOT_ENABLED");
      const dueAt =
        Math.min(now, Date.parse(row.occurred_at)) + proposal.minutes * 60000;
      const expiresAt = dueAt + REMINDER_GRACE_MS;
      if (expiresAt <= now) throw Error("SUBJECT_REMINDER_EXPIRED");
      reminder = { dueAt, expiresAt };
    }
    const item = {
      id,
      revision: 1,
      source: ctx.conversation,
      ...(ctx.desktopUnified && { desktopUnified: true }),
      status: "pending",
      createdAt: now,
      reviewAt: now,
      usefulUntil,
      proposal,
      ...(reminder && { reminder }),
    };
    if (proposal.kind === "reflection") this.reflection(ctx, a, item);
    const reference = this.reference(a, item);
    if (proposal.kind === "handoff")
      this.assertReference(a, ctx, item, reference);
    this.save(a.id, { ...state, items: [...items, item] });
    return { id, status: item.status };
  }
  pending(a, state, now) {
    return [
      ...(state.items || []),
      ...this.worldProposals.pending(a),
      ...contactItems(this.runtime, a, now),
      ...this.runtime.home.gardenDelegations.inbox(a, now),
      ...roomItems(this.runtime, a, state, now),
    ].filter(
      (item) =>
        (item.status === "pending" ||
          item.status === "executing" ||
          (item.status === "accepted" && item.proposal.kind === "room")) &&
        (item.reviewAt == null || item.reviewAt <= now) &&
        !reminderExpired(item, now) &&
        (item.proposal.kind !== "world-action" ||
          this.runtime.writable(a, item.source)) &&
        this.sourceAllowed(a, item.source, item.desktopUnified),
    );
  }
  residentPending(agent, now = this.runtime.now()) {
    return this.worldProposals
      .pending(agent, true)
      .filter(
        (item) =>
          (item.reviewAt == null || item.reviewAt <= now) &&
          this.runtime.writable(agent, item.source),
      );
  }
  view(ctx, items, now) {
    return items.map((item) => {
      if (item.proposal.kind === "world-action")
        this.worldProposals.trackReason(
          ctx,
          this.runtime.agent(ctx.agentId),
          item,
        );
      if (item.proposal.kind !== "room")
        ctx.privateRead.add(`context:${item.source}`);
      return {
        ...item,
        ageMs: now - item.createdAt,
        pastUsefulUntil: item.usefulUntil != null && item.usefulUntil <= now,
      };
    });
  }
  list(ctx, { offset, id }) {
    const subject = ctx.conversation === SUBJECT;
    const a = this.assertScope(ctx, subject),
      now = this.runtime.now();
    this.assertSource(a, ctx);
    if (id) {
      const result = this.worldProposals.lookup(ctx, a, id);
      if (result.items[0]?.proposal)
        return { ...result, items: this.view(ctx, result.items, now) };
      return result;
    }
    const items = subject
      ? this.pending(a, this.state(a.id), now)
      : ctx.worldTurn
        ? this.residentPending(a, now)
        : this.feedbackItems(
            a,
            ctx.conversation,
            now,
            this.gardenFeedbackAllowed(ctx),
          );
    const page = items.slice(offset, offset + BATCH);
    return {
      items:
        subject || ctx.worldTurn
          ? this.view(ctx, page, now)
          : page.map((item) => this.sourceReceipt(a, item, ctx)),
      nextOffset: offset + BATCH < items.length ? offset + BATCH : null,
    };
  }
  offer(ctx, a) {
    if (!ctx.allowedTools?.includes("subject_inbox_decide")) return null;
    const now = this.runtime.now(),
      state = this.state(a.id);
    const pending = ctx.worldTurn
      ? this.residentPending(a, now)
      : this.pending(a, state, now);
    const due = pending
      .filter((item) => item.reviewAt != null)
      .sort((a, b) => a.reviewAt - b.reviewAt);
    const order = new Map(
      (state.openingOrder || []).map((id, index) => [id, index]),
    );
    const backlog = pending
      .filter((item) => item.reviewAt == null)
      .sort(
        (a, b) =>
          (order.get(a.id) ?? -1) - (order.get(b.id) ?? -1) ||
          a.createdAt - b.createdAt,
      );
    const fresh = due.slice(0, BATCH - Math.min(BACKLOG_SLOTS, backlog.length));
    const items = [...fresh, ...backlog.slice(0, BATCH - fresh.length)];
    if (!items.length) return null;
    ctx.subjectInboxOffered = items;
    return {
      items: this.view(ctx, items, now).map((item) => {
        if (
          item.proposal.kind !== "world-action" ||
          JSON.stringify(item.proposal).length <= 4096
        )
          return item;
        const { tool, parameters, note } = item.proposal;
        return {
          ...item,
          proposal: {
            kind: "world-action",
            tool,
            action: parameters.action,
            operation: parameters.operation,
            note,
            details: "用 subject_inbox_list 按此 id 查看完整的操作和图纸。",
          },
        };
      }),
      more: pending.length - items.length,
    };
  }
  sourceReceipt(a, item, ctx) {
    if (item.proposal.kind === "world-action") {
      this.worldProposals.trackReason(ctx, a, item);
      return worldSourceReceipt(item);
    }
    const feedback = sourceFeedback(item);
    if (item.gardenReceipt) return { ...feedback, ...item.gardenReceipt };
    const reminderId = item.receipt?.reminderIntentId;
    if (reminderId) {
      const memory = this.runtime.memory.bind(a.id);
      const intent = memory.identity.get("intentions", reminderId);
      const delivery = memory.delivery("intent:" + reminderId);
      return {
        ...feedback,
        dueAt: item.reminder.dueAt,
        expiresAt: item.reminder.expiresAt,
        reminderStatus: intent?.status,
        deliveryStatus: delivery?.status ?? "not-attempted",
      };
    }
    const intentId = item.receipt?.contactIntentId;
    if (item.source !== DESKTOP_CONVERSATION || !intentId) return feedback;
    const row = this.runtime.memory.bind(a.id).delivery("intent:" + intentId);
    return {
      ...feedback,
      contactIntentId: intentId,
      deliveryStatus:
        row?.conversation === item.proposal.target
          ? row.status
          : "not-attempted",
    };
  }
  gardenFeedbackAllowed(ctx) {
    return (
      ctx.allowedTools?.includes("garden_act") &&
      !ctx.runtimeKind &&
      !ctx.intentOnly &&
      !ctx.scheduleRunId &&
      !ctx.desktopScreenObserved &&
      !ctx.desktopPrivateObservation &&
      this.runtime.subject.canAutoDisclose(
        this.runtime.agent(ctx.agentId),
        contextProtection(this.runtime, ctx),
      )
    );
  }
  feedbackItems(a, source, now, includeGarden) {
    const state = this.state(a.id);
    return [
      ...(state.items || []).filter((item) => item.source === source),
      ...this.worldProposals.feedback(a, source),
      ...contactItems(this.runtime, a, now, source),
      ...roomItems(this.runtime, a, state, now, source),
      ...(includeGarden
        ? this.runtime.home.gardenDelegations.feedback(a, source, now)
        : []),
    ]
      .filter((item) => item.decidedAt != null)
      .sort(
        (a, b) =>
          Number(b.feedbackShown === false) -
            Number(a.feedbackShown === false) || b.decidedAt - a.decidedAt,
      )
      .slice(0, LIMIT);
  }
  feedback(ctx, a) {
    if (
      (ctx.conversation !== SUBJECT &&
        !ctx.worldTurn &&
        !chat.test(ctx.conversation) &&
        !(
          isDesktopToolContext(ctx) &&
          this.sourceAllowed(a, ctx.conversation, ctx.desktopUnified)
        )) ||
      !ctx.allowedTools?.includes("subject_inbox_list")
    )
      return null;
    const memory = this.runtime.memory.bind(a.id);
    const shown = new Set(
      memory.state(ctx.conversation).subjectFeedbackShown || [],
    );
    const items = this.feedbackItems(
      a,
      ctx.conversation,
      this.runtime.now(),
      this.gardenFeedbackAllowed(ctx),
    )
      .filter((item) =>
        item.proposal.kind === "world-action"
          ? item.feedbackShown === false
          : !shown.has(
              JSON.stringify([
                item.id,
                item.status,
                item.gardenReceipt?.revision ?? item.decision,
                item.decidedAt,
              ]),
            ),
      )
      .slice(0, BATCH);
    ctx.worldProposalFeedbackOffered = items
      .filter((item) => item.proposal.kind === "world-action")
      .map(({ id, revision }) => ({ id, revision }));
    ctx.subjectFeedbackOffered = items.map((item) =>
      JSON.stringify([
        item.id,
        item.status,
        item.gardenReceipt?.revision ?? item.decision,
        item.decidedAt,
      ]),
    );
    return items.map((item) => this.sourceReceipt(a, item, ctx));
  }
  finish(ctx, outcome) {
    if (
      !ctx.subjectInboxInputSubmitted ||
      !["completed-no-send", "sent"].includes(outcome)
    )
      return;
    const memory = this.runtime.memory.bind(ctx.agentId);
    if (ctx.worldProposalFeedbackOffered?.length) {
      this.worldProposals.delivered(
        this.runtime.agent(ctx.agentId),
        ctx.conversation,
        ctx.worldProposalFeedbackOffered,
      );
      confirmSubjectFeedback(this.runtime, ctx.agentId, ctx.conversation);
    }
    if (ctx.subjectFeedbackOffered?.length) {
      const state = memory.state(ctx.conversation);
      const shown = new Set([
        ...(state.subjectFeedbackShown || []),
        ...ctx.subjectFeedbackOffered,
      ]);
      memory.setState(ctx.conversation, {
        ...state,
        subjectFeedbackShown: [...shown].slice(-128),
      });
    }
    if (!ctx.subjectInboxOffered?.length) return;
    const state = this.state(ctx.agentId);
    const now = this.runtime.now();
    const offered = ctx.subjectInboxOffered;
    const due = offered.filter((item) => item.reviewAt != null);
    const roomReview = { ...state.roomReview };
    for (const item of due) {
      if (item.proposal.kind === "world-action")
        this.worldProposals.viewed(this.runtime.agent(ctx.agentId), item);
      if (item.proposal.kind === "garden-watering")
        this.runtime.home.gardenDelegations.viewed(
          this.runtime.agent(ctx.agentId),
          item.id.slice(7),
        );
      if (item.proposal.kind === "room") {
        const id = item.id.slice(5);
        if (roomReview[id]?.reviewAt === item.reviewAt)
          roomReview[id] = { ...roomReview[id], shown: true };
        this.runtime.home.rooms.intents.inboxViewed(ctx.agentId, id, now);
      }
      if (item.proposal.kind === "outbound-contact") {
        const current = memory.identity.get("intentions", item.id.slice(8));
        if (current.revision === item.revision && needsSubjectReview(current))
          this.runtime.subject.save(ctx.agentId, {
            ...current,
            subjectReview: {
              ...current.subjectReview,
              shown: true,
              reviewAt: null,
            },
          });
      }
    }
    // A successful opening moves presented work to the end, even when the
    // clock has not advanced. Keep ordering metadata only for eligible work.
    const pendingIds = new Set(
      this.pending(this.runtime.agent(ctx.agentId), state, now).map(
        (item) => item.id,
      ),
    );
    const openingOrder = new Set(state.openingOrder || []);
    for (const { id } of offered) {
      openingOrder.delete(id);
      openingOrder.add(id);
    }
    this.save(ctx.agentId, {
      ...state,
      openingOrder: [...openingOrder].filter((id) => pendingIds.has(id)),
      roomReview,
      retryAt: due.length ? null : state.retryAt,
      items: (state.items || []).map((item) =>
        due.some(
          (offered) =>
            offered.id === item.id && offered.revision === item.revision,
        )
          ? { ...item, reviewAt: null }
          : item,
      ),
    });
  }
  focus(a) {
    if (!subjectInboxEnabled(a)) return null;
    const focus = this.runtime.memory.bind(a.id).state("@subject-focus").focus;
    return focus?.until > this.runtime.now() &&
      allowed(a, focus.source, this.runtime.config)
      ? focus
      : null;
  }
  reflection(ctx, a, item) {
    const memory = this.runtime.memory.bind(a.id);
    const evidence = [...new Set(item.proposal.evidence)];
    for (const id of evidence) {
      const row = memory.db
        .prepare(
          "SELECT conversation,payload FROM events WHERE agent_id=? AND id=?",
        )
        .get(a.id, id);
      if (!row || row.conversation !== item.source)
        throw Error("EVIDENCE_NOT_OWNED_OR_MISSING");
      this.assertSource(a, ctx, {
        id,
        conversation: row.conversation,
        payload: JSON.parse(row.payload),
        ...JSON.parse(row.payload),
      });
    }
    return evidence;
  }
  assertSocial(a, target) {
    const r = this.runtime;
    if (
      !r.config.homeSocial?.enabled ||
      !a.home?.enabled ||
      !a.home.social?.enabled
    )
      throw Error("SOCIAL_DISABLED");
    if (
      target.kind === "compose" &&
      !r.config.agents.some(
        (peer) =>
          peer.id === target.id &&
          peer.id !== a.id &&
          peer.home?.enabled &&
          peer.home.social?.enabled,
      )
    )
      throw Error("IDENTITY_DENIED");
  }
  decideRoom(ctx, a, args, now) {
    const state = this.state(a.id),
      id = args.id.slice(5);
    const rooms = this.runtime.home.rooms;
    const row = rooms.intents.inboxItem(a.id, id, now);
    if (!row || !allowed(a, row.source_session, this.runtime.config))
      throw Error("RECORD_NOT_FOUND");
    const item = {
      revision: row.state === "pending" ? 1 : row.state === "accepted" ? 2 : 3,
      status: row.state,
      usefulUntil: row.expires_at,
    };
    // A completed operation can be replayed with the revision that admitted it.
    const replay =
      (item.status === "executed" &&
        args.action === "execute" &&
        args.expectedRevision === 2) ||
      (item.status === "accepted" &&
        args.action === "accept" &&
        args.expectedRevision === 1) ||
      (item.status === "rejected" &&
        args.action === "dismiss" &&
        [1, 2].includes(args.expectedRevision));
    if (args.expectedRevision !== item.revision && !replay)
      throw Error("REVISION_CONFLICT");
    if (args.action === "defer") {
      if (!["pending", "accepted"].includes(item.status))
        throw Error("INTENT_STATE");
      this.checkReviewTime(args.reviewAt, now, item.usefulUntil);
      const openIds = new Set(
        rooms.intents.inboxRows(a.id, now).map((row) => row.id),
      );
      const review = Object.fromEntries(
        Object.entries(state.roomReview || {}).filter(([id]) =>
          openIds.has(id),
        ),
      );
      review[id] = { reviewAt: args.reviewAt, at: now, status: item.status };
      this.save(a.id, { ...state, roomReview: review });
      return {
        id: args.id,
        revision: item.revision,
        status: item.status,
        reviewAt: args.reviewAt,
      };
    }
    const action = { accept: "accept", dismiss: "reject", execute: "execute" }[
      args.action
    ];
    if (!action) throw Error("INTENT_STATE");
    const result = rooms.tool(ctx, "room_intent_resolve", {
      intentId: id,
      action,
      identityGeneration: this.runtime.home.generation(a.id),
      expectedLayoutRevision: args.expectedLayoutRevision,
      expectedItemRevision: args.expectedItemRevision,
    });
    return {
      ...result,
      id: args.id,
      status: result.status ?? "executed",
      revision: action === "accept" ? 2 : 3,
    };
  }
  decideContact(ctx, a, args, now) {
    const r = this.runtime,
      memory = r.memory.bind(a.id);
    const item = memory.identity.get("intentions", args.id.slice(8));
    if (!allowed(a, item.createdIn, r.config)) throw Error("RECORD_NOT_FOUND");
    this.assertSource(a, ctx, item);
    if (item.subjectReview?.decided)
      return {
        id: args.id,
        revision: item.revision,
        status: item.subjectReview.decided,
      };
    if (item.revision !== args.expectedRevision)
      throw Error("REVISION_CONFLICT");
    if (!needsSubjectReview(item) || item.expiresAt <= now)
      throw Error("INTENT_STATE");
    let decided;
    if (args.action === "accept") {
      if (!r.subject.targetAllowed(a, item.target))
        throw Error("PROACTIVE_TARGET_NOT_ENABLED");
      decided = "accepted";
    } else if (args.action === "dismiss") decided = "dismissed";
    else if (args.action === "defer")
      this.checkReviewTime(args.reviewAt, now, item.expiresAt);
    else throw Error("INTENT_STATE");
    const updated = r.subject.transition(
      a.id,
      item,
      decided === "dismissed" ? "cancelled" : item.status,
      "subject review",
      {
        subjectReview: {
          action: args.action,
          at: now,
          decided,
          reviewAt: args.action === "defer" ? args.reviewAt : null,
        },
      },
    );
    return {
      id: args.id,
      revision: updated.revision,
      status: decided || "pending",
    };
  }
  checkReviewTime(reviewAt, now, expiresAt = Infinity) {
    if (reviewAt <= now || reviewAt > now + 7 * DAY || reviewAt >= expiresAt)
      throw Error("INVALID_INTENT_TIME");
  }
  dispatch(a) {
    const r = this.runtime;
    if (
      !subjectInboxEnabled(a) ||
      !r.writable(a, SUBJECT) ||
      r.games.busy(a.backendId) ||
      roleTurnBusy(r, a.id) ||
      rhythmStatus(r, a, true).state === "sleeping" ||
      roleRest(r, a)
    )
      return false;
    const now = r.now(),
      state = this.state(a.id);
    if (
      state.retryAt > now ||
      (!this.pending(a, state, now).some((item) => item.reviewAt != null) &&
        !r.subjectMail?.pending(a).length)
    )
      return false;
    const attempts = (state.attempts || []).filter((at) => at > now - DAY);
    if (attempts.length >= 24) return false;
    // An unsuccessful model turn may retry later, with the same durable proposals.
    this.save(a.id, {
      ...state,
      attempts: [...attempts, now],
      retryAt: now + 30000,
    });
    const job = r.wake(a.id, SUBJECT, {
      reasons: [{ reason: "subject-inbox" }],
    });
    r.trackJob(job, a.id);
    return true;
  }
  decide(ctx, args) {
    const a = this.assertScope(ctx, true),
      r = this.runtime,
      now = r.now();
    this.assertSource(a, ctx);
    if (args.id.startsWith("world:"))
      return this.worldProposals.decide(ctx, a, args).then((receipt) => {
        requestWorldProposalDispatch(r, a.id);
        return receipt;
      });
    if (ctx.worldTurn) throw Error("TOOL_DISABLED");
    if (args.id.startsWith("room:")) return this.decideRoom(ctx, a, args, now);
    if (args.id.startsWith("contact:"))
      return this.decideContact(ctx, a, args, now);
    const memory = r.memory.bind(a.id);
    let reviewedReminder = false;
    const apply = () => {
      const state = this.state(a.id);
      const item = (state.items || []).find((value) => value.id === args.id);
      if (!item || !this.sourceAllowed(a, item.source, item.desktopUnified))
        throw Error("RECORD_NOT_FOUND");
      if (item.status !== "pending") {
        if (item.status === "accepted" && item.proposal.kind === "reflection") {
          for (const id of this.reflection(ctx, a, item))
            ctx.privateRead.add(id);
        }
        const replay =
          item.status === "accepted" &&
          args.action === "take" &&
          item.proposal.kind === "handoff";
        return {
          id: item.id,
          revision: item.revision,
          status: item.status,
          ...item.receipt,
          ...(replay ? { reference: this.take(ctx, a, item) } : {}),
        };
      }
      if (item.revision !== args.expectedRevision)
        throw Error("REVISION_CONFLICT");
      let receipt = {},
        reference;
      if (args.action === "rest" && item.proposal.kind === "rest") {
        receipt = { rest: beginRoleRest(r, a, args) };
      } else if (
        args.action === "contact" &&
        item.proposal.kind === "contact"
      ) {
        const target = item.proposal.target;
        // Carry a neutral contact cue across chats; the originating text stays in the inbox.
        const intent = r.subject.create(ctx, {
          target,
          topic: `问候 ${target}`,
          reason:
            "主人格决定主动问候。结合这个会话本身的近况判断是否适合开口。",
          background: "",
          expiresAt: args.expiresAt,
          eligibleAt: args.eligibleAt,
          expectsResponse: false,
        });
        receipt = { contactIntentId: intent.id };
      } else if (
        args.action === "accept" &&
        item.proposal.kind === "reminder"
      ) {
        const intent = r.subject.approveReminder(ctx, item);
        receipt = {
          reminderIntentId: intent.id,
          dueAt: item.reminder.dueAt,
          expiresAt: item.reminder.expiresAt,
        };
      } else if (args.action === "take" && item.proposal.kind === "handoff") {
        reference = this.take(ctx, a, item);
      } else if (args.action === "focus" && item.proposal.kind === "focus") {
        if (this.focus(a)) throw Error("SUBJECT_FOCUS_ACTIVE");
        const focus = {
          startedAt: now,
          until: now + args.durationMs,
          note: item.proposal.note,
          source: item.source,
        };
        memory.setState("@subject-focus", { focus });
        receipt = { focus: { startedAt: focus.startedAt, until: focus.until } };
      } else if (
        args.action === "take" &&
        item.proposal.kind === "reflection"
      ) {
        const evidence = this.reflection(ctx, a, item);
        for (const id of evidence) ctx.privateRead.add(id);
        receipt = { evidence };
      } else if (args.action === "social" && item.proposal.kind === "social") {
        const { target } = item.proposal;
        this.assertSocial(a, target);
        const requestId =
          "inbox_" + createHash("sha256").update(item.id).digest("hex");
        const queued = r.socialRuntime.process(
          ctx,
          { target, requestId },
          target.kind === "visit",
        );
        if (!queued.result.queued) throw Error("INTENT_STATE");
        receipt = { socialStatus: "queued" };
      } else if (args.action === "defer") {
        this.checkReviewTime(args.reviewAt, now, item.reminder?.expiresAt);
      } else if (args.action !== "dismiss") {
        throw Error("INTENT_STATE");
      }
      const next = {
        ...item,
        revision: item.revision + 1,
        status:
          args.action === "defer"
            ? "pending"
            : args.action === "dismiss"
              ? "dismissed"
              : "accepted",
        reviewAt: args.action === "defer" ? args.reviewAt : null,
        receipt,
        decidedAt: now,
        decision: args.action,
      };
      const updated = state.items.map((value) =>
        value.id === item.id ? next : value,
      );
      const recent = updated
        .filter((value) => value.status !== "pending")
        .slice(-LIMIT);
      this.save(a.id, {
        ...state,
        items: [
          ...updated.filter((value) => value.status === "pending"),
          ...recent,
        ],
      });
      reviewedReminder = item.proposal.kind === "reminder";
      return {
        id: next.id,
        revision: next.revision,
        status: next.status,
        ...receipt,
        ...(reference ? { reference } : {}),
      };
    };
    const result =
      args.action === "social" ? apply() : memory.store.transaction(apply);
    if (reviewedReminder && ctx.subjectChecklist)
      ctx.subjectChecklist.reviewedReminder = true;
    return result;
  }
  rest(ctx, args) {
    const a = this.assertScope(ctx, true);
    this.assertSource(a, ctx);
    return beginRoleRest(this.runtime, a, args);
  }
}
