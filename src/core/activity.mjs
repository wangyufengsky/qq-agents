import { actionCount } from "./stamina.mjs";
import { chatText } from "../memory/chat-word-mask.mjs";
// A role's activity timeline: one entry per model turn (a chat reply or a
// free-time turn), with what that turn actually did attached. Records are
// linked by conversation and the turn's time window; nothing is stored here.
import {
  memoryRecallDiagnostic,
  sanitizeBackendDiagnostic,
} from "./session-records.mjs";

const SUBJECT = "@subject";
const GRACE_MS = 5000;
const EVENT_KINDS = [
  "app.observation",
  "subject.log",
  "message.sent",
  "action.confirmed",
  "message.send-result",
  "external.read",
  "github.read",
];
const DIAGNOSTIC_ORIGINS = {
  finalization: "回合收尾",
  protocol: "协议检查",
  "process-exit": "进程退出",
  stdin: "进程输入通道",
  "tool-hook": "工具权限钩子",
  terminal: "模型结果",
};
const BACKEND_OUTCOME_SUMMARIES = {
  success: "模型成功",
  failed: "模型回合失败",
  cancelled: "模型已取消",
};
const WORKER_OUTCOME_SUMMARIES = {
  healthy: "进程正常",
  recycled: "进程已回收",
  "exit-warning": "进程退出告警",
};
const SESSION_DISPOSITION_SUMMARIES = {
  retained: "会话保留",
  retiring: "会话退休未完成",
  retired: "会话已退休",
};
const iso = (ms) => new Date(ms).toISOString();
const clip = (s, n) => {
  const t = String(s || "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
};
const parse = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
};
function diagnosticSummary(diagnostic) {
  const parts = [];
  if (Object.hasOwn(DIAGNOSTIC_ORIGINS, diagnostic.origin))
    parts.push(DIAGNOSTIC_ORIGINS[diagnostic.origin]);
  if (Object.hasOwn(BACKEND_OUTCOME_SUMMARIES, diagnostic.backendOutcome))
    parts.push(BACKEND_OUTCOME_SUMMARIES[diagnostic.backendOutcome]);
  if (Object.hasOwn(WORKER_OUTCOME_SUMMARIES, diagnostic.workerOutcome))
    parts.push(WORKER_OUTCOME_SUMMARIES[diagnostic.workerOutcome]);
  if (
    Object.hasOwn(SESSION_DISPOSITION_SUMMARIES, diagnostic.sessionDisposition)
  )
    parts.push(SESSION_DISPOSITION_SUMMARIES[diagnostic.sessionDisposition]);
  if (diagnostic.trustedTerminal === true) parts.push("模型终态已确认");
  else if (diagnostic.trustedTerminal === false) parts.push("模型终态未确认");
  if (diagnostic.wrapperError === true) parts.push("启动器告警");
  if (diagnostic.ioCode) parts.push("输入通道异常");
  if (diagnostic.hookReason) parts.push(diagnostic.hookReason);
  if (Number.isSafeInteger(diagnostic.exitCode))
    parts.push(`进程退出码 ${diagnostic.exitCode}`);
  return parts.join(" · ") || "后端诊断记录";
}
function safeBackendDiagnostic(value) {
  const result = sanitizeBackendDiagnostic(value);
  return result ? { ...result, summary: diagnosticSummary(result) } : null;
}
function safeTurnOutcomes(turn) {
  const safe = sanitizeBackendDiagnostic(turn) || {};
  const legacyOutcome = sanitizeBackendDiagnostic({
    backendOutcome: turn.modelOutcome,
  })?.backendOutcome;
  const backendOutcome = safe.backendOutcome || legacyOutcome;
  return {
    ...(backendOutcome ? { backendOutcome } : {}),
    ...(safe.workerOutcome ? { workerOutcome: safe.workerOutcome } : {}),
    ...(safe.sessionDisposition
      ? { sessionDisposition: safe.sessionDisposition }
      : {}),
    backendDiagnostics: Array.isArray(turn.backendDiagnostics)
      ? turn.backendDiagnostics
          .slice(-16)
          .map(safeBackendDiagnostic)
          .filter(Boolean)
      : [],
  };
}
function outcomeSummary(outcomes, status) {
  const parts = [
    BACKEND_OUTCOME_SUMMARIES[outcomes.backendOutcome],
    WORKER_OUTCOME_SUMMARIES[outcomes.workerOutcome],
    SESSION_DISPOSITION_SUMMARIES[outcomes.sessionDisposition],
  ].filter(Boolean);
  if (status === "failed" && outcomes.backendOutcome !== "failed")
    parts.push("回合失败");
  return parts.join(" · ");
}
const isTimelineConversation = (c) =>
  c === SUBJECT || c.startsWith("group:") || c.startsWith("private:");

// Browse records of one turn, grouped by content: list items, the page read
// and its comments merge under one title instead of one row per record.
function browsing(rows) {
  const contents = new Map(),
    searches = [],
    failures = [];
  for (const row of rows) {
    const a = parse(row.payload).app || {};
    if (a.ok === false) {
      failures.push({
        platform: a.platform,
        operation: a.operation,
        error: a.error,
      });
      continue;
    }
    if (a.operation === "search" && !a.key) {
      searches.push({ platform: a.platform, query: clip(a.query, 60) });
      continue;
    }
    const key = a.key || row.id;
    const item = contents.get(key) || {
      key,
      recordId: row.id,
      platform: a.platform,
      title: "",
      url: a.url || null,
      listed: false,
      read: false,
      comments: [],
    };
    if (a.operation === "comments")
      item.comments.push({
        author: clip(a.author, 24),
        text: clip(a.text, 80),
      });
    else {
      if (a.title) item.title ||= clip(a.title, 80);
      if (a.operation === "read") {
        item.read = true;
        item.recordId = row.id;
      } else item.listed = true;
      if (a.query)
        searches.push({ platform: a.platform, query: clip(a.query, 60) });
    }
    if (!item.url && a.url) item.url = a.url;
    contents.set(key, item);
  }
  const items = [...contents.values()].map((x) => ({
    ...x,
    title: x.title || "（未取得标题的内容）",
  }));
  // Read pages first; listed-only items are the feed the turn skimmed.
  items.sort(
    (a, b) =>
      Number(b.read) - Number(a.read) || b.comments.length - a.comments.length,
  );
  const unique = [];
  for (const s of searches)
    if (!unique.some((u) => u.platform === s.platform && u.query === s.query))
      unique.push(s);
  return { items, searches: unique, failures };
}

// A sent message, and the turn that wrote it, keep only references to the
// cards and mood they rested on; look up what those said then. The card's
// older versions are in its history, and a card deleted (or deleted and
// written again) no longer has that id. Turns recorded before cards carried
// an id name the card by person and revision only.
function references(m) {
  const cards = new Map();
  let moods;
  const card = (ref) => {
    if (!cards.has(ref.personId))
      cards.set(ref.personId, m.identity.personCard(ref.personId));
    const now = cards.get(ref.personId);
    if (!now || (ref.id && now.id !== ref.id))
      return { personId: ref.personId, revision: ref.revision, deleted: true };
    const version =
      now.revision === ref.revision
        ? now
        : now.history?.find((h) => h.revision === ref.revision);
    return {
      personId: ref.personId,
      revision: ref.revision,
      // An old version beyond the kept history has only its number.
      ...(version?.call ? { call: clip(version.call, 40) } : {}),
    };
  };
  const mood = (id) => {
    moods ??= new Map(m.identity.moodHistory(500).map((x) => [x.id, x]));
    const x = moods.get(id);
    // A turn can be shown a mood's clearing ("the mood has passed").
    return x?.action === "set"
      ? { mood: clip(x.mood, 40), intensity: x.intensity }
      : x
        ? { cleared: true }
        : { missing: true };
  };
  return {
    basis(payload) {
      const ref = payload.personCard,
        b = {
          ...(ref?.id && ref.personId ? { personCard: card(ref) } : {}),
          ...(payload.moodId ? { mood: mood(payload.moodId) } : {}),
        };
      return Object.keys(b).length ? b : null;
    },
    // What a turn's prompt carried, as its model_turns record wrote down.
    seen(turn) {
      const s = {
        ...(turn.moodShown ? { mood: mood(turn.moodShown) } : {}),
        ...(Array.isArray(turn.personCards) && turn.personCards.length
          ? { personCards: turn.personCards.map(card) }
          : {}),
      };
      return Object.keys(s).length ? s : null;
    },
  };
}

export function activityPage(
  memory,
  agentId,
  { before, filter = "all", limit = 20, now = Date.now() } = {},
) {
  const m = memory.bind(agentId);
  const cap = Math.min(Math.max(limit, 1), 50);
  const ceiling = Number.isFinite(before) ? before : Number.MAX_SAFE_INTEGER;
  const conversationClause =
    filter === "subject"
      ? "AND json_extract(value,'$.conversation')='@subject'"
      : filter === "chat"
        ? "AND (json_extract(value,'$.conversation') LIKE 'group:%' OR json_extract(value,'$.conversation') LIKE 'private:%')"
        : "AND (json_extract(value,'$.conversation')='@subject' OR json_extract(value,'$.conversation') LIKE 'group:%' OR json_extract(value,'$.conversation') LIKE 'private:%')";
  // Browsing can only be judged after linking, so read a wider batch for it.
  const batch = filter === "browse" ? cap * 4 : cap + 1;
  const scanned = m.db
    .prepare(
      `SELECT value FROM model_turns WHERE agent_id=? AND json_extract(value,'$.startedAt')<? ${conversationClause} ORDER BY json_extract(value,'$.startedAt') DESC LIMIT ?`,
    )
    .all(agentId, ceiling, batch)
    .map((r) => parse(r.value));
  // Learner and other internal turns are not part of a role's timeline.
  const turns = scanned.filter(
    (t) =>
      t.conversation && isTimelineConversation(t.conversation) && t.startedAt,
  );
  const scanEnd =
    scanned.length === batch ? scanned.at(-1).startedAt || null : null;
  if (!turns.length) return { items: [], nextBefore: scanEnd };
  const windowOf = (t) => [t.startedAt - 1000, (t.endedAt || now) + GRACE_MS];
  const from = Math.min(...turns.map((t) => windowOf(t)[0])),
    to = Math.max(...turns.map((t) => windowOf(t)[1]));
  const events = m.db
    .prepare(
      `SELECT id,conversation,kind,status,observed_at AS at,body,payload FROM events WHERE agent_id=? AND observed_at>=? AND observed_at<=? AND kind IN (${EVENT_KINDS.map(() => "?").join(",")}) ORDER BY seq`,
    )
    .all(agentId, iso(from), iso(to), ...EVENT_KINDS);
  const diaries = m.db
    .prepare(
      "SELECT id,title,created_at AS createdAt,updated_at AS updatedAt,metadata FROM diaries WHERE agent_id=? AND updated_at>=? AND updated_at<=?",
    )
    .all(agentId, iso(from), iso(to));
  const intents = m.identity.list("intentions");
  const refs = references(m);
  // A private target with a person card shows the card's call and opens it.
  const cards = new Map();
  const person = (target) => {
    const [kind, id] = String(target || "").split(":");
    if (kind !== "private" || !id) return null;
    if (!cards.has(id)) cards.set(id, m.identity.personCard(id));
    const card = cards.get(id);
    return card ? { personId: id, call: clip(card.call, 40) } : null;
  };
  // A turn that sent nothing is read around the last message it heard before
  // it started (an hour at most, like the context window it opens).
  const heard = m.db.prepare(
    "SELECT id FROM events WHERE agent_id=? AND conversation=? AND kind='message.received' AND observed_at>=? AND observed_at<=? ORDER BY seq DESC LIMIT 1",
  );
  const within = (t, at) => {
    const [a, b] = windowOf(t),
      x = typeof at === "number" ? at : Date.parse(at);
    return x >= a && x <= b;
  };
  const entries = turns.map((t) => {
    const mine = events.filter(
      (e) => e.conversation === t.conversation && within(t, e.at),
    );
    const log = mine
      .filter((e) => e.kind === "subject.log")
      .map((e) => {
        const p = parse(e.payload);
        return {
          did: p.did,
          summary: p.summary,
          found: (p.found || []).map((f) => f.title),
          next: p.next || "",
          restReason: p.restReason || null,
        };
      })
      .at(-1);
    const sent = mine
      .filter((e) => e.kind === "message.sent" || e.kind === "action.confirmed")
      .map((e) => {
        const b = refs.basis(parse(e.payload));
        return {
          id: e.id,
          text: clip(chatText(m.db, e.body), 120),
          action: e.kind === "action.confirmed",
          ...(b ? { basis: b } : {}),
        };
      });
    const failedSends = mine.filter(
      (e) => e.kind === "message.send-result" && e.status === "failed",
    ).length;
    const unknownSends = mine.filter(
      (e) => e.kind === "message.send-result" && e.status === "unknown",
    ).length;
    const writes = diaries
      .filter((d) => within(t, d.updatedAt))
      .filter((d) => {
        // writtenIn is { conversation, connectionId } (older rows may hold a string).
        const w = parse(d.metadata).writtenIn,
          where = typeof w === "string" ? w : w?.conversation;
        return !where || where === t.conversation;
      })
      .map((d) => ({
        id: d.id,
        title: clip(d.title, 60),
        revised: d.createdAt !== d.updatedAt,
      }));
    const created = intents
      .filter((i) => i.createdIn === t.conversation && within(t, i.createdAt))
      .map((i) => {
        const p = person(i.target);
        return {
          topic: clip(i.topic, 60),
          target: i.target,
          status: i.status,
          ...(p ? { person: p } : {}),
        };
      });
    const decided = intents
      .filter((i) => i.target === t.conversation)
      .flatMap((i) =>
        (i.history || [])
          .filter(
            (h) =>
              ["selected", "deferred", "cancelled", "completed"].includes(
                h.status,
              ) && within(t, h.at),
          )
          .map((h) => {
            const p = person(i.target);
            return {
              topic: clip(i.topic, 60),
              status: h.status,
              ...(p ? { person: p } : {}),
            };
          }),
      );
    const reads = mine.filter(
      (e) => e.kind === "external.read" || e.kind === "github.read",
    ).length;
    const calls = Array.isArray(t.toolCalls) ? t.toolCalls : null;
    const seen = refs.seen(t);
    const outcomes = safeTurnOutcomes(t);
    // Where this turn's messages sit in the chat: its first sent message (an
    // action has no place on the message timeline), else what it last heard.
    const contextId =
      t.conversation === SUBJECT
        ? null
        : mine.find((e) => e.kind === "message.sent")?.id ||
          heard.get(
            agentId,
            t.conversation,
            iso(t.startedAt - 3600000),
            iso(t.startedAt + 1000),
          )?.id ||
          null;
    return {
      turnId: t.id,
      conversation: t.conversation,
      kind: t.conversation === SUBJECT ? "subject" : "chat",
      reasons: t.reason || [],
      startedAt: t.startedAt,
      endedAt: t.endedAt || null,
      status: t.status,
      ...outcomes,
      ...(t.memoryRecall && {
        memoryRecall: memoryRecallDiagnostic(t, { includeContribution: true }),
      }),
      tools: calls && {
        total: calls.length,
        failed: calls.filter((c) => !c.ok).length,
        names: [...new Set(calls.map((c) => c.name))],
      },
      log: log || null,
      sent,
      failedSends,
      unknownSends,
      browsing: browsing(mine.filter((e) => e.kind === "app.observation")),
      externalReads: reads,
      diaries: writes,
      intents: { created, decided },
      contextId,
      ...(seen ? { seen } : {}),
    };
  });
  const filtered =
    filter === "browse"
      ? entries.filter(
          (e) =>
            e.browsing.items.length ||
            e.browsing.searches.length ||
            e.externalReads,
        )
      : entries;
  const page = filtered.slice(0, cap);
  // Continue after the last shown entry, or past everything scanned when the
  // browse filter matched fewer entries than the page holds.
  const nextBefore = filtered.length > cap ? page.at(-1).startedAt : scanEnd;
  return { items: page, nextBefore };
}

// Per-role home summary for the last 24 hours: what it did, its latest entry
// and when its next free time is. Counts only; no message text beyond the
// latest entry's own summary or reply.
export function homeSummary(memory, agentId, { now = Date.now() } = {}) {
  const m = memory.bind(agentId),
    since = now - 86400000,
    sinceIso = iso(since);
  const turns = m.db
    .prepare(
      "SELECT value FROM model_turns WHERE agent_id=? AND json_extract(value,'$.startedAt')>? AND (json_extract(value,'$.conversation')='@subject' OR json_extract(value,'$.conversation') LIKE 'group:%' OR json_extract(value,'$.conversation') LIKE 'private:%')",
    )
    .all(agentId, since)
    .map((r) => parse(r.value));
  const free = turns.filter((t) => t.conversation === SUBJECT);
  const work = (t) =>
    Array.isArray(t.toolCalls) ? actionCount(t.toolCalls) : null;
  const count = (sql, ...args) => m.db.prepare(sql).get(agentId, ...args).n;
  const latest = activityPage(memory, agentId, { limit: 1, now }).items[0];
  const subject = parse(
    m.db
      .prepare(
        "SELECT value FROM runtime WHERE agent_id=? AND conversation='@subject'",
      )
      .get(agentId)?.value || "{}",
  );
  // Only a mood still in effect; an expired or cleared one reads as calm.
  const mood = m.identity.currentMood(now);
  // Turns per hour over the last day, oldest first, chat and free time apart,
  // so the home card can show when the role was busy.
  const hourly = Array.from({ length: 24 }, () => ({ chat: 0, free: 0 }));
  for (const t of turns) {
    const i = Math.floor((t.startedAt - since) / 3600000);
    if (i >= 0 && i < 24)
      hourly[i][t.conversation === SUBJECT ? "free" : "chat"]++;
  }
  return {
    agentId,
    hourly,
    mood: mood
      ? {
          mood: clip(mood.mood, 40),
          intensity: mood.intensity,
          expiresAt: mood.expiresAt,
        }
      : null,
    last24h: {
      chatTurns: turns.length - free.length,
      sent: count(
        "SELECT COUNT(*) AS n FROM events WHERE agent_id=? AND kind='message.sent' AND observed_at>?",
        sinceIso,
      ),
      freeTime: free.length,
      freeTimeActive: free.filter((t) => work(t) > 0).length,
      worldTurns: count(
        "SELECT COUNT(*) AS n FROM model_turns WHERE agent_id=? AND json_extract(value,'$.conversation')='@world' AND json_extract(value,'$.startedAt')>?",
        since,
      ),
      reads: count(
        "SELECT COUNT(DISTINCT json_extract(payload,'$.app.key')) AS n FROM events WHERE agent_id=? AND kind='app.observation' AND observed_at>? AND json_extract(payload,'$.app.operation')='read'",
        sinceIso,
      ),
      diaries: count(
        "SELECT COUNT(*) AS n FROM diaries WHERE agent_id=? AND updated_at>?",
        sinceIso,
      ),
    },
    latest: latest
      ? {
          kind: latest.kind,
          conversation: latest.conversation,
          startedAt: latest.startedAt,
          did: latest.log?.did || null,
          ...(latest.backendOutcome
            ? { backendOutcome: latest.backendOutcome }
            : {}),
          ...(latest.workerOutcome
            ? { workerOutcome: latest.workerOutcome }
            : {}),
          ...(latest.sessionDisposition
            ? { sessionDisposition: latest.sessionDisposition }
            : {}),
          ...(outcomeSummary(latest, latest.status)
            ? { summary: outcomeSummary(latest, latest.status) }
            : {}),
          text:
            latest.log?.summary ||
            latest.sent[0]?.text ||
            latest.browsing.items[0]?.title ||
            null,
        }
      : null,
    nextFreeTimeAt: subject.nextCheckAt || null,
  };
}
