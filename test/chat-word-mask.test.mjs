import test from "node:test";
import assert from "node:assert/strict";
import { config, fixture, raw } from "./helpers.mjs";

test("saved words mask existing QQ input, history tools and console reads without editing the source", async (t) => {
  const cfg = config(1);
  cfg.agents[0].wake.participation = 0;
  const chat = "group:20000";
  const original = "prefix Example.Marker suffix";
  const masked = "prefix **** suffix";
  const f = fixture(t, {
    cfg,
    run: async ({ prompt, callTool }) => {
      assert.ok(prompt.includes(masked));
      assert.ok(!prompt.includes(original));
      const page = await callTool("conversation_read", {});
      assert.ok(page.items.some((item) => item.body === masked));
      const record = await callTool("memory_read", { id: page.items[0].id });
      assert.ok(!record.chunk.includes(original));
      assert.ok(record.chunk.includes(masked));
    },
  });
  const mem = f.store.bind("agent-0");
  await f.runtime.ingest(
    "qq-0",
    raw(1, { message: original, raw_message: original }),
  );
  const row = mem.db
    .prepare(
      "SELECT id,body FROM events WHERE agent_id=? AND kind='message.received'",
    )
    .get("agent-0");
  await f.runtime.changeConfig(
    { ...f.runtime.config, chatBlockedWords: ["example.marker"] },
    f.configStore.revision,
  );
  assert.equal(mem.view({ id: row.id }).body, masked);
  assert.ok(!JSON.stringify(mem.readRecord({ id: row.id })).includes(original));
  assert.equal(mem.conversation({ conversation: chat }).items[0].body, masked);
  assert.equal(
    (await f.runtime.wake("agent-0", chat)).status,
    "completed-no-send",
  );
  assert.equal(
    mem.db.prepare("SELECT body FROM events WHERE id=?").get(row.id).body,
    original,
  );
});

test("word list edits apply at read time and keep other connections and source metadata intact", async (t) => {
  const f = fixture(t, { cfg: config(2) });
  const chat = "group:20000",
    mem = f.store.bind("agent-0");
  const transport = f.runtime.transports.get("qq-1");
  const row = mem.append({
    kind: "message.received",
    conversation: chat,
    dedupe: "older",
    messageId: "10001",
    body: "a".repeat(510) + "TeSt.X long",
    payload: {
      raw: {
        message: "TeSt.X long",
        raw_message: "test.x",
        gateway_caption: "Test.X",
        sender: { nickname: "TEST.X" },
        message_id: "10001",
      },
      segments: [{ type: "text", data: { text: "test.x" } }],
    },
  });
  await f.runtime.changeConfig(
    {
      ...f.runtime.config,
      chatBlockedWords: ["test.x", "test.x long", "[sample]"],
    },
    f.configStore.revision,
  );
  const item = mem.readRecord({ id: row.id });
  assert.equal(item.body, "a".repeat(510) + "****");
  assert.equal(item.payload.raw.message, "****");
  assert.equal(item.payload.raw.gateway_caption, "****");
  assert.equal(item.payload.raw.message_id, "10001");
  assert.equal(item.payload.raw.sender.nickname, "****");
  const page = mem.view({ id: row.id, maxChars: 512 });
  assert.equal(
    page.body + mem.view({ id: row.id, offset: page.nextOffset }).body,
    item.body,
  );
  assert.equal(
    mem.conversation({ aroundId: row.id }).items[0].senderName,
    "****",
  );
  assert.equal(f.runtime.transports.get("qq-1"), transport);
  const fresh = mem.append({
    kind: "message.received",
    conversation: chat,
    dedupe: "newer",
    body: "[sample] testZx test.x",
  });
  assert.equal(mem.view({ id: fresh.id }).body, "**** testZx ****");
  await f.runtime.changeConfig(
    { ...f.runtime.config, chatBlockedWords: [] },
    f.configStore.revision,
  );
  assert.equal(mem.view({ id: row.id }).body, "a".repeat(510) + "TeSt.X long");
});
