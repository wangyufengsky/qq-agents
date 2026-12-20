import { seedRuntimeGenesisPlant } from "./fixtures/gaia-genesis-plant.mjs";
import { randomUUID } from "node:crypto";
import { createDesktopRoomHost } from "../src/home/desktop-host.mjs";
import { PORCH } from "../src/gaia/resident-signals.mjs";
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { SessionPreparationFailure } from "../src/backends/turn-failure.mjs";
import { ConfigStore } from "../src/core/config.mjs";
import { Runtime } from "../src/core/runtime.mjs";
import { WORLD } from "../src/core/world-scope.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { config, settle, temp } from "./helpers.mjs";

const agentId = "agent-0";
const peer = "agent-1";
const day = 24 * 60 * 60_000;

function fixture(
  t,
  run,
  {
    desktop = false,
    lifeTool = false,
    privateRooms = false,
    maxTurns,
    refreshMinutes,
  } = {},
) {
  const root = temp(t);
  const cfg = config(2);
  cfg.gaia = {
    ...cfg.gaia,
    avatarRoles: [agentId, peer],
    lifeEnabled: true,
    lifeRoles: { [agentId]: "world" },
  };
  if (privateRooms) {
    cfg.gaia.lifeRoles[agentId] = "subject";
    cfg.agents[0].subject.enabled = true;
    cfg.agents[0].tools.push("gaia_act");
  }
  if (lifeTool) cfg.agents[0].tools.push("gaia_observe");
  cfg.agents[1].paused = true;
  cfg.desktopHome.enabled = desktop;
  if (maxTurns !== undefined) cfg.desktopHome.maxTurns = maxTurns;
  if (refreshMinutes !== undefined)
    cfg.desktopHome.refreshMinutes = refreshMinutes;
  let now = Date.UTC(2026, 7, 5, 10);
  const memoryFile = path.join(root, "memory.sqlite");
  let memory = new MemoryStore(memoryFile);
  const configStore = new ConfigStore(path.join(root, "config.json"), cfg);
  let runtime;
  function start() {
    runtime = new Runtime({
      memory,
      configStore,
      ...(desktop && { createDesktopHost: createDesktopRoomHost }),
      clock: () => new Date(now),
      backendFactory: () => ({ run, async cancel() {}, async close() {} }),
    });
    runtime.initializeRuntime();
    return runtime;
  }
  t.after(async () => {
    await runtime?.close();
    memory.close();
  });
  start();
  return {
    get memory() {
      return memory.bind(agentId);
    },
    get runtime() {
      return runtime;
    },
    get now() {
      return now;
    },
    advance(ms) {
      now += ms;
    },
    async restart() {
      await runtime.close();
      memory.close();
      memory = new MemoryStore(memoryFile);
      return start();
    },
  };
}

async function dispatch(f) {
  f.runtime.worldResidents.tick();
  await settle(f.runtime);
}

function publish(f, id, text) {
  const world = f.runtime.gaia.worldFor(peer);
  return world.publishResidentSpeech(world.residentPresence(peer), {
    requestId: id,
    text,
  });
}

function submit(params) {
  const extra = params.appendPrompt?.() ?? "";
  params.onInputSubmitted?.();
  return extra;
}

test("a private-room knock persists until input submission and uses the ordinary world budget", async (t) => {
  const prompts = [];
  let attempts = 0;
  let interrupt = false;
  const f = fixture(
    t,
    async (params) => {
      attempts++;
      await params.beforeInputSubmitted?.();
      const prompt = params.appendPrompt?.();
      if (interrupt) {
        assert.match(
          prompt,
          /"guestAgentId":"agent-1","knockId":"[0-9a-f]{64}"/,
        );
        assert.equal(
          f.runtime.gaia.worldFor(agentId).roomKnocks(agentId, true).length,
          1,
        );
        throw new SessionPreparationFailure(
          Error("fixture-submission-withheld"),
        );
      }
      params.onInputSubmitted?.();
      prompts.push(prompt);
    },
    { privateRooms: true, maxTurns: 2, refreshMinutes: 1 },
  );
  const move = (id, target, requestId) => {
    const view = f.runtime.gaia.observeFor(id);
    return f.runtime.gaia.actFor(id, {
      action: "move",
      target,
      requestId,
      expectedVersion: view.avatar.version,
    });
  };
  const mode = (mode, requestId) =>
    f.runtime.gaia.actFor(agentId, { action: "room.door", mode, requestId });
  const world = () => f.runtime.gaia.worldFor(agentId);
  const pending = () =>
    world()
      .roomKnocks(agentId, true)
      .map(({ requestId }) => requestId);
  move(peer, "hall", "guest-in-hall");
  move(agentId, "hall", "host-in-hall");
  const room = f.runtime.gaia
    .observeFor(agentId)
    .exits.find(({ ownerAgentId }) => ownerAgentId === agentId).id;
  assert.equal(move(agentId, room, "host-enters").status, "succeeded");
  await dispatch(f);
  assert.equal(attempts, 1);
  assert.equal(mode("knock", "select-knock").status, "succeeded");
  assert.equal(move(peer, room, "invalid-door").status, "pending");
  assert.equal(mode("dnd", "invalidate-knock").status, "succeeded");
  assert.equal(mode("knock", "select-knock-again").status, "succeeded");
  assert.equal(move(peer, room, "invalid-position").status, "pending");
  assert.equal(move(peer, "garden", "guest-walks").status, "succeeded");
  assert.equal(move(peer, "hall", "guest-returns").status, "succeeded");
  assert.equal(move(peer, room, "invalid-generation").status, "pending");
  // Simulate an old pending row in a restored checkpoint after its resident changed.
  world()
    .db.prepare("UPDATE private_room_knocks SET guest_generation='old-guest'")
    .run();
  await f.restart();
  assert.deepEqual(pending(), []);
  f.advance(7000);
  f.memory.setState("@subject", {});
  await dispatch(f);
  assert.equal(attempts, 1);
  assert.equal(move(peer, room, "persisted-knock").status, "pending");
  const setParticipation = async (enabled) => {
    const next = structuredClone(f.runtime.config);
    next.gaia.lifeEnabled = enabled;
    await f.runtime.changeConfig(next, f.runtime.configStore.revision);
  };
  await setParticipation(false);
  await dispatch(f);
  assert.equal(attempts, 1);
  assert.deepEqual(pending(), ["persisted-knock"]);
  await setParticipation(true);
  f.memory.setState("@subject", {
    stamina: { amount: 0, lastRefillAt: f.now },
  });
  await dispatch(f);
  assert.equal(attempts, 1);
  assert.deepEqual(pending(), ["persisted-knock"]);
  f.memory.setState("@subject", {});
  f.memory.setState(WORLD, { ...f.memory.state(WORLD), worldBudgetUsed: 2 });
  await dispatch(f);
  assert.equal(attempts, 1);
  assert.deepEqual(pending(), ["persisted-knock"]);

  // Upgrade an early v11 database with an actual pending row.
  world().db.exec("ALTER TABLE private_room_knocks DROP COLUMN presented");
  await f.restart();
  assert.equal(
    world().db.prepare("PRAGMA user_version").get().user_version,
    11,
  );
  f.advance(60_000);
  interrupt = true;
  await dispatch(f);
  assert.equal(attempts, 2);
  assert.equal(prompts.length, 1);
  assert.deepEqual(pending(), ["persisted-knock"]);
  assert.equal(f.memory.state("@subject").stamina.amount, 100);
  await f.restart();
  interrupt = false;
  f.advance(7000);
  await dispatch(f);
  assert.equal(attempts, 3);
  assert.equal(prompts.length, 2);
  assert.match(
    prompts[1],
    /"kind":"room-knock","guests":\[\{"guestAgentId":"agent-1","knockId":"[0-9a-f]{64}"\}\]/,
  );
  assert.equal(f.memory.state("@subject").stamina.amount, 96);
  assert.deepEqual(pending(), []);
  assert.equal(world().roomKnocks(agentId).length, 1);
  assert.equal(move(peer, room, "persisted-knock").status, "pending");
  await f.restart();
  f.memory.setState("@subject", {});
  for (let i = 0; i < 3; i++) {
    f.advance(60_000);
    await dispatch(f);
  }
  assert.equal(attempts, 3);
  assert.deepEqual(pending(), []);
});

test("a quiet world waits for 24, but speech reaches a resident at 8 and rest alone is free", async (t) => {
  const inputs = [];
  const f = fixture(t, async (params) => {
    await params.beforeInputSubmitted?.();
    inputs.push({
      signal: submit(params),
      prompt: params.prompt,
      description: params.tools.find((t) => t.name === "gaia_rest")
        ?.description,
    });
    await params.callTool("gaia_rest", { minutes: 30 });
  });
  f.runtime.worldResidents.tick();
  f.memory.setState("@subject", {
    stamina: { amount: 8, lastRefillAt: f.now },
  });
  f.memory.setState(WORLD, {
    ...f.memory.state(WORLD),
    worldAutonomyAt: f.now,
  });
  await dispatch(f);
  assert.equal(inputs.length, 0);
  assert.equal(f.memory.state(WORLD).worldAutonomyAt, f.now);
  publish(f, "low-energy", "fresh signal");
  await dispatch(f);
  assert.equal(inputs.length, 1);
  assert.match(inputs[0].signal, /fresh signal/);
  assert.match(inputs[0].description, /不消耗体力/);
  assert.match(inputs[0].prompt, /当前体力 8.0\/100/);
  assert.equal(f.memory.state("@subject").stamina.amount, 8);
  assert.equal(f.memory.state(WORLD).worldRestUntil, f.now + 30 * 60000);
  f.advance(30 * 60000);
  await dispatch(f);
  assert.equal(inputs.length, 1);
  f.advance(21 * 60000);
  await dispatch(f);
  assert.equal(inputs.length, 2);
  assert.equal(f.memory.state("@subject").stamina.amount, 24);
  assert.match(inputs[1].prompt, /上次自主活动消耗 0 点/);
  const logs = f.memory.db
    .prepare(
      "SELECT value FROM model_turns WHERE json_extract(value,'$.conversation')='@world'",
    )
    .all()
    .map((row) => JSON.parse(row.value));
  assert.equal(
    logs
      .flatMap((log) => log.toolCalls)
      .filter((c) => c.gaia?.choice === "rest").length,
    2,
  );
});

test("garden autonomy shares the subject's durable stamina and coalesces after refill", async (t) => {
  const inputs = [];
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = fixture(t, async (params) => {
    await params.beforeInputSubmitted?.();
    const prompt = submit(params);
    inputs.push(prompt);
    if (prompt.includes("budget-flower-one")) {
      entered.resolve();
      await release.promise;
    }
  });
  t.after(() => release.resolve());
  f.memory.setState("@subject", {
    nextCheckAt: f.now,
    nextCheckNote: "看花",
    stamina: { amount: 8, lastRefillAt: f.now },
  });
  assert.ok(f.runtime.subject.beginOpportunity(f.runtime.agent(agentId)));
  f.runtime.subject.settleStamina(f.runtime.agent(agentId), [
    { name: "gaia_act" },
  ]);
  const priorCheck = f.now;
  await dispatch(f);
  for (let i = 0; i < 3; i++) {
    f.advance(10 * 60_000);
    await dispatch(f);
  }
  assert.deepEqual(inputs, []);

  f.runtime.worldResidents.wake(agentId, {
    kind: "owner-pet",
    eventId: "manual-one",
  });
  f.runtime.worldResidents.wake(agentId, {
    kind: "owner-move",
    eventId: "manual-two",
  });
  await dispatch(f);
  assert.equal(inputs.length, 1);
  assert.match(inputs[0], /manual-one/);
  assert.match(inputs[0], /manual-two/);
  assert.equal(f.memory.state("@subject").stamina.amount, 0);

  publish(f, "budget-first", "budget-flower-one");
  publish(f, "budget-second", "budget-flower-two");
  await f.restart();
  f.advance(10 * 60_000);
  await dispatch(f);
  assert.equal(inputs.length, 1);
  f.advance(priorCheck + 3600000 - f.now);
  f.runtime.worldResidents.tick();
  await entered.promise;
  f.runtime.worldResidents.tick();
  release.resolve();
  await settle(f.runtime);
  assert.equal(inputs.length, 2);
  assert.match(inputs[1], /budget-flower-one/);
  assert.match(inputs[1], /budget-flower-two/);
  assert.equal(f.memory.state("@subject").stamina.amount, 6);
  await f.restart();
  f.advance(10 * 60_000);
  await dispatch(f);
  assert.equal(inputs.length, 2);
});

test("failed world turns refund stamina without replaying uncertain delivery across restart", async (t) => {
  let attempted = 0;
  const f = fixture(t, async (params) => {
    if (++attempted === 1)
      throw new SessionPreparationFailure(Error("fixture-before-input"));
    await params.beforeInputSubmitted?.();
    params.appendPrompt?.();
    throw Error("fixture-uncertain-input");
  });
  publish(f, "budget-uncertain", "Keep my position in the mailbox");
  await dispatch(f);
  assert.equal(attempted, 1);
  assert.equal(f.memory.state("@subject").stamina.amount, 100);
  f.advance(6000);
  await dispatch(f);
  assert.equal(attempted, 2);
  assert.equal(f.memory.state("@subject").stamina.amount, 100);
  const resident = f.runtime.gaia.worldFor(agentId).residentPresence(agentId);
  assert.deepEqual(
    f.runtime.gaia
      .worldFor(agentId)
      .pendingResidentSignals(agentId, resident.generation).heard,
    [],
  );
  await f.restart();
  f.advance(60_000);
  await dispatch(f);
  assert.equal(attempted, 2);
  assert.equal(f.memory.state(WORLD).worldBudgetUsed, 1);
});

for (const mode of ["touch", "speech", "both"]) {
  test(`administrator ${mode} wakes a resting resident once without ending its planned rest`, async (t) => {
    const prompts = [];
    const f = fixture(
      t,
      async (params) => {
        await params.beforeInputSubmitted?.();
        prompts.push(submit(params));
        if (prompts.length === 1)
          await params.callTool("gaia_rest", { minutes: 20 });
      },
      { desktop: true },
    );
    const host = f.runtime.desktopVisits;
    const world = f.runtime.gaia.worldFor(agentId);
    const walk = world
      .observe(agentId)
      .availableActions.find(
        ({ action, target }) => action === "move" && target === PORCH,
      );
    world.act(agentId, { ...walk, requestId: randomUUID() });
    const client = randomUUID();
    const command = (action, data, options) =>
      host.command({ client, action, data }, options);
    const {
      worldDoor: { connectionId, version },
    } = command("sync", true, { worldDoorProtocol: 1 });
    command("door-mode", { connectionId, version, mode: "always" });
    const requestId = randomUUID();
    host.worldDoor.request(agentId, { requestId, kind: "enter" });
    command("world-door-confirm", {
      requestId,
      connectionId,
      version: version + 1,
    });
    await dispatch(f);
    const restUntil = f.memory.state(WORLD).worldRestUntil;
    assert.equal(restUntil, f.now + 20 * 60_000);
    const pet = { kind: "pet", eventId: "rest-pet-fixture" };
    const speech = {
      requestId: randomUUID(),
      connectionId,
      text: "rest-speech-fixture",
    };
    const interaction = () => {
      if (mode !== "speech")
        assert.equal(
          host.ownerEvent(agentId, host.live.visits.get(agentId), pet),
          true,
        );
      if (mode !== "touch") command("send", speech);
    };
    interaction();
    await dispatch(f);
    assert.equal(prompts.length, 1, "interaction cooldown still applies");
    f.advance(6000);
    await dispatch(f);
    assert.equal(prompts.length, 2);
    assert.equal(prompts[1].includes("rest-pet-fixture"), mode !== "speech");
    assert.equal(prompts[1].includes("rest-speech-fixture"), mode !== "touch");
    assert.equal(f.memory.state(WORLD).worldRestUntil, restUntil);
    interaction();
    f.advance(6000);
    await dispatch(f);
    assert.equal(prompts.length, 2, "native retries do not wake again");
    f.advance(10 * 60_000);
    await dispatch(f);
    assert.equal(prompts.length, 2, "ordinary autonomy still waits");
    assert.equal(f.memory.state(WORLD).worldRestUntil, restUntil);
  });
}

test("a coalesced Gaia Life candidate and a resident utterance spend stamina once", async (t) => {
  const seen = [];
  const f = fixture(
    t,
    async (params) => {
      await params.beforeInputSubmitted?.();
      seen.push(params.prompt + submit(params));
    },
    { lifeTool: true },
  );
  seedRuntimeGenesisPlant(f.runtime);
  const agent = f.runtime.agent(agentId);
  f.runtime.gaiaLife.tick(agent);
  f.advance(1000);
  f.runtime.syncGaia();
  f.runtime.gaiaLife.tick(agent);
  const candidate = f.runtime.gaiaLife.next(agent);
  assert.ok(candidate);
  publish(f, "with-life-candidate", "garden utterance for coalescence");
  await dispatch(f);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /附近的世界有了变化/);
  assert.match(seen[0], /garden utterance for coalescence/);
  assert.equal(f.memory.state("@subject").stamina.amount, 96);
  assert.equal(
    f.memory.state("@gaia-life").queue.find(({ id }) => id === candidate.id)
      ?.status,
    "presented",
  );
});

function hearing(prompt) {
  const line = prompt.split("\n").find((part) => part.startsWith('{"venue":'));
  assert.ok(line, "missing world opening");
  return JSON.parse(line).heard;
}

function move(world, target, requestId) {
  const action = world
    .observe(agentId)
    .availableActions.find(
      (entry) => entry.action === "move" && entry.target === target,
    );
  assert.ok(action, target);
  const receipt = world.act(agentId, { ...action, requestId });
  assert.equal(receipt.status, "succeeded");
}

function openRoom(f, world) {
  move(world, PORCH, "walk-to-porch");
  const host = f.runtime.desktopVisits;
  const client = randomUUID();
  const command = (action, data, options) =>
    host.command({ client, action, data }, options);
  const {
    worldDoor: { connectionId, version },
  } = command("sync", true, { worldDoorProtocol: 1 });
  command("door-mode", { connectionId, version, mode: "always" });
  const requestId = randomUUID();
  host.worldDoor.request(agentId, { requestId, kind: "enter" });
  command("world-door-confirm", {
    requestId,
    connectionId,
    version: version + 1,
  });
  return {
    say(text) {
      const receipt = command("send", {
        requestId: randomUUID(),
        connectionId,
        text,
      }).worldReceipt;
      assert.equal(receipt?.status, "succeeded");
      return receipt;
    },
  };
}

function signalStates(world) {
  return world.db
    .prepare(
      `SELECT event_seq AS eventSeq,state FROM resident_signals
      WHERE listener_agent=? AND event_seq IN (SELECT event_seq FROM resident_speech)
      ORDER BY event_seq`,
    )
    .all(agentId)
    .map(({ eventSeq, state }) => ({ eventSeq, state }));
}

function heardArchive(f) {
  return f.memory.db
    .prepare(
      `SELECT json_extract(payload,'$.eventSeq') AS eventSeq,body FROM events
      WHERE agent_id=? AND conversation=? AND kind='gaia.heard' ORDER BY seq`,
    )
    .all(agentId, WORLD)
    .map(({ eventSeq, body }) => ({ eventSeq, body }));
}

for (const backlog of [0, 12, 51]) {
  test(`administrator speech alone bypasses rest and exhausted quota behind ${backlog} garden utterances`, async (t) => {
    const turns = [];
    const f = fixture(
      t,
      async (params) => {
        await params.beforeInputSubmitted?.();
        turns.push(hearing(submit(params)));
      },
      { desktop: true },
    );
    const world = f.runtime.gaia.worldFor(agentId);
    const old = Array.from({ length: backlog }, (_, i) =>
      publish(f, `garden-old-${i}`, `Garden backlog utterance ${i}`),
    );
    const room = openRoom(f, world);
    const presence = world.residentPresence(agentId);
    const state = f.runtime.worldResidents.prepareIdentity(agentId, presence);
    const restUntil = f.now + 20 * 60_000;
    f.memory.setState(WORLD, { ...state, worldRestUntil: restUntil });
    f.memory.setState("@subject", {
      stamina: { amount: 0, lastRefillAt: f.now },
    });
    const adminText = "Administrator attending to this turn";
    const admin = room.say(adminText);

    await dispatch(f);
    assert.equal(turns.length, 1);
    assert.deepEqual(
      turns[0].map(({ eventSeq, text }) => ({ eventSeq, text })),
      [{ eventSeq: admin.eventSeq, text: adminText }],
    );
    assert.equal(f.memory.state(WORLD).worldRestUntil, restUntil);
    assert.equal(f.memory.state("@subject").stamina.amount, 0);
    assert.deepEqual(signalStates(world), [
      ...old.map(({ eventSeq }) => ({ eventSeq, state: "pending" })),
      { eventSeq: admin.eventSeq, state: "presented" },
    ]);
    assert.deepEqual(heardArchive(f), [
      { eventSeq: admin.eventSeq, body: adminText },
    ]);

    move(world, PORCH, "leave-admin-room");
    move(world, "garden", "return-to-garden");
    const laterText = "Garden utterance after administrator speech";
    const later = publish(f, "garden-after-admin", laterText);
    const expected = [...old, later];
    let ordinary = [];
    for (
      let attempt = 0;
      ordinary.length < expected.length && attempt < expected.length + 2;
      attempt++
    ) {
      f.advance(day);
      await dispatch(f);
      ordinary = turns.slice(1).flat();
    }
    assert.deepEqual(
      ordinary.map(({ eventSeq }) => eventSeq),
      expected.map(({ eventSeq }) => eventSeq),
    );
    assert.deepEqual(signalStates(world), [
      ...old.map(({ eventSeq }) => ({ eventSeq, state: "presented" })),
      { eventSeq: admin.eventSeq, state: "presented" },
      { eventSeq: later.eventSeq, state: "presented" },
    ]);
    assert.deepEqual(heardArchive(f), [
      { eventSeq: admin.eventSeq, body: adminText },
      ...old.map(({ eventSeq }, i) => ({
        eventSeq,
        body: `Garden backlog utterance ${i}`,
      })),
      { eventSeq: later.eventSeq, body: laterText },
    ]);
  });
}

for (const outcome of ["presented", "unknown"]) {
  test(`zero-refresh world quota refunds a definite preflight failure and charges the next ${outcome} batch once`, async (t) => {
    const batches = [];
    let attempts = 0;
    const f = fixture(
      t,
      async (params) => {
        attempts++;
        if (attempts === 1)
          throw new SessionPreparationFailure(Error("fixture-before-input"));
        await params.beforeInputSubmitted?.();
        const prompt = params.appendPrompt?.() ?? "";
        batches.push(hearing(prompt));
        if (outcome === "unknown") throw Error("fixture-unknown-submission");
        params.onInputSubmitted?.();
      },
      { maxTurns: 1, refreshMinutes: 0 },
    );
    const world = f.runtime.gaia.worldFor(agentId);
    const first = publish(f, "one-ordinary", "First ordinary utterance");
    await dispatch(f);
    assert.equal(attempts, 1);
    assert.equal(f.memory.state(WORLD).worldBudgetUsed, 0);
    assert.equal(f.memory.state("@subject").stamina.amount, 100);
    assert.deepEqual(signalStates(world), [
      { eventSeq: first.eventSeq, state: "pending" },
    ]);

    const second = publish(f, "two-ordinary", "Second ordinary utterance");
    f.advance(6000);
    await dispatch(f);
    assert.equal(attempts, 2);
    assert.deepEqual(
      batches.map((batch) => batch.map(({ eventSeq }) => eventSeq)),
      [[first.eventSeq, second.eventSeq]],
    );
    assert.equal(f.memory.state(WORLD).worldBudgetUsed, 1);
    assert.deepEqual(
      signalStates(world),
      [first, second].map(({ eventSeq }) => ({ eventSeq, state: outcome })),
    );
    assert.deepEqual(
      heardArchive(f),
      outcome === "unknown"
        ? []
        : [
            { eventSeq: first.eventSeq, body: "First ordinary utterance" },
            { eventSeq: second.eventSeq, body: "Second ordinary utterance" },
          ],
    );

    const third = publish(f, "three-ordinary", "Third ordinary utterance");
    await f.restart();
    f.advance(day);
    await dispatch(f);
    assert.equal(attempts, 2);
    assert.equal(f.memory.state(WORLD).worldBudgetUsed, 1);
    assert.deepEqual(signalStates(f.runtime.gaia.worldFor(agentId)), [
      ...[first, second].map(({ eventSeq }) => ({ eventSeq, state: outcome })),
      { eventSeq: third.eventSeq, state: "pending" },
    ]);
  });
}
