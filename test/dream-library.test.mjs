import assert from "node:assert/strict";
import test from "node:test";
import { dreamAdmin } from "../src/dream/admin.mjs";
import { scopedCatalog } from "../src/tools/catalog.mjs";
import {
  contextCognitions,
  cognitionInfluences,
} from "../src/dream/influence.mjs";
import {
  dreamSources,
  allDreamSources,
  visibleSource,
} from "../src/dream/source-filter.mjs";
import { restoreExport } from "../src/memory/migrate.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { config, fixture, raw, sendReviewed } from "./helpers.mjs";

test("chat dream reads show a common root and keep the exact diary citations", async (t) => {
  const cfg = config(2);
  cfg.desktopHome.enabled = true;
  const role = cfg.agents[0];
  role.dream.enabled = true;
  cfg.gaia.avatarRoles = cfg.agents.map((a) => a.id);
  role.subject.enabled = true;
  role.subject.offlineReview = true;
  role.wake.participation = 0;
  cfg.agents[1].dream.enabled = true;
  let diaryIds;
  const { runtime, store } = fixture(t, {
    cfg,
    run: (params) =>
      params.callTool("dream_cognition_submit", {
        schemaVersion: 1,
        awakeningSummary: "",
        noChangesReason: null,
        operations: [
          {
            op: "ADD",
            scopeId: "group:20000",
            category: "reflection",
            subjectKey: "fixture:board",
            content: "展板明天试装。",
            epistemicStatus: "reported",
            evidenceIds: diaryIds,
            importance: 0.5,
            confidence: 0.6,
            reason: "日记中记录了相关说法。",
          },
        ],
      }),
  });
  await runtime.ingest(
    "qq-0",
    raw(1, {
      message: [{ type: "text", data: { text: "展板明天试装。" } }],
    }),
  );
  const memory = store.bind(role.id);
  const original = store.db
    .prepare("SELECT id FROM events WHERE agent_id=? AND message_id=?")
    .get(role.id, "1");
  const diaries = Array.from({ length: 3 }, (_, i) =>
    memory.diaryWrite({
      title: "关于展板的记录 " + i,
      body: "原话提到明天试装。",
      evidence: [original.id],
    }),
  );
  const unknown = Array.from({ length: 6 }, (_, i) =>
    memory.diaryWrite({
      title: "旧日记 " + i,
      body: "旧记录未填写来源。",
    }),
  );
  diaryIds = [...diaries, ...unknown].map(({ id }) => id);
  assert.equal((await runtime.dreams.run(role.id)).status, "COMMITTED");
  memory.diaryRevise({
    id: diaries[0].id,
    expectedRevision: 1,
    title: "后来修订",
    body: "改写后另有说法。",
  });

  const ctx = runtime.makeContext(role.id, "group:20000");
  const [tool] = scopedCatalog(runtime, ctx, { names: ["dream_read"] }).tools;
  assert.match(tool.description, /evidenceLineage.*共同根/);
  assert.equal(tool.inputSchema.additionalProperties, false);
  const { items } = await runtime.callTool(ctx, "dream_search", {
    query: "展板",
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].evidenceLineage, undefined);
  const { id } = items[0];
  const detail = await runtime.callTool(ctx, "dream_read", { id });
  assert.deepEqual(new Set(detail.evidenceIds), new Set(diaryIds));
  assert.equal(detail.nextLineageOffset, 8);
  const rest = await runtime.callTool(ctx, "dream_read", {
    id,
    lineageOffset: detail.nextLineageOffset,
  });
  assert.equal(rest.nextLineageOffset, null);
  const pages = [detail.evidenceLineage, rest.evidenceLineage];
  const groups = pages.flatMap(({ groups }) => groups);
  for (const { root } of groups)
    assert.deepEqual(root, { id: original.id, type: "event" });
  assert.deepEqual(
    new Set(groups.flatMap(({ evidence }) => evidence)),
    new Set(diaries.map(({ id }) => ({ id, type: "diary", revision: 1 }))),
  );
  assert.deepEqual(
    new Set(pages.flatMap(({ unresolved }) => unresolved)),
    new Set(unknown.map(({ id }) => ({ id, type: "diary", revision: 1 }))),
  );
  assert.equal(ctx.privateRead.has(original.id), true);

  assert.deepEqual(contextCognitions(ctx), [id]);
  const contextual = await runtime.callTool(ctx, "diary_write", {
    title: "读后看法",
    body: "读后整理。",
  });
  const explicitlyCited = memory.diaryWrite({
    title: "引用日记",
    body: "引用了这次整理。",
    evidence: [contextual.id],
  });
  const [, key] = id.split(":");
  const row = store.db.prepare("SELECT * FROM cognitions WHERE id=?").get(key);
  const reader = dreamSources(runtime, ctx, allDreamSources);
  const influences = () => cognitionInfluences(memory, row, reader);
  assert.deepEqual(influences(), [
    { relation: "direct", type: "awakening", id: "group:20000" },
    { relation: "context", id: contextual.id, type: "diary", revision: 1 },
    {
      relation: "direct",
      via: contextual.id,
      id: explicitlyCited.id,
      type: "diary",
      revision: 1,
    },
  ]);
  await runtime.callTool(ctx, "memory_read", { id: original.id });
  const sent = await sendReviewed(
    (args) => runtime.callTool(ctx, "qq_send", args),
    { text: "我记得明天试装。", requestId: "fixture-influence" },
    (args) => runtime.callTool(ctx, "qq_draft", args),
  );
  assert.equal(sent.status, "sent");
  await runtime.ingest(
    "qq-0",
    raw(3, {
      message: [
        { type: "reply", data: { id: sent.messageId } },
        { type: "text", data: { text: "只是一种猜测。" } },
      ],
    }),
  );
  assert.ok(
    influences().some(
      (edge) => edge.relation === "response" && edge.via === sent.recordId,
    ),
  );
  const history = async () =>
    (
      await dreamAdmin(
        runtime,
        "GET",
        new URL(
          `http://localhost/api/dreams/cognitions/${key}/revisions?agentId=${role.id}`,
        ),
        async () => ({}),
      )
    ).result.items[0].influences;
  assert.deepEqual(await history(), influences());
  const restored = new MemoryStore(":memory:");
  try {
    restoreExport(restored.bind(role.id), memory.export());
    assert.deepEqual(
      cognitionInfluences(
        restored.bind(role.id),
        row,
        dreamSources(
          { ...runtime, memory: restored, agent: runtime.agent.bind(runtime) },
          ctx,
          allDreamSources,
        ),
      ),
      influences(),
    );
  } finally {
    restored.close();
  }
  const quoted = memory.diaryWrite({
    title: "抄录发言",
    body: "我重复了一次。",
    evidence: [sent.recordId],
  });
  assert.ok(
    reader
      .readLineage(quoted.id, 1)
      .roots.some((root) => root.id === sent.recordId),
  );
  assert.deepEqual(reader.readLineage(quoted.id, 1, true).roots, []);
  const remove = store.db.prepare(
    "DELETE FROM events WHERE agent_id=? AND id=?",
  );
  remove.run(role.id, sent.recordId);
  assert.ok(
    !influences().some(
      (edge) => edge.via === sent.recordId || edge.id === sent.recordId,
    ),
  );
  for (const conversation of [
    "group:20001",
    "private:30000",
    "@desktop",
    "@world",
    "@subject",
  ]) {
    const other = runtime.makeContext(
      role.id,
      conversation,
      conversation === "@desktop"
        ? { controller: new AbortController(), assertCurrent() {}, decide() {} }
        : undefined,
    );
    assert.deepEqual(
      scopedCatalog(runtime, other, {
        names: ["dream_search", "dream_read"],
      }).tools.map((t) => t.name),
      ["dream_search", "dream_read"],
    );
    const found = await runtime.callTool(other, "dream_search", {
      query: "展板",
    });
    assert.equal(found.items[0]?.id, id, conversation);
    assert.equal(
      (await runtime.callTool(other, "dream_read", { id })).scopeId,
      "group:20000",
    );
    assert.equal(other.replyBatchSends, 0);
  }
  const desktop = runtime.makeContext(role.id, "@desktop", {
    controller: new AbortController(),
    assertCurrent() {},
    decide() {},
    unified: true,
    kind: "chat",
  });
  assert.equal((await runtime.callTool(desktop, "dream_read", { id })).id, id);
  await assert.rejects(
    runtime.callTool(
      runtime.makeContext("agent-1", "group:20000"),
      "dream_read",
      { id },
    ),
    /DREAM_REFERENCE_UNAVAILABLE/,
  );

  const world = runtime.makeContext(role.id, "@world");
  await assert.rejects(
    runtime.callModelTool(
      runtime.makeContext("agent-1", "@world"),
      "dream_read",
      { id },
    ),
    /DREAM_REFERENCE_UNAVAILABLE/,
  );
  const pending = await runtime.callModelTool(
    world,
    "dream_read",
    { id },
    { deferInput: true },
  );
  await runtime.ingest(
    "qq-0",
    raw(1, { post_type: "notice", notice_type: "group_recall" }),
  );
  await assert.rejects(
    runtime.callTool(ctx, "dream_read", { id }),
    /DREAM_REFERENCE_UNAVAILABLE/,
  );
  await assert.rejects(
    runtime.finalizeToolOutput(world, pending, {
      encode(value) {
        const text = JSON.stringify(value);
        return { text, wire: text };
      },
    }),
    /DREAM_REFERENCE_UNAVAILABLE/,
  );
  assert.deepEqual(
    (await runtime.callModelTool(world, "dream_search", { query: "展板" }))
      .items,
    [],
  );
  await assert.rejects(
    runtime.callModelTool(world, "dream_read", { id }),
    /DREAM_REFERENCE_UNAVAILABLE/,
  );
  assert.deepEqual(await history(), []);
  remove.run(role.id, original.id);
  assert.equal(
    store.db
      .prepare(
        "SELECT count(*) AS n FROM cognition_influences WHERE agent_id=? AND cognition_id=? AND cognition_version=1",
      )
      .get(role.id, key).n,
    0,
  );
});

test("speaker identity is retained at intake, including after a single-role restore", async (t) => {
  const { runtime, store } = fixture(t, { cfg: config(2) });
  const role = runtime.agent("agent-0");
  for (const [id, speaker] of [
    [1, 10001],
    [2, 30000],
  ])
    await runtime.ingest(
      "qq-0",
      raw(id, { user_id: speaker, speakerAgentId: "untrusted-role" }),
    );
  const memory = store.bind(role.id);
  const find = (id) =>
    store.db
      .prepare("SELECT id FROM events WHERE agent_id=? AND message_id=?")
      .get(role.id, String(id)).id;
  const original = find(1),
    human = find(2);
  const restored = new MemoryStore(":memory:");
  try {
    restoreExport(restored.bind(role.id), memory.export());
    const reader = dreamSources(
      {
        ...runtime,
        memory: restored,
        config: { ...runtime.config, agents: [role] },
        agent: runtime.agent.bind(runtime),
      },
      { agentId: role.id, conversation: "group:20000" },
      allDreamSources,
    );
    assert.equal(
      visibleSource(reader.read(original)).speakerAgentId,
      "agent-1",
    );
    assert.equal(visibleSource(reader.read(human)).speakerAgentId, undefined);
    const desktop = restored.bind(role.id).append({
      dedupe: "desktop-speaker",
      kind: "message.received",
      conversation: "@desktop",
      connectionId: "@desktop",
      senderId: "desktop:agent:agent-1",
      body: "今天我也在这里。",
    });
    assert.equal(
      visibleSource(reader.read(desktop.id)).speakerAgentId,
      "agent-1",
    );
  } finally {
    restored.close();
  }
});
