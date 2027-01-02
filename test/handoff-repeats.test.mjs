import test from "node:test";
import assert from "node:assert/strict";
import { fixture, config, context } from "./helpers.mjs";
import { groupRecallLine } from "../src/core/group-recall.mjs";
import { sourceHandoff } from "../src/core/context-handoff.mjs";
import { subjectHandoff } from "../src/core/chat-context.mjs";

const scope = "group:20000";
const event = (m, n, body) =>
  m.append({
    dedupe: "e" + n,
    conversation: scope,
    kind: "message.received",
    connectionId: "qq-0",
    payload: { trustedInput: true },
    body,
    senderId: "30000",
    occurredAt: `2026-10-${String(20 + n).padStart(2, "0")}T00:00:00Z`,
  });
const count = (text, part) => text.split(part).length - 1;

function chat(t) {
  const prompts = [];
  const f = fixture(t, {
    run: async (p) => {
      prompts.push(p.prompt);
      p.saveSession({ id: "s" + prompts.length, backend: "fixture" });
      if (prompts.length === 1)
        await p.callTool("qq_send", {
          requestId: "once",
          text: "只说一遍的回复",
        });
    },
  });
  return { ...f, prompts, m: f.store.bind("agent-0") };
}

test("a confirmed send reaches the model once and stays outside the incoming read progress", async (t) => {
  const f = chat(t);
  const inbound = event(f.m, 1, "来信一");
  await f.runtime.wake("agent-0", scope);
  const ctx = context(f.runtime);
  const page = await f.runtime.callTool(ctx, "conversation_read", {
    afterSeq: 0,
  });
  const [attempt, sent] = page.items.slice(-2);
  assert.equal(attempt.type, "message.send-attempt");
  assert.equal(attempt.body, undefined);
  assert.deepEqual(
    { id: attempt.outcome.id, type: attempt.outcome.type },
    { id: sent.id, type: "message.sent" },
  );
  assert.equal(sent.body, "只说一遍的回复");
  assert.equal(count(JSON.stringify(page), "只说一遍的回复"), 1);
  assert.equal(page.readThroughSeq, inbound.seq);
  await f.runtime.callTool(ctx, "qq_mark_read", { throughSeq: inbound.seq });
  // The console keeps reading the plain archive.
  const archive = f.m.conversation({ conversation: scope });
  assert.equal(count(JSON.stringify(archive), "只说一遍的回复"), 2);

  // A fresh session gets the reply once, as the outcome record.
  f.runtime.contexts.retire("agent-0", scope, "test");
  event(f.m, 2, "来信二");
  await f.runtime.wake("agent-0", scope);
  const prompt = f.prompts[1];
  assert.match(prompt, /程序交接状态/);
  assert.equal(count(prompt, "只说一遍的回复"), 1);
  const handoff = f.runtime.contexts.handoff("agent-0", scope);
  const ids = handoff.continuity.sources.map((s) => s.id);
  assert(ids.includes(sent.id));
  assert(!ids.includes(attempt.id));
});

test("handoff sources already in the new messages are not listed again", async (t) => {
  const f = chat(t);
  event(f.m, 1, "来信一");
  await f.runtime.wake("agent-0", scope);
  await f.runtime.callTool(context(f.runtime), "conversation_read", {
    afterSeq: 0,
  });
  // Nothing was marked read: the new session's messages repeat every source.
  f.runtime.contexts.retire("agent-0", scope, "test");
  event(f.m, 2, "来信二");
  await f.runtime.wake("agent-0", scope);
  const prompt = f.prompts[1];
  assert.equal(count(prompt, "只说一遍的回复"), 1);
  assert.equal(count(prompt, "来信一"), 1);
  const handoff = JSON.parse(
    prompt.split("程序交接状态：")[1].split("\n\n")[0],
  );
  assert.equal(handoff.continuity, undefined);
});

test("handoffs saved before this change map both halves of a send to its outcome", async (t) => {
  const f = chat(t);
  event(f.m, 1, "来信一");
  await f.runtime.wake("agent-0", scope);
  const rows = f.m.conversation({ conversation: scope }).items;
  const attempt = rows.find((r) => r.type === "message.send-attempt"),
    sent = rows.find((r) => r.type === "message.sent");
  f.m.setState(scope, {
    ...f.m.state(scope),
    continuity: { anchors: [], recent: [attempt.id, sent.id] },
  });
  const { sources } = sourceHandoff(f.m, scope);
  assert.deepEqual(
    sources.map((s) => s.id),
    [sent.id],
  );
  assert.equal(sources[0].excerpt, "只说一遍的回复");
});

test("free time lists an intent once, with its history, instead of again under shares", async (t) => {
  const prompts = [];
  const cfg = config(1);
  Object.assign(cfg.agents[0].subject, {
    enabled: true,
    groups: ["20000"],
    intervalMs: 60000,
  });
  const f = fixture(t, {
    cfg,
    run: async (p) => {
      prompts.push(p.prompt);
    },
  });
  const ctx = context(f.runtime);
  const intent = f.runtime.subject.create(ctx, {
    topic: "分享一篇独立游戏的文章",
    target: scope,
    reason: "上次聊到过",
    background: "",
    evidence: [],
    expiresAt: f.runtime.now() + 100000,
    expectsResponse: true,
  });
  await f.runtime.wake("agent-0", "@subject");
  const [prompt] = prompts;
  assert.equal(count(prompt, "分享一篇独立游戏的文章"), 1);
  const handoff = JSON.parse(
      prompt.split("程序交接状态：")[1].split("\n\n空闲时间素材：")[0],
    ),
    materials = JSON.parse(prompt.split("空闲时间素材：")[1]);
  const listed = handoff.intents.find((i) => i.id === intent.id);
  assert(Array.isArray(listed.history));
  assert.equal(handoff.deliveries, undefined);
  assert.equal(handoff.notes, undefined);
  assert.equal(handoff.subjectState?.policy, undefined);
  assert(!handoff.recentContacts?.some((i) => i.id === intent.id));
  assert(!materials.shares.some((i) => i.id === intent.id));
});

test("a restarted group prompt presents an explicitly quoted old message once", async (t) => {
  const cfg = config(1);
  cfg.agents[0].behavior.relationshipRecallGroups = ["20000"];
  cfg.agents[0].contextPolicy.capacityTokens = 1000000;
  const prompts = [];
  let source;
  const { runtime, store } = fixture(t, {
    cfg,
    run: async (p) => {
      prompts.push(p.prompt);
      p.saveSession({ id: "restart-fixture", backend: "fixture" });
      if (prompts.length === 1)
        await p.callTool("qq_mark_read", { throughSeq: source.seq });
    },
  });
  const memory = store.bind("agent-0");
  const append = (n, body, segments = []) =>
    memory.append({
      dedupe: "fixture-" + n,
      messageId: String(n),
      connectionId: "qq-0",
      conversation: scope,
      kind: "message.received",
      senderId: "30000",
      payload: { trustedInput: true, segments },
      body,
    });
  const original = "本次展板只做试装，不能提前固定，先等最终尺寸。".repeat(8);
  source = append(1, original);
  await runtime.wake("agent-0", scope);
  const note = memory.identity.saveNote(
    {
      body: "未完成：核对最终尺寸后再固定展板。",
      uncertainty: "尺寸尚待确认。",
      evidence: [source.id],
    },
    scope,
    runtime.now(),
  );
  memory.reserveDelivery("fixture-unresolved", scope, { text: "夹具" });
  memory.completeDelivery("fixture-unresolved", "unknown");
  runtime.contexts.retire("agent-0", scope, "test");
  const followUp = "照这个要求继续，先说我们还缺什么？";
  const latest = append(2, followUp, [
    { type: "at", data: { qq: "10000" } },
    { type: "reply", data: { id: "1" } },
  ]);
  await runtime.wake("agent-0", scope);
  const prompt = prompts[1];
  const replay = JSON.parse(
    prompt.split("最近对话（历史回放）：")[1].split("\n\n")[0],
  );
  assert.equal(replay.items.find(({ id }) => id === source.id)?.body, original);
  const relationship = JSON.parse(
    prompt.split("本轮相关相处与原话")[1].split("）：")[1].split("\n\n")[0],
  );
  const quoted = relationship.optional.find(({ id }) => id === source.id);
  assert.equal(quoted.quotedBy, latest.id);
  assert.equal(quoted.inReplay, true);
  assert.match(prompt, /未完成：核对最终尺寸后再固定展板/);
  assert.ok(prompt.includes(note.id));
  assert.ok(!prompt.includes("fixture-unresolved"));
  const ledger = await runtime.callTool(
    context(runtime),
    "qq_delivery_status",
    {},
  );
  assert.ok(
    ledger.items.some(({ requestId }) => requestId === "fixture-unresolved"),
  );
  assert.equal(count(prompt, followUp), 1);
  assert.ok(prompt.includes(latest.id));
  assert.equal(memory.state(scope).readThroughSeq, source.seq);
  assert.equal(
    count(prompt, original),
    1,
    `opening chars=${prompt.length}, quote chars=${original.length}`,
  );
});

test("a partial replay does not replace a relationship quote or its corrections", () => {
  const quote = {
    id: "old-fixture-message",
    quotedBy: "current-fixture-message",
    body: "展板仅试装，确认尺寸才能固定。",
    corrections: [{ sourceId: "fixture-correction", current: "先确认宽度。" }],
  };
  const material = { required: [], optional: [quote] };
  for (const fragment of [
    { id: quote.id, bodyOmitted: true },
    { id: quote.id, body: quote.body, bodyTruncated: true },
    { id: quote.id, body: "展板仅试装。" },
  ]) {
    const line = groupRecallLine(material, { quoted: [fragment] });
    const projection = JSON.parse(line.split("）：")[1]);
    assert.deepEqual(projection.optional, [quote]);
  }
});

test("subjectHandoff drops duplicates, keeps unknown future fields, slices code points, and marks omissions", () => {
  const emojiExcerpt = "a".repeat(199) + "😀" + "b".repeat(100);
  const recentContacts = Array.from({ length: 10 }, (_, idx) => ({
    id: `contact-${idx}`,
    history: [
      { status: "queued" },
      { status: "awaiting-response" },
      { status: "completed" },
    ],
  }));
  const projected = subjectHandoff({
    conversation: "@subject",
    processedThroughSeq: 10,
    seenThroughSeq: 12,
    notes: [{ id: "n1" }],
    notesOverflow: 1,
    notice: "note notice",
    deliveries: [{ request_id: "d1" }],
    subjectState: {
      activityCursor: 5,
      contactsLast24h: 2,
      lastContactAt: 1000,
      policy: { enabled: true },
    },
    continuity: {
      bounded: true,
      maxExcerptChars: 12000,
      notice: "原有说明。",
      sources: [
        {
          id: "src-1",
          kind: "message.received",
          excerpt: emojiExcerpt,
          continuation: { tool: "memory_read", id: "src-1", offset: 0 },
        },
      ],
      continuation: { tool: "conversation_read", afterSeq: 0 },
    },
    recentContacts,
    contactHistoryNotice: "最近联系结果最多 20 项。",
    futureField: 1,
  });
  assert.equal(projected.futureField, 1);
  assert.equal(projected.deliveries, undefined);
  assert.equal(projected.notes, undefined);
  assert.equal(projected.subjectState.policy, undefined);
  assert.equal(projected.subjectState.activityCursor, undefined);
  assert.equal(projected.subjectState.contactsLast24h, 2);
  assert.equal(projected.recentContacts.length, 8);
  assert.equal(projected.recentContactsOmitted, 2);
  for (const c of projected.recentContacts) assert.equal(c.history.length, 2);
  assert.match(projected.contactHistoryNotice, /intent_list/);
  const [src] = projected.continuity.sources;
  assert.equal(Array.from(src.excerpt).length, 200);
  assert.equal(Array.from(src.excerpt).at(-1), "😀");
  assert.equal(src.excerptTruncated, true);
  assert.equal(projected.continuity.maxExcerptChars, undefined);
  assert.equal(projected.continuity.bounded, true);
  assert.match(projected.continuity.notice, /原有说明。/);
  assert.match(projected.continuity.notice, /最多 200 字/);
});
