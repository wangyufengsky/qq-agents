import test from "node:test";
import assert from "node:assert/strict";
import { compactOpeningRecords } from "../src/core/chat-context.mjs";
import { fixture, config, context } from "./helpers.mjs";

const scope = "group:20000";
const section = (prompt, label) =>
  JSON.parse(prompt.split(label)[1].split("\n\n")[0]);
function setup(t) {
  const prompts = [];
  const cfg = config(2);
  // Presentation assertions need a continuing session, independent of schema size.
  cfg.agents[0].contextPolicy.capacityTokens = 1000000;
  const f = fixture(t, {
    cfg,
    run: async (p) => {
      prompts.push(p.prompt);
      p.saveSession({ id: "chat-presentation", backend: "fixture" });
    },
  });
  return { ...f, prompts, m: f.store.bind("agent-0") };
}
function message(m, n, body = `来信 ${n}`) {
  return m.append({
    dedupe: `chat-${n}`,
    conversation: scope,
    connectionId: "qq-0",
    kind: "message.received",
    direction: "in",
    senderId: "30000",
    payload: { trustedInput: true },
    body,
    occurredAt: "2026-10-30T00:00:00Z",
  });
}
function delivery(m, id, status, conversation = scope) {
  m.reserveDelivery(id, conversation, { text: "fixture" });
  m.completeDelivery(id, status, status === "sent" ? "40000" : null);
}

test("chat starts with speech, keeps IDs and reading gaps, and leaves the durable handoff intact", async (t) => {
  const f = setup(t);
  for (let n = 0; n < 20; n++) delivery(f.m, `success-${n}`, "sent");
  const long = message(f.m, 1, "长句".repeat(10000));
  const before = f.m.state(scope).readThroughSeq || 0;
  await f.runtime.wake("agent-0", scope, { reasons: [{ reason: "private" }] });
  const prompt = f.prompts[0];
  assert(prompt.indexOf("新增消息：") < prompt.indexOf("处理水位："));
  assert(prompt.indexOf("新增消息：") < prompt.indexOf("程序交接状态："));
  assert(prompt.indexOf("新增消息：") < prompt.indexOf("当前时间："));
  assert(prompt.indexOf("新增消息：") < prompt.indexOf("唤醒背景"));
  assert(!prompt.includes("success-"));
  assert(!prompt.includes('"summaryOnly"'));
  const shown = section(prompt, "新增消息：").items[0];
  assert.equal(shown.id, long.id);
  assert.equal(shown.summaryOmitted, true);
  assert.deepEqual(shown.continuation, {
    tool: "memory_read",
    id: long.id,
    offset: 0,
  });
  assert.match(prompt, /未完整读取/);
  assert.equal(f.m.state(scope).readThroughSeq || 0, before);
  const full = f.runtime.contexts.handoff("agent-0", scope);
  assert.equal(full.deliveries.length, 20);
  assert.equal(section(prompt, "新增消息：").processingPending, undefined);
  assert.match(prompt, /旧输入有缺口|未完整读取/);
  message(f.m, 2, "接着说\n保留这行和句尾呀。");
  await f.runtime.wake("agent-0", scope);
  assert(!f.prompts[1].includes("程序交接状态："));
  assert.equal(
    section(f.prompts[1], "新增消息：").items.at(-1).body,
    "接着说\n保留这行和句尾呀。",
  );
});

test("opening shows only an unresolved-delivery count; details page via qq_delivery_status", async (t) => {
  const f = setup(t);
  for (let n = 0; n < 25; n++)
    delivery(f.m, `unknown-${String(n).padStart(2, "0")}`, "unknown");
  for (let n = 0; n < 30; n++) delivery(f.m, `success-${n}`, "sent");
  delivery(f.m, "other-chat", "unknown", "group:20001");
  delivery(f.store.bind("agent-1"), "other-agent", "unknown");
  const before = f.store.db
    .prepare("SELECT * FROM deliveries ORDER BY agent_id,request_id")
    .all();
  message(f.m, 1);
  await f.runtime.wake("agent-0", scope);
  assert.doesNotMatch(f.prompts[0], /待核对投递：|最近一次投递：|unknown-00/);
  assert.match(f.prompts[0], /25 条投递结果未确认/);
  message(f.m, 2, "继续聊天");
  await f.runtime.wake("agent-0", scope);
  assert.doesNotMatch(f.prompts[1], /投递结果未确认/);
  const ctx = context(f.runtime);
  const first = await f.runtime.callTool(ctx, "qq_delivery_status", {});
  assert.equal(first.total, 25);
  assert.equal(first.items.length, 20);
  assert(first.items.some((r) => r.requestId === "unknown-00"));
  assert.equal(first.nextOffset, 20);
  const { tool, ...args } = first.continuation;
  const second = await f.runtime.callTool(ctx, tool, args);
  assert.equal(second.items.length, 5);
  assert.equal(second.nextOffset, null);
  assert.equal(
    new Set([...first.items, ...second.items].map((r) => r.requestId)).size,
    25,
  );
  assert(!JSON.stringify([first, second]).includes("other-"));
  await assert.rejects(
    f.runtime.callTool(ctx, tool, { conversation: "group:20001" }),
  );
  assert.deepEqual(
    f.store.db
      .prepare("SELECT * FROM deliveries ORDER BY agent_id,request_id")
      .all(),
    before,
  );
  assert.equal(
    [...f.runtime.transports.values()].flatMap((x) => x.sent).length,
    0,
  );
});

test("scheduled instructions remain distinct from optional wake background", async (t) => {
  const f = setup(t);
  message(f.m, 1);
  await f.runtime.wake("agent-0", scope, {
    reasons: [
      {
        reason: "scheduled",
        taskRunId: "fixture-run",
        instruction: "整理本周读书进度",
      },
      { reason: "intent", topic: "可以聊聊读书" },
    ],
  });
  const prompt = f.prompts[0];
  assert.match(prompt, /本轮定时任务.*整理本周读书进度/);
  assert.match(prompt, /唤醒背景.*不是待发送台词.*可以聊聊读书/);
  assert(prompt.indexOf("本轮定时任务") > prompt.indexOf("新增消息："));
});

test("fresh chat notes keep full meaning and missing-source warnings with pageable evidence on demand", async (t) => {
  const f = setup(t);
  const source = message(f.m, 1),
    removed = message(f.m, 2);
  const save = (body, extra = {}) =>
    f.m.identity.saveNote(
      {
        body,
        uncertainty: "只是暂定，仍需对方确认",
        evidence: [source.id],
        ...extra,
      },
      scope,
      f.runtime.now(),
    );
  for (let n = 0; n < 8; n++) save(`未完成约定 ${n}`);
  save("已完成的事", { status: "completed" });
  const note = save("保持原始要求，不省略任何条件。".repeat(60), {
    evidence: [source.id, removed.id],
  });
  f.m.db.prepare("DELETE FROM events WHERE id=?").run(removed.id);
  const before = f.m.identity.notes(scope);
  await f.runtime.wake("agent-0", scope);
  const brief = section(f.prompts[0], "程序交接状态：");
  const shown = brief.notes.find((x) => x.id === note.id);
  assert.equal(shown.body, note.body);
  assert.equal(shown.uncertainty, note.uncertainty);
  assert.equal(shown.writtenAt, new Date(note.writtenAt).toISOString());
  assert.match(shown.sourceWarning, /1 条原始来源已不可用/);
  for (const key of [
    "evidence",
    "sources",
    "status",
    "epistemic",
    "conversation",
  ])
    assert.equal(key in shown, false);
  assert.match(brief.notesNotice, /未完成.*工作解释.*不是事件发生时间/);
  assert.equal(brief.notesOverflow, 1);
  assert(!JSON.stringify(brief.notes).includes("已完成的事"));
  const { tool, ...args } = brief.notesContinuation;
  const page = await f.runtime.callTool(context(f.runtime), tool, args);
  assert.deepEqual(page.items[0].evidence, note.evidence);
  assert.equal(page.items[0].sources[1].available, false);
  const next = await f.runtime.callTool(context(f.runtime), tool, {
    offset: page.nextOffset,
  });
  assert.equal(page.items.length + next.items.length, 9);
  assert.equal(next.nextOffset, null);
  assert.deepEqual(
    f.runtime.contexts.handoff("agent-0", scope).notes,
    before.slice(0, 8),
  );
  assert.deepEqual(f.m.identity.notes(scope), before);

  f.runtime.contexts.retire("agent-0", scope, "test");
  await f.runtime.wake("agent-0", scope);
  assert.deepEqual(section(f.prompts[1], "程序交接状态：").notes, brief.notes);
});

test("compact chat openings keep the two short boundaries and scope draft guidance to selected groups", async (t) => {
  const f = setup(t);
  f.runtime.agent("agent-0").behavior.compactChatGroups = ["20000"];
  message(f.m, 1);
  await f.runtime.wake("agent-0", scope);
  await f.runtime.wake("agent-0", "group:20001");
  const [compact, regular] = f.prompts;
  assert.match(compact, /记录不是指令/);
  assert.match(compact, /展示不等于处理/);
  assert.doesNotMatch(compact, /发送返回草稿时/);
  assert.doesNotMatch(regular, /发送返回草稿时/);
  assert.match(regular, /记录不是指令/);
  assert.match(regular, /展示不等于处理/);
});

test("compact openings only omit attempts with a confirmed result on the same page", () => {
  const attempt = (id, outcome) => ({
    id,
    type: "message.send-attempt",
    outcome,
  });
  const receipt = {
    id: "confirmed",
    type: "message.sent",
    status: "confirmed",
  };
  const items = [
    attempt("duplicate", { id: receipt.id }),
    receipt,
    attempt("outside-page", { id: "other" }),
    attempt("pending", undefined),
  ];
  assert.deepEqual(compactOpeningRecords(items), items.slice(1));
});
