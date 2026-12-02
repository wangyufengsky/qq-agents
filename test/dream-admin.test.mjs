import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { dreamAdmin } from "../src/dream/admin.mjs";
import { listCognitions } from "../src/dream/store.mjs";
import { createServer } from "../src/server.mjs";
import { Board, ADMIN_AUTHOR } from "../src/core/board.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { restoreExport } from "../src/memory/migrate.mjs";
import { config, fixture, context } from "./helpers.mjs";

test("administrator alone can read, trigger, filter, roll back, pause and delete role cognitions", async (t) => {
  const cfg = config(2);
  cfg.agents[0].dream.enabled = true;
  const role = "agent-0";
  let operation;
  const f = fixture(t, {
    cfg,
    run: async (p) => {
      p.onUsage({ source: "estimated", contextTokens: 100 });
      await p.callTool("dream_cognition_submit", {
        schemaVersion: 1,
        operations: [operation],
        awakeningSummary: "",
        noChangesReason: null,
      });
    },
  });
  const token = randomBytes(32).toString("hex"),
    app = createServer({ runtime: f.runtime, token });
  const port = await app.listen();
  t.after(() => app.close());
  const request = (path, { method = "GET", data, credential = token } = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        ...(credential ? { "x-admin-token": credential } : {}),
        ...(data ? { "content-type": "application/json" } : {}),
      },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
  const get = async (path) => {
    const response = await request(path);
    assert.equal(response.status, 200);
    return response.json();
  };
  const post = (path, data) => request(path, { method: "POST", data });
  const query = "?agentId=" + role;
  const overview = "/api/dreams/overview" + query;
  const ctx = f.runtime.makeContext(role, "group:20000");
  assert.equal((await request(overview, { credential: null })).status, 401);
  assert.equal(
    (await request(overview, { credential: ctx.token })).status,
    401,
  );
  assert.equal(
    (await request("/dream-ui.js", { credential: null })).status,
    200,
  );

  for (const [asset, type] of [
    ["/dream.css", "text/css"],
    ["/dream-art/moon-lake.webp", "image/webp"],
    ["/dream-art/paper-boat.webp", "image/webp"],
    ["/dream-art/shore.webp", "image/webp"],
  ]) {
    const assetResponse = await request(asset, { credential: null });
    assert.equal(assetResponse.status, 200);
    assert.ok(assetResponse.headers.get("content-type").startsWith(type));
  }

  const memory = f.store.bind(role);
  const event = memory.append({
    dedupe: "admin-source",
    conversation: "group:20000",
    kind: "message.received",
    body: "首次交流。",
  });
  operation = {
    op: "ADD",
    category: "fact",
    scopeId: "group:20000",
    subjectKey: "admin:fixture",
    content: "第一版认知。",
    epistemicStatus: "reported",
    evidenceIds: [event.id],
    importance: 0.5,
    confidence: 0.5,
    reason: "来源可查",
  };
  const launched = await post("/api/dreams/trigger", {
    agentId: role,
    mode: "nap",
  });
  assert.equal(launched.status, 202);
  const receipt = await launched.json();
  assert.ok(receipt.runId);
  while (f.runtime.work.size) await Promise.allSettled([...f.runtime.work]);
  const runs = await get("/api/dreams/runs" + query);
  assert.equal(runs.items[0].status, "COMMITTED");
  assert.deepEqual(JSON.parse(runs.items[0].usage_json), {
    source: "estimated",
    contextTokens: 100,
  });
  assert.equal((await get(overview)).lag.events, 0);
  assert.deepEqual((await get("/api/dreams/stories" + query)).items, []);

  const found = await get(
    "/api/dreams/cognitions" + query + "&category=fact&scopeId=group%3A20000",
  );
  assert.equal(found.items.length, 1);
  const id = found.items[0].id;
  const path = "/api/dreams/cognitions/" + id;
  assert.equal(
    (await get(path + "/revisions" + query)).evidence[0].source_id,
    event.id,
  );
  assert.equal(
    (await request(path + "/revisions?agentId=agent-1")).status,
    404,
  );
  assert.equal(
    (
      await post(path + "/rollback", {
        agentId: role,
        version: 1,
        expectedVersion: 2,
      })
    ).status,
    409,
  );
  const rollback = await post(path + "/rollback", {
    agentId: role,
    version: 1,
    expectedVersion: 1,
  });
  assert.equal(rollback.status, 200);
  assert.equal((await rollback.json()).version, 2);
  assert.equal(
    (
      await request(path, {
        method: "DELETE",
        data: { agentId: role, expectedVersion: 2 },
      })
    ).status,
    200,
  );
  assert.equal((await get("/api/dreams/cognitions" + query)).items.length, 0);
  assert.equal(
    (await post("/api/dreams/pause", { agentId: role, paused: true })).status,
    200,
  );
  assert.equal((await get(overview)).paused, true);
  assert.equal(
    (await post("/api/dreams/trigger", { agentId: role, mode: "nap" })).status,
    409,
  );
  assert.equal(
    (await post("/api/dreams/trigger", { agentId: role, mode: "long" })).status,
    409,
  );
});

test("cognition history counts only matching rows and pages deterministically by update time", async (t) => {
  const f = fixture(t, { cfg: config(2) });
  const insert = f.store.db.prepare(`INSERT INTO cognitions
 (id,agent_id,scope_id,category,subject_key,content,epistemic_status,importance,confidence,status,version,source_scopes_json,valid_from,created_at,updated_at)
 VALUES(?,?,'global',?,?,?,'reported',?,0.5,?,1,'[]','2026-01-01','2026-01-01',?)`);
  const seed = (id, role, category, status, day, importance) =>
    insert.run(
      id,
      role,
      category,
      id,
      "示例认知",
      importance,
      status,
      `2026-01-${day}`,
    );
  for (const id of ["a", "b", "c", "d", "e", "f"])
    seed(
      id,
      "agent-0",
      "fact",
      "active",
      id === "f" ? "11" : "10",
      id === "b" ? 1 : 0.1,
    );
  seed("g", "agent-1", "fact", "active", "12", 1);
  seed("h", "agent-0", "fact", "archived", "12", 1);
  seed("i", "agent-0", "reflection", "active", "12", 1);
  const page = async (offset, query = "示例") => {
    const url = new URL("/api/dreams/cognitions", "http://localhost");
    url.search = new URLSearchParams({
      agentId: "agent-0",
      category: "fact",
      status: "active",
      scopeId: "global",
      query,
      limit: 5,
      offset,
    });
    const response = await dreamAdmin(f.runtime, "GET", url, () =>
      assert.fail(),
    );
    assert.equal(response.status, 200);
    return response.result;
  };
  const first = await page(0),
    last = await page(5);
  assert.deepEqual(
    first.items.map((row) => row.id),
    ["f", "a", "b", "c", "d"],
  );
  assert.equal(first.total, 6);
  assert.equal(first.nextOffset, 5);
  assert.deepEqual(
    last.items.map((row) => row.id),
    ["e"],
  );
  assert.equal(last.total, 6);
  assert.equal(last.nextOffset, null);
  assert.deepEqual(await page(0, "未命中"), {
    items: [],
    total: 0,
    nextOffset: null,
  });
  assert.equal(
    listCognitions(f.store.db, "agent-0", { category: "fact" })[0].id,
    "b",
  );
});

test("a cognition connects the cited diary revision, its original mood, the current card and individual board entries", async (t) => {
  const cfg = config(2),
    role = cfg.agents[0].id;
  cfg.board.enabled = true;
  cfg.agents[0].dream.enabled = true;
  let diary, post, comment, unread, hiddenDuringRun;
  let sourceIds = [];
  const f = fixture(t, {
    cfg,
    run: async (p) => {
      const page = await p.callTool("memory_search", { query: "留言样本" });
      sourceIds = page.items.map((x) => x.id);
      const source = await p.callTool("memory_read", { id: comment.id });
      assert.equal(source.board.postId, post.id);
      assert.equal(source.kind, "comment");
      await assert.rejects(
        p.callTool("memory_read", { id: unread.id }),
        /DREAM_EVIDENCE_NOT_FOUND/,
      );
      await p.callTool("dream_cognition_submit", {
        schemaVersion: 1,
        awakeningSummary: "",
        noChangesReason: null,
        operations: [
          {
            op: "ADD",
            scopeId: "global",
            category: "reflection",
            subjectKey: "user:30000:board",
            content: "对留言有了新的理解",
            epistemicStatus: "reported",
            confidence: 0.7,
            importance: 0.5,
            reason: "读到了进一步解释",
            evidenceIds: [diary.id, post.id, comment.id],
          },
        ],
      });
      if (hiddenDuringRun) hiddenDuringRun();
    },
  });
  const world = f.runtime.gaia.layoutDatabase();
  const board = new Board(world);
  const write = (args) =>
    board.write({
      author: ADMIN_AUTHOR,
      now: Date.now(),
      timeZone: "UTC",
      body: "留言样本",
      ...args,
    });
  post = write({ title: "留言样本主题" });
  comment = write({ postId: post.id, body: "留言样本解释" });
  unread = write({ title: "另一帖" });
  const memory = f.store.bind(role);
  const readPost = () =>
    f.runtime.callTool(context(f.runtime, role), "board_read", {
      postId: post.id,
    });
  await readPost();
  await readPost();
  memory.identity.savePersonCard(
    { personId: "30000", call: "小林", body: "初次印象" },
    { author: "admin", now: Date.now() },
  );
  memory.identity.setMood(
    { mood: "开心", reason: "收到了留言", intensity: 2 },
    { now: Date.now() },
  );
  diary = memory.diaryWrite({
    title: "原始标题",
    body: "示例日记",
    people: ["30000"],
  });
  const run = () => f.runtime.dreams.run(role, { mode: "nap" });
  assert.equal((await run()).status, "COMMITTED");
  assert.deepEqual(new Set(sourceIds), new Set([post.id, comment.id]));
  assert.equal(
    world.prepare("SELECT count(*) AS n FROM habitat_board_reads").get().n,
    0,
  );
  memory.diaryRevise({
    id: diary.id,
    expectedRevision: 1,
    title: "修订标题",
    body: "后来修订",
    people: [],
  });
  memory.identity.setMood(
    { mood: "平静", reason: "读完了", intensity: 1 },
    { now: Date.now() },
  );
  memory.identity.savePersonCard(
    {
      personId: "30000",
      call: "林同学",
      body: "现在的印象",
      expectedRevision: 1,
    },
    { author: "admin", now: Date.now() },
  );
  const id = listCognitions(f.store.db, role, {})[0].id;
  const get = (path, agent = role) =>
    dreamAdmin(
      f.runtime,
      "GET",
      new URL("/api/dreams/" + path + "&agentId=" + agent, "http://localhost"),
      () => assert.fail(),
    );
  const history = async () =>
    (await get("cognitions/" + id + "/revisions?")).result;
  const data = await history();
  const ref = data.evidence.find((e) => e.source_type === "diary");
  assert.deepEqual(
    [ref.title, ref.source_revision, ref.people, ref.mood],
    [
      "原始标题",
      1,
      ["30000"],
      { mood: "开心", intensity: 2, reason: "收到了留言" },
    ],
  );
  assert.deepEqual(data.people, [
    { id: "30000", label: "林同学", hasCard: true },
  ]);
  assert.equal(data.items[0].reason, "读到了进一步解释");
  assert.equal(data.items[0].personId, "30000");
  const target = "board-entry?id=" + comment.id;
  assert.equal((await get(target)).result.body, "留言样本解释");
  assert.equal((await get(target, "agent-1")).status, 404);
  const isolated = new MemoryStore(":memory:");
  t.after(() => isolated.close());
  restoreExport(isolated.bind(role), memory.export());
  assert.equal(
    isolated.db.prepare("SELECT status FROM cognitions").get().status,
    "disputed",
  );
  f.runtime.config.board.enabled = false;
  assert.equal((await get(target)).status, 404);
  f.runtime.config.board.enabled = true;
  board.remove(post.id, Date.now());
  assert.equal((await get(target)).status, 404);
  assert.equal((await history()).cognition.status, "disputed");
  assert.doesNotMatch(JSON.stringify(await history()), /读到了进一步解释/);

  post = write({ title: "下一封留言样本" });
  comment = write({ postId: post.id });
  await readPost();
  hiddenDuringRun = () => board.retract(ADMIN_AUTHOR, comment.id, Date.now());
  const interrupted = await run();
  assert.equal(interrupted.status, "FAILED");
  assert.equal(interrupted.errorCode, "DREAM_EVIDENCE_NOT_FOUND");
  assert.equal((await get("board-entry?id=" + post.id)).status, 200);
});

test("version details group diary citations by their shared event and update after erasure", async (t) => {
  const cfg = config(2);
  const role = cfg.agents[0].id;
  cfg.agents[0].dream.enabled = true;
  let evidenceIds;
  const f = fixture(t, {
    cfg,
    run: async (p) => {
      await p.callTool("dream_cognition_submit", {
        schemaVersion: 1,
        operations: [
          {
            op: "ADD",
            scopeId: "group:20000",
            category: "fact",
            subjectKey: "shared-source",
            content: "引自待撤回的原话",
            epistemicStatus: "reported",
            evidenceIds,
            importance: 0.5,
            confidence: 0.5,
            reason: "读到待撤回的原话",
          },
        ],
        awakeningSummary: "",
        noChangesReason: null,
      });
    },
  });
  const memory = f.store.bind(role);
  const event = memory.append({
    dedupe: "shared-evidence",
    conversation: "group:20000",
    kind: "message.received",
    body: "待撤回的原话",
  });
  const diaries = ["第一篇", "第二篇", "第三篇"].map((title) =>
    memory.diaryWrite({ title, body: "引用同一原话", evidence: [event.id] }),
  );
  const legacy = memory.diaryWrite({ title: "旧日记", body: "仍可阅读" });
  evidenceIds = [...diaries.map(({ id }) => id), legacy.id];
  assert.equal(
    (await f.runtime.dreams.run(role, { mode: "nap" })).status,
    "COMMITTED",
  );

  const id = listCognitions(f.store.db, role, {})[0].id;
  const history = async () => {
    const response = await dreamAdmin(
      f.runtime,
      "GET",
      new URL(
        `/api/dreams/cognitions/${id}/revisions?agentId=${role}`,
        "http://localhost",
      ),
      () => assert.fail(),
    );
    assert.equal(response.status, 200);
    return response.result;
  };

  memory.diaryRevise({
    id: diaries[0].id,
    expectedRevision: 1,
    title: "后来修订的标题",
    body: "另一份内容",
  });
  const openRoot = (rootId, version = 1, agentId = role) => {
    const query = new URLSearchParams({ agentId, id: rootId, version });
    return dreamAdmin(
      f.runtime,
      "GET",
      new URL(
        `/api/dreams/cognitions/${id}/evidence-root?${query}`,
        "http://localhost",
      ),
      () => assert.fail(),
    );
  };
  const before = await history();
  const lineage = before.items[0].evidenceLineage;
  const readDream = () =>
    f.runtime.callTool(
      f.runtime.makeContext(role, "group:20000"),
      "dream_read",
      { id: `cognition:${id}:${before.items[0].version}` },
    );
  assert.deepEqual((await readDream()).evidenceLineage, lineage);
  assert.equal(lineage.groups.length, 1);
  assert.deepEqual(lineage.groups[0].root, { id: event.id, type: "event" });
  assert.deepEqual(
    new Set(lineage.groups[0].evidence),
    new Set(diaries.map(({ id }) => ({ id, type: "diary", revision: 1 }))),
  );
  assert.deepEqual(lineage.unresolved, [
    { id: legacy.id, type: "diary", revision: 1 },
  ]);
  for (const diary of [...diaries, legacy]) {
    const ref = before.evidence.find((source) => source.source_id === diary.id);
    assert.equal(ref.source_revision, 1);
    assert.notEqual(ref.title, "后来修订的标题");
  }

  const unrelated = memory.append({
    dedupe: "unrelated-root",
    conversation: "group:20000",
    kind: "message.received",
    body: "无关消息",
  });
  assert.equal((await openRoot(event.id)).result.text, "待撤回的原话");
  assert.equal((await openRoot(unrelated.id)).status, 404);
  assert.equal((await openRoot(event.id, 2)).status, 404);
  assert.equal((await openRoot(event.id, 1, "agent-1")).status, 404);

  memory.append({
    dedupe: "recalled-root",
    conversation: "group:20000",
    kind: "action.confirmed",
    status: "confirmed",
    payload: { actionKind: "recall", recalledEventId: event.id },
  });
  assert.equal((await openRoot(event.id)).status, 404);
  assert.equal(memory.view({ id: event.id }).body, "待撤回的原话");

  f.store.db
    .prepare("DELETE FROM events WHERE agent_id=? AND id=?")
    .run(role, event.id);
  const after = await history();
  await assert.rejects(readDream(), /DREAM_REFERENCE_UNAVAILABLE/);
  assert.equal(after.cognition.status, "disputed");
  assert.doesNotMatch(JSON.stringify(after), /待撤回的原话|后来修订的标题/);
  assert.ok(!JSON.stringify(after).includes(event.id));
  assert.ok(
    after.items.every(
      ({ evidenceLineage }) => evidenceLineage.groups.length === 0,
    ),
  );
});
