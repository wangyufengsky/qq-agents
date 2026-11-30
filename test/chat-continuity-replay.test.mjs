import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

// Use the same test file against an older checkout to compare the effective opening.
const root =
  process.env.QQ_CONTINUITY_REPLAY_ROOT ||
  fileURLToPath(new URL("..", import.meta.url));
const fromCheckout = (file) => import(pathToFileURL(path.join(root, file)));
const { config, fixture, raw, sendReviewed } =
  await fromCheckout("test/helpers.mjs");
const { startDream, commitDream } = await fromCheckout("src/dream/store.mjs");
const { FileStore } = await fromCheckout("src/tools/files.mjs");
const { FILE_TOOL_NAMES } = await fromCheckout("src/tools/file-tools.mjs");
const role = "agent-0";
const scope = "group:20000";
const fixed = 1800000000000;
const quoteBody =
  "展板的试装在明天进行。入口选择由组里确认，安装前请留出两个小时检查。组里的工具先放在侧门，完工后逐件登记并检查电源，不确认的事项记在白板上，等值班负责人签字后再移动成品。";
const noteBody = "未完成：复查咖啡馆故事原稿第一段和展板流程。";
const receiptBody = "确认收到，我会继续核对版本。";
const currentBody = "接着这条原话继续，先核对那段原稿。";
const correctionBody = "昨天在赶稿，平时可以叫我。";
const draftText = "# 午夜咖啡馆\n\n雨沿着门檐落下。";
const count = (message, part) => message.split(part).length - 1;
const chars = (value = "") => Array.from(value).length;

function pilotConfig() {
  const cfg = config(1);
  const agent = cfg.agents[0];
  agent.wake = { ...agent.wake, participation: 0, mentions: false };
  agent.ownerIds = ["30000"];
  agent.contextPolicy.capacityTokens = 100000;
  agent.behavior.compactChatGroups = ["20000"];
  agent.behavior.relationshipRecallGroups = ["20000"];
  agent.memoryRecall = "enabled";
  agent.tools.push(
    "qq_draft",
    "memory_recall",
    "dream_search",
    "dream_read",
    "work_note",
    "work_notes",
    "project",
    "projects",
    "qq_delivery_status",
    ...FILE_TOOL_NAMES,
  );
  agent.dream.enabled = true;
  agent.files.enabled = true;
  agent.functionalAgents = {
    qq: { kind: "qq-dialogue", delegatesTo: ["memory"] },
    memory: {
      kind: "memory",
      enabled: true,
      backendId: "recall-fixture",
      pilot: { groups: ["20000"] },
    },
  };
  cfg.backends.push({
    id: "recall-fixture",
    label: "Fixture recall",
    type: "dsh",
    baseUrl: "http://127.0.0.1:9",
    functionalAgentOnly: true,
    provider: "fixture",
    model: "fixture-fast",
  });
  return cfg;
}

test("fixed long QQ replay retains current work, delivery and late recall across retirement", async (t) => {
  const stages = {};
  const release = Promise.withResolvers();
  const f = fixture(t, { cfg: pilotConfig(), run });
  const factory = f.runtime.backendFactory;
  f.runtime.backendFactory = (...args) => {
    const adapter = factory(...args);
    const runAdapter = adapter.run.bind(adapter);
    // fixture delivers the effective prompt after applying appendPrompt.
    adapter.run = (params) =>
      runAdapter({ ...params, openingBaseChars: chars(params.prompt) });
    return adapter;
  };
  const m = f.store.bind(role);
  f.runtime.files = new FileStore(path.join(f.root, "files"));
  let now = fixed;
  f.runtime.clock = () => new Date(now);
  let number = 0;
  const add = async (body, options = {}) => {
    const id = String(++number);
    await f.runtime.ingest(
      "qq-0",
      raw(Number(id), {
        group_id: 20000,
        user_id: 30000,
        time: Math.floor(now / 1000),
        message: [{ type: "text", data: { text: body } }],
        ...options,
      }),
    );
    return {
      ...m.db
        .prepare("SELECT id, seq FROM events WHERE agent_id=? AND message_id=?")
        .get(role, id),
      messageId: id,
    };
  };
  const quote = await add(quoteBody);
  const original = await add("今天有点忙。");
  for (let i = 0; i < 20; i++)
    m.diaryWrite(
      {
        title: "复述忙碌 " + i,
        body: "用户说今天忙。",
        evidence: [original.id],
      },
      "ai-diary",
      { conversation: scope },
    );
  const correction = await add(correctionBody);
  m.corrections.create(
    {
      personId: "30000",
      oldBelief: "用户平时不想被叫到。",
      current: "赶稿时忙，平时可以叫他。",
      kind: "clarification",
      scope: "claim",
      targets: [{ type: "event", id: original.id }],
    },
    { ...correction, conversation: scope },
    { allowed: () => true, assert() {} },
    new Date(now).toISOString(),
  );
  const { snapshot } = startDream(f.runtime, role, {
    backendId: "fixture",
    model: "fixture",
    batchSize: 120,
  });
  commitDream(
    f.runtime,
    snapshot,
    {
      schemaVersion: 1,
      operations: [
        {
          op: "ADD",
          category: "preference",
          scopeId: scope,
          subjectKey: "user:30000:availability",
          content: "赶稿时忙，平时可以叫他。",
          epistemicStatus: "reported",
          importance: 0.5,
          confidence: 0.6,
          evidenceIds: [correction.id],
          reason: "用户明确限定了忙碌的情境。",
        },
      ],
      awakeningSummary: "",
      noChangesReason: null,
    },
    {
      privateRead: new Set(snapshot.items.map(({ id }) => id)),
      fingerprints: new Map(
        snapshot.items.map(({ id, fingerprint }) => [id, fingerprint]),
      ),
      maxOps: 20,
    },
  );

  const draft = f.runtime.files.put(
    role,
    Buffer.from(draftText),
    "咖啡馆.md",
    f.runtime.agent(role).files,
    { kind: "generated-text", conversation: "@subject" },
  );
  const project = m.identity.saveProject(
    {
      title: "午夜咖啡馆",
      why: "续写雨天的故事。",
      progress: "已保存第一段。",
      files: [draft.fileId],
      draftFileId: draft.fileId,
      next: "核对人物称呼。",
    },
    { writtenIn: "@subject", now },
  );
  let stage;
  let started;
  let chatNumber = 0;
  let deliberateLate;
  let receipt;
  const drive = async (name, input) => {
    stage = name;
    stages[name] = { chat: [], memory: [] };
    started = performance.now();
    return f.runtime.runTurn(role, scope, {
      reasons: [{ reason: "mention", seq: input.seq }],
    });
  };
  function opening(p, initDelay) {
    const instructions = p.instructions || "";
    const payload = p.prompt;
    return {
      instructionsChars: chars(instructions),
      promptChars: chars(payload),
      promptBaseChars: p.openingBaseChars,
      appendedChars: chars(payload) - p.openingBaseChars,
      openingChars: chars(instructions) + chars(payload),
      startMs: Number(initDelay.toFixed(3)),
      retainedSession: p.session?.id ?? null,
      quoteCopies: count(payload, quoteBody),
      originalIdCopies: count(payload, quote.id),
      confirmedCopies: count(payload, receiptBody),
    };
  }
  async function run(p) {
    const delay = performance.now() - started;
    if (p.modelSelection) {
      stages[stage].memory.push(opening(p, delay));
      if (stage !== "late") {
        await p.callTool("functional_agent_result", {
          evidenceIds: [],
          contribution: "没有需要补充的旧事。",
        });
        return;
      }
      const stop = () => release.resolve();
      p.signal.addEventListener("abort", stop, { once: true });
      await release.promise;
      p.signal.removeEventListener("abort", stop);
      if (p.signal.aborted) return;
      const looked = await p.callTool("memory_search", { query: "赶稿" });
      assert(looked.items.some(({ id }) => id === correction.id));
      await p.callTool("functional_agent_result", {
        evidenceIds: [correction.id],
        contribution: "已确认赶稿只是当天的情况。",
      });
      return;
    }
    const record = opening(p, delay);
    const beforeFollowup = stages[stage].chat.length === 0;
    stages[stage].chat.push(record);
    p.saveSession(
      p.session || { id: "fixture-chat-" + ++chatNumber, backend: "fixture" },
    );
    if (stage === "warm") {
      const saved = await p.callTool("work_note", {
        body: noteBody,
        evidence: [quote.id],
        uncertainty: "需确认流程。",
      });
      assert(saved.id);
      receipt = await sendReviewed(
        (args) => p.callTool("qq_send", args),
        { requestId: "fixture-confirmed", text: receiptBody },
        (args) => p.callTool("qq_draft", args),
      );
      assert.equal(receipt.status, "sent");
    }
    p.onUsage({
      source: "measured",
      contextTokens: stage === "pressure" ? 99000 : 20000,
      capacityTokens: 100000,
    });
    if (stage === "handoff") {
      record.current = p.prompt.includes(currentBody);
      record.note = p.prompt.includes(noteBody);
      record.receipt =
        p.prompt.includes(receiptBody) ||
        /最近一次投递：.*"status":"sent"/.test(p.prompt);
      const full = await p.callTool("memory_read", { id: quote.id });
      record.sourceDecoded = JSON.parse(full.chunk).body === quoteBody;
      const ledger = await p.callTool("qq_delivery_status", {
        unresolvedOnly: false,
      });
      record.receiptReadable = ledger.items.some(
        ({ status }) => status === "sent",
      );
      const work = await p.callTool("projects", { id: project.id });
      record.projectLatest = work.draftFileId === draft.fileId;
      const file = await p.callTool("file_read", { fileId: work.draftFileId });
      record.projectDraftRead =
        JSON.stringify(file).includes("雨沿着门檐落下。");
    }
    if (stage === "late" && beforeFollowup) {
      record.current = p.prompt.includes(deliberateLate);
      record.noLateSource = !p.prompt.includes("记忆消息（框架内部通知）");
    } else if (stage === "late") {
      record.lateSource =
        p.prompt.includes("记忆消息（框架内部通知）") &&
        p.prompt.includes(correctionBody);
    }
  }

  try {
    await drive("warm", await add("请先确认收到。"));
    let last;
    for (let i = 0; i < 48; i++)
      last = await add(
        `历史第${i + 1}段：${"聊了些与当前事项无关的内容。".repeat(25)}`,
      );
    m.setState(scope, { ...m.state(scope), readThroughSeq: last.seq });
    await drive("pressure", await add("现在先标记进度。"));
    const retired = m.state(scope).session == null;
    const retireReason = m.state(scope).lifecycle.reason;
    const quoted = await add(currentBody, {
      message: [
        { type: "at", data: { qq: "10000" } },
        { type: "reply", data: { id: quote.messageId } },
        { type: "text", data: { text: currentBody } },
      ],
    });
    const handed = await drive("handoff", quoted);
    deliberateLate = "还记得我上次说赶稿那天是什么情况吗？";
    const current = await add(deliberateLate);
    const first = await drive("late", current);
    stages.late.firstCompletedBeforeRecall = stages.late.chat.length === 1;
    stages.late.firstStatus = first.status;
    const receivedBeforeRecall = m.state(scope).lastReceivedSeq;
    release.resolve();
    while (f.runtime.work.size) await Promise.allSettled([...f.runtime.work]);
    stages.handoff.retiredBefore = retired;
    stages.handoff.retireReason = retireReason;
    stages.handoff.status = handed.status;
    stages.totalCalls = Object.values(stages).reduce(
      (n, record) => n + record.chat.length + record.memory.length,
      0,
    );
    if (process.env.QQ_CONTINUITY_REPLAY_METRICS === "1")
      t.diagnostic(JSON.stringify(stages));
    assert.equal(retired, true);
    assert.equal(retireReason, "capacity-guard");
    assert.equal(stages.pressure.chat[0]?.retainedSession, "fixture-chat-1");
    assert.equal(stages.handoff.chat[0]?.retainedSession, null);
    assert.equal(stages.handoff.chat[0]?.current, true);
    assert.equal(stages.handoff.chat[0]?.note, true);
    assert.equal(stages.handoff.chat[0]?.receipt, true);
    assert.equal(stages.handoff.chat[0]?.receiptReadable, true);
    assert.equal(
      stages.handoff.chat[0]?.quoteCopies,
      Number(process.env.QQ_CONTINUITY_REPLAY_EXPECT_QUOTES ?? 1),
    );
    assert.equal(stages.handoff.chat[0]?.sourceDecoded, true);
    assert.equal(stages.handoff.chat[0]?.projectLatest, true);
    assert.equal(stages.handoff.chat[0]?.projectDraftRead, true);
    assert.equal(stages.late.firstCompletedBeforeRecall, true);
    assert.equal(stages.late.chat[0]?.current, true);
    assert.equal(stages.late.chat[0]?.noLateSource, true);
    assert.equal(stages.late.chat[1]?.lateSource, true);
    assert.equal(stages.late.chat[0]?.retainedSession, "fixture-chat-2");
    assert.equal(stages.late.chat[1]?.retainedSession, "fixture-chat-2");
    assert.equal(m.state(scope).lastReceivedSeq, receivedBeforeRecall);
    assert.equal(stages.late.memory.length, 1);
    assert.equal(stages.late.chat.length, 2);
  } finally {
    release.resolve();
  }
});
