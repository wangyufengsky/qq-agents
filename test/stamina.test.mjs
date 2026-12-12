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
test("frequent reads keep the exact same recovery deadline and bounded ledger", (t) => {
  const f = setup(t, 0);
  for (let i = 1; i <= 96; i++) {
    f.advance(30000);
    assert.equal(f.status().readyAt, start + 48 * 60000);
  }
  assert.equal(f.status().amount, 8);
  assert.equal(f.status().changes.length, 1);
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
  assert.ok(f.r.subject.beginOpportunity(f.a));
  assert.equal(f.r.subject.reserveStamina(f.a, "world"), false);
  assert.equal(f.status().amount, 0);
  const s = new SubjectCoordinator(f.r);
  assert.equal(s.checkStatus(f.a).amount, 8);
  assert.equal(new SubjectCoordinator(f.r).checkStatus(f.a).amount, 8);
  for (const [names, cost] of [
    [["subject_log"], 4],
    [Array(6).fill("memory_search"), 8],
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
    const f = setup(t, 20, () => {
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
    assert.equal(f.status().amount, 20);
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
  assert.match(prompts.at(-1), /精力偏低/);
  assert.equal(f.status().amount, 6);
});
