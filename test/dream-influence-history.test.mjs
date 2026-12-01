import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { dreamAdmin } from "../src/dream/admin.mjs";
import { recordCognitionContext } from "../src/dream/influence.mjs";
import { config, fixture, raw, sendReviewed } from "./helpers.mjs";

test("admin follows visible context, diary citations and explicit replies beyond the preview", async (t) => {
  const cfg = config(1),
    role = cfg.agents[0];
  role.dream.enabled = true;
  role.wake.participation = 0;
  let source;
  const { runtime, store } = fixture(t, {
    cfg,
    run: (p) =>
      p.callTool("dream_cognition_submit", {
        schemaVersion: 1,
        awakeningSummary: "",
        noChangesReason: null,
        operations: [
          {
            op: "ADD",
            scopeId: "group:20000",
            category: "reflection",
            subjectKey: "fixture:archive",
            content: "周六画水彩。",
            epistemicStatus: "reported",
            evidenceIds: [source],
            importance: 0.5,
            confidence: 0.6,
            reason: "同伴的见闻。",
          },
        ],
      }),
  });
  await runtime.ingest(
    "qq-0",
    raw(1, { message: [{ type: "text", data: { text: "我周六画画。" } }] }),
  );
  const mem = store.bind(role.id),
    db = store.db;
  source = db
    .prepare("SELECT id FROM events WHERE agent_id=? AND message_id='1'")
    .get(role.id).id;
  assert.equal((await runtime.dreams.run(role.id)).status, "COMMITTED");
  const cog = db
    .prepare("SELECT id,version FROM cognitions WHERE agent_id=?")
    .get(role.id);
  const ref = "cognition:" + cog.id + ":" + cog.version;
  const ctx = runtime.makeContext(role.id, "group:20000");
  await runtime.callTool(ctx, "dream_read", { id: ref });
  const sent = await sendReviewed(
    (args) => runtime.callTool(ctx, "qq_send", args),
    { text: "周六见。", requestId: "archive-context" },
    (args) => runtime.callTool(ctx, "qq_draft", args),
  );
  assert.equal(sent.status, "sent");
  for (let i = 0; i < 12; i++)
    await runtime.ingest(
      "qq-0",
      raw(100 + i, {
        message: [
          { type: "reply", data: { id: sent.messageId } },
          { type: "text", data: { text: "回头见。" } },
        ],
      }),
    );
  const diary = mem.diaryWrite({ title: "整理", body: "周末行程。" });
  recordCognitionContext(mem, [ref], "diary", diary.id, 1);
  const citations = Array.from(
    { length: 12 },
    () =>
      mem.diaryWrite({
        title: "补充",
        body: "带上画纸。",
        evidence: [diary.id],
      }).id,
  );
  const hidden = Array.from({ length: 72 }, () => {
    const d = mem.diaryWrite(
      { title: "隐藏夹具", body: "内部", evidence: [] },
      "ai-diary",
      null,
      true,
    );
    recordCognitionContext(mem, [ref], "diary", d.id, 1);
    return d.id;
  });
  // Equal newer timestamps exercise the tie-breaker and place every hidden row before the diary.
  const setTime = db.prepare(
    "UPDATE diary_revisions SET written_at=? WHERE id=?",
  );
  for (const id of hidden) setTime.run("2099-01-01T00:00:00.000Z", id);
  const request = (cursor, limit = 3) =>
    dreamAdmin(
      runtime,
      "GET",
      new URL(
        "http://localhost/api/dreams/cognitions/" +
          cog.id +
          "/influences?" +
          new URLSearchParams({
            agentId: role.id,
            version: "1",
            limit: String(limit),
            ...(cursor && { cursor }),
          }),
      ),
      async () => ({}),
    );
  const page = async (cursor, limit) => {
    let res = await request(cursor, limit);
    for (let i = 0; res.status === 202 && i < 1000; i++) {
      assert.deepEqual(Object.keys(res.result), ["pending"]);
      await yieldTurn();
      res = await request(res.result.pending, limit);
    }
    assert.equal(res.status, 200);
    return res.result;
  };
  const first = await page();
  assert(first.nextCursor);
  assert.equal((await request(first.nextCursor, 4)).status, 400);
  const all = [...first.items];
  let cursor = first.nextCursor;
  for (let i = 0; cursor && i < 40; i++) {
    const result = await page(cursor);
    assert(result.items.length <= 3);
    all.push(...result.items);
    cursor = result.nextCursor;
  }
  assert.equal(cursor, null);
  assert.equal(new Set(all.map((x) => JSON.stringify(x))).size, all.length);
  assert(all.some((x) => x.id === diary.id && x.relation === "context"));
  assert.deepEqual(
    new Set(all.filter((x) => x.via === diary.id).map((x) => x.id)),
    new Set(citations),
  );
  const replies = all.filter(
    (x) => x.via === sent.recordId && x.relation === "response",
  );
  assert.equal(replies.length, 12);
  assert(hidden.every((id) => !JSON.stringify(all).includes(id)));
  const one = await page(undefined, 1);
  assert(one.nextCursor);
  db.prepare("DELETE FROM events WHERE id=?").run(sent.recordId);
  let remaining = one.nextCursor;
  do {
    const result = await page(remaining, 1);
    assert(
      result.items.every(
        (x) => x.id !== sent.recordId && x.via !== sent.recordId,
      ),
    );
    remaining = result.nextCursor;
  } while (remaining);
  db.prepare("DELETE FROM cognition_influences WHERE record_id=?").run(
    diary.id,
  );
  db.prepare("DELETE FROM awakening_contexts WHERE agent_id=?").run(role.id);
  assert.deepEqual(await page(), { items: [], nextCursor: null });
});
