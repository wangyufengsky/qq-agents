import test from "node:test";
import assert from "node:assert/strict";
import { config, fixture, context, sendReviewed } from "./helpers.mjs";
import { validateConfig } from "../src/core/config.mjs";
import { SubjectCoordinator } from "../src/core/subject.mjs";
import { SessionPreparationFailure } from "../src/backends/turn-failure.mjs";

const HOUR = 3600000,
  start = Date.UTC(2026, 0, 1, 22),
  id = "agent-0",
  scope = "@subject";
function setup(t, amount, run, rhythm = false) {
  const cfg = config(1);
  const role = cfg.agents[0];
  role.subject.enabled = true;
  if (rhythm)
    role.behavior.rhythm = {
      enabled: true,
      timezone: "UTC",
      sleep: { start: "23:00", end: "01:00" },
      wakeJitterMs: 0,
    };
  let now = start;
  const { runtime: r, store } = fixture(t, {
    cfg,
    clock: () => new Date(now),
    run,
  });
  const m = store.bind(id),
    a = r.agent(id);
  m.setState(scope, {
    nextCheckAt: start,
    checks: Array(24).fill(start),
    ...(amount != null && { stamina: { amount, lastRefillAt: start } }),
  });
  return {
    r,
    m,
    a,
    status: () => r.subject.checkStatus(a),
    advance: (ms) => {
      now += ms;
    },
    wake: () =>
      r.runTurn(id, scope, { reasons: [{ reason: "subject-opportunity" }] }),
  };
}
test("legacy checks survive migration without reducing initial stamina", (t) => {
  const cfg = config(1);
  const policy = cfg.agents[0].subject;
  delete policy.staminaTier;
  for (const [limit, tier] of [
    [6, "relaxed"],
    [24, "balanced"],
    [48, "energetic"],
  ]) {
    policy.maxChecksPerDay = limit;
    const next = validateConfig(cfg).agents[0].subject;
    assert.equal(next.staminaTier, tier);
    assert.ok(!("maxChecksPerDay" in next));
  }
  policy.staminaTier = "relaxed";
  assert.equal(validateConfig(cfg).agents[0].subject.staminaTier, "relaxed");
  const f = setup(t);
  assert.equal(f.status().amount, 100);
  assert.equal(f.m.state(scope).checks.length, 24);
});
test("lazy recovery unions overnight sleep with world and subject rest, including after restart", (t) => {
  const f = setup(t, 0, undefined, true);
  f.m.setState("@world", { worldRestUntil: start + HOUR / 2 });
  f.m.setState("@subject-rest", {
    rest: { start: start + HOUR / 4, until: start + HOUR * 1.5 },
  });
  const first = f.status();
  assert.equal(first.amount, 0);
  assert.equal(first.readyAt, start + 1152000);
  assert.equal(first.fullAt, start + 5.5 * HOUR);
  f.advance(2 * HOUR);
  assert.equal(f.status().recoveryMode, "sleeping");
  assert.equal(f.status().amount, 50);
  f.advance(2 * HOUR);
  const restarted = new SubjectCoordinator(f.r);
  const status = restarted.checkStatus(f.a);
  assert.equal(status.amount, 85);
  assert.equal(status.ratePerHour, 10);
  assert.equal(status.fullAt, first.fullAt);
  assert.deepEqual(
    status.changes.map((c) => c.delta),
    [75, 10],
  );
});
test("idle checks wait for 24 without moving the clock, but a due note uses 8", async (t) => {
  const prompts = [];
  const f = setup(t, 8, async ({ prompt }) => prompts.push(prompt));
  assert.equal(f.status().readyAt, start);
  assert.equal(f.status().nextEligibleAt, start + 96 * 60000);
  f.r.subject.tick();
  assert.equal(await f.wake(), undefined);
  assert.equal(f.m.state(scope).nextCheckAt, start);
  assert.equal(prompts.length, 0);
  f.m.setState(scope, { ...f.m.state(scope), nextCheckNote: "看花" });
  assert.equal(f.status().nextEligibleAt, start);
  await f.wake();
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /看花/);
  assert.equal(f.status().amount, 4);
  f.advance(2 * HOUR);
  await f.wake();
  assert.equal(prompts.length, 2);
  assert.equal(f.status().amount, 20);
});

test("choosing only rest in a real subject turn is free and keeps the hold until settlement", async (t) => {
  let offered;
  let held;
  const f = setup(t, 24, async ({ tools, callTool }) => {
    offered = tools.find((tool) => tool.name === "subject_rest")?.description;
    await callTool("subject_rest", { durationMs: HOUR, earlyWake: "none" });
    held = f.status().amount;
  });
  await f.wake();
  assert.equal(held, 16);
  assert.equal(f.status().amount, 24);
  assert.equal(f.status().changes.at(-1).delta, 0);
  assert.match(offered, /不消耗体力/);
  f.r.subject.tick();
  f.advance(HOUR);
  assert.equal(f.status().amount, 49);
});

test("a rest decision near full stamina only credits recovery up to the cap", (t) => {
  const f = setup(t, 98);
  assert.ok(f.r.subject.beginOpportunity(f.a));
  f.advance(HOUR);
  assert.equal(f.status().amount, 100);
  f.r.subject.settleStamina(f.a, [{ name: "subject_rest" }]);
  assert.equal(f.status().amount, 100);
  assert.deepEqual(
    f.status().changes.map((c) => [c.kind, c.delta]),
    [
      ["rest-choice", 0],
      ["awake", 2],
    ],
  );
});

test("rest never discounts other work or counts towards a heavy turn", (t) => {
  const f = setup(t, 50);
  for (const [names, cost] of [
    [["subject_log", "subject_rest"], 0],
    [["gaia_rest"], 0],
    [["gaia_observe", "memory_read", "gaia_rest"], 4],
    [["gaia_act", "gaia_rest"], 8],
    [["a", "b", "c", "d", "e", "subject_rest"], 8],
    [["a", "b", "c", "d", "e", "f", "subject_rest"], 12],
    [[], 4],
  ]) {
    f.m.setState(scope, { stamina: { amount: 50, lastRefillAt: start } });
    f.r.subject.reserveStamina(f.a, "world");
    f.r.subject.settleStamina(f.a, [
      ...names.map((name) => ({ name })),
      { name: "gaia_rest", ok: false },
      { name: "gaia_act", ok: false },
    ]);
    assert.equal(f.status().amount, 50 - cost, names.join(","));
  }
});

test("custom rates and prices apply to both scopes and a hold refunds its original amount after restart", async (t) => {
  const prompts = [];
  const f = setup(t, 12, async (p) => {
    prompts.push(p.prompt);
    await p.callTool("subject_rest", { durationMs: HOUR, earlyWake: "none" });
  });
  const rules = {
    idleEntry: 18,
    lightCost: 2,
    normalCost: 6,
    heavyCost: 9,
    rates: { awake: 12, rest: 30 },
  };
  const cfg = config(1);
  cfg.agents[0].subject.staminaRules = rules;
  f.a.subject.staminaRules = validateConfig(cfg).agents[0].subject.staminaRules;
  assert.equal(f.status().nextEligibleAt, start + HOUR / 2);
  f.advance(HOUR / 2);
  await f.wake();
  assert.match(
    prompts[0],
    /预扣 6 点.*清醒每小时恢复 12 点.*休息或睡眠每小时恢复 30 点.*例行检查需 18 点.*轻量查看消耗 2 点.*其他行动 6 点.*9 点/,
  );
  assert.equal(f.status().amount, 18);
  f.r.subject.tick();
  f.advance(HOUR);
  assert.equal(f.status().amount, 48);
  for (const [names, cost] of [
    [["gaia_observe"], 2],
    [["gaia_act"], 6],
    [["a", "b", "c", "d", "e", "f"], 9],
    [["gaia_rest"], 0],
  ]) {
    const before = f.status().amount;
    assert.ok(f.r.subject.reserveStamina(f.a, "world"));
    assert.equal(f.status().amount, before - 6);
    f.r.subject.settleStamina(
      f.a,
      names.map((name) => ({ name })),
    );
    assert.equal(f.status().amount, before - cost);
  }
  assert.ok(f.r.subject.reserveStamina(f.a, "world"));
  f.a.subject.staminaRules = { ...rules, normalCost: 7 };
  assert.equal(new SubjectCoordinator(f.r).checkStatus(f.a).amount, 31);
  for (const invalid of [
    { idleEntry: 5 },
    { normalCost: 0 },
    { heavyCost: 4 },
    { lightCost: 7 },
    { rates: { awake: 20, rest: 10 } },
  ]) {
    cfg.agents[0].subject.staminaRules = { ...rules, ...invalid };
    assert.throws(() => validateConfig(cfg));
  }
});

test("frequent reads keep the exact same recovery deadline and bounded ledger", (t) => {
  const f = setup(t, 0);
  for (let i = 1; i <= 96; i++) {
    f.advance(30000);
    assert.equal(f.status().readyAt, start + 48 * 60000);
  }
  assert.equal(f.status().amount, 8);
  assert.equal(f.status().changes.length, 1);
  assert.equal(f.r.subject.beginOpportunity(f.a), null);
  f.advance(96 * 60000);
  assert.equal(f.status().amount, 24);
  assert.ok(f.r.subject.beginOpportunity(f.a));
});
test("a deadline crossing bedtime uses both rates and waits for wake-up", (t) => {
  const f = setup(t, 0, undefined, true);
  f.advance(HOUR / 2);
  f.m.setState(scope, {
    nextCheckAt: start,
    stamina: { amount: 0, lastRefillAt: f.r.now() },
  });
  const s = f.status();
  assert.equal(s.readyAt, start + HOUR + 432000);
  assert.equal(s.nextEligibleAt, start + 3 * HOUR);
  f.advance(HOUR / 2);
  assert.equal(f.status().nextEligibleAt, start + 3 * HOUR);
});
test("subject rest works with inbox off, starts after the turn and earns nothing instantly", async (t) => {
  const f = setup(t, 10);
  assert.equal(f.a.subject.inboxEnabled, false);
  f.m.setState(scope, { ...f.m.state(scope), nextCheckAt: start + 2 * HOUR });
  const tools = f.r.toolsFor(f.a, scope);
  assert.ok(tools.includes("subject_rest"));
  assert.ok(!tools.includes("subject_inbox_list"));
  await f.r.callTool(context(f.r, id, scope), "subject_rest", {
    durationMs: HOUR,
    earlyWake: "none",
  });
  f.r.subject.tick();
  assert.equal(f.status().amount, 10);
  assert.equal(f.status().recoveryMode, "resting");
  f.advance(HOUR);
  f.r.subject.tick();
  assert.equal(f.status().amount, 35);
});
test("one atomic hold across scopes, interrupted holds refund once, duplicate actions coalesce", (t) => {
  const f = setup(t, 8);
  f.m.setState(scope, { ...f.m.state(scope), nextCheckNote: "看花" });
  assert.ok(f.r.subject.beginOpportunity(f.a));
  assert.equal(f.r.subject.reserveStamina(f.a, "world"), false);
  assert.equal(f.status().amount, 0);
  const s = new SubjectCoordinator(f.r);
  assert.equal(s.checkStatus(f.a).amount, 8);
  assert.equal(new SubjectCoordinator(f.r).checkStatus(f.a).amount, 8);
  for (const [names, cost] of [
    [["subject_log"], 4],
    [Array(6).fill("memory_search"), 4],
    [Array(6).fill("gaia_act"), 8],
    [["a", "b", "c", "d", "e", "f"], 12],
  ]) {
    f.m.setState(scope, { stamina: { amount: 50, lastRefillAt: start } });
    assert.ok(s.reserveStamina(f.a, "world"));
    s.settleStamina(
      f.a,
      names.map((name) => ({ name })),
    );
    assert.equal(f.status().amount, 50 - cost);
    assert.equal(f.status().changes.at(-1).delta, -cost);
  }
});
for (const stage of ["setup", "not-submitted", "failed", "no-ack"]) {
  test("idle failure refunds the full hold: " + stage, async (t) => {
    const f = setup(t, 24, () => {
      throw Error("fixture-failure");
    });
    if (stage === "setup")
      t.mock.method(f.r, "makeContext", () => {
        throw Error("fixture-setup");
      });
    if (stage === "not-submitted" || stage === "no-ack")
      f.r.backendConnections.adapter(f.a).run = async () => {
        if (stage === "not-submitted")
          throw new SessionPreparationFailure(Error("fixture-preflight"));
      };
    if (stage === "setup") await assert.rejects(f.wake(), /fixture-setup/);
    else await f.wake();
    assert.equal(f.status().amount, 24);
    assert.deepEqual(
      f.status().changes.map((c) => c.delta),
      [-8, 8],
    );
    assert.equal(f.status().changes.at(-1).kind, "refund");
  });
}
test("zero stamina permits group and private replies with no fatigue hint and no forced sleep", async (t) => {
  const prompts = [];
  const f = setup(t, 0, async (p) => {
    prompts.push(p.prompt);
    if (p.conversation !== scope)
      await sendReviewed((args) => p.callTool("qq_send", args), {
        requestId: "fixture-stamina-" + prompts.length,
        text: "收到",
      });
  });
  assert.equal(f.status().state, "depleted");
  assert.equal(f.status().recoveryMode, "awake");
  assert.equal(await f.wake(), undefined);
  for (const conversation of ["group:20000", "private:30000"]) {
    assert.equal((await f.r.wake(id, conversation)).status, "sent");
    assert.equal(f.status().amount, 0);
  }
  assert.equal(prompts.length, 2);
  assert.deepEqual(
    f.r.transports.get("qq-0").sent.map((x) => x.conversation),
    ["group:20000", "private:30000"],
  );
  for (const prompt of prompts)
    assert.doesNotMatch(prompt, /体力|精力偏低|stamina/i);
  f.advance(HOUR);
  await f.wake();
  assert.equal(prompts.length, 2);
  f.m.setState(scope, { ...f.m.state(scope), nextCheckNote: "看花" });
  await f.wake();
  assert.match(
    prompts.at(-1),
    /当前体力 10.0\/100.*预扣 8 点.*清醒每小时恢复 10 点.*休息或睡眠每小时恢复 25 点/,
  );
  assert.doesNotMatch(prompts.at(-1), /精力偏低/);
  assert.equal(f.status().amount, 6);
});
