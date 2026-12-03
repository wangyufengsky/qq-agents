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

function fixture(t, run, { desktop = false, lifeTool = false } = {}) {
  const root = temp(t);
  const cfg = config(2);
  cfg.gaia = {
    ...cfg.gaia,
    avatarRoles: [agentId, peer],
    lifeEnabled: true,
    lifeRoles: { [agentId]: "world" },
  };
  cfg.agents[0].subject.maxChecksPerDay = 1;
  if (lifeTool) cfg.agents[0].tools.push("gaia_observe");
  cfg.agents[1].paused = true;
  cfg.desktopHome.enabled = desktop;
  let now = Date.UTC(2026, 7, 5, 10);
  const memory = new MemoryStore(path.join(root, "memory.sqlite"));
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
    memory: memory.bind(agentId),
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

test("garden autonomy shares the subject's durable rolling model budget and coalesces after refill", async (t) => {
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
  f.memory.setState("@subject", { nextCheckAt: f.now });
  assert.ok(f.runtime.subject.beginOpportunity(f.runtime.agent(agentId)));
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
  assert.deepEqual(f.memory.state("@subject").checks, [priorCheck]);

  publish(f, "budget-first", "budget-flower-one");
  publish(f, "budget-second", "budget-flower-two");
  await f.restart();
  f.advance(10 * 60_000);
  await dispatch(f);
  assert.equal(inputs.length, 1);
  f.advance(priorCheck + day - f.now);
  f.runtime.worldResidents.tick();
  await entered.promise;
  f.runtime.worldResidents.tick();
  release.resolve();
  await settle(f.runtime);
  assert.equal(inputs.length, 2);
  assert.match(inputs[1], /budget-flower-one/);
  assert.match(inputs[1], /budget-flower-two/);
  assert.deepEqual(f.memory.state("@subject").checks, [f.now]);
  await f.restart();
  f.advance(10 * 60_000);
  await dispatch(f);
  assert.equal(inputs.length, 2);
});

test("known pre-input failures refund a shared world check, but uncertain delivery across restart keeps it charged", async (t) => {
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
  assert.deepEqual(f.memory.state("@subject").checks, []);
  f.advance(6000);
  await dispatch(f);
  assert.equal(attempted, 2);
  assert.deepEqual(f.memory.state("@subject").checks, [f.now]);
  const resident = f.runtime.gaia.worldFor(agentId).residentPresence(agentId);
  assert.deepEqual(
    f.runtime.gaia
      .worldFor(agentId)
      .pendingResidentSignals(agentId, resident.generation).heard,
    [],
  );
  await f.restart();
  f.advance(10 * 60_000);
  await dispatch(f);
  assert.equal(attempted, 2);
  assert.equal(f.memory.state(WORLD).worldBudgetUsed, 2);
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

test("a coalesced Gaia Life candidate and a resident utterance spend one shared check", async (t) => {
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
  assert.deepEqual(f.memory.state("@subject").checks, [f.now]);
  assert.equal(
    f.memory.state("@gaia-life").queue.find(({ id }) => id === candidate.id)
      ?.status,
    "presented",
  );
});
