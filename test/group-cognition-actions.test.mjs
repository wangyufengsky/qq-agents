import assert from "node:assert/strict";
import test from "node:test";
import { config, fixture, raw } from "./helpers.mjs";
import {
  cognitionContext,
  commitCognitionContext,
} from "../src/dream/context-builder.mjs";
import { subjectDreamOpening } from "../src/dream/consumption.mjs";
import { scopedCatalog } from "../src/tools/catalog.mjs";

async function prepare(t, { privateSource = false, globalScope = false } = {}) {
  const cfg = config(1);
  const role = cfg.agents[0];
  role.dream.enabled = true;
  role.ownerIds = ["30000"];
  role.wake.participation = 0;
  role.behavior.actions.profile = true;
  role.behavior.actions.qzone = true;
  role.tools.push("qq_profile_update", "qzone_post", "web_fetch");
  let source;
  const { runtime, store } = fixture(t, {
    cfg,
    run: async (p) => {
      if (!p.tools.some((tool) => tool.name === "dream_cognition_submit"))
        return;
      await p.callTool("memory_read", { id: source });
      return p.callTool("dream_cognition_submit", {
        schemaVersion: 1,
        awakeningSummary: "",
        noChangesReason: null,
        operations: [
          {
            op: "ADD",
            scopeId: globalScope
              ? "global"
              : privateSource
                ? "private:30000"
                : "group:20000",
            category: "reflection",
            subjectKey: "fixture:watercolor",
            content: "朋友周六画水彩。",
            epistemicStatus: "reported",
            evidenceIds: [source],
            importance: 0.5,
            confidence: 0.6,
            reason: "朋友自己说的。",
          },
        ],
      });
    },
  });
  await runtime.ingest(
    "qq-0",
    raw(1, {
      ...(privateSource && { message_type: "private", group_id: undefined }),
      message: [{ type: "text", data: { text: "我周六画水彩。" } }],
    }),
  );
  source = store.db
    .prepare("SELECT id FROM events WHERE agent_id=? AND message_id=?")
    .get(role.id, "1").id;
  const run = await runtime.dreams.run(role.id);
  assert.equal(run.status, "COMMITTED", JSON.stringify(run));
  const row = store.db
    .prepare("SELECT id,version FROM cognitions WHERE agent_id=?")
    .get(role.id);
  const ref = `cognition:${row.id}:${row.version}`;
  const transport = runtime.transports.get(role.connectionId);
  transport.updateProfile = transport.qzonePost = async () => ({
    confirmed: true,
  });
  const context = () => runtime.makeContext(role.id, "private:30000");
  const signature = (ctx, requestId) =>
    runtime.callTool(ctx, "qq_profile_update", {
      requestId,
      signature: "春天到了",
    });
  const post = (ctx, requestId) =>
    runtime.callTool(ctx, "qzone_post", { requestId, content: "春天到了" });
  return { runtime, store, role, ref, source, context, signature, post };
}

test("a group cognition keeps an authorized signature and post available in this and the next turn", async (t) => {
  const f = await prepare(t);
  const before = f.context();
  assert.equal((await f.signature(before, "before-signature")).status, "sent");
  assert.equal((await f.post(before, "before-post")).status, "sent");
  const result = await f.runtime.callTool(before, "dream_search", {
    query: "水彩",
  });
  assert.equal(result.items[0].id, f.ref);
  const read = await f.runtime.callTool(before, "dream_read", { id: f.ref });
  assert.equal(read.fromPrivate, false);
  assert.deepEqual(read.evidenceIds, [f.source]);
  assert.ok(before.privateRead.has(f.source));
  const tools = scopedCatalog(f.runtime, before, {
    names: ["qq_profile_update", "qzone_post"],
  }).tools;
  assert.equal(tools.length, 2);
  for (const tool of tools)
    assert.match(tool.description, /普通聊天、个人日记或好友 QQ 空间归档/);
  assert.equal((await f.signature(before, "after-signature")).status, "sent");
  const later = f.context();
  assert.equal((await f.post(later, "after-post")).status, "sent");
  await assert.rejects(f.post(later, "over-budget"), /QZONE_RATE_LIMITED/);
  assert.equal(
    (
      await f.runtime.callTool(later, "qq_profile_update", {
        requestId: "other-field",
        nickname: "春天",
      })
    ).status,
    "sent",
  );
  later.privateRead.add("operations:fixture");
  await assert.rejects(
    f.runtime.callTool(later, "qq_profile_update", {
      requestId: "ops-blocked",
      nickname: "受限",
    }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
});

test("a public weather read works before and after a group cognition, including raw reads when autonomous network is enabled", async (t) => {
  const f = await prepare(t);
  f.runtime.agent(f.role.id).network.autonomous = true;
  const ctx = f.context();
  const urls = [];
  f.runtime.fetchPublicPage = async (url) => {
    urls.push(url);
    return { body: "晴" };
  };
  const fetch = (turn) =>
    f.runtime.callTool(turn, "web_fetch", {
      url: "https://example.org/weather",
    });
  await fetch(ctx);
  await f.runtime.callTool(ctx, "dream_read", { id: f.ref });
  await fetch(ctx);
  await fetch(f.context());
  assert.equal(urls.length, 3);
  const tool = scopedCatalog(f.runtime, ctx, { names: ["web_fetch"] }).tools[0];
  assert.match(tool.description, /普通聊天、个人日记或好友 QQ 空间归档/);
  await f.runtime.callTool(ctx, "memory_read", { id: f.source });
  await fetch(f.context());
  assert.equal(urls.length, 4);
  const restricted = f.context();
  restricted.privateRead.add("operations:fixture");
  await assert.rejects(
    fetch(restricted),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(urls.length, 4);
});

test("opening the raw group event before or after seeing its cognition keeps ordinary actions available while protected sources still block", async (t) => {
  for (const rawFirst of [true, false]) {
    const f = await prepare(t);
    const ctx = f.context();
    if (rawFirst)
      await f.runtime.callTool(ctx, "memory_read", { id: f.source });
    await f.runtime.callTool(ctx, "dream_read", { id: f.ref });
    if (!rawFirst)
      await f.runtime.callTool(ctx, "memory_read", { id: f.source });
    const later = f.context();
    assert.equal((await f.signature(later, "direct-read")).status, "sent");
    assert.equal((await f.post(later, "direct-read-post")).status, "sent");
    later.privateRead.add("operations:fixture");
    await assert.rejects(
      f.signature(later, "direct-read-ops"),
      /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
    );
    assert.equal(
      (await f.post(later, "direct-read-ops-post")).status,
      "awaiting_approval",
    );
  }
});

test("private cognitions, withdrawn group sources and older unclassified read receipts keep ordinary profile/qzone actions available", async (t) => {
  for (const scenario of ["private", "withdrawn", "old"]) {
    const f = await prepare(t, { privateSource: scenario === "private" });
    const ctx = f.context();
    const read = await f.runtime.callTool(ctx, "dream_read", { id: f.ref });
    assert.equal(read.fromPrivate, scenario === "private");
    if (scenario === "withdrawn") {
      f.store.db
        .prepare("DELETE FROM events WHERE agent_id=? AND id=?")
        .run(f.role.id, f.source);
    }
    if (scenario === "old") {
      const mem = f.store.bind(f.role.id);
      const state = mem.state(ctx.conversation);
      delete state.cognitionCitations;
      mem.setState(ctx.conversation, state);
    }
    const later = f.context();
    await assert.rejects(
      f.runtime.callTool(later, "web_fetch", {
        url: "https://example.org/weather",
      }),
      /AUTONOMOUS_NETWORK_REQUIRED/,
    );
    assert.equal(
      (await f.signature(later, "allowed-signature")).status,
      "sent",
    );
    assert.equal((await f.post(later, "allowed-post")).status, "sent");
  }
});

test("a concurrent raw read preserves provenance without blocking ordinary profile/qzone actions", async (t) => {
  const f = await prepare(t);
  const earlier = f.context();
  await f.runtime.callTool(earlier, "dream_read", { id: f.ref });
  const newer = f.context();
  await f.runtime.callTool(newer, "memory_read", { id: f.source });
  assert.equal((await f.signature(earlier, "concurrent-read")).status, "sent");
  assert.equal((await f.post(f.context(), "concurrent-post")).status, "sent");
});

test("chat openings and the subject's waking summary preserve the same group cognition provenance", async (t) => {
  const f = await prepare(t, { globalScope: true });
  const mem = f.store.bind(f.role.id);
  for (const kind of ["chat", "subject"]) {
    const ctx =
      kind === "chat"
        ? f.context()
        : f.runtime.makeContext(f.role.id, "@subject");
    ctx.turnId = "group-opening-" + kind;
    mem.setState(ctx.conversation, {
      ...mem.state(ctx.conversation),
      lastTurnId: ctx.turnId,
    });
    const prepared =
      kind === "chat"
        ? cognitionContext(f.runtime, ctx, { fresh: true })
        : subjectDreamOpening(f.runtime, ctx);
    const opening = prepared.refresh();
    assert.deepEqual(opening.cognitionRefs, [f.ref]);
    assert.ok(opening.evidenceIds.includes(f.source));
    commitCognitionContext(mem, ctx, opening);
    assert.ok(ctx.privateRead.has(f.source));
    f.runtime.assertDisclosure(ctx, { external: true });
    ctx.privateRead.add("operations:fixture");
    assert.throws(
      () => f.runtime.assertDisclosure(ctx, { external: true }),
      /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
    );
  }
});
