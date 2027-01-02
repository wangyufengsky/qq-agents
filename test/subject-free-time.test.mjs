import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fixture, config, settle } from "./helpers.mjs";
import { createServer } from "../src/server.mjs";
import { configImpact } from "../src/core/config-impact.mjs";
import { SessionPreparationFailure } from "../src/backends/turn-failure.mjs";

const enabled = (edit = () => {}) => {
  const c = config(1);
  // Idle behavior tests use a non-measuring backend, not a context-limit fixture.
  c.agents[0].contextPolicy.capacityTokens = 131072;
  c.agents[0].subject.enabled = true;
  c.agents[0].subject.groups = ["20000"];
  c.agents[0].subject.intervalMs = 60000;
  c.agents[0].behavior.preSleepWaitMs = 0;
  edit(c.agents[0]);
  return c;
};
const turns = (f) =>
  f.store
    .bind("agent-0")
    .identity.list("model_turns")
    .filter((t) => t.conversation === "@subject")
    .sort((a, b) => a.startedAt - b.startedAt);

test("fresh free-time turns are framed as own time, get materials and can log", async (t) => {
  const seen = [];
  const f = fixture(t, {
    cfg: enabled((a) => (a.subject.sessionMode = "fresh")),
    run: async (p) => {
      seen.push(p);
      p.saveSession({ id: "s" + seen.length, backend: "fixture" });
      if (p.conversation !== "@subject") return;
      await p.callTool("subject_log", {
        did: "browsed",
        summary: "看了 B 站热门，发现一个讲独立游戏的视频",
        found: [{ title: "独立游戏开发日志" }],
        next: "看看这个作者的其他视频",
      });
    },
  });
  await f.runtime.wake("agent-0", "@subject");
  const first = seen[0];
  assert.match(first.instructions, /空闲时间/);
  assert.doesNotMatch(first.instructions, /可不行动/);
  assert.match(first.prompt, /空闲时间素材：/);
  assert.doesNotMatch(first.prompt, /新增消息：/);
  assert(first.tools.some((x) => x.name === "subject_log"));

  await f.runtime.wake("agent-0", "@subject");
  const second = seen[1];
  // A new session each wake, continuity through the log in the materials.
  assert.equal(second.session ?? null, null);
  assert.match(second.prompt, /独立游戏开发日志/);
  assert.match(second.prompt, /看看这个作者的其他视频/);
  const history = f.store
    .bind("agent-0")
    .identity.list("session_history")
    .map((s) => s.reason);
  assert(history.includes("subject-fresh-session"));
  const [, latest] = turns(f);
  assert.equal(latest.initialSession, true);
  assert.deepEqual(
    latest.toolCalls.map(({ name, ok }) => ({ name, ok })),
    [{ name: "subject_log", ok: true }],
  );
});

test("default free-time mode keeps the previous subject session", async (t) => {
  const seen = [];
  let now = Date.now();
  const f = fixture(t, {
    cfg: enabled(),
    run: async (p) => {
      seen.push(p);
      p.saveSession({ id: "kept", backend: "fixture" });
    },
  });
  f.runtime.clock = () => new Date(now);
  await f.runtime.wake("agent-0", "@subject");
  now += 3600000;
  f.runtime.contexts.tick();
  await f.runtime.wake("agent-0", "@subject");
  assert.equal(seen[1].session?.id, "kept");
});

test("subject schedules one wake with its latest note and resumes the regular interval", async (t) => {
  const agentId = "agent-0";
  const subject = "@subject";
  const args = { minutes: 10, note: "继续整理项目草稿" };
  let now = Date.UTC(2026, 0, 1, 12);
  const startedAt = now;
  const prompts = [];
  const f = fixture(t, {
    cfg: enabled((a) => (a.subject.intervalMs = 3600000)),
    run: async (p) => {
      if (p.conversation !== subject) {
        assert(!p.tools.some(({ name }) => name === "subject_next_wake"));
        await assert.rejects(
          p.callTool("subject_next_wake", args),
          /TOOL_DISABLED/,
        );
        return;
      }
      prompts.push(p.prompt);
      if (prompts.length !== 1) return;
      await p.callTool("subject_next_wake", {
        minutes: 15,
        note: "被替换的备忘",
      });
      const result = await p.callTool("subject_next_wake", args);
      assert.equal(result.nextCheckAt, startedAt + 600000);
      await assert.rejects(
        p.callTool("subject_next_wake", { ...args, minutes: 9 }),
      );
    },
  });
  f.runtime.clock = () => new Date(now);
  const memory = f.store.bind(agentId);
  assert.equal(
    (await f.runtime.wake(agentId, "group:20000")).status,
    "completed-no-send",
  );
  assert.equal(
    (await f.runtime.wake(agentId, subject)).status,
    "completed-no-send",
  );
  const tick = async () => {
    f.runtime.subject.tick();
    await settle(f.runtime);
  };
  now += 599999;
  await tick();
  assert.equal(prompts.length, 1);
  now++;
  await tick();
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /继续整理项目草稿/);
  assert.doesNotMatch(prompts[1], /被替换的备忘/);
  assert.equal(memory.state(subject).nextCheckNote, undefined);
  assert.equal(memory.state(subject).stamina.amount, 96);
  assert.equal(memory.state(subject).nextCheckAt, now + 3600000);
  now += 3600000;
  await tick();
  assert.equal(prompts.length, 3);
  assert.doesNotMatch(prompts[2], /继续整理项目草稿/);
});

test("a due subject wake waits through rest, pause, silence and depleted stamina", async (t) => {
  let now = Date.UTC(2026, 0, 1, 12);
  const prompts = [];
  const f = fixture(t, {
    cfg: enabled((a) => {
      a.subject.inboxEnabled = true;
      a.subject.reviewInSilence = false;
      a.silence = [
        { days: [4], start: "12:12", end: "12:13", timezone: "UTC" },
      ];
    }),
    run: async (p) => {
      prompts.push(p.prompt);
      if (prompts.length > 1) return;
      await p.callTool("subject_next_wake", {
        minutes: 10,
        note: "读回上次草稿",
      });
      await p.callTool("subject_rest", {
        durationMs: 660000,
        earlyWake: "none",
      });
    },
  });
  f.runtime.clock = () => new Date(now);
  assert.equal(
    (await f.runtime.wake("agent-0", "@subject")).status,
    "completed-no-send",
  );
  const memory = f.store.bind("agent-0"),
    wakeAt = now + 600000;
  const tick = async () => {
    f.runtime.subject.tick();
    await settle(f.runtime);
  };
  await tick();
  now = wakeAt;
  await tick();
  f.runtime.config.globalPaused = true;
  now += 60000;
  await tick();
  f.runtime.config.globalPaused = false;
  now += 60000;
  await tick();
  assert.equal(prompts.length, 1);
  assert.equal(memory.state("@subject").nextCheckAt, wakeAt);
  now += 60000;
  memory.setState("@subject", {
    ...memory.state("@subject"),
    stamina: { amount: 0, lastRefillAt: now - 47 * 60000 },
  });
  await tick();
  assert.equal(prompts.length, 1);
  assert.equal(memory.state("@subject").nextCheckNote, "读回上次草稿");
  now += 60000;
  await tick();
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /读回上次草稿/);
});

test("subject can schedule a wake while depleted without losing its note", async (t) => {
  const subject = "@subject",
    now = Date.UTC(2026, 0, 1);
  const f = fixture(t, { cfg: enabled(), clock: () => new Date(now) });
  const memory = f.store.bind("agent-0");
  memory.setState(subject, { stamina: { amount: 0, lastRefillAt: now } });
  await f.runtime.callTool(
    f.runtime.makeContext("agent-0", subject),
    "subject_next_wake",
    { minutes: 10, note: "继续看草稿" },
  );
  assert.equal(memory.state(subject).nextCheckNote, "继续看草稿");
  assert.equal(
    f.runtime.subject.checkStatus(f.runtime.agent("agent-0")).nextEligibleAt,
    now + 48 * 60000,
  );
});

test("tool calls are traced by name and outcome without arguments", async (t) => {
  const f = fixture(t, {
    cfg: enabled(),
    run: async (p) => {
      await p.callTool("memory_search", { query: "私密关键词" });
      await assert.rejects(p.callTool("not_a_tool", {}));
    },
  });
  await f.runtime.wake("agent-0", "group:20000");
  const turn = f.store
    .bind("agent-0")
    .identity.list("model_turns")
    .find((x) => x.conversation === "group:20000");
  assert.deepEqual(
    turn.toolCalls.map(({ name, ok, code }) => ({ name, ok, code })),
    [
      { name: "memory_search", ok: true, code: undefined },
      { name: "not_a_tool", ok: false, code: "TOOL_DISABLED" },
    ],
  );
  assert.doesNotMatch(JSON.stringify(turn.toolCalls), /私密关键词/);
});

test("the per-turn tool cap stops extra calls but never the log", async (t) => {
  const outcomes = [];
  const f = fixture(t, {
    cfg: enabled((a) => (a.subject.maxToolCallsPerTurn = 2)),
    run: async (p) => {
      if (p.conversation !== "@subject") return;
      for (let i = 0; i < 3; i++)
        outcomes.push(
          await p.callTool("memory_search", { query: "x" }).then(
            () => "ok",
            (e) => e.message,
          ),
        );
      outcomes.push(
        await p
          .callTool("subject_log", {
            did: "rested",
            summary: "额度用完，先休息",
            restReason: "budget",
          })
          .then(() => "logged"),
      );
    },
  });
  await f.runtime.wake("agent-0", "@subject");
  assert.deepEqual(outcomes, ["ok", "ok", "SUBJECT_TOOL_BUDGET", "logged"]);
});

test("resting needs a reason and chats cannot write the subject log", async (t) => {
  const results = [];
  const f = fixture(t, {
    cfg: enabled(),
    run: async (p) => {
      results.push(
        await p
          .callTool("subject_log", { did: "rested", summary: "休息" })
          .then(
            () => "ok",
            (e) => e.message,
          ),
      );
    },
  });
  await f.runtime.wake("agent-0", "@subject");
  await f.runtime.wake("agent-0", "group:20000");
  assert.deepEqual(results, ["SUBJECT_LOG_REQUIRES_REASON", "TOOL_DISABLED"]);
  assert(
    !f.runtime
      .toolsFor(f.runtime.agent("agent-0"), "group:20000")
      .includes("subject_log"),
  );
});

test("console shows the free-time log and 24-hour activity", async (t) => {
  const f = fixture(t, {
    cfg: enabled(),
    run: async (p) => {
      if (p.conversation !== "@subject") return;
      await p.callTool("memory_search", { query: "x" });
      await p.callTool("subject_log", {
        did: "searched",
        summary: "查了一个问题",
      });
    },
  });
  await f.runtime.wake("agent-0", "@subject");
  const token = randomBytes(32).toString("hex"),
    app = createServer({ runtime: f.runtime, token });
  const port = await app.listen();
  t.after(() => app.close());
  const data = await (
    await fetch(`http://127.0.0.1:${port}/api/mind?agentId=agent-0`, {
      headers: { "x-admin-token": token },
    })
  ).json();
  assert.equal(data.subject.logs[0].summary, "查了一个问题");
  assert.deepEqual(data.subject.stats24h, {
    turns: 1,
    active: 1,
    logged: 1,
    toolCalls: 1,
    traced: 1,
  });
});

test("live subject settings do not count as agent policy changes", () => {
  const before = enabled();
  const after = structuredClone(before);
  after.agents[0].subject.maxToolCallsPerTurn = 12;
  after.agents[0].subject.sessionMode = "fresh";
  assert.equal(configImpact(before, after).agentIds.size, 0);
});

test("concurrent calls cannot slip past the per-turn tool cap", async (t) => {
  let outcomes;
  const f = fixture(t, {
    cfg: enabled((a) => (a.subject.maxToolCallsPerTurn = 1)),
    run: async (p) => {
      if (p.conversation !== "@subject") return;
      outcomes = await Promise.all(
        [1, 2, 3].map(() =>
          p.callTool("memory_search", { query: "x" }).then(
            () => "ok",
            (e) => e.message,
          ),
        ),
      );
    },
  });
  await f.runtime.wake("agent-0", "@subject");
  assert.deepEqual(outcomes.sort(), [
    "SUBJECT_TOOL_BUDGET",
    "SUBJECT_TOOL_BUDGET",
    "ok",
  ]);
});

test("a subject log written from operations material stays protected when recalled in a chat", async (t) => {
  let logId;
  const f = fixture(t, {
    cfg: enabled(),
    run: async (p) => {
      if (p.conversation !== "@subject") return;
      // Simulate a free-time turn that read restricted operations content.
      const ctx = [...f.runtime.capabilities.values()].find(
        (c) => c.conversation === "@subject",
      );
      ctx.privateRead.add("operations:synthetic-file");
      logId = (
        await p.callTool("subject_log", {
          did: "read",
          summary: "整理了运维日志里的部署口令位置",
        })
      ).id;
    },
  });
  await f.runtime.wake("agent-0", "@subject");
  const ctx = f.runtime.makeContext("agent-0", "group:20000");
  await assert.rejects(
    f.runtime.callTool(ctx, "memory_read", { id: logId }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.equal(
    f.store.bind("agent-0").readRecord({ id: logId }).protectedOperations,
    true,
  );
  assert(!ctx.privateRead.has(logId));
  assert.doesNotThrow(() => f.runtime.assertDisclosure(ctx));
});

test("free time sees who it can reach and can log reaching out", async (t) => {
  const c = config(2),
    a = c.agents[0];
  a.ownerIds = ["30000"];
  a.allow.users = ["30000", "30001", "10001"];
  Object.assign(a.subject, {
    enabled: true,
    owners: true,
    peers: true,
    users: ["30000", "30001", "39999"],
    groups: ["20000"],
    intervalMs: 60000,
    maxContactsPerDay: 3,
  });
  const seen = [];
  const f = fixture(t, {
    cfg: c,
    run: async (p) => {
      seen.push(p);
      if (p.conversation !== "@subject") return;
      await p.callTool("intent_create", {
        topic: "问问昨天说的猫找到没有",
        target: "private:30001",
        reason: "惦记着这件事",
        expiresAt: Date.now() + 6 * 3600000,
        expectsResponse: true,
      });
      await p.callTool("subject_log", {
        did: "reached-out",
        summary: "想起猫的事，交给私聊去问一句",
      });
    },
  });
  const m = f.store.bind("agent-0");
  m.append({
    dedupe: "heard",
    conversation: "private:30001",
    kind: "message.received",
    body: "猫跑了",
    senderId: "30001",
    occurredAt: "2026-10-27T18:00:00Z",
  });
  await f.runtime.wake("agent-0", "@subject");
  assert.match(seen[0].instructions, /reach/);
  assert.match(seen[0].instructions, /不算打扰/);
  const reach = JSON.parse(seen[0].prompt.split("空闲时间素材：")[1]).reach;
  assert.equal(reach.contactsLeftToday, 3);
  assert.deepEqual(
    reach.targets.map(({ target, who, name }) => ({ target, who, name })),
    [
      { target: "private:30000", who: "owner", name: undefined },
      { target: "private:10001", who: "peer", name: "角色1" },
      { target: "private:30001", who: "user", name: undefined },
      { target: "group:20000", who: "group", name: undefined },
    ],
  );
  assert(reach.targets[2].lastHeardAt);
  assert.equal(reach.targets[0].lastHeardAt, null);
  const [intent] = m.identity.list("intentions");
  assert.equal(intent.target, "private:30001");
  f.runtime.subject.tick();
  await settle(f.runtime);
  assert.equal(
    m.identity.get("intentions", intent.id).history[1].status,
    "handedoff",
  );
  assert(seen.some((p) => p.conversation === "private:30001"));
  const [log] = m.db
    .prepare("SELECT payload FROM events WHERE kind='subject.log'")
    .all();
  assert.equal(JSON.parse(log.payload).did, "reached-out");
});

test("budget changes apply on the next turn and do not abort or extend the admitted turn", async (t) => {
  let entered,
    release,
    turn = 0;
  const start = new Promise((resolve) => (entered = resolve)),
    gate = new Promise((resolve) => (release = resolve)),
    outcomes = [];
  const f = fixture(t, {
    cfg: enabled((a) => (a.subject.maxToolCallsPerTurn = 1)),
    run: async (p) => {
      turn++;
      await p.callTool("memory_search", { query: "x" });
      if (turn === 1) {
        entered();
        await gate;
      }
      outcomes.push(
        await p.callTool("memory_search", { query: "x" }).then(
          () => "ok",
          (e) => e.message,
        ),
      );
    },
  });
  const job = f.runtime.wake("agent-0", "@subject");
  await start;
  const next = structuredClone(f.runtime.config);
  next.agents[0].subject.maxToolCallsPerTurn = 2;
  await f.runtime.changeConfig(next, f.configStore.revision);
  assert.equal(
    f.runtime.running.get("agent-0|@subject").controller.signal.aborted,
    false,
  );
  release();
  await job;
  await f.runtime.wake("agent-0", "@subject");
  assert.deepEqual(outcomes, ["SUBJECT_TOOL_BUDGET", "ok"]);
});

test("continuous free-time turns deduplicate unchanged material sections, emit deltas, and roll back unsubmitted turns", async (t) => {
  const prompts = [];
  let failTurn = false;
  const cfg = enabled((a) => {
    a.ownerIds = ["30000"];
    a.allow.users = ["30000", "30001"];
    a.subject.users = ["30001"];
    a.subject.groups = ["20000"];
  });
  const f = fixture(t, {
    cfg,
    run: async (p) => {
      if (p.conversation !== "@subject") return;
      prompts.push(p.prompt);
      p.saveSession({ id: "continuous-subject-s1", backend: "fixture" });
      if (failTurn) {
        throw new SessionPreparationFailure(Error("SYNTHETIC_NOT_SUBMITTED"));
      }
      if (prompts.length === 1) {
        await p.callTool("subject_log", {
          did: "searched",
          summary: "第一轮查了资料",
        });
      }
    },
  });
  const m = f.store.bind("agent-0");
  let seqTime = Date.parse("2026-11-02T08:00:00Z");
  f.runtime.clock = () => new Date(seqTime);
  const msg1 = m.append({
    dedupe: "subj-dedupe-1",
    conversation: "private:30001",
    kind: "message.received",
    body: "有空帮我看看攻略",
    senderId: "30001",
    occurredAt: new Date(seqTime).toISOString(),
  });
  m.identity.savePersonCard(
    {
      personId: "30001",
      call: "小新",
      body: "喜欢独立解谜游戏",
      evidence: [msg1.id],
    },
    { writtenIn: "private:30001", now: seqTime },
  );
  const noteA = m.identity.saveNote(
    {
      body: "未变笔记 A",
      evidence: [msg1.id],
      uncertainty: "还没定时间",
    },
    "group:20000",
    seqTime,
  );
  const noteB = m.identity.saveNote(
    {
      body: "待改笔记 B",
      evidence: [msg1.id],
      uncertainty: "等待对方回复",
    },
    "private:30001",
    seqTime + 1000,
  );
  const owed = m.identity.savePersonItem(
    {
      personId: "30001",
      kind: "promise",
      body: "答应查通关路线",
      evidence: [msg1.id],
    },
    { writtenIn: "private:30001", now: seqTime + 2000 },
  );
  m.identity.saveProject(
    {
      title: "独立游戏手记",
      why: "记录通关体会",
      progress: "建了目录",
      evidence: [msg1.id],
    },
    { now: seqTime + 3000 },
  );
  m.identity.saveProject(
    {
      title: "控制台共创故事",
      why: "和管理员接力写作",
      activity: {
        kind: "story-relay",
        mode: "console",
        participants: ["30000"],
        turn: "agent-0",
        pending: [],
      },
    },
    { now: seqTime + 4000 },
  );

  const parseMat = (prompt) =>
    JSON.parse(prompt.split("空闲时间素材：")[1].split("\n\n")[0]);

  // Turn 1 (fresh session): full materials and shared activity block are emitted.
  await f.runtime.wake("agent-0", "@subject");
  const mat1 = parseMat(prompts[0]);
  assert.equal(mat1.unchangedOmitted, undefined);
  assert.equal(mat1.openNotes.items.length, 2);
  assert.equal(mat1.projects.active.length, 1);
  assert.equal(mat1.owed.items.length, 1);
  assert.ok(mat1.reach.targets.some((x) => x.call === "小新"));
  assert.ok(mat1.explore.platforms);
  assert.match(prompts[0], /共同活动（/);

  // Turn 2 (continuation): only the new subject_log from Turn 1 is emitted; unchanged sections and shared activities are omitted.
  seqTime += 3600000;
  await f.runtime.wake("agent-0", "@subject");
  const mat2 = parseMat(prompts[1]);
  assert.equal(mat2.unchangedOmitted, true);
  assert.equal(mat2.lastLogs.length, 1);
  assert.equal(mat2.lastLogs[0].summary, "第一轮查了资料");
  assert.equal(mat2.openNotes, undefined);
  assert.equal(mat2.projects, undefined);
  assert.equal(mat2.owed, undefined);
  assert.equal(mat2.reach, undefined);
  assert.equal(mat2.explore, undefined);
  assert.doesNotMatch(prompts[1], /共同活动（/);
  assert.ok(prompts[1].length < prompts[0].length * 0.45);

  // Turn 3 (continuation with zero changes at all): compact placeholder notice.
  seqTime += 3600000;
  await f.runtime.wake("agent-0", "@subject");
  const mat3 = parseMat(prompts[2]);
  assert.equal(mat3.unchangedOmitted, true);
  assert.equal(mat3.lastLogs, undefined);
  assert.match(mat3.notice, /无新增变化/);

  // Mutate noteB and close owed promise, then fail Turn 4 before input submission -> Turn 5 must still deliver the delta.
  seqTime += 3600000;
  const closeMsg = m.append({
    dedupe: "subj-dedupe-close",
    conversation: "private:30001",
    kind: "message.received",
    body: "我自己通关啦，不用查了",
    senderId: "30001",
    occurredAt: new Date(seqTime).toISOString(),
  });
  m.identity.saveNote(
    {
      id: noteB.id,
      body: "已更新的笔记 B",
      evidence: [msg1.id, closeMsg.id],
      uncertainty: "对方已补充说明",
    },
    "private:30001",
    seqTime + 100,
  );
  m.identity.savePersonItem(
    {
      id: owed.id,
      personId: "30001",
      status: "dropped",
      outcome: "对方自己通关了",
      evidence: [closeMsg.id],
      expectedRevision: 1,
    },
    { writtenIn: "private:30001", now: seqTime + 200 },
  );

  failTurn = true;
  await f.runtime.wake("agent-0", "@subject");
  assert.equal(parseMat(prompts[3]).openNotes.items.length, 2);
  assert.equal(m.state("@subject").session?.id, "continuous-subject-s1");
  assert.equal(m.identity.list("session_history").length, 0);

  failTurn = false;
  await f.runtime.wake("agent-0", "@subject");
  const mat5 = parseMat(prompts[4]);
  assert.equal(mat5.openNotes.items.length, 2);
  const unchangedA = mat5.openNotes.items.find((x) => x.id === noteA.id);
  const updatedB = mat5.openNotes.items.find((x) => x.id === noteB.id);
  assert.deepEqual(unchangedA, {
    id: noteA.id,
    conversation: "group:20000",
    unchanged: true,
  });
  assert.equal(updatedB.body, "已更新的笔记 B");
  assert.deepEqual(mat5.owed, { items: [] });
  const updatedTarget = mat5.reach.targets.find(
    (x) => x.target === "private:30001",
  );
  const unchangedGroup = mat5.reach.targets.find(
    (x) => x.target === "group:20000",
  );
  assert.equal(updatedTarget.call, "小新");
  assert.deepEqual(unchangedGroup, {
    target: "group:20000",
    unchanged: true,
  });

  // Turn 6: once committed, those deltas are not re-sent again.
  seqTime += 3600000;
  await f.runtime.wake("agent-0", "@subject");
  const mat6 = parseMat(prompts[5]);
  assert.equal(mat6.openNotes, undefined);
  assert.equal(mat6.owed, undefined);
  assert.equal(mat6.reach, undefined);
});
