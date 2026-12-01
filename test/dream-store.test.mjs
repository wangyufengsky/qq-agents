import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  DesktopArchive,
  initializeDesktopArchive,
} from "../src/home/desktop-archive.mjs";
import { allDreamSources, dreamSources } from "../src/dream/source-filter.mjs";
import { DREAM_TABLES } from "../src/dream/schema.mjs";
import {
  startDream,
  commitDream,
  recoverDreamRuns,
  rollbackCognition,
  deleteCognition,
  planDreamPatch,
} from "../src/dream/store.mjs";
import {
  EXPORT_TABLES,
  exportDigest,
  validateExport,
} from "../src/memory/export-format.mjs";
import { restoreExport } from "../src/memory/migrate.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { fixture, temp } from "./helpers.mjs";

const role = "agent-0";
const group = "group:20000";
const options = { backendId: "fixture", model: "fixture", batchSize: 120 };
const noChanges = {
  schemaVersion: 1,
  operations: [],
  awakeningSummary: "",
  noChangesReason: "无长期变更。",
};
const add = (evidenceIds) => ({
  op: "ADD",
  category: "preference",
  scopeId: group,
  subjectKey: "user:30000:tea",
  content: "用户说自己喜欢茶。",
  epistemicStatus: "reported",
  importance: 0.7,
  confidence: 0.8,
  evidenceIds,
  reason: "用户明确自述。",
});
const patch = (...operations) => ({
  schemaVersion: 1,
  operations,
  awakeningSummary: "",
  noChangesReason: null,
});
const access = (snapshot) => ({
  privateRead: new Set(snapshot.items.map((item) => item.id)),
  fingerprints: new Map(
    snapshot.items.map((item) => [item.id, item.fingerprint]),
  ),
  maxOps: 20,
});
const append = (memory, dedupe, other = {}) =>
  memory.append({
    dedupe,
    conversation: group,
    kind: "message.received",
    body: "我喜欢茶。",
    senderId: "30000",
    connectionId: "qq-0",
    payload: { trustedInput: true },
    ...other,
  });

test("schema 8 opens as schema 12 and all dream tables are role-exportable", (t) => {
  const file = path.join(temp(t), "memory.sqlite");
  const old = new MemoryStore(file);
  const source = append(old.bind(role), "history");
  old.db.exec(
    DREAM_TABLES.map((table) => `DROP TABLE ${table}`).join(";") +
      "; PRAGMA user_version=8",
  );
  old.close();
  const upgraded = new MemoryStore(file);
  t.after(() => upgraded.close());
  assert.equal(
    upgraded.db.prepare("PRAGMA user_version").get().user_version,
    12,
  );
  assert.equal(
    upgraded.db.prepare("SELECT id FROM events").get().id,
    source.id,
  );
  const exported = upgraded.bind(role).export();
  for (const table of DREAM_TABLES)
    assert.deepEqual(exported.tables[table], []);
  validateExport(exported);
});

test("nonempty targets remap only the exported role's consumed event, diary and correction positions", (t) => {
  const { runtime, store } = fixture(t);
  const memory = store.bind(role);
  const first = append(memory, "first");
  append(store.bind("agent-1"), "other event");
  const entry = memory.diaryWrite({ title: "日记", body: "初稿" });
  memory.corrections.put({
    id: "correction-first",
    sourceId: first.id,
    oldBelief: "之前",
    current: "现在",
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  const { snapshot } = startDream(runtime, role, options);
  commitDream(runtime, snapshot, noChanges, access(snapshot));
  const following = append(memory, "following");
  memory.diaryRevise({
    ...entry,
    expectedRevision: 1,
    title: "日记",
    body: "修订内容",
  });
  memory.corrections.put({
    id: "correction-following",
    sourceId: following.id,
    oldBelief: "以前",
    current: "已更正",
    createdAt: "2026-01-02T00:00:00.000Z",
  });

  const exported = memory.export();
  const target = new MemoryStore(":memory:");
  t.after(() => target.close());
  for (let i = 0; i < 4; i++) {
    const other = target.bind("agent-2");
    append(other, "other-" + i);
    other.diaryWrite({ title: "其他角色", body: "其他角色日记" });
    other.corrections.put({ id: "other-correction-" + i });
  }
  restoreExport(target.bind(role), exported);
  const { snapshot: restored } = startDream(
    { ...runtime, memory: target, now: () => runtime.now() },
    role,
    options,
  );
  assert.deepEqual(
    restored.items.map((item) => item.id),
    ["correction-following", following.id, entry.id],
  );
  assert.equal(restored.cursorStart.events, 5);
  assert.equal(restored.cursorEnd.events, 6);

  for (const version of [2, 3]) {
    const legacy = structuredClone(exported);
    legacy.version = version;
    for (const table of Object.keys(legacy.tables))
      if (
        DREAM_TABLES.includes(table) ||
        (version === 2 && table.startsWith("input_"))
      )
        delete legacy.tables[table];
    const digest = exportDigest(legacy);
    for (const name of EXPORT_TABLES.filter((name) =>
      Object.hasOwn(legacy.tables, name),
    )) {
      const rows = legacy.tables[name];
      digest.update(name + "\n");
      for (const row of rows) digest.update(JSON.stringify(row) + "\n");
    }
    legacy.manifest.counts = Object.fromEntries(
      Object.entries(legacy.tables).map(([name, rows]) => [name, rows.length]),
    );
    legacy.manifest.sha256 = digest.digest("hex");
    const target = new MemoryStore(":memory:");
    try {
      restoreExport(target.bind(role), legacy);
      assert.equal(
        target.db.prepare("SELECT count(*) AS n FROM cognitions").get().n,
        0,
      );
    } finally {
      target.close();
    }
  }
});

test("ADD and UPDATE append stable revisions, reject stale edits and roll back the whole batch", (t) => {
  const {
    runtime,
    store: { db },
  } = fixture(t);
  const memory = runtime.memory.bind(role);
  const event = append(memory, "first");
  const { snapshot } = startDream(runtime, role, options);
  const payload = patch(add([event.id]), add([event.id]));
  assert.throws(
    () => commitDream(runtime, snapshot, payload, access(snapshot)),
    /DREAM_DUPLICATE_SUBJECT_KEY/,
  );
  for (const table of [
    "cognitions",
    "cognition_evidence",
    "cognition_revisions",
    "dream_checkpoints",
  ])
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);

  commitDream(runtime, snapshot, patch(add([event.id])), access(snapshot));
  const { id, version } = db.prepare("SELECT id,version FROM cognitions").get();
  assert.equal(version, 1);
  const next = append(memory, "next", { body: "我最近改喝咖啡。" });
  const { snapshot: followup } = startDream(runtime, role, options);
  const update = {
    op: "UPDATE",
    targetId: id,
    expectedVersion: 1,
    content: "用户近期改喝咖啡。",
    epistemicStatus: "reported",
    evidenceIds: [next.id],
    reason: "用户明确更正。",
  };
  assert.throws(
    () =>
      commitDream(
        runtime,
        followup,
        patch({ ...update, expectedVersion: 2 }),
        access(followup),
      ),
    /DREAM_VERSION_CONFLICT/,
  );
  commitDream(runtime, followup, patch(update), access(followup));
  assert.equal(
    db.prepare("SELECT version FROM cognitions WHERE id=?").get(id).version,
    2,
  );
  assert.deepEqual(
    db
      .prepare(
        "SELECT op FROM cognition_revisions WHERE cognition_id=? ORDER BY version",
      )
      .all(id)
      .map(({ op }) => op),
    ["ADD", "UPDATE"],
  );

  const { snapshot: pending } = startDream(runtime, role, options);
  recoverDreamRuns(db, runtime.now());
  assert.deepEqual(
    {
      ...db
        .prepare("SELECT status,error_code FROM dream_runs WHERE run_id=?")
        .get(pending.runId),
    },
    { status: "FAILED", error_code: "DREAM_INTERRUPTED" },
  );
  assert.equal(
    db
      .prepare(
        "SELECT last_event_seq FROM dream_checkpoints WHERE source_partition='events'",
      )
      .get().last_event_seq,
    next.seq,
  );
});

test("a correction whose supporting message is outside a batch remains pending", (t) => {
  const { runtime, store } = fixture(t);
  const memory = store.bind(role);
  append(memory, "first");
  const later = append(memory, "later");
  memory.corrections.put({
    id: "later-correction",
    sourceId: later.id,
    oldBelief: "以前",
    current: "已更正",
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  const { snapshot } = startDream(runtime, role, { ...options, batchSize: 1 });
  assert.equal(snapshot.cursorEnd.corrections, 0);
  assert.equal(
    snapshot.items.some(({ type }) => type === "correction"),
    false,
  );
  commitDream(runtime, snapshot, noChanges, access(snapshot));
  const { snapshot: next } = startDream(runtime, role, {
    ...options,
    batchSize: 1,
  });
  assert.ok(next.items.some(({ id }) => id === "later-correction"));
});

test("merge, link, archive, score changes and rollback share the transaction and rebuild verified summaries", (t) => {
  const {
    runtime,
    store: { db },
  } = fixture(t);
  const memory = runtime.memory.bind(role);
  const read = (id) =>
    db.prepare("SELECT * FROM cognitions WHERE id=?").get(id);
  const first = append(memory, "extended-first");
  const privateRecord = append(memory, "extended-private", {
    conversation: "private:30000",
  });
  const { snapshot } = startDream(runtime, role, options);
  commitDream(
    runtime,
    snapshot,
    patch(add([first.id]), {
      ...add([privateRecord.id]),
      scopeId: "global",
      subjectKey: "user:30000:private-tea",
    }),
    access(snapshot),
  );
  const target = db
    .prepare("SELECT id FROM cognitions WHERE scope_id=?")
    .get(group).id;
  const source = db
    .prepare("SELECT id FROM cognitions WHERE scope_id='global'")
    .get().id;
  let revision = 0;
  const run = (...operations) => {
    const event = append(
      memory,
      "extended-" + operations[0].op + "-" + ++revision,
    );
    const { snapshot } = startDream(runtime, role, options);
    commitDream(
      runtime,
      snapshot,
      patch(
        ...operations.map((operation) =>
          "evidenceIds" in operation
            ? { ...operation, evidenceIds: [event.id] }
            : operation,
        ),
      ),
      access(snapshot),
    );
  };
  run({
    op: "LINK",
    fromId: target,
    toId: source,
    relation: "related_to",
    reason: "相同主题",
  });
  assert.equal(
    db.prepare("SELECT relation FROM cognition_links").get().relation,
    "related_to",
  );
  run({
    op: "MERGE",
    targetId: target,
    sourceIds: [source],
    expectedVersion: 1,
    evidenceIds: [],
    content: "从两处经历归纳出的偏好。",
    reason: "内容重叠",
  });
  assert.equal(read(source).status, "archived");
  assert.equal(read(source).merged_into, target);
  assert.equal(read(target).from_private, 1);
  assert.equal(
    db
      .prepare("SELECT summary FROM awakening_contexts WHERE scope_id=?")
      .get(group).summary,
    "从两处经历归纳出的偏好。",
  );
  run({
    op: "REINFORCE",
    targetId: target,
    expectedVersion: 2,
    evidenceIds: [],
    reason: "又一次明确提及",
  });
  assert.ok(read(target).confidence > 0.8);
  const reinforced = read(target).confidence;
  run({
    op: "REINFORCE",
    targetId: target,
    expectedVersion: 3,
    evidenceIds: [],
    confidence: 0,
    reason: "方向相反的建议",
  });
  assert.equal(read(target).confidence, reinforced);
  run({
    op: "WEAKEN",
    targetId: target,
    expectedVersion: 4,
    evidenceIds: [],
    reason: "出现新的反例",
  });
  assert.equal(read(target).status, "disputed");
  assert.ok(read(target).confidence < reinforced);
  assert.equal(
    db
      .prepare("SELECT summary FROM awakening_contexts WHERE scope_id=?")
      .get(group),
    undefined,
  );
  assert.equal(
    db
      .prepare(
        "SELECT relation FROM cognition_evidence WHERE cognition_id=? AND cognition_version=5 AND relation='contradicts'",
      )
      .get(target).relation,
    "contradicts",
  );
  const restored = rollbackCognition(runtime, role, target, {
    version: 2,
    expectedVersion: 5,
  });
  assert.equal(restored.version, 6);
  assert.equal(restored.status, "active");
  assert.equal(
    db
      .prepare(
        "SELECT op FROM cognition_revisions WHERE cognition_id=? AND version=6",
      )
      .get(target).op,
    "ROLLBACK",
  );
  run({
    op: "ARCHIVE",
    targetId: target,
    expectedVersion: 6,
    reason: "已过时",
  });
  assert.equal(read(target).status, "archived");
  assert.ok(read(target).valid_to);
  assert.throws(
    () => deleteCognition(runtime, role, target, 6),
    /DREAM_VERSION_CONFLICT/,
  );
  assert.equal(deleteCognition(runtime, role, target, 7).deleted, true);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM cognition_links").get().n,
    0,
  );
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM cognition_revisions WHERE cognition_id=?",
      )
      .get(target).n,
    0,
  );
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM events WHERE id=?").get(first.id).n,
    1,
  );
});

test("a merge or reinforcement cannot carry forward evidence whose protection changed after planning", (t) => {
  const {
    runtime,
    store: { db },
  } = fixture(t);
  const memory = runtime.memory.bind(role);
  const old = append(memory, "will-revoke");
  const other = append(memory, "will-remain");
  const { snapshot } = startDream(runtime, role, options);
  commitDream(
    runtime,
    snapshot,
    patch(add([old.id]), { ...add([other.id]), subjectKey: "other:tea" }),
    access(snapshot),
  );
  const target = db
    .prepare("SELECT id FROM cognitions WHERE subject_key='user:30000:tea'")
    .get().id;
  const source = db
    .prepare("SELECT id FROM cognitions WHERE subject_key='other:tea'")
    .get().id;
  const next = append(memory, "new-safe");
  const { snapshot: followup } = startDream(runtime, role, options);
  const proposals = [
    {
      op: "MERGE",
      targetId: target,
      sourceIds: [source],
      expectedVersion: 1,
      content: "合并",
      evidenceIds: [next.id],
      reason: "合并",
    },
    {
      op: "REINFORCE",
      targetId: target,
      expectedVersion: 1,
      evidenceIds: [next.id],
      reason: "再次确认",
    },
  ];
  for (const op of proposals)
    assert.doesNotThrow(() =>
      planDreamPatch(runtime, followup, patch(op), access(followup)),
    );
  db.prepare("UPDATE events SET payload=? WHERE id=?").run(
    JSON.stringify({ protectedOperations: true }),
    old.id,
  );
  for (const op of proposals)
    assert.throws(
      () => commitDream(runtime, followup, patch(op), access(followup)),
      /RECALL_SOURCE_NOT_ALLOWED/,
    );
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM cognitions WHERE version=1").get().n,
    2,
  );
});

test("deleting the last consumed diary and correction does not reuse their cursors", (t) => {
  const { runtime, store } = fixture(t);
  const memory = store.bind(role);
  const event = append(memory, "source");
  const correction = (id) =>
    memory.corrections.put({
      id,
      sourceId: event.id,
      oldBelief: "先前",
      current: "现在",
      createdAt: new Date().toISOString(),
    });
  const old = memory.diaryWrite({ title: "第一篇", body: "已消费" });
  correction("old");
  const { snapshot } = startDream(runtime, role, options);
  commitDream(runtime, snapshot, noChanges, access(snapshot));
  store.db.prepare("DELETE FROM diaries WHERE id=?").run(old.id);
  store.db.prepare("DELETE FROM memory_corrections WHERE id=?").run("old");
  const next = memory.diaryWrite({ title: "第二篇", body: "新日记" });
  correction("next");
  const batch = startDream(runtime, role, options).snapshot;
  assert.deepEqual(
    new Set(batch.items.map((item) => item.id)),
    new Set([next.id, "next"]),
  );
});

test("schema 9 source tables preserve evidence and resume above a deleted high watermark", (t) => {
  const file = path.join(temp(t), "legacy.sqlite");
  const current = new MemoryStore(file),
    memory = current.bind(role);
  const entry = memory.diaryWrite({ title: "旧日记", body: "第一版" });
  for (const { name } of current.db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type='trigger' AND name LIKE 'dream_privacy_%'",
    )
    .all())
    current.db.exec("DROP TRIGGER " + name);
  current.db
    .exec(`DROP VIEW dream_privacy_purge; DROP VIEW dream_source_dependencies; DROP VIEW dream_event_parents;
    ALTER TABLE diary_revisions RENAME TO modern_diary;
    CREATE TABLE diary_revisions(id TEXT NOT NULL,revision INTEGER NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,metadata TEXT NOT NULL,written_at TEXT NOT NULL,PRIMARY KEY(id,revision),FOREIGN KEY(id) REFERENCES diaries(id));
    INSERT INTO diary_revisions SELECT id,revision,title,body,metadata,written_at FROM modern_diary; DROP TABLE modern_diary;
    DROP TABLE memory_corrections;
    CREATE TABLE memory_corrections(agent_id TEXT NOT NULL,id TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(agent_id,id));
    DROP TABLE cognition_evidence;
    CREATE TABLE cognition_evidence(agent_id TEXT NOT NULL,cognition_id TEXT NOT NULL,cognition_version INTEGER NOT NULL,source_id TEXT NOT NULL,source_type TEXT NOT NULL,scope_id TEXT NOT NULL,relation TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(agent_id,cognition_id,cognition_version,source_id));
    PRAGMA user_version=9;`);
  current.db
    .prepare("INSERT INTO cognition_evidence VALUES(?,?,?,?,?,?,?,?)")
    .run(
      role,
      "history",
      1,
      entry.id,
      "diary",
      group,
      "supports",
      "2026-01-01",
    );
  for (const partition of ["diaries", "corrections"])
    current.db
      .prepare("INSERT INTO dream_checkpoints VALUES(?,?,90,NULL,1,?)")
      .run(role, partition, "2026-01-01");
  current.close();
  const upgraded = new MemoryStore(file);
  t.after(() => upgraded.close());
  const restored = upgraded.bind(role);
  assert.equal(
    upgraded.db.prepare("SELECT source_revision FROM cognition_evidence").get()
      .source_revision,
    1,
  );
  const diary = restored.diaryWrite({ title: "新日记", body: "新的序号" });
  restored.corrections.put({ id: "new" });
  assert.ok(
    upgraded.db
      .prepare("SELECT seq FROM diary_revisions WHERE id=?")
      .get(diary.id).seq > 90,
  );
  assert.ok(
    upgraded.db
      .prepare("SELECT seq FROM memory_corrections WHERE id='new'")
      .get().seq > 90,
  );
});

test("repeated derivations do not inflate confidence or create revisions while other operations commit", (t) => {
  const { runtime, store } = fixture(t);
  const memory = store.bind(role);
  const original = append(memory, "busy", { body: "今天有点忙" });
  const run = (...operations) => {
    const { snapshot } = startDream(runtime, role, options);
    return commitDream(
      runtime,
      snapshot,
      patch(...operations),
      access(snapshot),
    );
  };
  run({ ...add([original.id]), content: "用户现在不想被打扰。" });
  const current = () =>
    store.db
      .prepare("SELECT * FROM cognitions WHERE subject_key='user:30000:tea'")
      .get();
  const initial = current();
  const repeat = (evidenceIds, extra = {}) => ({
    op: "REINFORCE",
    targetId: initial.id,
    expectedVersion: current().version,
    evidenceIds,
    reason: "重新看到了相同说法。",
    ...extra,
  });
  const retellings = Array.from(
    { length: 20 },
    (_, i) =>
      memory.diaryWrite(
        { title: "复述 " + i, body: "用户说今天忙。", evidence: [original.id] },
        "ai-diary",
        { conversation: group },
      ).id,
  );
  const other = append(memory, "other topic");
  assert.equal(
    run(repeat(retellings), {
      ...add([other.id]),
      subjectKey: "user:30000:other",
    }).changesCount,
    1,
  );
  assert.deepEqual(current(), initial);

  const retelling = () =>
    memory.diaryWrite(
      { title: "再次复述", body: "用户那天忙。", evidence: [original.id] },
      "ai-diary",
      { conversation: group },
    ).id;
  assert.equal(run(repeat([retelling()], { confidence: 1 })).changesCount, 0);
  assert.deepEqual(current(), initial);
  assert.equal(
    run(repeat([retelling()], { confidence: 1, importance: 0.8 })).changesCount,
    1,
  );
  assert.equal(current().confidence, initial.confidence);
  assert.equal(current().importance, 0.8);
  assert.deepEqual(
    store.db
      .prepare(
        "SELECT source_id FROM cognition_evidence WHERE cognition_id=? AND cognition_version=?",
      )
      .all(initial.id, current().version)
      .map(({ source_id }) => source_id),
    [original.id],
  );
  assert.equal(run(repeat([retelling()], { importance: 0.8 })).changesCount, 0);
  assert.equal(current().version, initial.version + 1);
});

test("fresh roots and subjective experiences strengthen while unknown and partial external sources do not", (t) => {
  const { runtime, store } = fixture(t);
  const memory = store.bind(role);
  const run = (...operations) => {
    const { snapshot } = startDream(runtime, role, options);
    return commitDream(
      runtime,
      snapshot,
      patch(...operations),
      access(snapshot),
    );
  };
  const original = append(memory, "original");
  run(
    { ...add([original.id]), confidence: 0.2 },
    {
      ...add([original.id]),
      subjectKey: "self:reflection",
      category: "reflection",
      epistemicStatus: "subjective",
      content: "我享受安静阅读。",
      confidence: 0.2,
    },
  );
  const current = (key) =>
    store.db.prepare("SELECT * FROM cognitions WHERE subject_key=?").get(key);
  const reinforce = (key, evidenceIds) => {
    const prior = current(key);
    return {
      op: "REINFORCE",
      targetId: prior.id,
      expectedVersion: prior.version,
      evidenceIds,
      reason: "本轮有支持材料。",
    };
  };
  const newer = append(memory, "new event");
  const mixed = memory.diaryWrite(
    {
      title: "两次表达",
      body: "用户又说喜欢茶。",
      evidence: [original.id, newer.id],
    },
    "ai-diary",
    { conversation: group },
  );
  const repeated = memory.diaryWrite(
    {
      title: "读书感想",
      body: "我重读时更喜欢这种安静。",
      evidence: [original.id],
    },
    "ai-diary",
    { conversation: group },
  );
  run(
    reinforce("user:30000:tea", [mixed.id]),
    reinforce("self:reflection", [repeated.id]),
  );
  const confidence = current("user:30000:tea").confidence;
  assert.ok(confidence > 0.2);
  assert.ok(current("self:reflection").confidence > 0.2);

  const mixedRepeat = memory.diaryWrite(
    {
      title: "再次复述两次表达",
      body: "重新看了这两次原话。",
      evidence: [original.id, newer.id],
    },
    "ai-diary",
    { conversation: group },
  );
  assert.equal(
    run(reinforce("user:30000:tea", [mixedRepeat.id])).changesCount,
    0,
  );
  assert.equal(current("user:30000:tea").confidence, confidence);

  const unknown = memory.diaryWrite(
    { title: "未记录来源", body: "用户常喝茶。" },
    "ai-diary",
    { conversation: group },
  );
  run(reinforce("user:30000:tea", [unknown.id]));
  assert.equal(current("user:30000:tea").confidence, confidence);
  const other = append(memory, "another possible root");
  const partial = memory.diaryWrite(
    { title: "部分可追溯", body: "重新整理材料。", evidence: [other.id] },
    "ai-diary",
    { conversation: group },
  );
  store.db
    .prepare(
      "UPDATE diary_revisions SET metadata=json_insert(metadata,'$.evidence[#]','context:group:20000') WHERE id=?",
    )
    .run(partial.id);
  run(reinforce("user:30000:tea", [partial.id]));
  assert.equal(current("user:30000:tea").confidence, confidence);
});

test("an update may revise a claim using evidence with the same confirmed root", (t) => {
  const { runtime, store } = fixture(t);
  const memory = store.bind(role);
  const run = (...operations) => {
    const { snapshot } = startDream(runtime, role, options);
    return commitDream(
      runtime,
      snapshot,
      patch(...operations),
      access(snapshot),
    );
  };
  const original = append(memory, "busy", { body: "今天有点忙" });
  run({ ...add([original.id]), content: "用户平时不希望被叫到。" });
  const initial = store.db.prepare("SELECT * FROM cognitions").get();
  const sameRoot = memory.diaryWrite(
    { title: "复看原话", body: "原话只说今天忙。", evidence: [original.id] },
    "ai-diary",
    { conversation: group },
  );
  const reason = "原话只限定当天，旧认识把它扩成了长期判断。";
  assert.equal(
    run({
      op: "UPDATE",
      targetId: initial.id,
      expectedVersion: initial.version,
      evidenceIds: [sameRoot.id],
      content: "用户曾表示当天有点忙。",
      confidence: 1,
      epistemicStatus: "reported",
      reason,
    }).changesCount,
    1,
  );
  const row = store.db.prepare("SELECT * FROM cognitions").get();
  assert.equal(row.version, initial.version + 1);
  assert.equal(row.content, "用户曾表示当天有点忙。");
  assert.equal(row.confidence, initial.confidence);
  assert.equal(
    store.db
      .prepare("SELECT reason FROM cognition_revisions WHERE version=2")
      .get().reason,
    reason,
  );
});

test("a role's assertions and another managed role's hearsay do not corroborate a third-party claim", (t) => {
  const { runtime, store } = fixture(t);
  const mem = store.bind(role),
    peer = runtime.connection(runtime.agent("agent-1").connectionId).accountId;
  const initial = append(mem, "original");
  const apply = (...ops) => {
    const { snapshot } = startDream(runtime, role, options);
    return commitDream(runtime, snapshot, patch(...ops), access(snapshot));
  };
  const pref = "user:" + peer + ":colour";
  apply(
    { ...add([initial.id]), confidence: 0.4 },
    { ...add([initial.id]), subjectKey: pref, confidence: 0.4 },
  );
  const read = (key) =>
    store.db.prepare("SELECT * FROM cognitions WHERE subject_key=?").get(key);
  const reinforce = (key, source) => ({
    op: "REINFORCE",
    targetId: read(key).id,
    expectedVersion: read(key).version,
    evidenceIds: [source.id],
    reason: "核对此次说法。",
  });
  const sent = append(mem, "self-sent", {
    kind: "message.sent",
    direction: "out",
    status: "confirmed",
    body: "我猜用户喜欢茶。",
  });
  const quoted = mem.diaryWrite(
    { title: "引用", body: "我又提到这个推测。", evidence: [sent.id] },
    "ai-diary",
    { conversation: group },
  );
  apply(reinforce("user:30000:tea", quoted));
  const report = append(mem, "peer-comment", {
    senderId: peer,
    payload: { trustedInput: true, speakerAgentId: "agent-1" },
    body: "我猜对方喜欢茶；我自己喜欢蓝色。",
  });
  apply(reinforce("user:30000:tea", report), reinforce(pref, report));
  assert.equal(read("user:30000:tea").confidence, 0.4);
  assert.equal(read("user:30000:tea").version, 1);
  assert.equal(read(pref).confidence, 0.5);
});

test("rewriting the same personal diary or relabelling an external inference does not create an experience", (t) => {
  const { runtime, store } = fixture(t);
  const mem = store.bind(role);
  const diary = (body) =>
    mem.diaryWrite({ title: "随记", body }, "ai-diary", {
      conversation: group,
    });
  const first = diary("看展时我有点紧张。");
  const initial = append(mem, "guess");
  const apply = (...ops) => {
    const { snapshot } = startDream(runtime, role, options);
    return commitDream(runtime, snapshot, patch(...ops), access(snapshot));
  };
  const read = (key) =>
    store.db.prepare("SELECT * FROM cognitions WHERE subject_key=?").get(key);
  apply(
    {
      ...add([first.id]),
      category: "reflection",
      subjectKey: "self:museum",
      epistemicStatus: "subjective",
      content: "看展令我紧张。",
      confidence: 0.4,
    },
    {
      ...add([initial.id]),
      category: "reflection",
      subjectKey: "impression:weather",
      epistemicStatus: "inferred",
      content: "我推断下雨了。",
      confidence: 0.4,
    },
  );
  mem.diaryRevise({
    id: first.id,
    expectedRevision: 1,
    title: "修正错字",
    body: "看展时我有些紧张。",
  });
  const op = (key, ref, more = {}) => ({
    op: "REINFORCE",
    targetId: read(key).id,
    expectedVersion: read(key).version,
    evidenceIds: [ref.id],
    reason: "再次核对。",
    ...more,
  });
  apply(op("self:museum", first));
  const restatement = diary("我仍然觉得下雨了。");
  apply(
    op("impression:weather", restatement, {
      op: "UPDATE",
      content: "我觉得外面下雨了。",
      epistemicStatus: "subjective",
    }),
  );
  apply(op("impression:weather", diary("我又想起昨天的天气。")));
  assert.equal(read("self:museum").confidence, 0.4);
  assert.equal(read("impression:weather").confidence, 0.4);
});

test("a first traceable confirmation anchors an old impression without raising its score", (t) => {
  const { runtime, store } = fixture(t),
    mem = store.bind(role);
  const impression = mem.diaryWrite({
    title: "旧印象",
    body: "以前好像听说过。",
  });
  const apply = (op) => {
    const { snapshot } = startDream(runtime, role, options);
    const shown = access(snapshot);
    const reader = dreamSources(
      runtime,
      { agentId: role, conversation: "@dream" },
      snapshot.cursorEnd,
    );
    for (const id of op.evidenceIds) {
      const source = reader.read(id);
      shown.privateRead.add(id);
      shown.fingerprints.set(id, source.fingerprint);
    }
    return commitDream(runtime, snapshot, patch(op), shown);
  };
  apply({ ...add([impression.id]), scopeId: "global", confidence: 0.4 });
  const current = () =>
    store.db.prepare("SELECT * FROM cognitions WHERE agent_id=?").get(role);
  const confirm = (id) =>
    apply({
      op: "REINFORCE",
      targetId: current().id,
      expectedVersion: current().version,
      evidenceIds: [id],
      reason: "本人再次说明。",
    });
  const first = append(mem, "first-confirmation");
  confirm(first.id);
  assert.equal(current().confidence, 0.4);
  assert.equal(current().version, 2);
  assert(
    store.db
      .prepare(
        "SELECT 1 FROM cognition_evidence WHERE cognition_id=? AND source_id=?",
      )
      .get(current().id, first.id),
  );
  confirm(first.id);
  assert.equal(current().version, 2);
  confirm(append(mem, "later-confirmation").id);
  assert.equal(current().confidence, 0.5);
  rollbackCognition(runtime, role, current().id, {
    version: 1,
    expectedVersion: 3,
  });
  assert.equal(current().confidence, 0.4);
  assert(
    !store.db
      .prepare(
        "SELECT 1 FROM cognition_evidence WHERE cognition_id=? AND cognition_version=? AND source_id=?",
      )
      .get(current().id, current().version, first.id),
  );
});

for (const speaker of ["qq-peer", "desktop-peer", "human"]) {
  test(speaker + " can report a firsthand event or repeat a guess", (t) => {
    const { runtime, store } = fixture(t),
      memory = store.bind(role);
    const apply = (op) => {
      const { snapshot } = startDream(runtime, role, options);
      return commitDream(runtime, snapshot, patch(op), access(snapshot));
    };
    const get = () =>
      store.db.prepare("SELECT * FROM cognitions WHERE agent_id=?").get(role);
    const first = append(memory, "original");
    apply({ ...add([first.id]), scopeId: "global", confidence: 0.4 });
    initializeDesktopArchive(store.db);
    const desktop = new DesktopArchive(store);
    function receive(key, text) {
      if (speaker === "desktop-peer") {
        const { messageId } = desktop.publish({
          actor: "agent-1",
          speakerType: "agent",
          speaker: "同伴",
          text,
          now: runtime.now(),
          present: [role, "agent-1"],
          identities: { "agent-1": "10001" },
          targets: [],
        });
        return store.db
          .prepare("SELECT id FROM events WHERE agent_id=? AND message_id=?")
          .get(role, messageId);
      }
      return append(memory, key, {
        body: text,
        ...(speaker === "qq-peer" && {
          senderId: "10001",
          payload: { trustedInput: true, speakerAgentId: "agent-1" },
        }),
      });
    }
    function propose(id, kind) {
      const current = get();
      return {
        op: "REINFORCE",
        targetId: current.id,
        expectedVersion: current.version,
        evidenceIds: [id],
        ...(kind && { testimony: [{ id, kind }] }),
        reason: "核对原话。",
      };
    }
    for (let i = 0; i < 3; i++) {
      const guess = receive("guess-" + i, "我也猜在周六。");
      apply(propose(guess.id, speaker === "human" ? "hearsay" : undefined));
      assert.equal(get().confidence, 0.4);
    }
    const witness = receive("witness", "我到现场看过，海报写着周六。");
    apply(propose(witness.id, "firsthand"));
    assert.equal(get().confidence, 0.5);
    assert.equal(
      store.db
        .prepare(
          "SELECT relation FROM cognition_evidence WHERE cognition_version=2 AND source_id=?",
        )
        .get(witness.id).relation,
      "firsthand",
    );
    const echo = memory.diaryWrite({
      title: "重复记录",
      body: "我又记了一次。",
      evidence: [witness.id],
    });
    apply(propose(echo.id, "firsthand"));
    assert.equal(get().version, 2);
    rollbackCognition(runtime, role, get().id, {
      version: 1,
      expectedVersion: 2,
    });
    assert.equal(get().confidence, 0.4);
  });
}

test("a peer report keeps its archived interpretation when only the receiver is restored", (t) => {
  const { runtime, store } = fixture(t);
  const own = store.bind(role);
  const frozen = append(own, "frozen-speaker", {
    senderId: "10001",
    payload: { trustedInput: true, speakerAgentId: "agent-1" },
  });
  const legacy = append(own, "old-identity", { senderId: "10001" });
  function evaluate(rt) {
    const reader = dreamSources(
      rt,
      { agentId: role, conversation: group },
      allDreamSources,
    );
    const trace = (id, kind) => {
      const result = reader.readLineage(id, undefined, true, "", kind);
      return {
        roots: result.roots.map((r) => r.id),
        incomplete: result.incomplete,
      };
    };
    return [trace(frozen.id), trace(frozen.id, "firsthand"), trace(legacy.id)];
  }
  const before = evaluate(runtime);
  assert.deepEqual(before[0], { roots: [], incomplete: true });
  assert.deepEqual(before[1], { roots: [frozen.id], incomplete: false });
  const restored = new MemoryStore(":memory:");
  try {
    restoreExport(restored.bind(role), own.export());
    const receiver = {
      ...runtime,
      config: { ...runtime.config, agents: [runtime.agent(role)] },
      memory: restored,
      agent: runtime.agent.bind(runtime),
    };
    assert.deepEqual(evaluate(receiver), before);
  } finally {
    restored.close();
  }
});

test("the dream tool exposes and accepts the reading of the speaker's original words", async (t) => {
  let initial, witness, submitted;
  const f = fixture(t, {
    run: async ({ tools, callTool }) => {
      const spec = tools.find((tool) => tool.name === "dream_cognition_submit");
      assert.match(spec.description, /firsthand.*hearsay/);
      assert.match(JSON.stringify(spec.inputSchema), /"testimony"/);
      if (!witness)
        return callTool(
          "dream_cognition_submit",
          patch({ ...add([initial.id]), confidence: 0.4 }),
        );
      const page = await callTool("memory_read", { id: witness.id });
      assert.match(page.text, /我在现场/);
      const [previous] = (
        await callTool("dream_cognition_list", { query: "茶" })
      ).items;
      submitted = await callTool(
        "dream_cognition_submit",
        patch({
          op: "REINFORCE",
          targetId: previous.id,
          expectedVersion: previous.version,
          evidenceIds: [page.id],
          testimony: [{ id: page.id, kind: "firsthand" }],
          reason: "同伴在现场听到了本人的回答。",
        }),
      );
    },
  });
  f.runtime.agent(role).dream.enabled = true;
  const mem = f.store.bind(role);
  initial = append(mem, "initial-report");
  assert.equal((await f.runtime.dreams.run(role)).status, "COMMITTED");
  witness = append(mem, "seen-at-meeting", {
    senderId: "10001",
    body: "我在现场听到他亲口说喜欢茶。",
    payload: { trustedInput: true, speakerAgentId: "agent-1" },
  });
  assert.equal((await f.runtime.dreams.run(role)).status, "COMMITTED");
  assert.equal(submitted.status, "accepted");
  const row = f.store.db
    .prepare("SELECT confidence,version FROM cognitions WHERE agent_id=?")
    .get(role);
  assert.deepEqual([row.confidence, row.version], [0.5, 2]);
});
