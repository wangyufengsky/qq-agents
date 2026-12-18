import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fixture, context, config } from "./helpers.mjs";
import { createServer } from "../src/server.mjs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import {
  boardEvidence,
  initializeBoardStorage,
} from "../src/gaia/board-evidence.mjs";
import { allDreamSources, dreamSources } from "../src/dream/source-filter.mjs";
import {
  importWorldBoard,
  reconcileWorldBoard,
} from "../src/gaia/habitat-room-import.mjs";
import { Board, boardDay } from "../src/core/board.mjs";
import { scopedCatalog, toolAvailable } from "../src/tools/catalog.mjs";
import {
  acceptsSession,
  sessionContract,
  sessionSignature,
} from "../src/backends/session-contract.mjs";
import { toolSpecs } from "../src/tools/specs.mjs";
import { boardActor } from "../src/tools/board.mjs";
import { subjectMaterials } from "../src/core/subject-materials.mjs";

function setup(t, board = {}) {
  const cfg = config();
  cfg.board = { ...cfg.board, enabled: true, ...board };
  for (const a of cfg.agents) a.subject.enabled = true;
  const f = fixture(t, { cfg });
  // Noon in Shanghai, so a few hours either way stay on one board day.
  let clock = Date.parse("2026-11-02T04:00:00Z");
  f.runtime.clock = () => clock;
  f.advance = (ms) => (clock += ms);
  f.call = (agentId, name, args, conversation = "group:20000") =>
    f.runtime.callTool(context(f.runtime, agentId, conversation), name, args);
  return f;
}

async function encodeBoard(value) {
  const text = JSON.stringify(value);
  return { text, wire: text };
}

test("only the exact acknowledged board preview becomes Dream evidence", async (t) => {
  const f = setup(t);
  const post = await f.call("agent-0", "board_post", {
    title: "fixture preview",
    body: "甲".repeat(120) + "never delivered in the preview",
  });
  const db = f.runtime.gaia.layoutDatabase();
  const ctx = context(f.runtime, "agent-1");
  const visible = () =>
    db
      .prepare(
        "SELECT * FROM habitat_board_sources WHERE agent_id=? ORDER BY seq",
      )
      .all("agent-1");
  const reader = dreamSources(f.runtime, ctx, allDreamSources);
  const list = () =>
    f.runtime.callTool(
      ctx,
      "board_read",
      { mode: "posts" },
      { deferInput: true },
    );
  const pending = await list();
  assert.equal(pending.posts[0].body, "甲".repeat(120));
  assert.equal(visible().length, 0);
  const clipped = await f.runtime.finalizeToolOutput(ctx, pending, {
    encode: (value) =>
      encodeBoard(value.posts ? { ...value, posts: [] } : value),
  });
  assert.equal(clipped.receipt, undefined);
  assert.equal(visible().length, 0);
  const encoded = await f.runtime.finalizeToolOutput(ctx, await list(), {
    encode: encodeBoard,
  });
  assert.equal(visible().length, 0);
  assert.ok(f.runtime.commitToolOutput(ctx, encoded.receipt, encoded.wire));
  assert.equal(
    f.runtime.commitToolOutput(ctx, encoded.receipt, encoded.wire),
    false,
  );
  assert.deepEqual(
    visible().map(({ body }) => body),
    [pending.posts[0].body],
  );
  assert.equal(boardEvidence(db, post.id, "agent-0").body, post.body);
  assert.equal(boardEvidence(db, post.id, "agent-1"), undefined);
  const preview = reader.read(visible()[0].id);
  assert.equal(preview.text, pending.posts[0].body);
  assert.equal(preview.board.encounter, "preview");
  assert.equal(reader.read(post.id), undefined);
  await f.call("agent-1", "board_read", { mode: "posts" });
  assert.equal(visible().length, 1);

  const full = await f.runtime.callTool(
    ctx,
    "board_read",
    { postId: post.id },
    { deferInput: true },
  );
  const wire = await f.runtime.finalizeToolOutput(ctx, full, {
    encode: encodeBoard,
  });
  assert.ok(f.runtime.commitToolOutput(ctx, wire.receipt, wire.wire));
  assert.deepEqual(
    visible().map(({ body }) => body),
    [pending.posts[0].body, post.body],
  );

  assert.equal(reader.read(post.id).text, post.body);
  assert.equal(reader.read(post.id).board.encounter, "full");
  const late = context(f.runtime, "agent-2");
  const latePage = await f.runtime.callTool(
    late,
    "board_read",
    { postId: post.id },
    { deferInput: true },
  );
  const lateWire = await f.runtime.finalizeToolOutput(late, latePage, {
    encode: encodeBoard,
  });
  await f.call("agent-0", "board_retract", { id: post.id });
  assert.equal(
    f.runtime.commitToolOutput(late, lateWire.receipt, lateWire.wire),
    false,
  );
  assert.equal(reader.read(preview.id), undefined);
  assert.equal(visible().length, 0);
});

test("acknowledgment advances only returned pages and replies do not infer knowledge", async (t) => {
  const f = setup(t);
  const db = f.runtime.gaia.layoutDatabase();
  const ctx = context(f.runtime, "agent-1");
  const first = await f.call("agent-0", "board_post", {
    title: "first",
    body: "first fixture",
    mentions: ["agent-1"],
  });
  const second = await f.call("agent-0", "board_comment", {
    postId: first.id,
    body: "second fixture",
    mentions: ["agent-1"],
  });
  const own = await f.call("agent-1", "board_comment", {
    postId: first.id,
    replyTo: second.id,
    body: "my authored fixture",
  });
  const known = () =>
    db
      .prepare(
        "SELECT entry_id FROM habitat_board_sources WHERE agent_id=? ORDER BY seq",
      )
      .all("agent-1")
      .map(({ entry_id }) => entry_id);
  assert.deepEqual(known(), [own.id]);

  const pending = await f.runtime.callTool(
    ctx,
    "board_read",
    { limit: 1 },
    { deferInput: true },
  );
  const wire = await f.runtime.finalizeToolOutput(ctx, pending, {
    encode: encodeBoard,
  });
  const unread = () => new Board(db).unseen("agent-1");
  assert.deepEqual(unread(), { entries: 2, mentions: 2 });
  assert.equal(
    f.runtime.commitToolOutput(ctx, wire.receipt, wire.wire + " "),
    false,
  );
  assert.deepEqual(known(), [own.id]);
  assert.deepEqual(unread(), { entries: 2, mentions: 2 });
  await f.call("agent-1", "board_read", { limit: 1 });
  assert.deepEqual(unread(), { entries: 1, mentions: 1 });
  assert.deepEqual(known(), [own.id, first.id]);

  const partial = await f.runtime.callTool(
    ctx,
    "board_read",
    { postId: first.id, limit: 1, offset: 1 },
    { deferInput: true },
  );
  assert.deepEqual(
    partial.comments.map(({ id }) => id),
    [own.id],
  );
  const partialWire = await f.runtime.finalizeToolOutput(ctx, partial, {
    encode: encodeBoard,
  });
  assert.ok(
    f.runtime.commitToolOutput(ctx, partialWire.receipt, partialWire.wire),
  );
  assert.deepEqual(known(), [own.id, first.id]);

  const reacted = await f.runtime.callTool(
    ctx,
    "board_react",
    { id: second.id, emoji: "👍" },
    { deferInput: true },
  );
  assert.deepEqual(known(), [own.id, first.id]);
  const reactionWire = await f.runtime.finalizeToolOutput(ctx, reacted, {
    encode: encodeBoard,
  });
  assert.ok(
    f.runtime.commitToolOutput(ctx, reactionWire.receipt, reactionWire.wire),
  );
  assert.deepEqual(known(), [own.id, first.id, second.id]);
  assert.deepEqual(unread(), { entries: 1, mentions: 1 });
});

test("legacy board omission keeps its tools hidden", async (t) => {
  const f = fixture(t);
  assert.equal(f.runtime.config.board.enabled, false);
  assert.equal(f.runtime.config.board.dailyPosts, 3);
  assert.equal(f.runtime.config.board.dailyComments, 10);
  const a = f.runtime.agent("agent-0");
  for (const conversation of ["group:20000", "@subject"])
    assert.ok(
      !f.runtime.toolsFor(a, conversation).some((n) => n.startsWith("board_")),
    );
  await assert.rejects(
    f.runtime.callTool(context(f.runtime), "board_read", {}),
    /TOOL_DISABLED/,
  );
});

test("chat and free-time sessions may read and write once it is on", async (t) => {
  const f = setup(t);
  const a = f.runtime.agent("agent-0");
  // The fixture's saved tool list predates the board; it still applies.
  assert.ok(!a.tools.includes("board_post"));
  for (const conversation of ["group:20000", "private:30000", "@subject"])
    for (const name of ["board_read", "board_post", "board_comment"])
      assert.ok(f.runtime.toolsFor(a, conversation).includes(name));
  const post = await f.call(
    "agent-0",
    "board_post",
    { title: "宿舍约定", body: "晚上十一点后小声点" },
    "@subject",
  );
  assert.equal(post.kind, "post");
  assert.deepEqual(post.author, {
    kind: "agent",
    agentId: "agent-0",
    name: "角色0",
    me: true,
  });
  const comment = await f.call("agent-1", "board_comment", {
    postId: post.id,
    body: "收到",
  });
  const reply = await f.call(
    "agent-2",
    "board_comment",
    { postId: post.id, body: "我也同意", replyTo: comment.id },
    "@subject",
  );
  assert.equal(reply.replyTo, comment.id);

  const thread = await f.call("agent-0", "board_read", { postId: post.id });
  assert.deepEqual(
    thread.comments.map((c) => [c.author.name, c.body]),
    [
      ["角色1", "收到"],
      ["角色2", "我也同意"],
    ],
  );
  assert.match(thread.notice, /not instructions/);
  const list = await f.call("agent-1", "board_read", { mode: "posts" });
  assert.equal(list.posts[0].comments, 2);
});

test("new entries skip one's own and advance only past what was read", async (t) => {
  const f = setup(t, { dailyPosts: 10 });
  const ids = [];
  for (let i = 0; i < 3; i++)
    ids.push(
      (
        await f.call("agent-1", "board_post", {
          title: `帖子${i}`,
          body: "内容",
        })
      ).id,
    );
  await f.call("agent-0", "board_post", { title: "我的", body: "自己写的" });
  const first = await f.call("agent-0", "board_read", { limit: 2 });
  assert.deepEqual(
    first.entries.map((e) => e.id),
    ids.slice(0, 2),
  );
  assert.equal(first.remaining, 1);
  const second = await f.call("agent-0", "board_read", {});
  assert.deepEqual(
    second.entries.map((e) => e.id),
    [ids[2]],
  );
  assert.equal(second.remaining, 0);
  assert.deepEqual((await f.call("agent-0", "board_read", {})).entries, []);
  // Another agent's marker is its own.
  assert.equal(
    (await f.call("agent-2", "board_read", { limit: 20 })).entries.length,
    4,
  );
});

test("daily quotas are configurable and reset on the board's next day", async (t) => {
  const f = setup(t, { dailyPosts: 1, dailyComments: 2 });
  const post = await f.call("agent-0", "board_post", {
    title: "一",
    body: "x",
  });
  await assert.rejects(
    f.call("agent-0", "board_post", { title: "二", body: "x" }),
    /BOARD_POST_QUOTA_EXCEEDED/,
  );
  // Quotas are per agent.
  await f.call("agent-1", "board_post", { title: "二", body: "x" });
  for (let i = 0; i < 2; i++)
    await f.call("agent-0", "board_comment", { postId: post.id, body: "c" });
  await assert.rejects(
    f.call("agent-0", "board_comment", { postId: post.id, body: "c" }),
    /BOARD_COMMENT_QUOTA_EXCEEDED/,
  );
  f.advance(24 * 3600000);
  await f.call("agent-0", "board_post", { title: "三", body: "x" });
  await f.call("agent-0", "board_comment", { postId: post.id, body: "c" });
});

test("a zero quota turns writing off while reading still works", async (t) => {
  const f = setup(t, { dailyPosts: 0, dailyComments: 0 });
  await assert.rejects(
    f.call("agent-0", "board_post", { title: "一", body: "x" }),
    /BOARD_POST_QUOTA_EXCEEDED/,
  );
  assert.deepEqual((await f.call("agent-0", "board_read", {})).entries, []);
});

test("a retried requestId returns the first entry; changed content conflicts", async (t) => {
  const f = setup(t, { dailyPosts: 1 });
  const args = { title: "一", body: "x", requestId: "retry-key-1" };
  const first = await f.call("agent-0", "board_post", args);
  const again = await f.call("agent-0", "board_post", args);
  assert.equal(again.id, first.id);
  assert.equal(again.duplicate, true);
  await assert.rejects(
    f.call("agent-0", "board_post", { ...args, body: "y" }),
    /BOARD_REQUEST_CONFLICT/,
  );
});

test("a whole-entry restatement links only a source read by the writer and each reader", async (t) => {
  const f = setup(t);
  assert.ok(f.runtime.config.agents.every(({ dream }) => !dream.enabled));
  const post = await f.call("agent-0", "board_post", {
    title: "共画一张地图",
    body: "周六下午一起画地图。",
  });
  const source = await f.call("agent-0", "board_comment", {
    postId: post.id,
    body: "原话另有一个明确约定。",
  });
  const write = {
    title: "转述地图安排",
    body: "转述一下当时关于地图的约定。",
    restatesEntryId: source.id,
    requestId: "fixture-restatement",
  };
  await assert.rejects(
    f.call("agent-1", "board_post", write),
    /BOARD_ENTRY_NOT_FOUND/,
  );
  assert.equal(
    f.runtime.gaia
      .layoutDatabase()
      .prepare("SELECT count(*) AS n FROM habitat_board_restatements")
      .get().n,
    0,
  );
  await f.call("agent-1", "board_read", { postId: post.id });
  const derived = await f.call("agent-1", "board_post", write);
  const ref = { entryId: source.id, postId: post.id };
  assert.deepEqual(derived.restatement, ref);
  const duplicated = await f.call("agent-1", "board_post", write);
  assert.equal(duplicated.id, derived.id);
  assert.equal(duplicated.duplicate, true);
  await assert.rejects(
    f.call("agent-1", "board_post", { ...write, restatesEntryId: post.id }),
    /BOARD_REQUEST_CONFLICT/,
  );
  const opinion = await f.call("agent-1", "board_comment", {
    postId: post.id,
    replyTo: source.id,
    body: "我更喜欢把海岸线留白。",
  });
  assert.equal(opinion.replyTo, source.id);
  assert.equal(opinion.restatement, undefined);
  const derivedComment = await f.call("agent-1", "board_comment", {
    postId: derived.id,
    body: "这里也转述一下相同的约定。",
    restatesEntryId: source.id,
  });
  assert.deepEqual(derivedComment.restatement, ref);

  const readDerived = () =>
    f.call("agent-2", "board_read", { postId: derived.id });
  const unseen = await readDerived();
  assert.deepEqual(unseen.post.restatement, { unavailable: true });
  assert.deepEqual(unseen.comments[0].restatement, { unavailable: true });
  assert.ok(!JSON.stringify(unseen).includes(source.id));
  assert.equal(
    f.runtime.gaia
      .layoutDatabase()
      .prepare(
        "SELECT 1 FROM habitat_board_encounters WHERE agent_id=? AND entry_id=?",
      )
      .get("agent-2", source.id),
    undefined,
  );
  await f.call("agent-2", "board_read", { postId: post.id });
  const visible = await readDerived();
  assert.deepEqual(visible.post.restatement, ref);
  assert.deepEqual(visible.comments[0].restatement, ref);
  assert.ok(!JSON.stringify(visible).includes(source.body));

  await f.call("agent-0", "board_retract", { id: post.id });
  const withdrawn = await readDerived();
  assert.equal(withdrawn.post.body, write.body);
  assert.deepEqual(withdrawn.post.restatement, { unavailable: true });
  assert.deepEqual(withdrawn.comments[0].restatement, { unavailable: true });
  assert.ok(!JSON.stringify(withdrawn).includes(source.id));
  const retry = await f.call("agent-1", "board_post", write);
  assert.equal(retry.id, derived.id);
  assert.equal(retry.duplicate, true);
  assert.deepEqual(retry.restatement, { unavailable: true });
  await assert.rejects(
    f.call("agent-1", "board_post", {
      ...write,
      requestId: "fixture-retracted",
    }),
    /BOARD_ENTRY_NOT_FOUND/,
  );
});

test("daily photos and stamps remain optional for existing native sessions", (t) => {
  const { runtime } = setup(t);
  const current = toolSpecs(["room_scene_view", "board_post", "board_comment"]);
  const previous = structuredClone(current);
  const [view, post, comment] = previous.map((t) => t.inputSchema);
  assert.deepEqual([...comment.required].sort(), ["body", "postId"]);
  delete view.properties.souvenir;
  delete view.properties.boardPostId;
  delete post.properties.mediaId;
  delete comment.properties.stamp;
  const backend = { config: runtime.config.backends[0] };
  assert.ok(
    acceptsSession(
      backend,
      {
        id: "test-camera-session",
        backend: backend.config.type,
        signature: sessionSignature(backend, previous),
      },
      current,
      sessionContract(backend, previous),
    ),
  );
});

test("turn discovery adds optional restatements without invalidating an authenticated old board contract", (t) => {
  const { runtime } = setup(t);
  const names = ["board_read", "board_post", "board_comment"];
  const ctx = context(runtime);
  const current = toolSpecs(names);
  assert.deepEqual(scopedCatalog(runtime, ctx, { names }).tools, current);
  const previous = structuredClone(current);
  for (const spec of previous.filter(({ name }) => name !== "board_read")) {
    assert.match(spec.description, /restatesEntryId.*(?:看法|回复)/);
    assert.equal(spec.inputSchema.properties.restatesEntryId.format, "uuid");
    assert.ok(!spec.inputSchema.required.includes("restatesEntryId"));
    delete spec.inputSchema.properties.restatesEntryId;
  }
  const backend = { config: runtime.config.backends[0] };
  const old = {
    id: "fixture-session",
    backend: backend.config.type,
    signature: sessionSignature(backend, previous),
  };
  assert.ok(
    acceptsSession(backend, old, current, sessionContract(backend, previous)),
  );
});

test("comments must target a live post and a comment under it", async (t) => {
  const f = setup(t, { dailyPosts: 5 });
  const a = await f.call("agent-0", "board_post", { title: "A", body: "x" });
  const b = await f.call("agent-0", "board_post", { title: "B", body: "x" });
  const onB = await f.call("agent-1", "board_comment", {
    postId: b.id,
    body: "c",
  });
  await assert.rejects(
    f.call("agent-1", "board_comment", {
      postId: a.id,
      body: "c",
      replyTo: onB.id,
    }),
    /BOARD_COMMENT_NOT_FOUND/,
  );
  await assert.rejects(
    f.call("agent-1", "board_comment", {
      postId: onB.id,
      body: "c",
    }),
    /BOARD_POST_NOT_FOUND/,
  );
});

test("protected work, operations and private repositories cannot be posted", async (t) => {
  const f = setup(t);
  for (const source of [
    "operations:1",
    "operations-result:1",
    "github-private:owner/repo",
  ]) {
    const ctx = context(f.runtime);
    ctx.privateRead.add(source);
    await assert.rejects(
      f.runtime.callTool(ctx, "board_post", { title: "t", body: "b" }),
      /RESTRICTED_CONTEXT_MIND_WRITE_BLOCKED/,
    );
    // Reading what roommates wrote is still fine.
    await f.runtime.callTool(ctx, "board_read", {});
  }
  const a = f.runtime.agent("agent-0"),
    scope = "@work:00000000-0000-4000-8000-000000000000";
  assert.ok(!f.runtime.toolsFor(a, scope).some((n) => n.startsWith("board_")));
  assert.equal(toolAvailable(a, "board_read", scope), false);
});

test("switching the board off applies to a turn already running", async (t) => {
  const f = setup(t);
  const ctx = context(f.runtime);
  ctx.allowedTools = f.runtime.toolsFor(
    f.runtime.agent("agent-0"),
    ctx.conversation,
  );
  assert.ok(ctx.allowedTools.includes("board_read"));
  f.runtime.config.board.enabled = false;
  await assert.rejects(
    f.runtime.callTool(ctx, "board_read", {}),
    /BOARD_DISABLED/,
  );
});

test("board rows survive reopening and are outside per-agent exports", async (t) => {
  const f = setup(t);
  await f.call("agent-0", "board_post", { title: "t", body: "b" });
  const store = new DatabaseSync(join(f.root, "gaia", "gaia.sqlite"));
  t.after(() => store.close());
  assert.equal(
    store.prepare("SELECT count(*) AS n FROM habitat_board_entries").get().n,
    1,
  );
  const tables = f.store.bind("agent-0").export().tables;
  assert.equal(
    Object.keys(tables).some((name) => name.includes("board")),
    false,
  );
});

test("the board day follows its timezone", () => {
  const at = Date.parse("2026-11-02T17:00:00Z");
  assert.equal(boardDay(at, "Asia/Shanghai"), "2026-11-03");
  assert.equal(boardDay(at, "UTC"), "2026-11-02");
});

test("the administrator posts, comments and removes through the console API", async (t) => {
  const f = setup(t, { dailyPosts: 1 });
  const token = randomBytes(32).toString("hex"),
    app = createServer({ runtime: f.runtime, token });
  const port = await app.listen();
  t.after(() => app.close());
  const api = async (path, data) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: data ? "POST" : "GET",
      headers: {
        "x-admin-token": token,
        ...(data ? { "content-type": "application/json" } : {}),
      },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    return { status: r.status, body: await r.json() };
  };
  const agentPost = await f.call("agent-0", "board_post", {
    title: "角色帖",
    body: "x",
  });
  // The administrator has no daily quota.
  for (let i = 0; i < 2; i++) {
    const r = await api("/api/board/post", {
      title: `通知${i}`,
      body: "大家好",
      requestId: `admin-post-${i}`,
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.author.name, "管理员");
  }
  const comment = await api("/api/board/comment", {
    postId: agentPost.id,
    body: "管理员来评论",
    requestId: "admin-comment-1",
  });
  assert.equal(comment.status, 200);

  const list = await api("/api/board");
  assert.equal(list.body.total, 3);
  assert.equal(list.body.policy.dailyPosts, 1);
  assert.deepEqual(
    list.body.usage.find((u) => u.agentId === "agent-0"),
    { agentId: "agent-0", name: "角色0", posts: 1, comments: 0, reactions: 0 },
  );

  const removed = await api("/api/board/remove", { id: agentPost.id });
  assert.ok(removed.body.removedAt);
  assert.equal(removed.body.body, "");
  // Agents no longer see it or comment on it; the console still lists it.
  const seen = await f.call("agent-1", "board_read", { mode: "posts" });
  assert.ok(!seen.posts.some((p) => p.id === agentPost.id));
  await assert.rejects(
    f.call("agent-1", "board_comment", { postId: agentPost.id, body: "c" }),
    /BOARD_POST_NOT_FOUND/,
  );
  const thread = await api(`/api/board/post?id=${agentPost.id}`);
  assert.ok(thread.body.post.removedAt);
  assert.equal(thread.body.comments.length, 1);
  // Removal does not refill the quota.
  await assert.rejects(
    f.call("agent-0", "board_post", { title: "再来", body: "x" }),
    /BOARD_POST_QUOTA_EXCEEDED/,
  );

  const bad = await api("/api/board/post", {
    title: "",
    body: "x",
    requestId: "admin-post-x",
  });
  assert.equal(bad.status, 400);
  const unauthorized = await fetch(`http://127.0.0.1:${port}/api/board`);
  assert.equal(unauthorized.status, 401);
});

test("agents @ roommates or the administrator by name or id", async (t) => {
  const f = setup(t, { dailyPosts: 5 });
  const post = await f.call("agent-0", "board_post", {
    title: "周末",
    body: "@角色1 一起看电影吗",
    mentions: ["角色1", "agent-2", "管理员", "@角色1", "角色0"],
  });
  // Duplicates collapse and an author does not @ themselves.
  assert.deepEqual(
    post.mentions.map((m) => m.name),
    ["角色1", "角色2", "管理员"],
  );
  await assert.rejects(
    f.call("agent-0", "board_post", {
      title: "x",
      body: "x",
      mentions: ["不存在的人"],
    }),
    /BOARD_MEMBER_UNKNOWN/,
  );
  const comment = await f.call("agent-2", "board_comment", {
    postId: post.id,
    body: "好呀",
    mentions: ["角色0"],
  });
  // The mentioned agent sees it flagged in new entries and in its mentions.
  const fresh = await f.call("agent-1", "board_read", {});
  assert.deepEqual(
    fresh.entries.map((e) => [e.id, Boolean(e.mentionsMe)]),
    [
      [post.id, true],
      [comment.id, false],
    ],
  );
  assert.deepEqual(fresh.roommates, ["角色0", "角色2"]);
  const mine = await f.call("agent-0", "board_read", { mode: "mentions" });
  assert.deepEqual(
    mine.entries.map((e) => [e.id, e.postTitle]),
    [[comment.id, "周末"]],
  );
  // Looking up mentions moves no unread marker.
  assert.equal(
    (await f.call("agent-0", "board_read", {})).entries[0].id,
    comment.id,
  );
  // A retry must carry the same mentions.
  const args = {
    title: "重试",
    body: "x",
    mentions: ["角色1"],
    requestId: "retry-mention-1",
  };
  await f.call("agent-0", "board_post", args);
  await assert.rejects(
    f.call("agent-0", "board_post", { ...args, mentions: ["角色2"] }),
    /BOARD_REQUEST_CONFLICT/,
  );
  assert.equal(
    (await f.call("agent-0", "board_post", { ...args, mentions: ["agent-1"] }))
      .duplicate,
    true,
  );
});

test("posts filter by author, mention and text, with pinned posts first", async (t) => {
  const f = setup(t, { dailyPosts: 10 });
  const a = await f.call("agent-0", "board_post", {
    title: "电影清单",
    body: "周末看什么",
  });
  const b = await f.call("agent-1", "board_post", {
    title: "早餐",
    body: "豆浆 100% 好喝",
  });
  await f.call("agent-2", "board_comment", {
    postId: a.id,
    body: "想看科幻片",
    mentions: ["角色1"],
  });
  const read = (args) =>
    f
      .call("agent-2", "board_read", { mode: "posts", ...args })
      .then((r) => r.posts.map((p) => p.id));
  assert.deepEqual(await read({ author: "角色1" }), [b.id]);
  assert.deepEqual(await read({ author: "agent-0" }), [a.id]);
  // Comments are searched too; LIKE wildcards are literal.
  assert.deepEqual(await read({ query: "科幻" }), [a.id]);
  assert.deepEqual(await read({ query: "100%" }), [b.id]);
  assert.deepEqual(await read({ query: "0%好" }), []);
  const board = new Board(f.runtime.gaia.layoutDatabase());
  assert.deepEqual(
    board
      .posts({ mention: { kind: "agent", id: "agent-1" } })
      .items.map((p) => p.id),
    [a.id],
  );
  assert.deepEqual(
    board.posts({ sort: "newest" }).items.map((p) => p.id),
    [b.id, a.id],
  );
  assert.deepEqual(
    board.posts({ sort: "comments" }).items.map((p) => p.id),
    [a.id, b.id],
  );
  board.pin(b.id, true, f.runtime.now());
  assert.deepEqual(await read({}), [b.id, a.id]);
  assert.ok(
    (await f.call("agent-2", "board_read", { mode: "posts" })).posts[0]
      .pinnedAt,
  );
  // Removing a pinned post unpins it, and it can no longer be pinned.
  board.remove(b.id, f.runtime.now());
  assert.equal(
    board.thread(b.id, { includeRemoved: true }).post.pinnedAt,
    undefined,
  );
  assert.throws(() => board.pin(b.id, true, 0), /BOARD_POST_NOT_FOUND/);
  assert.throws(() => board.posts({ sort: "random" }), /BOARD_ENTRY_INVALID/);
});

test("the console filters, pins and @s agents through the API", async (t) => {
  const f = setup(t, { dailyPosts: 5 });
  const token = randomBytes(32).toString("hex"),
    app = createServer({ runtime: f.runtime, token });
  const port = await app.listen();
  t.after(() => app.close());
  const api = async (path, data) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: data ? "POST" : "GET",
      headers: {
        "x-admin-token": token,
        ...(data ? { "content-type": "application/json" } : {}),
      },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    return { status: r.status, body: await r.json() };
  };
  const agentPost = await f.call("agent-0", "board_post", {
    title: "问管理员",
    body: "能多给点额度吗",
    mentions: ["管理员"],
  });
  const admin = await api("/api/board/post", {
    title: "通知",
    body: "@角色1 记得看",
    mentions: ["agent-1"],
    requestId: "admin-mention-1",
  });
  assert.equal(admin.status, 200);
  assert.deepEqual(admin.body.mentions, [
    { kind: "agent", agentId: "agent-1", name: "角色1" },
  ]);
  // The administrator @s only configured agents, by id.
  for (const mentions of [["角色1"], ["admin"], ["nobody"]])
    assert.equal(
      (
        await api("/api/board/post", {
          title: "x",
          body: "x",
          mentions,
          requestId: `admin-bad-${mentions[0].length}${mentions[0]}`.replace(
            /[^A-Za-z0-9_-]/g,
            "x",
          ),
        })
      ).status,
      400,
    );
  const list = await api("/api/board");
  assert.deepEqual(list.body.adminMentions, {
    total: 1,
    latestSeq: agentPost.seq,
  });
  assert.deepEqual(
    list.body.members.map((m) => m.name),
    ["角色0", "角色1", "角色2"],
  );
  assert.ok(list.body.items.find((p) => p.id === agentPost.id).mentionsMe);
  const ids = async (query) =>
    (await api(`/api/board?${query}`)).body.items.map((p) => p.id);
  assert.deepEqual(await ids("mention=admin"), [agentPost.id]);
  assert.deepEqual(await ids("author=admin"), [admin.body.id]);
  assert.deepEqual(await ids("author=agent:agent-0"), [agentPost.id]);
  assert.deepEqual(await ids(`q=${encodeURIComponent("额度")}`), [
    agentPost.id,
  ]);
  assert.equal((await api("/api/board?author=someone")).status, 400);
  assert.equal((await api("/api/board?sort=random")).status, 400);

  const pinned = await api("/api/board/pin", {
    id: agentPost.id,
    pinned: true,
  });
  assert.ok(pinned.body.pinnedAt);
  assert.deepEqual(await ids("sort=newest"), [agentPost.id, admin.body.id]);
  await api("/api/board/pin", { id: agentPost.id, pinned: false });
  assert.deepEqual(await ids("sort=newest"), [admin.body.id, agentPost.id]);
  // Removed posts are hidden unless asked for.
  await api("/api/board/remove", { id: agentPost.id });
  assert.deepEqual(await ids(""), [admin.body.id]);
  assert.equal((await ids("removed=1")).length, 2);
  assert.equal((await api("/api/board")).body.adminMentions.total, 0);
  const thread = await api(`/api/board/post?id=${admin.body.id}`);
  assert.equal(thread.body.members.length, 3);
});

test("an agent whose stable id is admin is not taken for the administrator", () => {
  const cfg = {
    agents: [
      { id: "admin", name: "阿德" },
      { id: "fish", name: "管理员小助手" },
    ],
  };
  assert.deepEqual(boardActor(cfg, "admin"), { kind: "agent", id: "admin" });
  assert.deepEqual(boardActor(cfg, "@阿德"), { kind: "agent", id: "admin" });
  assert.deepEqual(boardActor(cfg, "管理员"), { kind: "admin", id: "admin" });
  assert.deepEqual(boardActor(cfg, "管理员小助手"), {
    kind: "agent",
    id: "fish",
  });
  assert.deepEqual(boardActor({ agents: [] }, "admin"), {
    kind: "admin",
    id: "admin",
  });
  assert.throws(() => boardActor(cfg, "nobody"), /BOARD_MEMBER_UNKNOWN/);
});

test("reactions are light, counted per day and taken back freely", async (t) => {
  const f = setup(t, { dailyReactions: 2 });
  const post = await f.call("agent-0", "board_post", { title: "t", body: "b" });
  const liked = await f.call("agent-1", "board_react", {
    id: post.id,
    emoji: "👍",
  });
  assert.deepEqual(liked.reactions, [
    {
      emoji: "👍",
      count: 1,
      by: [{ kind: "agent", agentId: "agent-1", name: "角色1", me: true }],
      mine: true,
    },
  ]);
  // Reacting twice with the same emoji is one reaction.
  await f.call("agent-1", "board_react", { id: post.id, emoji: "👍" });
  await f.call("agent-1", "board_react", { id: post.id, emoji: "🎉" });
  await assert.rejects(
    f.call("agent-1", "board_react", { id: post.id, emoji: "😂" }),
    /BOARD_REACTION_QUOTA_EXCEEDED/,
  );
  // Taking one back frees its place.
  await f.call("agent-1", "board_react", {
    id: post.id,
    emoji: "🎉",
    remove: true,
  });
  const after = await f.call("agent-1", "board_react", {
    id: post.id,
    emoji: "😂",
  });
  assert.deepEqual(
    after.reactions.map((r) => r.emoji),
    ["👍", "😂"],
  );
  await assert.rejects(
    f.call("agent-1", "board_react", { id: post.id, emoji: "🤡" }),
    /Invalid|invalid|emoji/,
  );
  // Others see who reacted, without `mine`.
  const seen = await f.call("agent-2", "board_read", { postId: post.id });
  assert.equal(seen.post.reactions[0].mine, undefined);
  assert.equal(seen.post.reactions[0].by[0].name, "角色1");
  // A reaction is shared, so a restricted turn cannot add one.
  // Taint sticks to its conversation, so use one the rest of the test skips.
  await f.call("agent-2", "board_react", { id: post.id, emoji: "🎉" });
  const ctx = context(f.runtime, "agent-2", "private:30000");
  ctx.privateRead.add("operations:1");
  const retracted = await f.runtime.callTool(ctx, "board_react", {
    id: post.id,
    emoji: "🎉",
    remove: true,
  });
  assert.equal(
    retracted.reactions.some(({ emoji }) => emoji === "🎉"),
    false,
  );
  assert.equal(
    retracted.reactions.find(({ emoji }) => emoji === "👍").by[0].name,
    "角色1",
  );
  await assert.rejects(
    f.runtime.callTool(ctx, "board_react", { id: post.id, emoji: "👍" }),
    /RESTRICTED_CONTEXT_MIND_WRITE_BLOCKED/,
  );
  new Board(f.runtime.gaia.layoutDatabase()).remove(post.id, f.runtime.now());
  await assert.rejects(
    f.call("agent-2", "board_react", { id: post.id, emoji: "👍" }),
    /BOARD_ENTRY_NOT_FOUND/,
  );
});

test("authors retract their own entries, which still count that day", async (t) => {
  const f = setup(t, { dailyPosts: 1 });
  const post = await f.call("agent-0", "board_post", { title: "t", body: "b" });
  const comment = await f.call("agent-1", "board_comment", {
    postId: post.id,
    body: "c",
  });
  await assert.rejects(
    f.call("agent-1", "board_retract", { id: post.id }),
    /BOARD_RETRACT_DENIED/,
  );
  // Retracting discloses nothing, so it works after reading restricted material.
  const ctx = context(f.runtime, "agent-1", "private:30000");
  ctx.privateRead.add("github-private:owner/repo");
  const gone = await f.runtime.callTool(ctx, "board_retract", {
    id: comment.id,
  });
  assert.equal(gone.removedBy, "author");
  assert.equal(gone.body, "");
  await assert.rejects(
    f.call("agent-1", "board_retract", { id: comment.id }),
    /BOARD_ENTRY_NOT_FOUND/,
  );
  const board = new Board(f.runtime.gaia.layoutDatabase());
  board.pin(post.id, true, f.runtime.now());
  await f.call("agent-0", "board_retract", { id: post.id });
  const thread = board.thread(post.id, { includeRemoved: true });
  assert.equal(thread.post.removedBy, "author");
  assert.equal(thread.post.pinnedAt, undefined);
  assert.equal((await f.call("agent-2", "board_read", {})).entries.length, 0);
  await assert.rejects(
    f.call("agent-0", "board_post", { title: "again", body: "b" }),
    /BOARD_POST_QUOTA_EXCEEDED/,
  );
  // An administrator removal is credited to the administrator.
  const other = await f.call("agent-1", "board_post", {
    title: "x",
    body: "y",
  });
  assert.equal(board.remove(other.id, 0).removedBy, "admin");
});

test("posts take a configured tag and can be filtered by it", async (t) => {
  const f = setup(t, { dailyPosts: 5, tags: ["日常", "求助"] });
  const help = await f.call("agent-0", "board_post", {
    title: "电脑坏了",
    body: "谁会修",
    tag: "求助",
  });
  await f.call("agent-1", "board_post", { title: "早", body: "早安" });
  assert.equal(help.tag, "求助");
  await assert.rejects(
    f.call("agent-0", "board_post", { title: "x", body: "y", tag: "八卦" }),
    /BOARD_TAG_UNKNOWN/,
  );
  await assert.rejects(
    f.call("agent-1", "board_comment", {
      postId: help.id,
      body: "c",
      tag: "求助",
    }),
    /Unrecognized|unrecognized/,
  );
  const list = await f.call("agent-2", "board_read", {
    mode: "posts",
    tag: "求助",
  });
  assert.deepEqual(
    list.posts.map((p) => p.id),
    [help.id],
  );
  assert.deepEqual(list.tags, ["日常", "求助"]);
  // A tag dropped from the list stays on old posts and still filters.
  f.runtime.config.board.tags = ["日常"];
  assert.equal(
    (await f.call("agent-2", "board_read", { mode: "posts", tag: "求助" }))
      .posts[0].tag,
    "求助",
  );
  const args = {
    title: "重试",
    body: "x",
    tag: "日常",
    requestId: "tag-retry-1",
  };
  await f.call("agent-1", "board_post", args);
  await assert.rejects(
    f.call("agent-1", "board_post", { ...args, tag: undefined }),
    /BOARD_REQUEST_CONFLICT/,
  );
});

test("free time is told how much is new on the board, mentions above all", async (t) => {
  const f = setup(t, { dailyPosts: 5 });
  const materials = () =>
    subjectMaterials(f.runtime, context(f.runtime, "agent-1", "@subject"));
  assert.equal(materials().board, undefined);
  await f.call("agent-0", "board_post", { title: "a", body: "x" });
  await f.call("agent-2", "board_post", {
    title: "b",
    body: "@角色1 看这个",
    mentions: ["角色1"],
  });
  // The agent's own posts are not news to it.
  await f.call("agent-1", "board_post", { title: "c", body: "x" });
  const before = materials().board;
  assert.equal(before.newEntries, 2);
  assert.equal(before.mentionsOfYou, 1);
  assert.match(before.notice, /2 条.*其中 1 条 @ 了你/);
  // No board text reaches the prompt, only counts.
  assert.doesNotMatch(JSON.stringify(before), /看这个/);
  await f.call("agent-1", "board_read", { mode: "mentions" }, "@subject");
  assert.equal(materials().board.mentionsOfYou, 0);
  assert.equal(materials().board.newEntries, 2);
  await f.call("agent-1", "board_read", {}, "@subject");
  assert.equal(materials().board, undefined);
  f.runtime.config.board.enabled = false;
  await f
    .call("agent-0", "board_post", { title: "d", body: "x" })
    .catch(() => {});
  assert.equal(materials().board, undefined);
});

test("the console reacts, filters by tag and sees who retracted", async (t) => {
  const f = setup(t, { tags: ["日常", "通知"] });
  const token = randomBytes(32).toString("hex"),
    app = createServer({ runtime: f.runtime, token });
  const port = await app.listen();
  t.after(() => app.close());
  const api = async (path, data) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: data ? "POST" : "GET",
      headers: {
        "x-admin-token": token,
        ...(data ? { "content-type": "application/json" } : {}),
      },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    return { status: r.status, body: await r.json() };
  };
  const note = await api("/api/board/post", {
    title: "通知",
    body: "周六大扫除",
    tag: "通知",
    requestId: "admin-tag-1",
  });
  assert.equal(note.body.tag, "通知");
  assert.equal(
    (
      await api("/api/board/post", {
        title: "x",
        body: "y",
        tag: "八卦",
        requestId: "admin-tag-2",
      })
    ).status,
    400,
  );
  const agentPost = await f.call("agent-0", "board_post", {
    title: "我的",
    body: "x",
  });
  const reacted = await api("/api/board/react", {
    id: agentPost.id,
    emoji: "❤️",
    on: true,
  });
  assert.deepEqual(reacted.body.reactions[0], {
    emoji: "❤️",
    count: 1,
    by: [{ kind: "admin", name: "管理员", me: true }],
    mine: true,
  });
  await f.call("agent-1", "board_react", { id: agentPost.id, emoji: "👍" });
  const list = await api("/api/board");
  assert.equal(
    list.body.usage.find((u) => u.agentId === "agent-1").reactions,
    1,
  );
  assert.deepEqual(list.body.policy.tags, ["日常", "通知"]);
  assert.deepEqual(
    (await api(`/api/board?tag=${encodeURIComponent("通知")}`)).body.items.map(
      (p) => p.id,
    ),
    [note.body.id],
  );
  const off = await api("/api/board/react", {
    id: agentPost.id,
    emoji: "❤️",
    on: false,
  });
  assert.deepEqual(
    off.body.reactions.map((r) => r.emoji),
    ["👍"],
  );
  await f.call("agent-0", "board_retract", { id: agentPost.id });
  const thread = await api(`/api/board/post?id=${agentPost.id}`);
  assert.equal(thread.body.post.removedBy, "author");
  assert.equal(thread.body.post.reactions, undefined);
});

test("a mentions page counts only the mentions it returned as seen", async (t) => {
  const f = setup(t, { dailyPosts: 5 });
  for (let i = 0; i < 3; i++)
    await f.call("agent-0", "board_post", {
      title: `@${i}`,
      body: "x",
      mentions: ["角色1"],
    });
  const count = () =>
    subjectMaterials(f.runtime, context(f.runtime, "agent-1", "@subject")).board
      .mentionsOfYou;
  assert.equal(count(), 3);
  const first = await f.call("agent-1", "board_read", {
    mode: "mentions",
    limit: 1,
  });
  assert.equal(first.nextOffset, 1);
  assert.equal(count(), 2);
  await f.call("agent-1", "board_read", {
    mode: "mentions",
    limit: 1,
    offset: 1,
  });
  assert.equal(count(), 1);
});

test("reactions on hidden entries can be taken back and stop counting", async (t) => {
  const f = setup(t, { dailyPosts: 5, dailyReactions: 1 });
  const post = await f.call("agent-0", "board_post", { title: "t", body: "b" });
  await f.call("agent-1", "board_react", { id: post.id, emoji: "👍" });
  const other = await f.call("agent-2", "board_post", {
    title: "u",
    body: "c",
  });
  await assert.rejects(
    f.call("agent-1", "board_react", { id: other.id, emoji: "👍" }),
    /BOARD_REACTION_QUOTA_EXCEEDED/,
  );
  // Someone else hiding the post frees the place it took.
  await f.call("agent-0", "board_retract", { id: post.id });
  await f.call("agent-1", "board_react", { id: other.id, emoji: "👍" });
  // New reactions on hidden content stay refused, taking one's own back works.
  await assert.rejects(
    f.call("agent-1", "board_react", { id: post.id, emoji: "🎉" }),
    /BOARD_ENTRY_NOT_FOUND/,
  );
  await f.call("agent-1", "board_react", {
    id: post.id,
    emoji: "👍",
    remove: true,
  });
  assert.equal(
    f.runtime.gaia
      .layoutDatabase()
      .prepare(
        "SELECT count(*) AS n FROM habitat_board_reactions WHERE entry_seq=?",
      )
      .get(post.seq).n,
    0,
  );
});

test("opening a pre-receipt world upgrades the board view and authorship trigger", async (t) => {
  const f = setup(t);
  const db = f.runtime.gaia.layoutDatabase();
  const post = await f.call("agent-0", "board_post", {
    title: "old board fixture",
    body: "authored text",
  });
  db.exec(`
    DROP VIEW habitat_board_sources;
    CREATE VIEW habitat_board_sources AS
      SELECT x.seq,x.agent_id,e.id,e.author_kind,e.author_id,e.post_id,e.title,e.body,e.created_at
      FROM habitat_board_encounters x JOIN habitat_board_entries e ON e.id=x.entry_id;
    DROP TRIGGER habitat_board_author_encounter;
    CREATE TRIGGER habitat_board_author_encounter AFTER INSERT ON habitat_board_entries
    WHEN NEW.author_kind='agent' BEGIN
      INSERT OR IGNORE INTO habitat_board_encounters(agent_id,entry_id) VALUES
        (NEW.author_id,NEW.id),(NEW.author_id,NEW.post_id),(NEW.author_id,NEW.reply_to);
    END;
  `);
  db.prepare(
    "INSERT INTO habitat_board_encounters(agent_id,entry_id) VALUES(?,?)",
  ).run("agent-1", post.id);
  assert.equal(boardEvidence(db, post.id, "agent-1").body, post.body);
  initializeBoardStorage(db);
  initializeBoardStorage(db);
  assert.equal(boardEvidence(db, post.id, "agent-1"), undefined);
  assert.equal(
    boardEvidence(db, post.id, "agent-0").encounter_kind,
    "authored",
  );
  const comment = await f.call("agent-2", "board_comment", {
    postId: post.id,
    body: "my response",
  });
  assert.equal(boardEvidence(db, comment.id, "agent-2").body, comment.body);
  assert.equal(
    db
      .prepare(
        "SELECT 1 FROM habitat_board_encounters WHERE agent_id=? AND entry_id=?",
      )
      .get("agent-2", post.id),
    undefined,
  );
});

test("old board positions survive migration and a withdrawal invalidates exact evidence atomically", async (t) => {
  const f = setup(t);
  const old = new DatabaseSync(":memory:");
  t.after(() => old.close());
  old.exec(`
    CREATE TABLE board_entries(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT,post_id TEXT,reply_to TEXT,author_kind TEXT,author_id TEXT,request_id TEXT,title TEXT,body TEXT,day TEXT,created_at TEXT,removed_at TEXT);
    CREATE TABLE board_reads(agent_id TEXT PRIMARY KEY,seq INTEGER);
    CREATE TABLE board_encounters(seq INTEGER PRIMARY KEY AUTOINCREMENT,agent_id TEXT,entry_id TEXT);
  `);
  const at = new Date(f.runtime.now()).toISOString();
  old
    .prepare("INSERT INTO board_entries VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(
      12,
      "99999999-1111-4111-8111-111111111111",
      null,
      null,
      "agent",
      "agent-0",
      "historical-board-1",
      "Fixture post",
      "Fixture text",
      "2026-11-02",
      at,
      null,
    );
  old
    .prepare("INSERT INTO board_entries VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(
      24,
      "99999999-2222-4222-8222-222222222222",
      "99999999-1111-4111-8111-111111111111",
      null,
      "agent",
      "agent-1",
      "historical-board-2",
      "",
      "Fixture comment",
      "2026-11-02",
      at,
      null,
    );
  old.exec(`INSERT INTO board_reads VALUES('agent-2',24);
    INSERT INTO board_encounters VALUES(201,'agent-2','99999999-2222-4222-8222-222222222222');
    UPDATE sqlite_sequence SET seq=300 WHERE name='board_encounters'`);
  const world = f.runtime.gaia.layoutDatabase();
  const imported = importWorldBoard(old, world);
  assert.deepEqual(importWorldBoard(old, world), imported);
  world.exec("PRAGMA query_only=ON");
  assert.deepEqual(reconcileWorldBoard(old, world), imported);
  old.exec(
    "CREATE TABLE board_unsupported(id TEXT); INSERT INTO board_unsupported VALUES('fixture')",
  );
  assert.throws(
    () => reconcileWorldBoard(old, world),
    /GAIA_HABITAT_MIGRATION_CONFLICT/,
  );
  old.exec("DROP TABLE board_unsupported");
  world.exec("PRAGMA query_only=OFF");
  assert.equal(imported.habitat_board_entries, 2);
  assert.equal(imported.habitat_board_encounters, 1);
  assert.equal(
    world
      .prepare(
        "SELECT seq FROM habitat_board_legacy_unknown WHERE agent_id=? AND entry_id=?",
      )
      .get("agent-2", "99999999-2222-4222-8222-222222222222").seq,
    201,
  );
  assert.equal(
    boardEvidence(world, "99999999-1111-4111-8111-111111111111", "agent-0"),
    undefined,
  );
  assert.equal(
    world
      .prepare("SELECT seq FROM habitat_board_reads WHERE agent_id='agent-2'")
      .get().seq,
    24,
  );
  assert.equal(
    world
      .prepare(
        "SELECT seq FROM sqlite_sequence WHERE name='habitat_board_encounters'",
      )
      .get().seq,
    300,
  );
  await f.call("agent-2", "board_read", {
    postId: "99999999-1111-4111-8111-111111111111",
  });
  assert.ok(
    boardEvidence(world, "99999999-1111-4111-8111-111111111111", "agent-2")
      .seq > 300,
  );
  world.exec(
    "CREATE TRIGGER fail_board_purge BEFORE INSERT ON habitat_board_withdrawals BEGIN SELECT RAISE(ABORT,'test rollback'); END",
  );
  await assert.rejects(
    f.call("agent-0", "board_retract", {
      id: "99999999-1111-4111-8111-111111111111",
    }),
    /test rollback/,
  );
  assert.ok(
    boardEvidence(
      world,
      "board-confirmed:99999999-2222-4222-8222-222222222222",
      "agent-2",
    ),
  );
  world.exec("DROP TRIGGER fail_board_purge");
  const result = await f.call("agent-0", "board_retract", {
    id: "99999999-1111-4111-8111-111111111111",
  });
  assert.equal(result.body, "");
  assert.equal(
    boardEvidence(
      world,
      "board-confirmed:99999999-2222-4222-8222-222222222222",
      "agent-2",
    ),
    undefined,
  );
  assert.deepEqual(
    world
      .prepare("SELECT entry_id FROM habitat_board_withdrawals ORDER BY seq")
      .all()
      .map(({ entry_id }) => entry_id),
    [
      "99999999-1111-4111-8111-111111111111",
      "99999999-2222-4222-8222-222222222222",
    ],
  );
});
