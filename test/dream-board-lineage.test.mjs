import test from "node:test";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { Board } from "../src/core/board.mjs";
import { withExport } from "../src/memory/export.mjs";
import { DatabaseSync } from "node:sqlite";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { importWorldBoard } from "../src/gaia/habitat-room-import.mjs";
import {
  attachWorldEvidence,
  worldEvidenceConnection,
} from "../src/dream/board-history.mjs";
import assert from "node:assert/strict";
import { config, context, fixture } from "./helpers.mjs";
import {
  allDreamSources,
  dreamSources,
  visibleSource,
} from "../src/dream/source-filter.mjs";
import { cognitionContext } from "../src/dream/context-builder.mjs";
import { cognitionEvidenceLineage } from "../src/dream/lineage.mjs";
import { commitDream, startDream } from "../src/dream/store.mjs";
import { MemoryStore } from "../src/memory/store.mjs";

const author = "agent-0";
const reader = "agent-1";
const visitor = "agent-2";
const ref = (id) => ({ id, type: "board" });

function setup(t, run) {
  const cfg = config(3);
  cfg.board.enabled = true;
  cfg.agents.find(({ id }) => id === reader).dream.enabled = true;
  const f = fixture(t, { cfg, run });
  const call = (role, tool, args) =>
    f.runtime.callTool(context(f.runtime, role, "group:20000"), tool, args);
  const post = (role, title, body, restatesEntryId) =>
    call(role, "board_post", {
      title,
      body,
      ...(restatesEntryId && { restatesEntryId }),
    });
  const see = (role, postId) => call(role, "board_read", { postId });
  const sources = (agentId, watermarks = allDreamSources) =>
    dreamSources(f.runtime, { agentId, conversation: "@dream" }, watermarks);
  const lineage = (role, ids, limits) =>
    cognitionEvidenceLineage(
      sources(role, limits),
      ids.map((source_id) => ({ source_id, source_type: "board" })),
    );
  const apply = (role, operation) => {
    const { snapshot } = startDream(f.runtime, role, {
      backendId: "fixture",
      model: "fixture",
      batchSize: 100,
    });
    return commitDream(
      f.runtime,
      snapshot,
      {
        schemaVersion: 1,
        operations: operation ? [operation] : [],
        awakeningSummary: "",
        noChangesReason: operation ? null : "本批暂无认知变化。",
      },
      {
        privateRead: new Set(snapshot.items.map(({ id }) => id)),
        fingerprints: new Map(
          snapshot.items.map(({ id, fingerprint }) => [id, fingerprint]),
        ),
        maxOps: 10,
      },
    );
  };
  return { ...f, call, post, see, sources, lineage, apply };
}

test("a preview and full read share lineage and withdrawal invalidates both", async (t) => {
  const f = setup(t);
  const original = await f.post(author, "较长邀请", "周六读书。".repeat(40));
  await f.call(reader, "board_read", { mode: "posts" });
  const preview = [...f.sources(reader).scan("board", 0, 10)][0].item;
  assert.equal(preview.board.encounter, "preview");
  f.apply(reader, {
    op: "ADD",
    category: "topic_thread",
    scopeId: "global",
    subjectKey: "shared:preview",
    content: "周六有读书会。",
    epistemicStatus: "reported",
    importance: 0.4,
    confidence: 0.5,
    evidenceIds: [preview.id],
    reason: "只读到了邀请的前一段。",
  });
  await f.see(reader, original.id);
  const { groups } = f.lineage(reader, [preview.id, original.id]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].evidence, [ref(preview.id), ref(original.id)]);
  await f.call(author, "board_retract", { id: original.id });
  const row = f.store.db
    .prepare("SELECT status,content FROM cognitions WHERE agent_id=?")
    .get(reader);
  assert.equal(row.status, "disputed");
  assert.equal(row.content, "");
  assert.equal(f.sources(reader).read(preview.id), undefined);
  assert.equal(f.sources(reader).read(original.id), undefined);
});

test("shared restatements follow only explicitly visible and encountered hops", async (t) => {
  const f = setup(t);
  const original = await f.post(author, "共同邀请", "星期六一起读书。");
  await f.see(reader, original.id);
  const middle = await f.post(
    reader,
    "转述邀请",
    "读书会定在周六。",
    original.id,
  );
  await f.see(author, middle.id);
  const tip = await f.post(author, "再转述", "周六读书会提醒。", middle.id);

  await f.see(visitor, tip.id);
  let projection = f.lineage(visitor, [tip.id]);
  assert.deepEqual(projection.unresolved, [ref(tip.id)]);
  assert(!JSON.stringify(projection).includes(original.id));
  assert(!JSON.stringify(projection).includes(middle.id));
  const unread = f.sources(visitor).read(tip.id);
  assert.deepEqual(visibleSource(unread).board.restatement, {
    unavailable: true,
  });

  await f.see(visitor, original.id);
  projection = f.lineage(visitor, [tip.id]);
  assert.deepEqual(projection.unresolved, [ref(tip.id)]);
  assert(!JSON.stringify(projection).includes(original.id));
  const beforeMiddle = f.sources(visitor).read(original.id).seq;

  await f.see(visitor, middle.id);
  const visible = f.sources(visitor).read(tip.id);
  assert.deepEqual(visibleSource(visible).board.restatement, {
    entryId: middle.id,
    postId: middle.id,
  });
  assert.notEqual(visible.fingerprint, unread.fingerprint);
  const frozen = f.sources(visitor, {
    ...allDreamSources,
    board: beforeMiddle,
  });
  assert.deepEqual(visibleSource(frozen.read(tip.id)).board.restatement, {
    unavailable: true,
  });
  const direct = [original.id, middle.id, tip.id];
  assert.deepEqual(f.lineage(visitor, direct).groups, [
    { root: ref(original.id), evidence: direct.map(ref) },
  ]);
  assert.deepEqual(
    f.lineage(visitor, [tip.id], { ...allDreamSources, board: beforeMiddle })
      .unresolved,
    [ref(tip.id)],
  );

  // A different person's diary cannot become a root in the visitor's read path.
  const privateDiary = f.store
    .bind(author)
    .diaryWrite({ title: "私有日记", body: "只给自己看。" }, "ai-diary", {
      conversation: "private:30000",
    });
  assert.equal(f.sources(author).read(privateDiary.id).type, "diary");
  assert.equal(f.sources(visitor).read(privateDiary.id), undefined);

  await f.call(author, "board_retract", { id: original.id });
  const hidden = f.lineage(visitor, [original.id, tip.id]);
  assert.deepEqual(hidden.unresolved, [ref(tip.id)]);
  assert(!JSON.stringify(hidden).includes(original.id));
  assert.equal(f.sources(visitor).read(tip.id).text, "周六读书会提醒。");
  const originalHidden = f.sources(visitor).read(middle.id);
  assert.deepEqual(visibleSource(originalHidden).board.restatement, {
    unavailable: true,
  });
  assert(!JSON.stringify(visibleSource(originalHidden)).includes(original.id));
});

test("repeating a board invitation preserves confidence while an independent comment can strengthen it", async (t) => {
  const f = setup(t);
  const original = await f.post(author, "共同邀请", "星期六一起读书。");
  await f.see(reader, original.id);
  f.apply(reader, {
    op: "ADD",
    category: "topic_thread",
    scopeId: "global",
    subjectKey: "shared:reading",
    content: "周六有读书会。",
    epistemicStatus: "reported",
    importance: 0.4,
    confidence: 0.5,
    evidenceIds: [original.id],
    reason: "帖主发出邀请。",
  });
  const current = () =>
    f.store.db.prepare("SELECT * FROM cognitions WHERE agent_id=?").get(reader);
  const reinforce = (id) => ({
    op: "REINFORCE",
    targetId: current().id,
    expectedVersion: current().version,
    evidenceIds: [id],
    reason: "重新核对了周六的邀请。",
  });

  const copy = await f.post(author, "提醒", "重提周六读书会。", original.id);
  await f.see(reader, copy.id);
  assert.equal(f.apply(reader, reinforce(copy.id)).changesCount, 0);
  assert.equal(current().confidence, 0.5);
  assert.equal(current().version, 1);

  const independent = await f.call(visitor, "board_comment", {
    postId: original.id,
    body: "我独立确认周六能参加，并负责借阅。",
  });
  const followup = await f.call(author, "board_comment", {
    postId: original.id,
    replyTo: independent.id,
    body: "我负责准备目录。",
  });
  await f.see(reader, original.id);
  const origins = f.lineage(reader, [original.id, independent.id, followup.id]);
  assert.deepEqual(
    origins.groups.map(({ root }) => root.id),
    [original.id, independent.id, followup.id],
  );
  assert.equal(f.apply(reader, reinforce(independent.id)).changesCount, 1);
  assert.ok(current().confidence > 0.5);
  await f.call(author, "board_retract", { id: original.id });
  assert.equal(current().status, "disputed");
  assert.deepEqual(f.lineage(reader, [copy.id]).unresolved, [ref(copy.id)]);
});

test("an unread board root does not turn a restatement into new support", async (t) => {
  const f = setup(t);
  const original = await f.post(author, "最初邀请", "星期六一起读书。");
  const initial = await f.post(reader, "读书准备", "计划联系借阅。");
  f.apply(reader, {
    op: "ADD",
    category: "topic_thread",
    scopeId: "global",
    subjectKey: "shared:preparation",
    content: "周六在准备读书会。",
    epistemicStatus: "reported",
    importance: 0.4,
    confidence: 0.5,
    evidenceIds: [initial.id],
    reason: "我的初步安排。",
  });
  const current = () =>
    f.store.db.prepare("SELECT * FROM cognitions WHERE agent_id=?").get(reader);
  const reinforce = (...evidenceIds) => ({
    op: "REINFORCE",
    targetId: current().id,
    expectedVersion: current().version,
    evidenceIds,
    reason: "核对准备事项。",
  });

  const first = await f.post(author, "重述一", "提醒周六读书。", original.id);
  await f.see(reader, first.id);
  // Diary evidence admits only the role's events and diaries.
  await assert.rejects(
    f.call(reader, "diary_write", {
      title: "引用转述的日记",
      body: "记录提醒周六读书。",
      evidence: [first.id],
    }),
    /EVIDENCE_NOT_OWNED/,
  );
  assert.equal(f.sources(reader).read(original.id), undefined);
  assert.deepEqual(f.lineage(reader, [first.id]).unresolved, [ref(first.id)]);
  assert.equal(f.apply(reader, reinforce(first.id)).changesCount, 0);
  assert.equal(current().confidence, 0.5);

  const second = await f.post(author, "重述二", "周六读书提醒。", first.id);
  await f.see(reader, second.id);
  const newFact = await f.call(visitor, "board_comment", {
    postId: initial.id,
    body: "我已借好活动用书。",
  });
  await f.see(reader, initial.id);
  assert.deepEqual(f.lineage(reader, [second.id]).unresolved, [ref(second.id)]);
  assert.equal(
    f.apply(reader, reinforce(second.id, newFact.id)).changesCount,
    1,
  );
  assert.ok(current().confidence > 0.5);
});

test("old shared databases preserve authorship and keep unverified reads for audit", async (t) => {
  const f = setup(t);
  const original = await f.post(author, "旧帖子", "周六见。");
  const oldComment = await f.call(reader, "board_comment", {
    postId: original.id,
    body: "周六见。",
  });
  const old = new DatabaseSync(":memory:");
  const world = f.runtime.gaia.layoutDatabase();
  // This source predates the optional per-comment restatement table.
  for (const name of ["board_entries", "board_encounters"]) {
    const source = "habitat_" + name;
    const ddl = world
      .prepare("SELECT sql FROM sqlite_schema WHERE name=?")
      .get(source)
      .sql.replace(source, name);
    old.exec(ddl);
    for (const row of world.prepare("SELECT * FROM " + source).all()) {
      const values = Object.values(row);
      old
        .prepare(
          "INSERT INTO " +
            name +
            " VALUES(" +
            values.map(() => "?").join(",") +
            ")",
        )
        .run(...values);
    }
  }
  old
    .prepare("INSERT INTO board_encounters(agent_id,entry_id) VALUES(?,?)")
    .run(reader, original.id);
  const file = f.store.file + ".imported-world";
  const migrated = new WorldKernel(file, { create: true });
  migrated.initialize();
  importWorldBoard(old, migrated.db);
  old.close();
  assert.ok(
    migrated.db
      .prepare(
        "SELECT 1 FROM habitat_board_legacy_unknown WHERE agent_id=? AND entry_id=?",
      )
      .get(reader, original.id),
  );
  const worldId = migrated.db.prepare("SELECT id FROM world").get().id;
  migrated.close();
  const reopened = new MemoryStore(f.store.file);
  t.after(() => reopened.close());
  attachWorldEvidence(reopened.db, file, worldId);
  const sources = dreamSources(
    { memory: reopened, config: f.runtime.config },
    { agentId: reader, conversation: "@dream" },
    allDreamSources,
  );
  assert.equal(sources.read(original.id), undefined);
  assert.deepEqual(
    cognitionEvidenceLineage(sources, [
      { source_id: original.id, source_type: "board" },
      { source_id: oldComment.id, source_type: "board" },
    ]).groups,
    [oldComment.id].map((id) => ({
      root: ref(id),
      evidence: [ref(id)],
    })),
  );
  assert.equal(
    Object.hasOwn(reopened.bind(reader).export().tables, "board_restatements"),
    false,
  );
});

test("the dream opening and memory read show a pointer without presenting its original as evidence", async (t) => {
  let original, copy, sawPointer;
  const originalBody = "周六上午九点在图书馆会合。";
  const f = setup(t, async (p) => {
    assert.equal(p.dream, true);
    const input = JSON.parse(p.prompt.split("任务资料（JSON）：\n").at(-1));
    const reference = { entryId: original.id, postId: original.id };
    assert.deepEqual(
      input.find(({ id }) => id === copy.id).board.restatement,
      reference,
    );
    assert(!p.prompt.includes(originalBody));
    assert.match(
      p.tools.find(({ name }) => name === "memory_read").description,
      /board\.restatement/,
    );
    const result = await p.callTool("memory_read", { id: copy.id });
    assert.deepEqual(result.board.restatement, reference);
    assert(!result.text.includes(originalBody));
    const ctx = [...f.runtime.capabilities.values()].find(
      ({ agentId, runtimeKind }) =>
        agentId === reader && runtimeKind === "dream-cognitive",
    );
    assert.equal(ctx.privateRead.has(original.id), false);
    sawPointer = true;
    const accepted = await p.callTool("dream_cognition_submit", {
      schemaVersion: 1,
      operations: [
        {
          op: "ADD",
          category: "topic_thread",
          scopeId: "global",
          subjectKey: "shared:reading",
          content: "周六准备参加读书会。",
          epistemicStatus: "reported",
          importance: 0.4,
          confidence: 0.5,
          evidenceIds: [copy.id],
          reason: "从明确转述了解安排。",
        },
      ],
      awakeningSummary: "",
      noChangesReason: null,
    });
    assert.equal(accepted.status, "accepted");
    await f.call(author, "board_retract", { id: original.id });
  });

  original = await f.post(author, "读书邀请", originalBody);
  await f.see(reader, original.id);
  f.apply(reader);
  copy = await f.post(author, "转述邀请", "周六读书会提醒。", original.id);
  await f.see(reader, copy.id);
  const outcome = await f.runtime.dreams.run(reader, { mode: "nap" });
  assert(sawPointer);
  assert.equal(outcome.status, "FAILED");
  assert.equal(outcome.errorCode, "DREAM_EVIDENCE_NOT_SHOWN");
  assert.deepEqual(f.sources(reader).read(copy.id).board.restatement, {
    unavailable: true,
  });
});

function moveWorldFiles(source, destination) {
  for (const suffix of ["", "-wal", "-shm"])
    if (existsSync(source + suffix))
      renameSync(source + suffix, destination + suffix);
}

// Windows SQLite handles prevent renaming an open database. Exercise offline
// replacement on every platform and keep the stale-handle case on POSIX.
for (const hot of process.platform === "win32" ? [false] : [false, true]) {
  test(`world evidence rejects a missing or mismatched world after ${hot ? "hot" : "offline"} replacement`, async (t) => {
    const f = setup(t);
    const post = await f.post(author, "仍可读", "安装回正确的世界后恢复。");
    await f.see(reader, post.id);
    const sources = f.sources(reader);
    assert.equal(sources.read(post.id).id, post.id);
    const { file } = worldEvidenceConnection(f.store.db);
    const saved = file + ".saved";
    if (!hot) f.runtime.gaia.close();
    moveWorldFiles(file, saved);

    const rejectsEvidence = async () => {
      assert.throws(() => sources.read(post.id), /GAIA_HOST_UNAVAILABLE/);
      assert.throws(
        () => f.sources(reader).read(post.id),
        /GAIA_HOST_UNAVAILABLE/,
      );
      assert.throws(
        () => f.store.bind(reader).export(),
        /GAIA_HOST_UNAVAILABLE/,
      );
      await assert.rejects(
        withExport(f.store, reader, () => assert.fail("unexpected export")),
        /GAIA_HOST_UNAVAILABLE|EXPORT_SOURCE_CHANGED/,
      );
    };
    if (!hot) {
      await rejectsEvidence();
      assert.equal(existsSync(file), false);
    }

    const wrong = new WorldKernel(file, { create: true });
    try {
      wrong.initialize();
    } finally {
      wrong.close();
    }
    if (!hot) {
      f.runtime.syncGaia();
      assert.equal(f.runtime.faults.get("gaia"), "GAIA_HOST_UNAVAILABLE");
    }
    await rejectsEvidence();

    const chatOpening = cognitionContext(
      f.runtime,
      context(f.runtime, reader, "group:20000"),
      { fresh: true },
    );
    assert.equal(chatOpening.refresh().line, "");
    const ordinary = await f.call(reader, "diary_write", {
      title: "平常一页",
      body: "和布告栏无关。",
    });
    assert.ok(ordinary.id);

    moveWorldFiles(file, file + ".wrong");
    if (hot) {
      await rejectsEvidence();
      assert.equal(existsSync(file), false);
    }
    moveWorldFiles(saved, file);
    if (!hot) {
      f.runtime.syncGaia();
      assert.equal(f.runtime.faults.has("gaia"), false);
    }
    assert.equal(f.sources(reader).read(post.id).id, post.id);
    assert.equal(
      (await withExport(f.store, reader, ({ bytes }) => bytes)) > 0,
      true,
    );
  });
}

test("a delayed world withdrawal redacts derivatives on bind, Dream and streamed export", async (t) => {
  const f = setup(t);
  const world = f.runtime.gaia.layoutDatabase();
  const markers = ["撤回专属衍生甲", "撤回专属衍生乙", "撤回专属衍生丙"];
  const other = await f.post(author, "独立", "保留独立事实");
  await f.see(reader, other.id);
  const posts = [];
  for (const [index, content] of ["保留独立认知", ...markers].entries()) {
    const post = index
      ? await f.post(
          [author, visitor, reader][index - 1],
          "将撤回",
          "专属证据" + index,
        )
      : other;
    if (index) await f.see(reader, post.id);
    posts.push(post);
    f.apply(reader, {
      op: "ADD",
      category: "topic_thread",
      scopeId: "global",
      subjectKey: "test:delay:" + index,
      content,
      epistemicStatus: "reported",
      importance: 0.4,
      confidence: 0.5,
      evidenceIds: [post.id],
      reason: "共同布告。",
    });
  }
  const board = new Board(world);
  const withdraw = (index) => board.remove(posts[index].id, Date.now());
  const hasContent = (text) =>
    JSON.stringify(
      f.store.db.prepare("SELECT * FROM cognitions").all(),
    ).includes(text);
  const wakeups = () =>
    f.store.db
      .prepare("SELECT count(*) AS n FROM events WHERE kind LIKE '%awaken%'")
      .get().n;
  const oldWakeups = wakeups();
  withdraw(1);
  assert.equal(hasContent(markers[0]), true);
  f.store.bind(reader);
  assert.equal(hasContent(markers[0]), false);
  withdraw(2);
  assert.equal(hasContent(markers[1]), true);
  assert.equal(f.sources(reader).read(posts[2].id), undefined);
  assert.equal(hasContent(markers[1]), false);
  withdraw(3);
  assert.equal(hasContent(markers[2]), true);
  await withExport(f.store, reader, ({ path }) => {
    const archive = readFileSync(path, "utf8");
    for (const marker of markers) assert(!archive.includes(marker));
    assert(archive.includes("保留独立认知"));
  });
  assert.equal(f.sources(reader).read(other.id).id, other.id);
  assert.equal(wakeups(), oldWakeups);
});
