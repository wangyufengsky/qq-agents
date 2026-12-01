import test from "node:test";
import assert from "node:assert/strict";
import { config, fixture } from "./helpers.mjs";
import { deepReviewCandidates, recordReview } from "../src/dream/review.mjs";
import { allDreamSources } from "../src/dream/source-filter.mjs";
import { DreamScheduler, dreamLag } from "../src/dream/scheduler.mjs";
import { beginRoleRest, settleRoleRest } from "../src/core/role-rest.mjs";

const min = 60000;
const empty = {
  schemaVersion: 1,
  operations: [],
  awakeningSummary: "",
  noChangesReason: "无变化。",
};
function setup(t, count = 1, configure = () => {}, run) {
  const cfg = config(count);
  for (const role of cfg.agents) {
    role.dream.enabled = true;
    role.behavior.proactive.timezone = "UTC";
  }
  configure(cfg);
  let time = Date.UTC(2026, 0, 1, 0);
  const f = fixture(t, {
    cfg,
    run: run ?? ((p) => p.callTool("dream_cognition_submit", empty)),
  });
  f.runtime.clock = () => new Date(time);
  f.runtime.dreamScheduler = new DreamScheduler(f.runtime);
  const add = (i, role = "agent-0") =>
    f.store.bind(role).append({
      dedupe: `fixture-${i}`,
      conversation: "group:20000",
      kind: "message.received",
      body: "一条合格来信。",
      payload: { trustedInput: true },
    });
  const tick = async (minutes) => {
    time += minutes * min;
    await f.runtime.dreamScheduler.tick();
    while (f.runtime.work.size) await Promise.allSettled([...f.runtime.work]);
  };
  return {
    ...f,
    add,
    tick,
    rows: () =>
      f.store.db.prepare("SELECT * FROM dream_runs ORDER BY rowid").all(),
  };
}

test("nap waits for idle and the configured valid-event threshold", async (t) => {
  const f = setup(t, 1, (cfg) => {
    cfg.agents[0].dream.cognitive.deepDaily = false;
    cfg.agents[0].dream.cognitive.napMinEvents = 2;
  });
  f.add(1);
  await f.tick(14);
  assert.equal(f.rows().length, 0);
  await f.tick(1);
  assert.equal(f.rows().length, 0);
  f.add(2);
  await f.tick(1);
  assert.deepEqual(
    f.rows().map(({ mode, trigger, status }) => [mode, trigger, status]),
    [["nap", "idle", "COMMITTED"]],
  );
});

test("deep work starts after ten minutes of rhythm sleep or role rest and only once each day", async (t) => {
  for (const trigger of ["rhythm-sleep", "rest"])
    await t.test(trigger, async (t) => {
      const f = setup(t, 1, (cfg) => {
        const role = cfg.agents[0];
        if (trigger === "rhythm-sleep")
          role.behavior.rhythm = {
            ...role.behavior.rhythm,
            enabled: true,
            timezone: "UTC",
            sleep: {
              ...role.behavior.rhythm.sleep,
              start: "00:00",
              end: "06:00",
            },
          };
        if (trigger === "rest")
          role.subject = { ...role.subject, enabled: true, inboxEnabled: true };
      });
      if (trigger === "rest") {
        const role = f.runtime.agent("agent-0");
        beginRoleRest(f.runtime, role, {
          durationMs: 60 * min,
          earlyWake: "never",
        });
        settleRoleRest(f.runtime, role);
      }
      f.add(1);
      await f.tick(9);
      assert.equal(f.rows().length, 0);
      await f.tick(1);
      assert.deepEqual(
        f.rows().map((row) => [row.mode, row.trigger, row.status]),
        [["deep", trigger, "COMMITTED"]],
      );
      f.add(2);
      await f.tick(6);
      assert.equal(f.rows().length, 1);
    });
});

test("automatic scheduling respects isolated, global, role and dream pause gates", async (t) => {
  for (const gate of ["isolated", "global", "role", "dream"])
    await t.test(gate, async (t) => {
      const f = setup(t, 1, (cfg) => {
        if (gate === "isolated") cfg.mode = "isolated";
        if (gate === "global") cfg.globalPaused = true;
        if (gate === "role") cfg.agents[0].paused = true;
        cfg.agents[0].dream.cognitive.napMinEvents = 1;
      });
      if (gate === "dream")
        f.store.bind("agent-0").setState("@dream", { paused: true });
      f.add(1);
      await f.tick(20);
      assert.equal(f.rows().length, 0);
    });
});

test("one manual queue outranks automatic scheduling, and pause cancels a queued request", async (t) => {
  const ready = Promise.withResolvers(),
    released = Promise.withResolvers();
  const f = setup(
    t,
    3,
    (cfg) => {
      for (const role of cfg.agents) {
        role.dream.budget.maxGlobalConcurrency = 1;
        role.dream.budget.maxRunsPerDay = 1;
      }
    },
    async (p) => {
      if (p.conversation.startsWith("agent-0/")) {
        ready.resolve();
        await released.promise;
      }
      p.onUsage?.({ source: "measured", contextTokens: 123 });
      await p.callTool("dream_cognition_submit", empty);
    },
  );
  const first = f.runtime.dreams.run("agent-0", { idempotencyKey: "first" });
  await ready.promise;
  const queued = f.runtime.dreams.trigger("agent-1", "deep");
  const cancelled = f.runtime.dreams.trigger("agent-2", "nap");
  assert.equal(queued.status, "QUEUED");
  assert.equal(cancelled.status, "QUEUED");
  assert.throws(
    () => f.runtime.dreams.trigger("agent-1", "nap"),
    /DREAM_ALREADY_RUNNING/,
  );
  f.store.bind("agent-2").setState("@dream", { paused: true });
  f.runtime.dreams.pause("agent-2");
  released.resolve();
  const firstResult = await first;
  while (f.runtime.work.size) await Promise.allSettled([...f.runtime.work]);
  assert.deepEqual(
    f.rows().map((row) => [row.agent_id, row.status]),
    [
      ["agent-0", "COMMITTED"],
      ["agent-1", "COMMITTED"],
      ["agent-2", "CANCELLED"],
    ],
  );
  assert.equal(f.rows()[1].run_id, queued.runId);
  assert.equal(JSON.parse(f.rows()[1].usage_json).source, "measured");
  assert.deepEqual(
    await f.runtime.dreams.run("agent-0", { idempotencyKey: "first" }),
    { runId: firstResult.runId, status: "COMMITTED" },
  );
  assert.throws(
    () => f.runtime.dreams.trigger("agent-0", "nap"),
    /DREAM_BUDGET_EXCEEDED/,
  );
});

test("overview lag counts all eligible diaries and corrections and filters protected rows", async (t) => {
  const f = setup(t);
  const memory = f.store.bind("agent-0");
  for (let i = 0; i < 3; i++) {
    const event = f.add(i);
    memory.diaryWrite({
      title: "日记",
      body: "合成资料",
      evidence: [event.id],
    });
    memory.corrections.put({
      id: `fixture-correction-${i}`,
      sourceId: event.id,
      oldBelief: "旧判断",
      current: "新判断",
      createdAt: new Date(f.runtime.now()).toISOString(),
    });
  }
  memory.append({
    dedupe: "protected",
    conversation: "@work:fixture",
    kind: "message.received",
    body: "不可用",
  });
  assert.deepEqual(await dreamLag(f.runtime, "agent-0"), {
    events: 3,
    diaries: 3,
    corrections: 3,
    board: 0,
  });
});

test("manual work waits through maintenance and counts the local day it actually starts", async (t) => {
  const ready = Promise.withResolvers(),
    released = Promise.withResolvers();
  const f = setup(
    t,
    2,
    (cfg) => {
      for (const role of cfg.agents) role.dream.budget.maxGlobalConcurrency = 1;
      cfg.agents[1].dream.budget.maxRunsPerDay = 1;
    },
    async (p) => {
      if (p.conversation.startsWith("agent-0/")) {
        ready.resolve();
        await released.promise;
      }
      await p.callTool("dream_cognition_submit", empty);
    },
  );
  const before = Date.UTC(2026, 0, 1, 23, 59),
    after = Date.UTC(2026, 0, 2, 0, 1);
  f.runtime.clock = () => new Date(before);
  const occupied = f.runtime.dreams.run("agent-0");
  await ready.promise;
  const queued = f.runtime.dreams.trigger("agent-1", "nap");
  assert.equal(queued.status, "QUEUED");
  let maintenance = true;
  t.mock.getter(f.runtime.maintenance, "active", () => maintenance);
  f.runtime.clock = () => new Date(after);
  released.resolve();
  await occupied;
  assert.equal(f.rows()[1].status, "QUEUED");
  maintenance = false;
  await f.runtime.dreamScheduler.tick();
  while (f.runtime.work.size) await Promise.allSettled([...f.runtime.work]);
  const row = f.rows()[1];
  assert.equal(row.status, "COMMITTED");
  assert.equal(row.created_at, new Date(before).toISOString());
  assert.equal(row.started_at, new Date(after).toISOString());
  assert.throws(
    () => f.runtime.dreams.trigger("agent-1", "nap"),
    /DREAM_BUDGET_EXCEEDED/,
  );
});

test("deep sleep rechecks an old belief without new messages and can keep the exact version", async (t) => {
  let source, counterexample, candidate, reviewPrompt;
  const f = setup(
    t,
    1,
    (cfg) => {
      cfg.agents[0].dream.cognitive.longWeekly = false;
      cfg.agents[0].dream.budget.maxRunsPerDay = 1;
    },
    async (p) => {
      if (!candidate)
        return p.callTool("dream_cognition_submit", {
          ...empty,
          operations: [
            {
              op: "ADD",
              scopeId: "group:20000",
              category: "fact",
              subjectKey: "fixture:meeting",
              content: "展示暂定在周六。",
              epistemicStatus: "inferred",
              importance: 0.4,
              confidence: 0.4,
              evidenceIds: [source.id],
              reason: "初步安排。",
            },
          ],
        });
      reviewPrompt = p.prompt;
      const search = await p.callTool("memory_search", { query: "尚未排定" });
      assert.ok(search.items.some((item) => item.id === counterexample.id));
      const checked = await p.callTool("memory_read", { id: source.id });
      assert.equal(checked.id, source.id);
      return p.callTool("dream_cognition_submit", empty);
    },
  );
  source = f.add(1);
  counterexample = f.store.bind("agent-0").append({
    dedupe: "old-counterexample",
    kind: "message.received",
    conversation: "group:20000",
    body: "周六的其他档期尚未排定。",
  });
  assert.equal((await f.runtime.dreams.run("agent-0")).status, "COMMITTED");
  candidate = f.store.db.prepare("SELECT * FROM cognitions").get();
  await f.tick(31 * 24 * 60);
  assert.deepEqual(
    f.rows().map((row) => row.mode),
    ["nap", "deep"],
  );
  assert.match(reviewPrompt, new RegExp(candidate.id));
  assert.match(reviewPrompt, /长期未验证/);
  assert.deepEqual(
    f.store.db.prepare("SELECT * FROM cognitions").get(),
    candidate,
  );
  await f.tick(24 * 60);
  assert.equal(f.rows().length, 2);

  // The candidate's original source is outside the new-event batch.
  f.runtime.clock = () => new Date(Date.UTC(2026, 2, 1));
  const memory = f.store.bind("agent-0");
  const before = memory.state("@dream-review");
  let delivered = false;
  f.runtime.backendFactory = () => ({
    async run(p) {
      assert.match(p.prompt, new RegExp(candidate.id));
      f.store.db
        .prepare("UPDATE events SET payload=? WHERE id=?")
        .run(JSON.stringify({ protectedOperations: true }), source.id);
      await p.beforeInputSubmitted();
      p.onInputSubmitted();
      delivered = true;
    },
    close() {},
  });
  const failure = await f.runtime.dreams.run("agent-0", { mode: "deep" });
  assert.equal(failure.errorCode, "RECALL_SOURCE_NOT_ALLOWED");
  assert.equal(delivered, false);
  assert.deepEqual(memory.state("@dream-review"), before);
});

test("deep review selects visible conflict, uncertain provenance and repeated increases under one operation budget", async (t) => {
  const f = setup(
    t,
    1,
    (cfg) => {
      cfg.agents[0].dream.cognitive.maxOpsPerRun = 3;
    },
    (p) => p.callTool("dream_cognition_submit", proposal),
  );
  const mem = f.store.bind("agent-0");
  const read = () =>
    deepReviewCandidates(f.runtime, "agent-0", allDreamSources);
  const event = f.add(1);
  const diary = mem.diaryWrite(
    { title: "感想", body: "合成资料" },
    "ai-diary",
    { conversation: "group:20000" },
  );
  const add = (key, ref) => ({
    op: "ADD",
    category: "fact",
    scopeId: "group:20000",
    subjectKey: key,
    content: "临时看法",
    epistemicStatus: "reported",
    importance: 0.4,
    confidence: 0.4,
    evidenceIds: [ref],
    reason: "记录待核对。",
  });
  let proposal = {
    ...empty,
    operations: [
      add("fixture:unknown", diary.id),
      add("fixture:repeated", event.id),
      add("fixture:conflict", event.id),
    ],
  };
  const run = async () =>
    assert.equal((await f.runtime.dreams.run("agent-0")).status, "COMMITTED");
  await run();
  const rows = f.store.db
    .prepare("SELECT id,subject_key FROM cognitions ORDER BY subject_key")
    .all();
  for (let i = 1; i <= 3; i++) {
    const evidence = f.add(i + 1);
    proposal = {
      ...empty,
      operations: [
        {
          op: "REINFORCE",
          targetId: rows[1].id,
          expectedVersion: i,
          evidenceIds: [evidence.id],
          reason: "独立来信。",
        },
      ],
    };
    if (i === 1)
      proposal.operations.push({
        op: "WEAKEN",
        targetId: rows[0].id,
        expectedVersion: 1,
        evidenceIds: [evidence.id],
        reason: "出现反例。",
      });
    await run();
  }
  assert.deepEqual(
    read()
      .map((x) => x.reasons[0])
      .sort(),
    ["证据冲突", "反复强化", "血缘不明"].sort(),
  );
  const link = f.store.db.prepare(
    "INSERT INTO cognition_links VALUES(?,?,?,'contradicts','global',?)",
  );
  link.run("agent-0", rows[1].id, rows[2].id, new Date().toISOString());
  assert(
    read()
      .find((r) => r.id === rows[1].id)
      .reasons.includes("证据冲突"),
  );
  const archived = f.store.db.prepare(
    "UPDATE cognitions SET status=? WHERE id=?",
  );
  archived.run("archived", rows[2].id);
  assert(
    !read()
      .find((r) => r.id === rows[1].id)
      .reasons.includes("证据冲突"),
  );
  archived.run("active", rows[2].id);
  const original = f.store.db
    .prepare("SELECT metadata FROM diary_revisions WHERE id=? AND revision=1")
    .get(diary.id).metadata;
  const metadata = f.store.db.prepare(
    "UPDATE diary_revisions SET metadata=? WHERE id=? AND revision=1",
  );
  metadata.run(
    JSON.stringify({ ...JSON.parse(original), protectedOperations: true }),
    diary.id,
  );
  const visible = read().find((r) => r.id === rows[1].id);
  assert(visible.reasons.includes("反复强化"));
  assert(!visible.reasons.includes("证据冲突"));
  metadata.run(original, diary.id);

  f.store.db
    .prepare("DELETE FROM cognition_links WHERE from_id=? AND to_id=?")
    .run(rows[1].id, rows[2].id);
  f.runtime.agent("agent-0").dream.cognitive.maxOpsPerRun = 1;
  assert.deepEqual(
    read().map((x) => x.reasons[0]),
    ["证据冲突"],
  );
  f.store.db
    .prepare("UPDATE events SET payload=? WHERE id=?")
    .run('{"protectedOperations":true}', event.id);
  assert.deepEqual(
    read().map((x) => x.reasons[0]),
    ["血缘不明"],
  );
});

test("deep review distinguishes a legacy outward guess from a firsthand personal diary", async (t) => {
  let sources;
  const f = setup(
    t,
    1,
    () => {},
    (p) =>
      p.callTool("dream_cognition_submit", {
        ...empty,
        operations: [
          {
            op: "ADD",
            category: "fact",
            scopeId: "group:20000",
            subjectKey: "fixture:forecast",
            content: "我猜周末会下雨。",
            epistemicStatus: "inferred",
            importance: 0.5,
            confidence: 0.4,
            evidenceIds: [sources.sent.id],
            reason: "自己的发言记录。",
          },
          {
            op: "ADD",
            category: "reflection",
            scopeId: "group:20000",
            subjectKey: "self:rain",
            content: "我喜欢听雨。",
            epistemicStatus: "subjective",
            importance: 0.5,
            confidence: 0.4,
            evidenceIds: [sources.diary.id],
            reason: "这次听雨的感受。",
          },
        ],
      }),
  );
  const memory = f.store.bind("agent-0");
  sources = {
    sent: memory.append({
      dedupe: "forecast",
      kind: "message.sent",
      status: "confirmed",
      direction: "out",
      conversation: "group:20000",
      body: "我猜周末会下雨。",
    }),
    diary: memory.diaryWrite(
      { title: "听雨", body: "在窗边听雨很愉快。" },
      "ai-diary",
      { conversation: "group:20000" },
    ),
  };
  assert.equal((await f.runtime.dreams.run("agent-0")).status, "COMMITTED");
  assert.deepEqual(
    deepReviewCandidates(f.runtime, "agent-0", allDreamSources).map((r) => [
      r.subjectKey,
      r.reasons,
    ]),
    [["fixture:forecast", ["血缘不明"]]],
  );
});

test("a large set of equally stale beliefs shares the three daily review slots", async (t) => {
  let operations;
  const f = setup(
    t,
    1,
    (cfg) => {
      cfg.agents[0].dream.cognitive.maxOpsPerRun = 100;
    },
    (p) => p.callTool("dream_cognition_submit", { ...empty, operations }),
  );
  for (let batch = 0; batch < 2; batch++) {
    const source = f.add(batch);
    operations = Array.from({ length: 96 }, (_, i) => ({
      op: "ADD",
      category: "fact",
      scopeId: "group:20000",
      subjectKey: `fixture:calendar-${batch}-${i}`,
      content: "当时的展期仍待核实。",
      epistemicStatus: "inferred",
      importance: 0.4,
      confidence: 0.4,
      evidenceIds: [source.id],
      reason: "合成展期。",
    }));
    assert.equal((await f.runtime.dreams.run("agent-0")).status, "COMMITTED");
  }
  const memory = f.store.bind("agent-0"),
    reviewed = new Set();
  for (let i = 0; i < 9; i++) {
    const now = Date.UTC(2026, 2, 1 + i);
    f.runtime.clock = () => new Date(now);
    const candidates = deepReviewCandidates(
      f.runtime,
      "agent-0",
      allDreamSources,
    );
    assert.equal(candidates.length, 3);
    for (const row of candidates) reviewed.add(row.id);
    recordReview(memory, candidates, now);
  }
  assert.equal(reviewed.size, 27);

  let now = Date.UTC(2026, 2, 15, 23, 59, 59);
  f.runtime.clock = () => new Date(now);
  const factory = f.runtime.backendFactory;
  f.runtime.backendFactory = (...args) => {
    const adapter = factory(...args);
    const run = adapter.run.bind(adapter);
    adapter.run = (params) => {
      now += 2000;
      return run(params);
    };
    return adapter;
  };
  operations = [];
  const midnight = await f.runtime.dreams.run("agent-0", { mode: "deep" });
  assert.equal(midnight.status, "COMMITTED", midnight.errorCode);
});
