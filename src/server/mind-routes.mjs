// @ts-check
import { z } from "zod";
import { activityPage, homeSummary } from "../core/activity.mjs";
import { withInteraction } from "../core/closeness.mjs";
import { qqAccountId } from "../core/config.mjs";
import { roleRest, subjectInboxEnabled } from "../core/role-rest.mjs";
import {
  listSessionTranscripts,
  sessionTranscript,
} from "../core/session-transcripts.mjs";
import { actionCount } from "../core/stamina.mjs";
import { contactItems } from "../core/subject-inbox-sources.mjs";
import { residentLifeMode } from "../gaia/life-policy.mjs";
import { residentArt } from "../home/resident-art.mjs";
import { readConversationState } from "../memory/conversation-state.mjs";

const deliveryReconciliation = z
  .object({
    agentId: z.string(),
    requestId: z.string().min(1).max(200),
    resolution: z.enum(["sent", "failed"]),
  })
  .strict();

// Free-time log and 24-hour activity for the console; no message bodies.
/**
 * @param {any} m
 * @param {string} agentId
 * @param {{ query?: string, did?: string, offset?: number, limit?: number }} [options]
 */
function subjectLogs(
  m,
  agentId,
  { query = "", did = "", offset = 0, limit = 20 } = {},
) {
  const filters = [
    "agent_id=?",
    "conversation='@subject'",
    "kind='subject.log'",
  ];
  /** @type {any[]} */
  const args = [agentId];
  if (did) {
    filters.push("json_extract(payload,'$.did')=?");
    args.push(did);
  }
  if (query) {
    filters.push(
      "instr(lower(coalesce(json_extract(payload,'$.summary'),'') || ' ' || coalesce(json_extract(payload,'$.next'),'') || ' ' || coalesce(json_extract(payload,'$.found'),'') ),lower(?))>0",
    );
    args.push(query);
  }
  const where = filters.join(" AND ");

  const logs = m.db
    .prepare(
      `SELECT id,observed_at AS at,payload FROM events WHERE ${where} ORDER BY seq DESC LIMIT ? OFFSET ?`,
    )
    .all(...args, limit + 1, offset)
    .map((/** @type {any} */ row) => {
      const p = JSON.parse(row.payload);
      return /** @type {any} */ ({
        id: row.id,
        at: row.at,
        did: p.did,
        summary: p.summary,
        found: (p.found || []).map((/** @type {any} */ f) => f.title),
        next: p.next || "",
        restReason: p.restReason || null,
        protected: !!(p.protectedRepositories?.length || p.protectedOperations),
        turnId: p.turnId || null,
      });
    });
  // Each log's own turn, however many came after it: the tools it used
  // (null when the turn predates tool tracing). A turn still running has
  // not recorded them yet and adds nothing.
  const turnIds = [
    ...new Set(logs.map((/** @type {any} */ l) => l.turnId).filter(Boolean)),
  ];
  const ofLog = new Map(
    turnIds.length
      ? m.db
          .prepare(
            `SELECT id,value FROM model_turns WHERE agent_id=? AND id IN (${turnIds.map(() => "?").join(",")})`,
          )
          .all(agentId, ...turnIds)
          .map((/** @type {any} */ row) => [row.id, JSON.parse(row.value)])
      : [],
  );
  for (const log of logs) {
    const turn = ofLog.get(log.turnId);
    if (turn && turn.status !== "running")
      log.toolCalls = Array.isArray(turn.toolCalls) ? turn.toolCalls : null;
  }
  return { logs: logs.slice(0, limit), hasMore: logs.length > limit };
}

/** @param {any} m @param {string} agentId @param {number} now */
function subjectActivity(m, agentId, now) {
  const turns = m.db
    .prepare(
      "SELECT value FROM model_turns WHERE agent_id=? AND json_extract(value,'$.conversation')='@subject' AND json_extract(value,'$.startedAt')>?",
    )
    .all(agentId, now - 86400000)
    .map((/** @type {any} */ row) => JSON.parse(row.value))
    .filter((/** @type {any} */ t) => t.status !== "running");
  /** @param {any} t */
  const work = (t) =>
    (t.toolCalls || []).filter(
      (/** @type {any} */ c) => c.name !== "subject_log",
    ).length;
  return {
    ...subjectLogs(m, agentId),
    stats24h: {
      turns: turns.length,
      active: turns.filter(
        (/** @type {any} */ t) => actionCount(t.toolCalls ?? []) > 0,
      ).length,
      logged: turns.filter((/** @type {any} */ t) =>
        (t.toolCalls || []).some(
          (/** @type {any} */ c) => c.name === "subject_log" && c.ok,
        ),
      ).length,
      toolCalls: turns.reduce(
        (/** @type {number} */ n, /** @type {any} */ t) => n + work(t),
        0,
      ),
      traced: turns.filter((/** @type {any} */ t) => Array.isArray(t.toolCalls))
        .length,
    },
  };
}

/** @param {any} runtime @param {any} a */
function subjectConsoleState(runtime, a) {
  if (!subjectInboxEnabled(a))
    return { inbox: [], rest: roleRest(runtime, a), focus: null };
  const inbox = runtime.subjectInbox;
  const state = inbox.state(a.id);
  // Project only the list fields the console renders; viewing does not consume a proposal.
  const rows = new Map(
    (state.items || [])
      .filter((/** @type {any} */ i) =>
        inbox.sourceAllowed(a, i.source, i.desktopUnified),
      )
      .map((/** @type {any} */ i) => [i.id, i]),
  );
  for (const item of contactItems(runtime, a, runtime.now()))
    rows.set(item.id, item);
  return {
    rest: roleRest(runtime, a),
    focus: inbox.focus(a),
    inbox: [...rows.values()]
      .sort((x, y) => y.createdAt - x.createdAt)
      .map((i) => ({
        kind: i.proposal.kind,
        summary: i.proposal.note || i.proposal.topic || i.proposal.reason || "",
        source: i.source,
        status:
          i.decision === "defer" && i.status === "pending"
            ? "deferred"
            : i.status,
        createdAt: i.createdAt,
        reviewAt: i.reviewAt,
      })),
  };
}

/** @param {any} srv @param {any} reqCtx */
export async function handleMindRoutes(srv, reqCtx) {
  const { runtime } = srv;
  const { req, res, url, send, readBody } = reqCtx;

  if (req.method === "GET" && url.pathname === "/api/subject/logs") {
    const a = runtime.agent(url.searchParams.get("agentId"));
    const params = z
      .object({
        query: z.string().max(500).default(""),
        did: z.string().max(32).default(""),
        offset: z.coerce
          .number()
          .int()
          .nonnegative()
          .max(Number.MAX_SAFE_INTEGER)
          .default(0),
        limit: z.coerce.number().int().min(1).max(50).default(5),
      })
      .parse(Object.fromEntries(url.searchParams));
    return send(subjectLogs(runtime.memory.bind(a.id), a.id, params));
  }
  if (req.method === "GET" && url.pathname === "/api/mind") {
    const a = runtime.agent(url.searchParams.get("agentId")),
      m = runtime.memory.bind(a.id);
    // A mood is about the people whose messages it cites; the card and the
    // timeline show each other by reference, nothing is copied.
    const moods = m.identity.moodHistory(500),
      about = m.identity.moodPeople(moods, qqAccountId(runtime.config, a)),
      cards = m.identity
        .personCards()
        .map((/** @type {any} */ card) =>
          withInteraction(
            m,
            card,
            runtime.now(),
            qqAccountId(runtime.config, a),
          ),
        ),
      cardOf = new Map(cards.map((/** @type {any} */ c) => [c.personId, c])),
      namesOf = (/** @type {string} */ qq) =>
        JSON.parse(
          m.db
            .prepare("SELECT names FROM people WHERE agent_id=? AND qq=?")
            .get(a.id, qq)?.names || "[]",
        );
    const shownMoods = moods.slice(0, 50),
      diariesIn = m.diariesInMoods(
        shownMoods.map((/** @type {any} */ x) => x.id),
      );
    return send({
      current: m.identity.withEvidence(m.identity.initialize(a, runtime.now())),
      anchors: m.identity.anchors(a),
      history: m.identity
        .history()
        .map((/** @type {any} */ v) => m.identity.withEvidence(v)),
      candidates: m.identity
        .list("self_candidates")
        .map((/** @type {any} */ c) => m.identity.withEvidence(c)),
      intents: m.identity.list("intentions"),
      // Read-only: the agent's own projects, active ones first.
      projects: m.identity.projects(),
      // Read-only: only the agent writes or clears its own mood.
      mood: {
        current: m.identity.currentMood(runtime.now()),
        history: shownMoods.map((/** @type {any} */ x) => ({
          ...x,
          people: about.get(x.id).map((/** @type {string} */ personId) => ({
            personId,
            call: cardOf.get(personId)?.call || "",
            name: namesOf(personId).at(-1) || "",
            card: cardOf.has(personId),
          })),
          diaries: diariesIn.get(x.id) || [],
        })),
      },
      personCards: cards.map((/** @type {any} */ card) => ({
        ...card,
        names: namesOf(card.personId),
        corrections: m.corrections.forPeople([card.personId]),
        moods: moods
          .filter((/** @type {any} */ x) =>
            about.get(x.id).includes(card.personId),
          )
          .slice(0, 5)
          .map(
            (
              /** @type {any} */ {
                id,
                action,
                mood,
                intensity,
                reason,
                writtenAt,
              },
            ) => ({
              id,
              action,
              mood,
              intensity,
              reason,
              writtenAt,
            }),
          ),
        diaries: m
          .diariesAbout(card.personId, 3)
          .map((/** @type {any} */ { id, title, updatedAt }) => ({
            id,
            title,
            updatedAt,
          })),
        // Read-only: promises, shared moments and boundaries the agent
        // keeps beside the card, open ones first.
        items: m.identity
          .personItems(card.personId)
          .map(
            (
              /** @type {any} */ {
                id,
                kind,
                body,
                status,
                outcome,
                revision,
                createdAt,
                updatedAt,
                createdIn,
              },
            ) => ({
              id,
              revision,
              kind,
              body,
              status,
              outcome,
              createdAt,
              updatedAt,
              createdIn,
            }),
          ),
      })),
      subject: {
        checkStatus: runtime.subject.checkStatus(
          a,
          residentLifeMode(runtime.config.gaia, a.id) === "world",
        ),
        ...m.state("@subject"),
        ...subjectActivity(m, a.id, runtime.now()),
        ...subjectConsoleState(runtime, a),
        pendingActivities: runtime.subject.pendingActivities(a.id),
        turns: m.db
          .prepare(
            "SELECT value FROM model_turns WHERE agent_id=? AND json_extract(value,'$.conversation')='@subject' ORDER BY json_extract(value,'$.startedAt') DESC, id DESC LIMIT 10",
          )
          .all(a.id)
          .map((/** @type {any} */ row) => JSON.parse(row.value)),
      },
      turns: m.identity.list("model_turns").slice(0, 50),
      sessions: m.db
        .prepare(
          "SELECT conversation,value FROM runtime WHERE agent_id=? AND (conversation IN ('@subject','@desktop','@world') OR conversation LIKE 'group:%' OR conversation LIKE 'private:%')",
        )
        .all(a.id)
        .map((/** @type {any} */ r) => ({
          conversation: r.conversation,
          ...readConversationState(JSON.parse(r.value)),
        })),
      retired: m.identity.list("session_history").slice(0, 30),
    });
  }
  if (req.method === "POST" && url.pathname === "/api/self") {
    const data = await readBody(),
      a = runtime.agent(data.agentId),
      m = runtime.memory.bind(a.id);
    if (
      !Number.isSafeInteger(data.expectedVersion) ||
      typeof data.reason !== "string"
    )
      throw Error("INVALID_SELF_EDIT");
    if (data.action === "restore")
      return send(
        m.identity.restore(
          data.version,
          data.expectedVersion,
          data.reason,
          runtime.now(),
        ),
      );
    if (
      data.action !== "edit" ||
      typeof data.body !== "string" ||
      data.body.length > a.selfPolicy.maxBodyChars
    )
      throw Error("INVALID_SELF_EDIT");
    return send(
      m.identity.adminEdit(
        {
          body: data.body,
          reason: data.reason,
          expectedVersion: data.expectedVersion,
        },
        runtime.now(),
      ),
    );
  }
  // Read when a card's panel opens, not with every /api/mind: what was
  // sent under each of its versions and where the person spoke lately.
  if (req.method === "GET" && url.pathname === "/api/person-card/links") {
    const a = runtime.agent(url.searchParams.get("agentId")),
      m = runtime.memory.bind(a.id),
      personId = url.searchParams.get("personId") || "";
    if (!/^\d{5,12}$/.test(personId)) throw Error("INVALID_PERSON");
    const card = m.identity.personCard(personId);
    return send({
      sent: card ? m.sentUnderCard(card.id) : [],
      chats: m.recentChatsWith(personId),
    });
  }
  if (req.method === "POST" && url.pathname === "/api/person-card") {
    const data = await readBody(),
      a = runtime.agent(data.agentId),
      m = runtime.memory.bind(a.id);
    if (!Number.isSafeInteger(data.expectedRevision))
      throw Error("INVALID_PERSON_NOTE");
    if (data.action === "delete")
      return send(
        m.identity.deletePersonCard(
          String(data.personId),
          data.expectedRevision,
        ),
      );
    if (data.action !== "edit") throw Error("INVALID_PERSON_NOTE");
    // An administrator edit is a new revision; the agent sees it the next
    // time this person speaks in each conversation.
    return send(
      m.identity.savePersonCard(
        {
          personId: data.personId,
          call: data.call ?? "",
          body: data.body,
          closenessOverride: data.closenessOverride,
          expectedRevision: data.expectedRevision,
        },
        { writtenIn: "console", author: "admin", now: runtime.now() },
      ),
    );
  }
  if (req.method === "POST" && url.pathname === "/api/person-item") {
    const data = await readBody(),
      a = runtime.agent(data.agentId),
      m = runtime.memory.bind(a.id);
    if (
      data.action !== "delete" ||
      !Number.isSafeInteger(data.expectedRevision)
    )
      throw Error("INVALID_PERSON_ITEM");
    return send(
      m.identity.deletePersonItem(String(data.id), data.expectedRevision),
    );
  }
  if (req.method === "POST" && url.pathname === "/api/intent/cancel") {
    const data = await readBody(),
      a = runtime.agent(data.agentId),
      m = runtime.memory.bind(a.id),
      i = m.identity.get("intentions", data.id);
    if (i.revision !== data.expectedRevision) throw Error("REVISION_CONFLICT");
    if (
      ["completed", "cancelled", "expired", "failed", "unknown"].includes(
        i.status,
      )
    )
      throw Error("INTENT_CLOSED");
    return send(
      runtime.subject.transition(
        a.id,
        i,
        "cancelled",
        "administrator cancellation",
      ),
    );
  }
  if (req.method === "GET" && url.pathname === "/api/home")
    return send({
      agents: runtime.config.agents.map((/** @type {any} */ a) => {
        const backend = runtime.config.backends.find(
          (/** @type {any} */ b) => b.id === a.backendId,
        );
        return {
          ...homeSummary(runtime.memory, a.id, { now: runtime.now() }),
          freeTimeCheck: runtime.subject.checkStatus(
            a,
            residentLifeMode(runtime.config.gaia, a.id) === "world",
          ),
          portrait: backend ? residentArt(a, backend)?.id : null,
        };
      }),
    });
  if (req.method === "GET" && url.pathname === "/api/session-transcripts") {
    const agent = runtime.agent(url.searchParams.get("agentId"));
    const db = runtime.memory.db;
    const key = url.searchParams.get("key");
    const before = url.searchParams.get("before");
    if (!key && !before) return send(listSessionTranscripts(db, agent.id));
    if (!key || !/^[a-f0-9]{64}$/.test(key) || (before && before.length > 100))
      return send({ error: "INVALID_REQUEST" }, 400);
    const read = new AbortController();
    const disconnect = () => read.abort();
    res.once("close", disconnect);
    try {
      const result = await sessionTranscript({
        db,
        dataRoot: runtime.installationRoot,
        agentId: agent.id,
        key,
        before,
        now: runtime.now(),
        signal: read.signal,
      });
      return result ? send(result) : send({ error: "RECORD_NOT_FOUND" }, 404);
    } finally {
      res.removeListener("close", disconnect);
    }
  }
  if (req.method === "GET" && url.pathname === "/api/activity") {
    const a = runtime.agent(url.searchParams.get("agentId"));
    const filter = url.searchParams.get("filter") || "all";
    if (!["all", "subject", "chat", "browse"].includes(filter))
      throw Error("INVALID_ACTIVITY_FILTER");
    const before = Number(url.searchParams.get("before"));
    return send(
      activityPage(
        runtime.memory,
        a.id,
        /** @type {any} */ ({
          filter,
          before:
            Number.isSafeInteger(before) && before > 0 ? before : undefined,
          limit: 20,
          now: runtime.now(),
        }),
      ),
    );
  }
  if (req.method === "GET" && url.pathname === "/api/deliveries") {
    const a = runtime.agent(url.searchParams.get("agentId"));
    return send(
      runtime.memory.bind(a.id).unresolvedDeliveries({
        offset: Math.max(
          0,
          Math.min(100000, Number(url.searchParams.get("offset")) || 0),
        ),
        limit: 20,
      }),
    );
  }
  if (req.method === "POST" && url.pathname === "/api/deliveries/reconcile") {
    const data = deliveryReconciliation.parse(await readBody(1024)),
      a = runtime.agent(data.agentId);
    return send(
      runtime.memory
        .bind(a.id)
        .reconcileDelivery(data.requestId, data.resolution),
    );
  }
  return false;
}
