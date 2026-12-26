import { seedRuntimeGenesisPlant } from "./fixtures/gaia-genesis-plant.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { beginRoleRest } from "../src/core/role-rest.mjs";
import { GaiaLife } from "../src/gaia/life.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, fixture, raw, settle } from "./helpers.mjs";

const id = "agent-0";
const qq = "group:20000";
const subject = "@subject";
const mention = (messageId) =>
  raw(messageId, {
    message: [
      { type: "at", data: { qq: "10000" } },
      { type: "text", data: { text: "现在聊聊" } },
    ],
  });

function setup(t, run = async () => {}, { lateReply = false } = {}) {
  const cfg = config(1);
  cfg.gaia = { avatarRoles: [id], lifeEnabled: true };
  cfg.agents[0].tools.push(...GAIA_TOOLS);
  cfg.agents[0].behavior.batchWindowMs = 2000;
  cfg.agents[0].behavior.batchMaxMs = 5000;
  if (lateReply) {
    cfg.agents[0].behavior.rhythm = {
      ...cfg.agents[0].behavior.rhythm,
      enabled: true,
      timezone: "UTC",
      sleep: { start: "02:00", end: "07:00" },
      lateReply: { probability: 1, minMs: 60_000, maxMs: 60_000 },
    };
  }
  cfg.agents[0].subject.enabled = true;
  cfg.agents[0].subject.inboxEnabled = true;
  cfg.agents[0].subject.offlineReview = false;
  const { runtime, store } = fixture(t, { cfg, run });
  let time = 100;
  runtime.clock = () => new Date(time);
  runtime.initializeRuntime();
  seedRuntimeGenesisPlant(runtime);
  const agent = runtime.agent(id);
  runtime.backendConnections.adapter(agent);
  const memory = store.bind(id);
  runtime.gaiaLife.tick(agent);
  const advance = (ms) => {
    time += ms;
    runtime.syncGaia();
    runtime.gaiaLife.tick(agent);
  };
  const offer = () => runtime.gaiaLife.next(agent)?.id;
  const state = () => memory.state("@gaia-life");
  return { runtime, store, agent, memory, advance, offer, state };
}

test("an eligible world wake reaches the existing subject while QQ is offline", async (t) => {
  const submitted = [];
  const f = setup(t, (params) => {
    submitted.push(params.prompt);
  });
  f.runtime.transports.get(f.agent.connectionId).close();
  assert.equal(f.agent.subject.offlineReview, undefined);
  f.advance(1000);
  const candidateId = f.offer();
  assert.ok(candidateId);
  f.runtime.subject.tick();
  await settle(f.runtime);
  assert.equal(submitted.length, 1);
  assert.match(submitted[0], /附近的世界有了变化/);
  assert.equal(
    f.state().queue.find(({ id }) => id === candidateId).status,
    "presented",
  );
  assert.equal(f.memory.state("@subject").stamina.amount, 96);
  assert.equal(
    f.store.db
      .prepare("SELECT count(*) AS n FROM events WHERE kind='gaia.experience'")
      .get().n,
    0,
  );
});

test("a due subject note reaches the model with a world wake and charges once", async (t) => {
  const seen = [];
  const f = setup(t, (params) => seen.push(params.prompt));
  const note = "花开时读回自己的画稿";
  f.runtime.subject.scheduleNextWake(f.runtime.makeContext(id, subject), {
    minutes: 10,
    note,
  });
  f.advance(600000);
  const candidateId = f.offer();
  assert.ok(candidateId);
  f.runtime.subject.tick();
  await settle(f.runtime);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /花开时读回自己的画稿/);
  assert.match(seen[0], /附近的世界有了变化/);
  assert.equal(
    f.state().queue.find((item) => item.id === candidateId).status,
    "presented",
  );
  assert.equal(f.memory.state(subject).stamina.amount, 96);
  assert.equal(f.memory.state(subject).nextCheckNote, undefined);
  assert(f.memory.state(subject).nextCheckAt > f.runtime.now());
});

test("an inbound message coalesced after reservation outranks Life even if its batch is delayed", async (t) => {
  const f = setup(t, undefined, { lateReply: true });
  f.advance(1000);
  const candidateId = f.offer();
  assert.ok(candidateId);
  f.memory.setState(subject, {
    ...f.memory.state(subject),
    checks: [100],
    nextCheckAt: 101,
    nextCheckNote: "回到自己的花册",
  });
  await f.runtime.ingest(f.agent.connectionId, raw(1));
  const previousWake = f.memory.state(qq).pendingWakes[0];
  assert.equal(previousWake.reason, "message");
  assert(f.memory.state(qq).wakeDueAt > f.runtime.now() + 50_000);
  let submitted = false;
  let fenced = false;
  f.runtime.backends.get(id).run = async (params) => {
    await f.runtime.ingest(f.agent.connectionId, raw(2));
    const pending = f.memory.state(qq);
    assert.equal(pending.pendingWakes.length, 1);
    assert.equal(pending.pendingWakes[0].reason, "message");
    assert(pending.pendingWakes[0].seq > previousWake.seq);
    assert(pending.wakeDueAt > f.runtime.now() + 50_000);
    try {
      await params.beforeInputSubmitted();
      submitted = true;
      params.onInputSubmitted();
    } catch (error) {
      fenced = true;
      throw error;
    }
  };
  await f.runtime.runTurn(id, subject, {
    reasons: [{ reason: "gaia-life", candidateId }],
  });
  assert.equal(fenced, true);
  assert.equal(submitted, false);
  assert.deepEqual(f.memory.state(subject).checks, [100]);
  assert.equal(f.memory.state(subject).stamina.amount, 100);
  assert.equal(f.memory.state(subject).nextCheckAt, 101);
  assert.equal(f.memory.state(subject).nextCheckNote, "回到自己的花册");
  assert.equal(f.memory.state(subject).gaiaLifeBudget, undefined);
  assert.ok(f.state().queue.some(({ status }) => status === "pending"));
  assert.ok(!f.state().queue.some(({ status }) => status === "presented"));
});

test("QQ input still in normal debounce takes priority before Life reserves budget", async (t) => {
  let calls = 0;
  const f = setup(t, () => {
    calls++;
  });
  f.advance(1000);
  await f.runtime.ingest(f.agent.connectionId, mention(1));
  const queued = f.memory.state(qq);
  assert.equal(queued.pendingWakes[0].reason, "mention");
  assert.equal(queued.wakeDueAt, f.runtime.now() + 2000);
  const candidateId = f.offer();
  assert.ok(candidateId);
  await f.runtime.runTurn(id, subject, {
    reasons: [{ reason: "gaia-life", candidateId }],
  });
  assert.equal(calls, 0);
  assert.equal(
    f.state().queue.find(({ id }) => id === candidateId).status,
    "pending",
  );
  assert.deepEqual(f.memory.state(subject).checks ?? [], []);
});

test("an older rhythm-delayed QQ batch alone does not block world input", async (t) => {
  let calls = 0;
  const f = setup(
    t,
    () => {
      calls++;
    },
    { lateReply: true },
  );
  f.advance(1000);
  await f.runtime.ingest(f.agent.connectionId, raw(1));
  f.advance(10_000);
  const deferred = f.memory.state(qq);
  assert.equal(deferred.wakeDueAt, deferred.rhythmLateUntil);
  assert(deferred.wakeDueAt > f.runtime.now() + 40_000);
  const candidateId = f.offer();
  await f.runtime.runTurn(id, subject, {
    reasons: [{ reason: "gaia-life", candidateId }],
  });
  assert.equal(calls, 1);
  assert.equal(
    f.state().queue.find(({ id }) => id === candidateId).status,
    "presented",
  );
  assert.equal(f.memory.state(qq).pendingWakes.length, 1);
});

test("role-selected rest defers life candidates without waking early", async (t) => {
  let calls = 0;
  const f = setup(t, () => {
    calls++;
  });
  beginRoleRest(f.runtime, f.agent, { durationMs: 60_000, earlyWake: "never" });
  f.runtime.subject.tick();
  f.advance(1000);
  assert.ok(f.offer());
  f.runtime.subject.tick();
  await settle(f.runtime);
  assert.equal(calls, 0);
  f.advance(60_000);
  f.runtime.subject.tick();
  await settle(f.runtime);
  assert.equal(calls, 1);
});

test("uncertain provider submission survives a Life restart without repeat delivery", async (t) => {
  const f = setup(t);
  f.advance(1000);
  const candidateId = f.offer();
  assert.ok(candidateId);
  f.memory.setState(subject, {
    ...f.memory.state(subject),
    nextCheckAt: f.runtime.now(),
    nextCheckNote: "核对雨后的花圃",
  });
  let entered = 0;
  f.runtime.backends.get(id).run = async (params) => {
    entered++;
    await params.beforeInputSubmitted();
    throw Error("fixture-provider-disconnected");
  };
  await f.runtime.runTurn(id, subject, {
    reasons: [{ reason: "gaia-life", candidateId }],
  });
  assert.equal(entered, 1);
  assert.equal(f.memory.state(subject).nextCheckNote, "核对雨后的花圃");
  assert.equal(f.memory.state(subject).stamina.amount, 100);
  assert.equal(f.memory.state(subject).gaiaLifeBudget, undefined);
  assert.equal(
    f.state().queue.find(({ id }) => id === candidateId)?.status,
    "unknown",
  );
  f.runtime.gaiaLife = new GaiaLife(f.runtime);
  f.runtime.gaiaLife.tick(f.agent);
  assert.equal(f.offer(), undefined);
  assert.equal(
    f.state().queue.find(({ id }) => id === candidateId)?.status,
    "unknown",
  );
});

test("a failed inference budget write rolls back the world opportunity reservation", (t) => {
  const f = setup(t);
  f.advance(1000);
  const candidateId = f.offer();
  assert.ok(candidateId);
  f.store.db.exec(`CREATE TRIGGER fail_budget BEFORE INSERT ON runtime
    WHEN NEW.conversation='@subject' BEGIN SELECT RAISE(ABORT,'budget write failed'); END`);
  assert.throws(
    () => f.runtime.subject.beginLife(f.agent, candidateId),
    /budget write failed/,
  );
  assert.equal(f.offer(), candidateId);
  f.store.db.exec("DROP TRIGGER fail_budget");
  assert.equal(
    f.runtime.subject.beginLife(f.agent, candidateId)?.id,
    candidateId,
  );
  assert.equal(f.memory.state(subject).stamina.amount, 92);
});

test("Life refunds and requeues a known reservation when context creation fails", async (t) => {
  const f = setup(t);
  f.advance(1000);
  const candidateId = f.offer();
  assert.ok(candidateId);
  const original = f.runtime.makeContext.bind(f.runtime);
  f.runtime.makeContext = () => {
    throw Error("synthetic context preparation failure");
  };
  await assert.rejects(
    f.runtime.runTurn(id, subject, {
      reasons: [{ reason: "gaia-life", candidateId }],
    }),
    /synthetic context preparation failure/,
  );
  f.runtime.makeContext = original;
  assert.equal(f.memory.state(subject).stamina.amount, 100);
  assert.equal(f.memory.state(subject).gaiaLifeBudget, undefined);
  assert.equal(
    f.state().queue.some(({ status }) => status === "reserved"),
    false,
  );
  assert.equal(f.offer(), undefined);
  f.advance(30_000);
  const retry = f.offer();
  assert.ok(retry);
  assert.notEqual(retry, candidateId);
  assert.equal(f.runtime.subjectExecution.busy(id), false);
});
