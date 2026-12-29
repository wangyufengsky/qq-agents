import { experienceBody } from "./world-experience.mjs";
import {
  exportEvidenceAllowed,
  withGardenExportPrivacy,
} from "./garden-export-privacy.mjs";
import { registeredWorldId } from "../gaia/host-identity.mjs";
import {
  attachWorldEvidence,
  worldEvidenceConnection,
  initializeWorldEvidence,
  reconcileBoardWithdrawals,
} from "../dream/board-history.mjs";
import { recordCognitionContext } from "../dream/influence.mjs";
import { chatText, chatDisplayFields } from "./chat-word-mask.mjs";
import { initializeDreamPurge, reconcileDreamPurges } from "../dream/purge.mjs";
import {
  DREAM_SCHEMA_VERSION,
  upgradeDreamProvenance,
  exportDreamCheckpoint,
  initializeDreamTables,
} from "../dream/schema.mjs";
import {
  INPUT_SCHEMA_VERSION,
  initializeInputTables,
  initializeRouteEvidence,
  migrateInputBaselines,
  writeReviewed,
} from "./input-state.mjs";
import {
  EXPORT_TABLES,
  exportHeader,
  withExportManifest,
} from "./export-format.mjs";
import { initializeDesktopObservationSummaries } from "./desktop-observation-summaries.mjs";
import {
  initializeDesktopArchive,
  isGroupConversation,
} from "../home/desktop-archive.mjs";
import {
  socialSafeExportRow,
  storedSocialEvidence,
  mergeProtection,
} from "./protection.mjs";
import { withoutClosenessCache } from "../core/closeness.mjs";
import { RECALL_NOTICE_BODY, recallAnnotation } from "./recalls.mjs";
import fs from "node:fs";
import { Corrections } from "./corrections.mjs";
import { qqFaces } from "../transport/qq-faces.mjs";
import { ConversationDue } from "./conversation-due.mjs";
import {
  isConversation,
  readConversationState,
  writeConversationState,
} from "./conversation-state.mjs";
import { initializeRecallHealth } from "./recall-health.mjs";
import { IdentityMemory, migrateIdentity } from "./identity.mjs";
import {
  provenance,
  sceneForMatch,
  fitScene,
  deduplicateScenes,
} from "./scenes.mjs";
import { migrateSearch, related } from "./search.mjs";
import { migrateTimeline } from "./timeline.mjs";
import { around } from "./around.mjs";
import { migrateMessageIds, observeKnownMessage } from "./message-ids.mjs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { initializeProjectWork } from "./project-work.mjs";
import { initializeWorkspaceTables } from "../workspace/store.mjs";
import {
  createDraftTables,
  MEMORY_DRAFT_SCHEMA_VERSION,
  QQDraftStore,
} from "./qq-drafts.mjs";
import { createHash, randomUUID } from "node:crypto";

const json = JSON.stringify;
const parse = (s) => JSON.parse(s);
// New action attempts carry an explicit type. The bounded legacy kinds were
// already persisted before that marker; body wording never establishes a type.
const actionDelivery = (payload) =>
  payload.deliveryType === "action" ||
  ["react", "recall", "poke"].includes(payload.actionKind);
const now = () => new Date().toISOString();
const hash = (s) => createHash("sha256").update(s).digest("hex");
const text = (s, max = 2 * 1024 * 1024) => {
  if (typeof s !== "string" || s.length > max) throw Error("INVALID_TEXT");
  return s;
};
const num = (x, def, min, max) => {
  if (x === undefined) return def;
  if (!Number.isSafeInteger(x) || x < min || x > max)
    throw Error("INVALID_BUDGET");
  return x;
};
// Ties a machine transcript to the voice message it was made from.
export const transcriptKey = (eventId) => `voice-transcript:${eventId}:0`;
const TRANSCRIPT_NOTICE = "语音转写：机器识别，可能有误；原消息未改动";
const disclosure = (source, current) =>
  source === current ? "current-conversation" : "agent-judged-recollection";
// A source kind is not an exact conversation key. Reject this common mistake
// instead of returning an empty page that can be mistaken for missing memories.
function recallScope(conversation, conversationType) {
  if (
    ["group", "private", "group:*", "private:*"].includes(conversation) ||
    (conversationType !== undefined &&
      !["group", "private"].includes(conversationType)) ||
    (conversationType &&
      conversation &&
      !conversation.startsWith(conversationType + ":"))
  )
    throw Error("INVALID_MEMORY_SCOPE");
}
function budget(items, maxChars) {
  let used = 2;
  const out = [];
  for (const item of items) {
    const deduped = deduplicateScenes([...out, item]).at(-1);
    let entry = !out.length ? fitScene(deduped, maxChars) : deduped,
      size = json(entry).length + 1;
    if (size + 2 > maxChars && out.length === 0) {
      entry = {
        id: item.id,
        type: item.type,
        seq: item.seq,
        ...(item.recalled
          ? { recalled: item.recalled, recallNotice: item.recallNotice }
          : {}),
        conversation: item.conversation,
        disclosure: item.disclosure,
        ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
        summaryOmitted: true,
        ...mergeProtection(item),
        ...(item.protectedOperations ? { protectedOperations: true } : {}),
        ...(item.protectedRepositories?.length
          ? { protectedRepositories: item.protectedRepositories }
          : {}),
        hint: "Use memory_read for bounded expansion",
      };
      size = json(entry).length + 1;
    }
    if (used + size > maxChars) break;
    out.push(entry);
    used += size;
  }
  return out;
}

export function assertMemoryAgentId(agentId) {
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(agentId)) throw Error("INVALID_AGENT");
}
export class MemoryStore {
  constructor(file, { worldFile, worldId } = {}) {
    this.file = file === ":memory:" ? file : path.resolve(file);
    if (file !== ":memory:")
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    /** @type {DatabaseSync} */
    this.db = new DatabaseSync(file);
    try {
      const version = this.db.prepare("PRAGMA user_version").get().user_version;
      if (version > DREAM_SCHEMA_VERSION)
        throw Error("MEMORY_SCHEMA_NEWER_THAN_CODE");
      if (file !== ":memory:") fs.chmodSync(file, 0o600);
      // Connection settings must take effect before opening a schema transaction.
      this.db.exec(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;",
      );
      // Batch schema writes without weakening FULL durability or nesting the
      // independently versioned migrations' transactions.
      this.transaction(() =>
        this.db.exec(`
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,agent_id TEXT NOT NULL,dedupe TEXT NOT NULL,connection_id TEXT NOT NULL,conversation TEXT NOT NULL,kind TEXT NOT NULL,direction TEXT NOT NULL,status TEXT NOT NULL,message_id TEXT,sender_id TEXT,occurred_at TEXT NOT NULL,observed_at TEXT NOT NULL,body TEXT NOT NULL,payload TEXT NOT NULL,origin TEXT NOT NULL,UNIQUE(agent_id,dedupe));
      CREATE INDEX IF NOT EXISTS events_scope ON events(agent_id,conversation,seq);
      CREATE INDEX IF NOT EXISTS events_recall_projection ON events(agent_id,json_extract(payload,'$.recalledEventId')) WHERE kind='action.confirmed';
      CREATE INDEX IF NOT EXISTS events_scene ON events(agent_id,connection_id,conversation,seq);
      CREATE INDEX IF NOT EXISTS events_message_ref ON events(agent_id,connection_id,conversation,message_id);
      CREATE INDEX IF NOT EXISTS events_people ON events(agent_id,sender_id,occurred_at);
      CREATE INDEX IF NOT EXISTS events_gaia_observed ON events(agent_id,observed_at,seq) WHERE conversation='@gaia' AND kind='gaia.experience';
      CREATE TABLE IF NOT EXISTS diaries(id TEXT PRIMARY KEY,agent_id TEXT NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,revision INTEGER NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,metadata TEXT NOT NULL,origin TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS diaries_agent ON diaries(agent_id,updated_at);
      CREATE TABLE IF NOT EXISTS diary_revisions(id TEXT NOT NULL,revision INTEGER NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,metadata TEXT NOT NULL,written_at TEXT NOT NULL,PRIMARY KEY(id,revision),FOREIGN KEY(id) REFERENCES diaries(id));
      CREATE TABLE IF NOT EXISTS people(agent_id TEXT NOT NULL,qq TEXT NOT NULL,names TEXT NOT NULL,PRIMARY KEY(agent_id,qq));
      CREATE TABLE IF NOT EXISTS deliveries(agent_id TEXT NOT NULL,request_id TEXT NOT NULL,conversation TEXT NOT NULL,payload_hash TEXT NOT NULL,status TEXT NOT NULL,message_id TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(agent_id,request_id));
      CREATE INDEX IF NOT EXISTS deliveries_message ON deliveries(agent_id,conversation,message_id);
      CREATE TABLE IF NOT EXISTS qzone_approvals(id TEXT PRIMARY KEY,agent_id TEXT NOT NULL,request_id TEXT NOT NULL,state TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,value TEXT NOT NULL,UNIQUE(agent_id,request_id));
      CREATE INDEX IF NOT EXISTS qzone_approvals_state ON qzone_approvals(agent_id,state,created_at);
      CREATE INDEX IF NOT EXISTS deliveries_status ON deliveries(agent_id,status);
      CREATE TABLE IF NOT EXISTS runtime(agent_id TEXT NOT NULL,conversation TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(agent_id,conversation));
      CREATE TABLE IF NOT EXISTS migrations(agent_id TEXT NOT NULL,source TEXT NOT NULL,digest TEXT NOT NULL,imported_at TEXT NOT NULL,PRIMARY KEY(agent_id,source,digest));
      CREATE TABLE IF NOT EXISTS person_notes(agent_id TEXT NOT NULL,person_id TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(agent_id,person_id));
      CREATE TABLE IF NOT EXISTS moods(agent_id TEXT NOT NULL,id TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(agent_id,id));
      CREATE TABLE IF NOT EXISTS person_items(agent_id TEXT NOT NULL,id TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(agent_id,id));
      CREATE TABLE IF NOT EXISTS activity_history(agent_id TEXT NOT NULL,project_id TEXT NOT NULL,revision INTEGER NOT NULL,value TEXT NOT NULL,PRIMARY KEY(agent_id,project_id,revision));
      CREATE TABLE IF NOT EXISTS memory_corrections(agent_id TEXT NOT NULL,id TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(agent_id,id));
      CREATE TABLE IF NOT EXISTS projects(agent_id TEXT NOT NULL,id TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(agent_id,id));
      CREATE TABLE IF NOT EXISTS world_intentions(agent_id TEXT NOT NULL,id TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(agent_id,id));
      CREATE INDEX IF NOT EXISTS world_intention_triggers ON world_intentions(agent_id,json_extract(value,'$.worldId'),json_extract(value,'$.status'),json_extract(value,'$.eventType'));
      CREATE TABLE IF NOT EXISTS world_intention_revisions(agent_id TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,value TEXT NOT NULL,PRIMARY KEY(agent_id,id,revision),FOREIGN KEY(agent_id,id) REFERENCES world_intentions(agent_id,id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS creative_intentions(agent_id TEXT NOT NULL,id TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(agent_id,id));
      CREATE UNIQUE INDEX IF NOT EXISTS creative_intentions_inspiration ON creative_intentions(agent_id,json_extract(value,'$.inspiration.dreamId'),json_extract(value,'$.inspiration.index'));
      CREATE UNIQUE INDEX IF NOT EXISTS creative_intentions_project ON creative_intentions(agent_id,json_extract(value,'$.projectId'));
      `),
      );
      // agentId|eventId of voice messages whose transcript is still running.
      this.transcribing = new Set();
      initializeWorldEvidence(this.db);
      migrateSearch(this.db, version);
      if (version < 4) this.transaction(() => migrateIdentity(this.db));
      initializeRecallHealth(this.db);
      migrateTimeline(this.db, version);
      migrateMessageIds(this.db, version);
      if (version < MEMORY_DRAFT_SCHEMA_VERSION)
        this.transaction(() => {
          createDraftTables(this.db);
          this.db.exec(`PRAGMA user_version=${MEMORY_DRAFT_SCHEMA_VERSION}`);
        });
      if (version < INPUT_SCHEMA_VERSION)
        this.transaction(() => {
          initializeInputTables(this.db);
          migrateInputBaselines(this.db);
          this.db.exec(`PRAGMA user_version=${INPUT_SCHEMA_VERSION}`);
        });
      if (version < DREAM_SCHEMA_VERSION)
        this.transaction(() => {
          initializeDreamTables(this.db);
          if (version < 10) upgradeDreamProvenance(this.db);
          this.db.exec(`PRAGMA user_version=${DREAM_SCHEMA_VERSION}`);
        });
      initializeRouteEvidence(this.db);
      initializeDesktopArchive(this.db);
      initializeDesktopObservationSummaries(this.db);
      this.due = new ConversationDue(this.db);
      this.transaction(() => {
        initializeProjectWork(this.db);
        initializeWorkspaceTables(this.db);
        this.due.initialize();
        const hadDreamPurge = this.db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='dream_privacy_purge_apply'",
          )
          .get();
        initializeDreamPurge(this.db);
        if (!hadDreamPurge) {
          const agents = this.db
            .prepare(
              "SELECT agent_id FROM cognition_evidence UNION SELECT agent_id FROM memory_corrections",
            )
            .all();
          if (agents.length) {
            const registered = registeredWorldId(this.db);
            if (worldId && registered && worldId !== registered)
              throw Error("GAIA_HOST_UNAVAILABLE");
            const expected = registered ?? worldId;
            if (expected) {
              // Historical privacy repair must see the same board that supports these citations.
              attachWorldEvidence(
                this.db,
                worldFile ??
                  path.join(path.dirname(file), "gaia", "gaia.sqlite"),
                String(expected),
              );
            }
            for (const { agent_id } of agents)
              reconcileDreamPurges(this.bind(agent_id));
          }
        }
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  close() {
    this.db.close();
  }
  interruptDeliveries() {
    // Called only at the process exit boundary; confirmed receipts never regress.
    return this.db
      .prepare(
        "UPDATE deliveries SET status='unknown',updated_at=? WHERE status='pending'",
      )
      .run(now());
  }
  /** @template T @param {()=>T} fn @returns {T} */
  transaction(fn) {
    return withImmediateTransaction(this.db, fn);
  }
  bind(agentId, { reconcileBoard = true } = {}) {
    assertMemoryAgentId(agentId);
    try {
      if (reconcileBoard) reconcileBoardWithdrawals(this.db);
    } catch (error) {
      // An unavailable world must fail its evidence reads, independently of chat memory.
      if (error?.message !== "GAIA_HOST_UNAVAILABLE") throw error;
    }
    return new AgentMemory(this, agentId);
  }
}
class AgentMemory {
  constructor(store, agentId) {
    this.store = store;
    this.db = store.db;
    this.agentId = agentId;
    this.identity = new IdentityMemory(this);
    this.corrections = new Corrections(this);
  }
  append(e, id = randomUUID()) {
    if (!e.dedupe || !e.conversation || !e.kind)
      throw Error("EVENT_IDENTITY_REQUIRED");
    const observedMessage = observeKnownMessage(this, e);
    if (observedMessage) return observedMessage;
    const observed = e.observedAt || now();
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO events(id,agent_id,dedupe,connection_id,conversation,kind,direction,status,message_id,sender_id,occurred_at,observed_at,body,payload,origin) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        this.agentId,
        text(e.dedupe, 1000),
        e.connectionId || "",
        text(e.conversation, 100),
        e.kind,
        e.direction || "in",
        e.status || "observed",
        e.messageId ?? null,
        e.senderId ?? null,
        e.occurredAt || observed,
        observed,
        text(e.body || ""),
        json(e.payload || {}),
        e.origin || "live",
      );
    return {
      inserted: !!result.changes,
      ...this.db
        .prepare("SELECT id,seq FROM events WHERE agent_id=? AND dedupe=?")
        .get(this.agentId, e.dedupe),
    };
  }
  person(qq, name) {
    if (!qq) return;
    const row = this.db
      .prepare("SELECT names FROM people WHERE agent_id=? AND qq=?")
      .get(this.agentId, qq);
    // The name seen now goes last, even one used before, so the last entry is
    // the one in use.
    const seen = String(name || "");
    const names = [
      ...(row ? parse(row.names) : []).filter((x) => x !== seen),
      ...(seen ? [seen] : []),
    ].slice(-30);
    this.db
      .prepare("INSERT OR REPLACE INTO people VALUES(?,?,?)")
      .run(this.agentId, qq, json(names));
  }
  // A send is archived as an attempt and then its outcome, both carrying the
  // full text. Returns the outcome once one exists.
  sendOutcome(row) {
    const request =
      row.kind === "message.send-attempt" &&
      /^send:(.+):pending$/.exec(row.dedupe || "")?.[1];
    if (!request) return null;
    return (
      this.db
        .prepare(
          "SELECT id,seq,kind,status FROM events WHERE agent_id=? AND dedupe IN (?,?,?)",
        )
        .get(
          this.agentId,
          `send:${request}:sent`,
          `send:${request}:failed`,
          `send:${request}:unknown`,
        ) || null
    );
  }
  // Feed entry for the model. A resolved attempt keeps its place, so read
  // progress still covers every seq, but its text is only on the outcome.
  feedEvent(row, current, page, { fullText = false } = {}) {
    // Its text already rides on the voice message in this same page.
    if (
      row.kind === "voice.transcript" &&
      page?.has(parse(row.payload).sourceEventId)
    )
      return {
        id: row.id,
        seq: row.seq,
        type: row.kind,
        conversation: row.conversation,
        direction: row.direction,
        sourceEventId: parse(row.payload).sourceEventId,
        notice: "语音转写记录；文字已附在原消息的 voiceTranscript 里。",
      };
    const outcome = this.sendOutcome(row);
    if (!outcome) {
      const event = this.event(row, current, true);
      if (
        !fullText ||
        ![
          "message.received",
          "message.sent",
          "legacy.message-observation",
          "voice.transcript",
        ].includes(row.kind)
      )
        return event;
      return {
        ...event,
        body: chatText(this.db, row.body),
        bodyTruncated: false,
        ...(event.voiceTranscript
          ? { voiceTranscript: this.voiceTranscript(row, false) }
          : {}),
      };
    }
    const payload = parse(row.payload);
    return {
      id: row.id,
      seq: row.seq,
      type: row.kind,
      conversation: row.conversation,
      direction: row.direction,
      status: row.status,
      outcome: {
        id: outcome.id,
        seq: outcome.seq,
        type: outcome.kind,
        status: outcome.status,
      },
      notice: "发送尝试；正文和发送结果只在 outcome 这条记录里出现一次。",
      ...mergeProtection(payload),
      protectedRepositories: payload.protectedRepositories || [],
      ...(payload.protectedOperations === true
        ? { protectedOperations: true }
        : {}),
    };
  }
  // A voice message keeps its body; its machine transcript, a separate
  // record, is shown beside it, or marked pending while it is running.
  voiceTranscript(row, summary = false) {
    if (row.kind !== "message.received" || !row.payload.includes('"record"'))
      return undefined;
    const segments = parse(row.payload).segments;
    if (!Array.isArray(segments) || !segments.some((s) => s?.type === "record"))
      return undefined;
    const t = this.db
      .prepare(
        `SELECT id,body,payload FROM events WHERE agent_id=? AND dedupe=? AND kind='voice.transcript'
        AND connection_id=? AND conversation=?`,
      )
      .get(
        this.agentId,
        transcriptKey(row.id),
        row.connection_id,
        row.conversation,
      );
    // A parent's readable metadata cannot grant the transcript's independent
    // audience. Protected transcripts remain separate records for that audience.
    if (t && Object.keys(mergeProtection(parse(t.payload))).length)
      return undefined;
    if (t) {
      const displayed = chatText(this.db, t.body);
      return {
        id: t.id,
        text: summary ? displayed.slice(0, 1000) : displayed,
        ...(summary && displayed.length > 1000 ? { textTruncated: true } : {}),
        notice: TRANSCRIPT_NOTICE,
      };
    }
    if (this.store.transcribing.has(this.agentId + "|" + row.id))
      return {
        status: "pending",
        notice: "语音转写中；完成后作为单独的 voice.transcript 记录出现",
      };
    return undefined;
  }
  recallAnnotation(id) {
    return recallAnnotation(this.db, this.agentId, id);
  }
  event(row, current, summary = false) {
    return this.#event(row, current, summary, true);
  }
  // Gateway operations need the original attachment locators and forward snapshots.
  // Keep recall tombstones, audience metadata and send-attempt protection on both paths.
  transportEvent(row, current) {
    return this.#event(row, current, false, false);
  }
  #event(row, current, summary, display) {
    const payload = parse(row.payload);
    if (row.kind === "message.send-attempt") delete payload.submission;
    const recall = row.kind === "message.recalled";
    const body = recall
      ? RECALL_NOTICE_BODY
      : display
        ? chatText(this.db, experienceBody(row, payload))
        : row.body;
    const transcript = row.kind === "voice.transcript",
      voiceTranscript = this.voiceTranscript(row, summary),
      faces = qqFaces(payload.segments);
    return {
      id: row.id,
      seq: row.seq,
      type: row.kind,
      conversation: row.conversation,
      connectionId: row.connection_id,
      senderId: row.sender_id,
      messageId: row.message_id,
      occurredAt: row.occurred_at,
      observedAt: row.observed_at,
      status: row.status,
      direction: row.direction,
      origin: row.origin,
      disclosure: disclosure(row.conversation, current),
      ...mergeProtection(payload),
      protectedRepositories: payload.protectedRepositories || [],
      ...(payload.protectedOperations === true
        ? { protectedOperations: true }
        : {}),
      privacy: row.conversation.startsWith("private:")
        ? "private-conversation"
        : isGroupConversation(row.conversation)
          ? "group-conversation"
          : "internal",
      epistemic: transcript
        ? "Machine transcription of a voice message; may contain recognition errors and is not the speaker's verified words"
        : "Observed speech/event; not independently verified fact",
      body: summary ? body.slice(0, 200) : body,
      bodyTruncated: summary && body.length > 200,
      ...(transcript ? { sourceEventId: payload.sourceEventId } : {}),
      ...(voiceTranscript ? { voiceTranscript } : {}),
      ...(faces ? { qqFaces: faces } : {}),
      ...chatDisplayFields(this.db, provenance(row)),
      ...this.corrections.annotation("event", row.id),
      ...this.recallAnnotation(row.id),
      ...(!summary && !recall
        ? { payload: display ? chatDisplayFields(this.db, payload) : payload }
        : {}),
    };
  }
  diary(row, summary = false) {
    return {
      id: row.id,
      type: "diary",
      ...this.corrections.annotation("diary", row.id, row.revision),
      epistemic:
        "AI diary/opinion, not verified event; evidence links do not prove every sentence",
      title: row.title,
      body: summary ? row.body.slice(0, 200) : row.body,
      ...(summary ? { bodyTruncated: row.body.length > 200 } : {}),
      revision: row.revision,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      origin: row.origin,
      metadata: parse(row.metadata),
      disclosure: "agent-judged-diary",
      privacy: "personal-diary",
      ...mergeProtection(parse(row.metadata)),
      protectedOperations: parse(row.metadata).protectedOperations === true,
      protectedRepositories: parse(row.metadata).protectedRepositories || [],
    };
  }
  search(q = {}, current = "", { projectEvent } = {}) {
    recallScope(q.conversation, q.conversationType);
    const limit = num(q.limit, 10, 1, 50),
      offset = num(q.cursor?.eventOffset ?? q.offset, 0, 0, 10000000),
      maxChars = num(q.maxChars, 6000, 512, 16000);
    const sceneOptions = {
      before: num(q.contextBefore, 2, 0, 5),
      after: num(q.contextAfter, 2, 0, 5),
      seconds: num(q.contextSeconds, 600, 1, 3600),
    };
    const types = q.type || "all";
    if (!["all", "event", "diary"].includes(types))
      throw Error("INVALID_RECORD_TYPE");
    const literals = text(q.query || "", 200)
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const terms = literals.map(
      (s) => "%" + s.replace(/[\\%_]/g, (c) => "\\" + c) + "%",
    );
    const where = ["agent_id=?"],
      args = [this.agentId];
    const eventCeiling = num(
      q.cursor?.eventCeiling,
      this.db
        .prepare(
          "SELECT COALESCE(MAX(seq),0) AS n FROM events WHERE agent_id=?",
        )
        .get(this.agentId).n,
      0,
      Number.MAX_SAFE_INTEGER,
    );
    where.push("seq<=?");
    args.push(eventCeiling);
    if (q.conversationType) {
      where.push("conversation LIKE ?");
      args.push(q.conversationType + ":%");
    }
    if (q.cursor?.beforeSeq != null) {
      where.push("seq<?");
      args.push(num(q.cursor.beforeSeq, 0, 1, Number.MAX_SAFE_INTEGER));
    }
    const indexed = literals.filter(
      (s) => [...s].length >= 3 && !s.includes("\0"),
    );
    if (indexed.length) {
      where.push(
        "seq IN (SELECT rowid FROM events_fts WHERE events_fts MATCH ?)",
      );
      args.push(
        indexed.map((s) => '"' + s.replaceAll('"', '""') + '"').join(" AND "),
      );
    }
    for (const [field, key] of [
      ["connection_id", "connectionId"],
      ["conversation", "conversation"],
      ["kind", "kind"],
    ])
      if (q[key]) {
        where.push(field + "=?");
        args.push(text(q[key], 100));
      }
    if (q.person) {
      const person = text(q.person, 100);
      where.push(
        "(sender_id=? OR (conversation='@desktop' AND json_extract(payload,'$.desktop.senderQq')=?))",
      );
      args.push(person, person);
    }
    for (const [key, op] of [
      ["from", ">="],
      ["to", "<="],
    ])
      if (q[key]) {
        where.push("occurred_at" + op + "?");
        args.push(q[key]);
      }
    for (const term of terms) {
      where.push("body LIKE ? ESCAPE '\\'");
      args.push(term);
    }
    const rows =
      types === "diary" || q.cursor?.eventsDone
        ? []
        : this.db
            .prepare(
              `SELECT * FROM events WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT ? OFFSET ?`,
            )
            .all(...args, limit + 1, q.cursor?.beforeSeq != null ? 0 : offset)
            .map((r) => {
              const event = this.event(r, current, true);
              if (projectEvent) return projectEvent(event);
              return {
                ...event,
                scene: this.corrections.scene(
                  sceneForMatch(this.db, this.agentId, r, sceneOptions),
                ),
              };
            })
            .filter(Boolean);
    // Separate pagination lanes prevent diary offsets from hiding message rows.
    let diaries = [];
    const diaryCeiling = q.cursor?.diaryCeiling || now();
    const diaryOffset = num(
      q.cursor?.diaryOffset ?? q.diaryOffset,
      0,
      0,
      10000000,
    );
    if (
      types !== "event" &&
      !q.conversation &&
      !q.conversationType &&
      !q.connectionId &&
      !q.kind &&
      !q.cursor?.diariesDone
    ) {
      const dw = ["agent_id=?"],
        da = [this.agentId];
      // Console diary sources refer to the recorded writing scene, even after a revision.
      if (q.diarySource) {
        dw.push("json_extract(metadata,'$.writtenIn.conversation')=?");
        da.push(text(q.diarySource, 200));
      }
      for (const t of terms) {
        dw.push("(title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')");
        da.push(t, t);
      }
      if (q.person) {
        dw.push(
          "EXISTS (SELECT 1 FROM json_each(diaries.metadata,'$.people') WHERE value=?)",
        );
        da.push(q.person);
      }
      for (const [key, op] of [
        ["from", ">="],
        ["to", "<="],
      ])
        if (q[key]) {
          dw.push("updated_at" + op + "?");
          da.push(q[key]);
        }
      // Pin to the newest creation time on the first page; use a tuple seek so
      // inserting new diaries does not shift later pages. Revisions are live.
      dw.push("created_at<=?");
      da.push(diaryCeiling);
      if (q.cursor?.diaryBefore) {
        dw.push("(updated_at<? OR (updated_at=? AND id<?))");
        da.push(
          q.cursor.diaryBefore.time,
          q.cursor.diaryBefore.time,
          q.cursor.diaryBefore.id,
        );
      }
      diaries = this.db
        .prepare(
          `SELECT * FROM diaries WHERE ${dw.join(" AND ")} ORDER BY updated_at DESC,id DESC LIMIT ? OFFSET ?`,
        )
        .all(...da, limit + 1, q.cursor?.diaryBefore ? 0 : diaryOffset)
        .map((r) => this.diary(r, true));
    }
    const items = budget(
        rows.slice(0, limit),
        diaries.length ? Math.floor(maxChars / 2) : maxChars,
      ),
      left = maxChars - json(items).length;
    const diaryItems = budget(diaries.slice(0, limit), Math.max(0, left));
    const moreEvents = rows.length > items.length,
      moreDiaries = diaries.length > diaryItems.length;
    const nextCursor =
      moreEvents || moreDiaries
        ? {
            eventCeiling,
            beforeSeq: items.at(-1)?.seq ?? q.cursor?.beforeSeq,
            diaryCeiling,
            diaryBefore: diaryItems.length
              ? {
                  time: diaryItems.at(-1).updatedAt,
                  id: diaryItems.at(-1).id,
                }
              : q.cursor?.diaryBefore,
            eventOffset: offset + items.length,
            diaryOffset: diaryOffset + diaryItems.length,
            eventsDone: !moreEvents,
            diariesDone: !moreDiaries,
          }
        : null;
    return {
      items,
      diaries: diaryItems,
      scope: {
        conversationType: q.conversationType || "all",
        conversation: q.conversation || null,
      },
      hasMore: !!nextCursor,
      continueWith: nextCursor
        ? { tool: "memory_search", arguments: { ...q, cursor: nextCursor } }
        : null,
      nextOffset: moreEvents ? offset + items.length : null,
      nextDiaryOffset: moreDiaries ? diaryOffset + diaryItems.length : null,
      nextCursor,
      truncated:
        items.length < Math.min(rows.length, limit) ||
        diaryItems.length < Math.min(diaries.length, limit),
      notice:
        "Only this page of your own matching records is shown, newest first. Omitted conversation searches across conversations, not just the current chat. Use conversationType=group/private for a source kind; conversation requires an exact key such as group:20000. If hasMore, call continueWith before concluding older or other-chat memories are absent. Empty filtered results do not establish that the whole memory store is empty. Use source, participants and reply links to judge context; neighboring messages need not be one topic. You decide what is appropriate to say from your own recollections and diaries; no per-send recall approval is required.",
    };
  }
  related(q, current = "") {
    return related(this, q, current);
  }
  readRecord({ id, revision }, current = "") {
    let row = this.db
        .prepare("SELECT * FROM events WHERE agent_id=? AND id=?")
        .get(this.agentId, id),
      item;
    if (row) item = this.event(row, current);
    else {
      row = this.db
        .prepare("SELECT * FROM diaries WHERE agent_id=? AND id=?")
        .get(this.agentId, id);
      if (!row) throw Error("RECORD_NOT_FOUND");
      item = this.diary(row);
      if (revision !== undefined) {
        const r = this.db
          .prepare("SELECT * FROM diary_revisions WHERE id=? AND revision=?")
          .get(id, revision);
        if (!r) throw Error("REVISION_NOT_FOUND");
        item = {
          ...item,
          ...this.corrections.annotation("diary", id, revision),
          title: r.title,
          body: r.body,
          metadata: parse(r.metadata),
          revision: r.revision,
          writtenAt: r.written_at,
        };
      }
    }
    return item;
  }
  view({ id, offset = 0, maxChars = 8000, revision }, current = "") {
    num(offset, 0, 0, 10000000);
    num(maxChars, 8000, 512, 16000);
    if (revision !== undefined) num(revision, 1, 1, Number.MAX_SAFE_INTEGER);
    const item = this.readRecord({ id, revision }, current);
    const body = item.body || "";
    const latestRevision =
      item.type === "diary"
        ? this.db
            .prepare("SELECT revision FROM diaries WHERE agent_id=? AND id=?")
            .get(this.agentId, id).revision
        : undefined;
    return {
      id,
      type: item.type,
      title: item.title,
      body: body.slice(offset, offset + maxChars),
      offset,
      nextOffset: offset + maxChars < body.length ? offset + maxChars : null,
      totalChars: body.length,
      revision: item.revision,
      latestRevision,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      writtenAt: item.writtenAt,
      occurredAt: item.occurredAt,
      ...(item.recalled
        ? { recalled: item.recalled, recallNotice: item.recallNotice }
        : {}),
      conversation: item.conversation,
      senderId: item.senderId,
      senderName: item.senderName,
      origin: item.origin,
      ...(item.type === "voice.transcript"
        ? { sourceEventId: item.sourceEventId, notice: TRANSCRIPT_NOTICE }
        : {}),
      ...(item.voiceTranscript
        ? { voiceTranscript: item.voiceTranscript }
        : {}),
      ...(item.qqFaces ? { qqFaces: item.qqFaces } : {}),
    };
  }
  read(
    { id, offset = 0, maxChars = 8000, revision },
    current = "",
    { item = this.readRecord({ id, revision }, current), captureVersion } = {},
  ) {
    num(offset, 0, 0, 10000000);
    num(maxChars, 8000, 512, 16000);
    const complete = json(item),
      chunk = complete.slice(offset, offset + maxChars);
    captureVersion?.(hash(complete));
    return {
      id,
      format: "json-text-chunk",
      chunk,
      offset,
      nextOffset:
        offset + maxChars < complete.length ? offset + maxChars : null,
      totalChars: complete.length,
      disclosure: item.disclosure,
      conversation: item.conversation,
      ...mergeProtection(item),
      protectedOperations: item.protectedOperations === true,
      protectedRepositories: item.protectedRepositories || [],
    };
  }
  conversation(
    {
      conversation,
      connectionId,
      aroundId,
      aroundCursor,
      contextSeconds,
      afterSeq = 0,
      beforeSeq,
      limit = 20,
      maxChars = 12000,
      fullText = false,
    },
    current = "",
  ) {
    recallScope(conversation);
    // Without an anchor the timeline needs a source; an unbound value would
    // otherwise fail inside SQLite as an unclassified error.
    if (!aroundId && typeof conversation !== "string")
      throw Error("INVALID_MEMORY_SCOPE");
    num(limit, 20, 1, 50);
    num(maxChars, 12000, 512, 16000);
    num(afterSeq, 0, 0, Number.MAX_SAFE_INTEGER);
    if (aroundCursor && !aroundId)
      throw Error("TIMELINE_CURSOR_REQUIRES_ANCHOR");
    let rows;
    if (aroundId) {
      return around(
        this,
        { aroundId, aroundCursor, contextSeconds, limit, maxChars },
        current,
        budget,
      );
    } else if (beforeSeq !== undefined) {
      num(beforeSeq, 0, 1, Number.MAX_SAFE_INTEGER);
      rows = this.db
        .prepare(
          "SELECT * FROM events WHERE agent_id=? AND conversation=? AND (? IS NULL OR connection_id=?) AND seq<? ORDER BY seq DESC LIMIT ?",
        )
        .all(
          this.agentId,
          conversation,
          connectionId ?? null,
          connectionId ?? null,
          beforeSeq,
          limit,
        )
        .reverse();
    } else
      rows = this.db
        .prepare(
          "SELECT * FROM events WHERE agent_id=? AND conversation=? AND (? IS NULL OR connection_id=?) AND seq>? ORDER BY seq LIMIT ?",
        )
        .all(
          this.agentId,
          conversation,
          connectionId ?? null,
          connectionId ?? null,
          afterSeq,
          limit + (fullText ? 1 : 0),
        );
    // A reader in its own conversation (the model) sees each outgoing text
    // once; the console reads the plain archive.
    const page = new Set(rows.map((r) => r.id));
    const items = budget(
      rows
        .slice(0, limit)
        .map((r) =>
          current
            ? this.feedEvent(r, current, page, { fullText })
            : this.event(r, current, true),
        ),
      maxChars,
    );
    return {
      items,
      nextAfterSeq: items.at(-1)?.seq ?? afterSeq,
      readThroughSeq: null,
      markReadEligible: conversation === current,
      previousBeforeSeq: items.at(0)?.seq ?? null,
      source: rows.length ? provenance(rows[0]).source : null,
      scope: { conversation },
      notice:
        "This reads one exact conversation; the tool defaults to the current conversation when omitted. To discover memories from other chats use memory_search with conversationType=group/private or no conversation filter. Archive order only; adjacency is not a reply or causal relationship. Use memory_related for explicit replies/recalls across time.",
      truncated: items.length < rows.length,
    };
  }
  diaryWrite(
    { title, body, people = [], tags = [], evidence = [] },
    origin = "ai-diary",
    writtenIn = null,
    protectedOperations = false,
    protectedRepositories = [],
    protectedPeerQzoneTargets = [],
    protectedSocialSources = [],
    cognitionRefs = [],
  ) {
    text(title, 300);
    text(body, 32000);
    if (!title.trim() || !body.trim()) throw Error("EMPTY_DIARY");
    // Only a reference to the mood in effect, never a copy of it.
    const mood = this.identity.currentMood(Date.now()),
      evidenceMetadata = this.metadata({ people, tags, evidence }),
      metadata = {
        ...evidenceMetadata,
        ...mergeProtection(evidenceMetadata, {
          protectedSocialSources,
          protectedPeerQzoneTargets,
          protectedOperations,
          protectedRepositories,
        }),
        writtenIn,
        ...(mood ? { moodId: mood.id } : {}),
      },
      id = randomUUID(),
      time = now();
    return this.store.transaction(() => {
      this.db
        .prepare("INSERT INTO diaries VALUES(?,?,?,?,?,?,?,?,?)")
        .run(
          id,
          this.agentId,
          title,
          body,
          1,
          time,
          time,
          json(metadata),
          origin,
        );
      this.db
        .prepare(
          "INSERT INTO diary_revisions(id,revision,title,body,metadata,written_at) VALUES(?,?,?,?,?,?)",
        )
        .run(id, 1, title, body, json(metadata), time);
      recordCognitionContext(this, cognitionRefs, "diary", id, 1);
      return { id, revision: 1 };
    });
  }
  // Diaries that name this person in `people`, newest first, as memory_search
  // matches them. Callers that show them to a model apply the recall boundary.
  diariesAbout(personId, limit = -1) {
    return this.db
      .prepare(
        "SELECT * FROM diaries WHERE agent_id=? AND EXISTS (SELECT 1 FROM json_each(diaries.metadata,'$.people') WHERE value=?) ORDER BY updated_at DESC,id DESC LIMIT ?",
      )
      .all(this.agentId, String(personId), limit)
      .map((r) => this.diary(r, true));
  }
  // Diaries written while each of these moods was in effect, by the moodId
  // they kept, newest first. Titles only; the diary itself stays where it is.
  diariesInMoods(moodIds) {
    const byMood = new Map();
    if (!moodIds.length) return byMood;
    for (const r of this.db
      .prepare(
        "SELECT id,title,updated_at AS updatedAt,json_extract(metadata,'$.moodId') AS moodId FROM diaries WHERE agent_id=? AND json_extract(metadata,'$.moodId') IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC,id DESC",
      )
      .all(this.agentId, json(moodIds)))
      byMood.set(r.moodId, [
        ...(byMood.get(r.moodId) || []),
        { id: r.id, title: r.title, updatedAt: r.updatedAt },
      ]);
    return byMood;
  }
  // What was sent resting on one person card (the personCard reference a sent
  // message keeps), grouped by the revision it rested on, newest first. A card
  // deleted and written again has a new id, so it starts with nothing.
  sentUnderCard(cardId, perRevision = 3) {
    const byRevision = new Map();
    for (const r of this.db
      .prepare(
        "SELECT id,conversation,observed_at AS at,body,json_extract(payload,'$.personCard.revision') AS revision FROM events WHERE agent_id=? AND kind='message.sent' AND json_extract(payload,'$.personCard.id')=? ORDER BY seq DESC",
      )
      .all(this.agentId, String(cardId))) {
      const group = byRevision.get(r.revision) || { count: 0, recent: [] };
      group.count++;
      if (group.recent.length < perRevision)
        group.recent.push({
          id: r.id,
          conversation: r.conversation,
          at: r.at,
          ...this.recallAnnotation(r.id),
          text:
            (this.recallAnnotation(r.id).recallNotice || "") +
            Array.from(chatText(this.db, r.body || ""))
              .slice(0, 120)
              .join(""),
        });
      byRevision.set(r.revision, group);
    }
    return [...byRevision].map(([revision, group]) => ({
      revision,
      ...group,
    }));
  }
  // The groups and people this role has met, newest first, so the console can
  // offer them in pickers instead of asking for bare numbers. A group's name
  // is the latest one QQ sent with its messages; a person's is the latest
  // nickname, plus the call on their card when there is one.
  knownTargets({ groups = 200, people = 500 } = {}) {
    const named = this.db.prepare(
      "SELECT json_extract(payload,'$.raw.group_name') AS name FROM (SELECT payload FROM events WHERE agent_id=? AND conversation=? ORDER BY seq DESC LIMIT 200) WHERE json_extract(payload,'$.raw.group_name') IS NOT NULL LIMIT 1",
    );
    const groupRows = this.db
      .prepare(
        "SELECT conversation,MAX(observed_at) AS lastAt FROM events WHERE agent_id=? AND conversation LIKE 'group:%' GROUP BY conversation ORDER BY lastAt DESC LIMIT ?",
      )
      .all(this.agentId, groups)
      .map((r) => ({
        id: r.conversation.slice(6),
        name: named.get(this.agentId, r.conversation)?.name || "",
        lastAt: r.lastAt,
      }));
    const privateAt = new Map(
      this.db
        .prepare(
          "SELECT conversation,MAX(observed_at) AS lastAt FROM events WHERE agent_id=? AND conversation LIKE 'private:%' GROUP BY conversation",
        )
        .all(this.agentId)
        .map((r) => [r.conversation.slice(8), r.lastAt]),
    );
    const calls = new Map(
      this.identity.personCards().map((c) => [c.personId, c.call]),
    );
    const peopleRows = this.db
      .prepare("SELECT qq,names FROM people WHERE agent_id=?")
      .all(this.agentId)
      .map((r) => ({ id: r.qq, name: parse(r.names).at(-1) || "" }));
    // People only seen in a private chat still belong in the list.
    for (const id of privateAt.keys())
      if (!peopleRows.some((p) => p.id === id))
        peopleRows.push({ id, name: "" });
    const rank = (p) => (privateAt.has(p.id) ? 0 : calls.has(p.id) ? 1 : 2);
    return {
      groups: groupRows,
      people: peopleRows
        .filter((p) => /^\d{5,12}$/.test(p.id))
        .map((p) => ({
          ...p,
          ...(calls.get(p.id) ? { call: calls.get(p.id) } : {}),
          ...(privateAt.has(p.id)
            ? { private: true, lastAt: privateAt.get(p.id) }
            : {}),
        }))
        .sort(
          (a, b) =>
            rank(a) - rank(b) ||
            String(b.lastAt || "").localeCompare(String(a.lastAt || "")),
        )
        .slice(0, people),
    };
  }
  // Where this person has spoken lately: one row per source, with their last
  // message there so its surroundings can be read.
  recentChatsWith(personId, limit = 5) {
    return this.db
      .prepare(
        "SELECT conversation,connection_id AS connectionId,id AS lastId,MAX(occurred_at) AS lastAt,COUNT(*) AS messages FROM events WHERE agent_id=? AND sender_id=? AND direction='in' AND kind='message.received' GROUP BY conversation,connection_id ORDER BY lastAt DESC LIMIT ?",
      )
      .all(this.agentId, String(personId), limit);
  }
  metadata({ people = [], tags = [], evidence = [] }) {
    for (const list of [people, tags, evidence])
      if (
        !Array.isArray(list) ||
        list.length > 50 ||
        list.some((s) => typeof s !== "string" || s.length > 200)
      )
        throw Error("INVALID_METADATA");
    for (const id of evidence)
      if (
        !this.db
          .prepare(
            "SELECT id FROM events WHERE agent_id=? AND id=? UNION SELECT id FROM diaries WHERE agent_id=? AND id=?",
          )
          .get(this.agentId, id, this.agentId, id)
      )
        throw Error("EVIDENCE_NOT_OWNED");
    const protection = evidence.map((id) => {
      const row = this.db
        .prepare(
          "SELECT payload AS metadata FROM events WHERE agent_id=? AND id=? UNION ALL SELECT metadata FROM diaries WHERE agent_id=? AND id=?",
        )
        .get(this.agentId, id, this.agentId, id);
      return row ? parse(row.metadata) : {};
    });
    return { people, tags, evidence, ...mergeProtection(...protection) };
  }
  diaryRevise(
    { id, expectedRevision, title, body, people, tags, evidence },
    protectedOperations = false,
    protectedRepositories = [],
    protectedPeerQzoneTargets = [],
    protectedSocialSources = [],
    cognitionRefs = [],
  ) {
    text(title, 300);
    text(body, 32000);
    if (!title.trim() || !body.trim()) throw Error("EMPTY_DIARY");
    return this.store.transaction(() => {
      const old = this.db
        .prepare("SELECT * FROM diaries WHERE id=? AND agent_id=?")
        .get(id, this.agentId);
      if (!old) throw Error("RECORD_NOT_FOUND");
      if (old.revision !== expectedRevision) throw Error("REVISION_CONFLICT");
      const previous = parse(old.metadata),
        evidenceMetadata = this.metadata({
          people: people ?? previous.people,
          tags: tags ?? previous.tags,
          evidence: evidence ?? previous.evidence,
        }),
        metadata = {
          ...evidenceMetadata,
          ...mergeProtection(previous, evidenceMetadata, {
            protectedSocialSources,
            protectedPeerQzoneTargets,
            protectedOperations,
            protectedRepositories,
          }),
          ...(previous.writtenIn ? { writtenIn: previous.writtenIn } : {}),
          // The mood it was written in, not the mood at revision time.
          ...(previous.moodId ? { moodId: previous.moodId } : {}),
        };
      const revision = old.revision + 1,
        time = now();
      this.db
        .prepare(
          "UPDATE diaries SET title=?,body=?,revision=?,updated_at=?,metadata=? WHERE id=? AND agent_id=?",
        )
        .run(title, body, revision, time, json(metadata), id, this.agentId);
      this.db
        .prepare(
          "INSERT INTO diary_revisions(id,revision,title,body,metadata,written_at) VALUES(?,?,?,?,?,?)",
        )
        .run(id, revision, title, body, json(metadata), time);
      recordCognitionContext(this, cognitionRefs, "diary", id, revision);
      return { id, revision };
    });
  }
  reserveDelivery(requestId, conversation, payload) {
    text(requestId, 200);
    if (!requestId) throw Error("REQUEST_ID_REQUIRED");
    const digest = hash(json(payload)),
      time = now();
    this.db
      .prepare("INSERT OR IGNORE INTO deliveries VALUES(?,?,?,?,?,?,?,?)")
      .run(
        this.agentId,
        requestId,
        conversation,
        digest,
        "pending",
        null,
        time,
        time,
      );
    const row = this.db
      .prepare("SELECT * FROM deliveries WHERE agent_id=? AND request_id=?")
      .get(this.agentId, requestId);
    if (row.payload_hash !== digest || row.conversation !== conversation)
      throw Error("IDEMPOTENCY_CONFLICT");
    return row;
  }
  delivery(requestId) {
    return this.db
      .prepare("SELECT * FROM deliveries WHERE agent_id=? AND request_id=?")
      .get(this.agentId, requestId);
  }
  completeDelivery(requestId, status, messageId = null) {
    this.db
      .prepare(
        "UPDATE deliveries SET status=?,message_id=?,updated_at=? WHERE agent_id=? AND request_id=?",
      )
      .run(status, messageId, now(), this.agentId, requestId);
  }
  // A receipt is the authoritative fact. Local review projection must not
  // participate in this transaction or an already-sent request can regress.
  confirmDelivery(
    requestId,
    messageId,
    confirmation,
    drafts = new QQDraftStore(this.store),
  ) {
    const settle = () => {
      const delivery = this.delivery(requestId);
      if (!delivery) throw Error("DELIVERY_NOT_FOUND");
      if (!["pending", "unknown"].includes(delivery.status))
        throw Error("DELIVERY_ALREADY_SETTLED");
      this.completeDelivery(requestId, "sent", messageId);
      return drafts.recordConfirmation(this.agentId, requestId, confirmation);
    };
    return this.db.isTransaction ? settle() : this.store.transaction(settle);
  }
  projectConfirmedDeliveryReview(requestId) {
    return this.store.transaction(() => {
      const delivery = this.delivery(requestId);
      if (delivery?.status !== "sent") return [];
      const attempt = this.db
        .prepare(
          `SELECT sender_id, connection_id, conversation, payload FROM events
          WHERE agent_id=? AND dedupe=? AND kind='message.send-attempt'
            AND direction='out' AND conversation=?`,
        )
        .get(
          this.agentId,
          "send:" + requestId + ":pending",
          delivery.conversation,
        );
      const payload = attempt && parse(attempt.payload);
      const review =
        payload?.submission?.version === 1
          ? payload.submission.review
          : payload?.deliveryReview;
      const scope =
        attempt &&
        JSON.stringify([
          this.agentId,
          attempt.connection_id,
          attempt.sender_id,
          attempt.conversation,
          payload.messageNamespace || payload.referenceNamespace || "onebot",
        ]);
      const imported =
        review &&
        this.db
          .prepare(
            `SELECT 1 FROM qq_draft_items i
        JOIN qq_drafts g ON g.id=i.draft_id
        WHERE i.agent_id=? AND i.delivery_request_id=? AND g.imported=1`,
          )
          .get(this.agentId, requestId);
      const reviewed =
        !imported &&
        !payload?.reviewAuditOnly &&
        payload?.requestId === requestId &&
        review?.scope === scope &&
        Array.isArray(review?.refs)
          ? review.refs.filter(
              (ref) =>
                typeof ref?.id === "string" && typeof ref.version === "string",
            )
          : [];
      for (const ref of reviewed) writeReviewed(this.db, scope, requestId, ref);
      return reviewed;
    });
  }
  // An assigned sequence is evidence of a QQ message even when one segment
  // is absent. All projections read the same non-terminal evidence, including
  // a partial readback first discovered after a crash.
  deliveryContentStatus(requestId) {
    const prefix = "send:" + requestId + ":";
    const row = this.db
      .prepare(
        `SELECT proof.seq,coalesce(later.payload,initial.payload) AS detail
      FROM events proof
      LEFT JOIN events later ON later.agent_id=proof.agent_id AND later.dedupe=? AND later.kind='message.gateway-partial'
      LEFT JOIN events initial ON initial.agent_id=proof.agent_id AND initial.dedupe=? AND initial.kind='message.send-result'
      WHERE proof.agent_id=? AND proof.dedupe=? AND proof.kind='message.gateway-receipt'`,
      )
      .get(
        prefix + "partial",
        prefix + "unknown",
        this.agentId,
        prefix + "receipt",
      );
    if (!row) return {};
    const detail = row.detail && parse(row.detail);
    if (detail?.reason !== "MILKY_CONTENT_PARTIAL")
      return { reason: "MILKY_CONTENT_UNVERIFIED" };
    const missing = Array.isArray(detail.missing)
      ? detail.missing.filter((part) =>
          [
            "text",
            "image",
            "record",
            "video",
            "face",
            "reply",
            "at",
            "forward",
          ].includes(part),
        )
      : [];
    return { reason: detail.reason, missing };
  }
  unresolvedDeliveryCount() {
    return this.db
      .prepare(
        "SELECT count(*) AS total FROM deliveries WHERE agent_id=? AND status='unknown'",
      )
      .get(this.agentId).total;
  }
  unresolvedDeliveries({ offset = 0, limit = 20 } = {}) {
    const items = this.db
      .prepare(
        "SELECT d.request_id AS requestId,d.conversation,d.created_at AS createdAt,d.updated_at AS updatedAt,d.message_id AS messageId,json_extract(result.payload,'$.reason') AS reason,substr(e.body,1,200) AS preview,json_extract(e.payload,'$.mediaId') AS mediaId FROM deliveries d LEFT JOIN events result ON result.agent_id=d.agent_id AND result.dedupe='send:'||d.request_id||':unknown' LEFT JOIN events e ON e.agent_id=d.agent_id AND e.dedupe='send:'||d.request_id||':pending' WHERE d.agent_id=? AND d.status='unknown' ORDER BY d.updated_at DESC,d.request_id LIMIT ? OFFSET ?",
      )
      .all(this.agentId, limit, offset);
    for (const item of items)
      if (item.messageId != null)
        Object.assign(item, this.deliveryContentStatus(item.requestId));
    return { total: this.unresolvedDeliveryCount(), offset, items };
  }
  // Administrator verdict on an unknown receipt. Settled receipts never change,
  // and neither verdict resends: the same requestId stays fenced afterwards.
  reconcileDelivery(
    requestId,
    resolution,
    { by = "administrator", messageId = null, verifiedTime } = {},
  ) {
    const result = this.store.transaction(() => {
      const row = this.delivery(requestId);
      if (!row) throw Error("DELIVERY_NOT_FOUND");
      if (row.status !== "unknown") throw Error("DELIVERY_ALREADY_SETTLED");
      if (
        resolution === "failed" &&
        row.message_id != null &&
        this.deliveryContentStatus(requestId).reason === "MILKY_CONTENT_PARTIAL"
      )
        throw Error("MILKY_CONTENT_PARTIAL");
      const attempt = this.db
        .prepare(
          "SELECT connection_id,sender_id,body,payload FROM events WHERE agent_id=? AND dedupe=?",
        )
        .get(this.agentId, "send:" + requestId + ":pending");
      const {
        submission: _submission,
        deliveryReview: _review,
        reviewAuditOnly: _audit,
        ...payload
      } = attempt ? parse(attempt.payload) : {};
      const action = actionDelivery(payload);
      // An action has no new QQ message identity, even if an administrator's
      // reconciliation request happens to include a message ID.
      const resolvedMessageId = action ? null : (row.message_id ?? messageId);
      const exact =
        resolution === "sent" &&
        resolvedMessageId &&
        Number.isSafeInteger(verifiedTime) &&
        verifiedTime > 0 &&
        Number.isFinite(new Date(verifiedTime * 1000).getTime());
      const wire = exact ? { gatewayTime: verifiedTime } : {};
      const drafts = new QQDraftStore(this.store);
      const draftLinked =
        resolution === "sent"
          ? this.confirmDelivery(
              requestId,
              resolvedMessageId,
              {
                action,
                ...wire,
                messageNamespace:
                  payload.messageNamespace ||
                  payload.referenceNamespace ||
                  "onebot",
              },
              drafts,
            )
          : this.completeDelivery(requestId, resolution, resolvedMessageId);
      const archive = this.append({
        dedupe: "send:" + requestId + ":reconciled",
        connectionId: attempt?.connection_id || "",
        conversation: row.conversation,
        senderId: attempt?.sender_id ?? null,
        kind:
          action && resolution === "sent"
            ? "action.confirmed"
            : exact
              ? "message.sent"
              : "message.send-result",
        ...(exact && {
          messageId: resolvedMessageId,
          occurredAt: new Date(verifiedTime * 1000).toISOString(),
        }),
        direction: "out",
        status: resolution === "sent" ? "confirmed" : "failed",
        body: attempt?.body || "",
        // Inherit the attempt's payload so repository/operations protection
        // follows the copied body, as the delivery's own send-result does.
        payload: {
          ...payload,
          requestId,
          ...wire,
          reconciledBy: by,
          previousStatus: "unknown",
          resolution,
          ...(resolvedMessageId ? { messageId: resolvedMessageId } : {}),
        },
      });
      if (draftLinked)
        drafts.recordArchive(this.agentId, requestId, archive.id);
      return { requestId, status: resolution };
    });
    if (resolution === "sent") {
      try {
        this.projectConfirmedDeliveryReview(requestId);
      } catch {
        return { ...result, reviewRecorded: false };
      }
    }
    return result;
  }
  // The outbox is keyed by request. Recover the wire scope from the attempt.
  // An unbound legacy receipt is still a reason to avoid an ambiguous match.
  deliveryIdKnown(
    { connectionId, accountId, conversation, namespace },
    messageId,
  ) {
    return !!this.db
      .prepare(
        `SELECT 1 FROM deliveries d LEFT JOIN events e
      ON e.agent_id=d.agent_id AND e.dedupe='send:'||d.request_id||':pending'
      WHERE d.agent_id=? AND d.conversation=? AND d.message_id=?
      AND (e.id IS NULL OR (? IS NULL OR (e.connection_id=? AND e.sender_id=?
      AND coalesce(json_extract(e.payload,'$.messageNamespace'),json_extract(e.payload,'$.referenceNamespace'),'onebot')=?)))
      LIMIT 1`,
      )
      .get(
        this.agentId,
        conversation,
        messageId,
        connectionId ?? null,
        connectionId ?? null,
        accountId ?? null,
        namespace ?? "onebot",
      );
  }
  // QQ's own copy of a send the gateway could not confirm settles it: same
  // conversation, matching content, within ten minutes, and only one candidate.
  // Rich sends with unverifiable media/references stay for the administrator.
  reconcileFromEcho({
    echoTime,
    connectionId,
    accountId,
    namespace,
    conversation,
    text,
    segments,
    messageId,
  }) {
    const squash = (s) => String(s || "").replace(/\s+/g, "");
    const want = squash(text);
    if (!messageId || !Number.isFinite(echoTime)) return null;
    // Compare real face identifiers, never their textual display labels. Keep
    // legacy text matching separate so a literal marker cannot confirm a face.
    const content = (parts) => {
      if (!Array.isArray(parts) || !parts.length) return null;
      const result = [];
      for (const part of parts) {
        if (part.type === "text" && typeof part.data?.text === "string") {
          const value = part.data.text;
          if (!value) continue;
          if (result.at(-1)?.type === "text") result.at(-1).text += value;
          else result.push({ type: "text", text: value });
        } else if (
          part.type === "face" &&
          /^\d{1,6}$/.test(String(part.data?.id))
        ) {
          result.push({ type: "face", id: String(Number(part.data.id)) });
        } else return null;
      }
      return result.length ? JSON.stringify(result) : null;
    };
    const echoContent = content(segments);
    if (!want && !echoContent) return null;
    // A replayed echo is one QQ message, not a new one: it must not settle a
    // later send with the same text. Skip a message id already archived
    // here or already given to a delivery.
    const id = String(messageId);
    if (
      this.db
        .prepare(
          `SELECT 1 FROM message_identities WHERE agent_id=? AND conversation=? AND message_id=?
            AND (? IS NULL OR (connection_id=? AND namespace=?)) LIMIT 1`,
        )
        .get(
          this.agentId,
          conversation,
          id,
          connectionId ?? null,
          connectionId ?? null,
          namespace ?? "onebot",
        ) ||
      this.deliveryIdKnown(
        { connectionId, accountId, conversation, namespace },
        id,
      )
    )
      return null;
    const windowMs = 10 * 60000;
    const since = new Date(Date.now() - windowMs).toISOString();
    const candidates = this.db
      .prepare(
        `SELECT d.request_id AS requestId,d.created_at AS createdAt,e.body,e.payload,e.connection_id,e.sender_id,
          EXISTS(SELECT 1 FROM qq_draft_items i WHERE i.agent_id=d.agent_id AND i.delivery_request_id=d.request_id) AS draftLinked
          FROM deliveries d JOIN events e ON e.agent_id=d.agent_id AND e.dedupe='send:' || d.request_id || ':pending'
          WHERE d.agent_id=? AND d.conversation=? AND d.status='unknown' AND d.message_id IS NULL AND d.created_at>=?`,
      )
      .all(this.agentId, conversation, since)
      .filter((row) => {
        // OneBot timestamps have second precision. Compare the message to its own attempt.
        const start = Math.floor(Date.parse(row.createdAt) / 1000) * 1000;
        if (!(echoTime >= start && echoTime <= start + windowMs)) return false;
        const payload = parse(row.payload);
        if (
          actionDelivery(payload) ||
          payload.mediaId ||
          payload.audioId ||
          payload.fileId ||
          payload.atUserId ||
          payload.requestedReplyTo ||
          payload.replyTo ||
          payload.eventIds
        )
          return false;
        if (
          connectionId &&
          (row.connection_id !== connectionId ||
            row.sender_id !== accountId ||
            (payload.messageNamespace ||
              payload.referenceNamespace ||
              "onebot") !== namespace ||
            (payload.referenceNamespace &&
              payload.referenceNamespace !== namespace))
        )
          return false;
        if (row.draftLinked) {
          if (
            row.connection_id !== connectionId ||
            row.sender_id !== accountId ||
            payload.referenceNamespace !== namespace
          )
            return false;
          const attempted = content(
            payload.segments ?? [{ type: "text", data: { text: row.body } }],
          );
          return attempted !== null && attempted === echoContent;
        }
        if (payload.segments !== undefined) {
          const attempted = content(payload.segments);
          return (
            echoContent !== null &&
            attempted !== null &&
            attempted === echoContent
          );
        }
        if (segments?.some((part) => part.type !== "text")) return false;
        return !!want && squash(row.body) === want;
      });
    if (candidates.length !== 1) return null;
    return this.reconcileDelivery(candidates[0].requestId, "sent", {
      by: "gateway-echo",
      messageId: id,
    });
  }
  state(conversation) {
    const row = this.db
      .prepare("SELECT value FROM runtime WHERE agent_id=? AND conversation=?")
      .get(this.agentId, conversation);
    const value = row ? parse(row.value) : { readThroughSeq: 0, paused: false };
    return isConversation(conversation) ? readConversationState(value) : value;
  }
  setState(conversation, value) {
    this.db
      .prepare("INSERT OR REPLACE INTO runtime VALUES(?,?,?)")
      .run(
        this.agentId,
        conversation,
        json(
          isConversation(conversation) ? writeConversationState(value) : value,
        ),
      );
  }
  export() {
    reconcileBoardWithdrawals(this.db);
    const evidence = worldEvidenceConnection(this.db);
    const socialEvidence = storedSocialEvidence(this.db, this.agentId);
    return withGardenExportPrivacy(
      this.db,
      this.agentId,
      Boolean(evidence),
      () => this.#exportTables(evidence?.worldId, socialEvidence),
    );
  }
  #exportTables(worldId, socialEvidence) {
    const tables = {};
    // Restore reassigns seq in export order; keep it ascending so equal-time order survives.
    for (const name of EXPORT_TABLES) {
      if (name === "diary_revisions") continue;
      tables[name] = this.db
        .prepare(
          `SELECT * FROM ${name} WHERE agent_id=?${name === "events" ? " ORDER BY seq" : ["moods", "memory_corrections"].includes(name) ? " ORDER BY rowid" : ""}`,
        )
        .all(this.agentId);
    }
    tables.events = tables.events.filter((row) =>
      exportEvidenceAllowed(this.db, row, Boolean(worldId)),
    );
    tables.person_notes = tables.person_notes.map((row) => ({
      ...row,
      value: json(withoutClosenessCache(parse(row.value))),
    }));
    tables.diary_revisions = this.db
      .prepare(
        "SELECT r.* FROM diary_revisions r JOIN diaries d ON d.id=r.id WHERE d.agent_id=? ORDER BY r.rowid",
      )
      .all(this.agentId);
    tables.dream_checkpoints = tables.dream_checkpoints.map((row) =>
      exportDreamCheckpoint(this.db, row),
    );
    for (const [table, rows] of Object.entries(tables))
      tables[table] = rows.map((row) =>
        socialSafeExportRow(table, row, socialEvidence),
      );
    const boardWorldId = tables.cognition_evidence.some(
      (row) => row.source_type === "board",
    )
      ? worldId
      : undefined;
    return withExportManifest(
      exportHeader(this.agentId, now(), boardWorldId),
      tables,
    );
  }
}
