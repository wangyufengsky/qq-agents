import assert from "node:assert/strict";
import test from "node:test";
import { scopedCatalog } from "../src/tools/catalog.mjs";
import { config, fixture, raw } from "./helpers.mjs";

test("chat dream reads show a common root and keep the exact diary citations", async (t) => {
  const cfg = config(2);
  const role = cfg.agents[0];
  role.dream.enabled = true;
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

  for (const [agentId, conversation] of [
    [role.id, "group:20001"],
    ["agent-1", "group:20000"],
  ])
    await assert.rejects(
      runtime.callTool(
        runtime.makeContext(agentId, conversation),
        "dream_read",
        { id },
      ),
      /RECALL_SOURCE_NOT_ALLOWED/,
    );

  await runtime.ingest(
    "qq-0",
    raw(1, { post_type: "notice", notice_type: "group_recall" }),
  );
  await assert.rejects(
    runtime.callTool(ctx, "dream_read", { id }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
});
