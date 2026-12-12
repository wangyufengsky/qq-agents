import { seedRuntimeGenesisPlant } from "./fixtures/gaia-genesis-plant.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { roleRest } from "../src/core/role-rest.mjs";
import { Runtime } from "../src/core/runtime.mjs";
import { installWorldPack } from "../src/gaia/world-packs.mjs";
import { performGardenAction } from "../src/home/garden-console.mjs";
import { defaultGardenSettings, HOUR } from "../src/home/garden-rules.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { fixedWeather } from "./garden-fixtures.mjs";
import { config, context, FakeTransport, fixture, settle } from "./helpers.mjs";

const subject = "@subject";
const completion = "society.activity.completed";
const bloom = "creation.item.bloomed";

test("three residents share a bounded world across contention, rest, budget and restart", async (t) => {
  const started = performance.now();
  const cfg = config(3);
  const [first, second, resting] = cfg.agents.map(({ id }) => id);
  const roles = [first, second, resting];
  cfg.gaia = { avatarRoles: roles, lifeEnabled: true };
  for (const role of cfg.agents) {
    role.subject.enabled = true;
    role.subject.inboxEnabled = true;
    role.subject.offlineReview = true;
    role.tools.push(...GAIA_TOOLS, "subject_rest");
  }
  const submissions = Object.fromEntries(roles.map((id) => [id, 0]));
  const toolCalls = Object.fromEntries(roles.map((id) => [id, 0]));
  const { runtime, store, configStore } = fixture(t, {
    cfg,
    async run({ fixtureRole, prompt, callTool }) {
      assert.match(prompt, /附近的世界有了变化|社区出现一项相关变化/);
      submissions[fixtureRole]++;
      const view = await callTool("gaia_observe", {});
      toolCalls[fixtureRole]++;
      assert.equal(view.place.id, "garden");
      assert.equal(
        view.entities.filter(({ kind }) => kind === "created-item").length,
        2,
      );
      assert.ok(view.entities.some(({ kind }) => kind === "garden-plant"));
      if (fixtureRole === resting && submissions[resting] === 1) {
        const result = await callTool("subject_rest", {
          durationMs: 60_000,
          earlyWake: "none",
        });
        toolCalls[fixtureRole]++;
        assert.ok(result);
      }
    },
  });
  const originalFactory = runtime.backendFactory;
  const backendFactory = (backend, role) => {
    const adapter = originalFactory(backend, role);
    const run = adapter.run;
    adapter.run = (params) => run({ ...params, fixtureRole: role.id });
    return adapter;
  };
  runtime.backendFactory = backendFactory;
  let now = 1000;
  runtime.clock = () => new Date(now);
  for (const transport of runtime.transports.values()) transport.close();
  runtime.initializeRuntime();
  seedRuntimeGenesisPlant(runtime);
  const world = runtime.gaia.boundWorld(first);
  const { worldId } = world.status();
  const manifest = JSON.parse(
    readFileSync(
      new URL("../src/gaia/packs/rose.json", import.meta.url),
      "utf8",
    ),
  );
  installWorldPack(world, manifest);
  const garden = runtime.home.garden;
  const settings = defaultGardenSettings();
  settings.weather = fixedWeather("cloud");
  settings.events.rate = 0;
  settings.crops.clover.hours = 4;
  settings.roles = { [first]: runtime.home.generation(first) };
  garden.initialize(now, settings);
  runtime.syncGardenClock();
  const admin = { kind: "admin", id: "administrator" };
  const legacyPlant = performGardenAction(runtime, admin, {
    requestId: "fixture-legacy-plant",
    action: { kind: "plant", cropId: "clover", plot: 1 },
  });
  assert.ok(legacyPlant.plantId);
  performGardenAction(runtime, admin, {
    requestId: "fixture-legacy-water",
    action: { kind: "water", plot: 1, plantId: legacyPlant.plantId },
  });

  let requests = 0;
  let activeRuntime = runtime;
  const act = (id, args) =>
    activeRuntime.callTool(context(activeRuntime, id, subject), "gaia_act", {
      ...args,
      requestId: "fixture-life-" + ++requests,
    });
  async function available(id, name, target, args = {}) {
    const view = activeRuntime.gaia.observeFor(id);
    const command = view.availableActions.find(
      ({ action, target: selected }) =>
        action === name && (target === undefined || selected === target),
    );
    assert.ok(command, name);
    const result = await act(id, { ...command, ...args });
    assert.equal(result.status, "succeeded", name);
    return result;
  }
  async function plant(id, name) {
    await available(id, "materials.claim");
    const crafted = await available(id, "item.craft", undefined, { name });
    return (await available(id, "item.plant", crafted.target)).target;
  }
  const firstRose = await plant(first, "同行玫瑰甲");
  const secondRose = await plant(second, "同行玫瑰乙");
  await available(second, "item.water", firstRose);
  await available(first, "item.water", secondRose);
  for (const id of roles) runtime.gaiaLife.tick(runtime.agent(id));

  const worldEvents = () =>
    world.db.prepare("SELECT count(*) AS n FROM events").get().n;
  const beforeFault = worldEvents();
  const clockBeforeFault = world.status().logicalMs;
  world.batchSize = 1;
  now += 1500;
  world.db
    .exec(`CREATE TEMP TRIGGER fixture_bloom_failure BEFORE INSERT ON events
    WHEN NEW.type IN ('plant.grew','${bloom}')
    BEGIN SELECT RAISE(ABORT, 'fixture world write'); END`);
  assert.throws(() => world.advance(), /fixture world write/);
  assert.equal(worldEvents(), beforeFault);
  assert.equal(world.status().logicalMs, clockBeforeFault);
  world.db.exec("DROP TRIGGER fixture_bloom_failure");
  const batches = [];
  do {
    batches.push(world.advance());
  } while (batches.at(-1).backlogged && batches.length < 8);
  assert.ok(batches[0].backlogged);
  assert.ok(batches[0].backlogMs > 0);
  assert.equal(batches.at(-1).backlogged, false);
  assert.ok(batches.every(({ processed }) => processed <= 1));
  assert.equal(
    world.db.prepare("SELECT count(*) AS n FROM events WHERE type=?").get(bloom)
      .n,
    2,
  );

  async function gathering() {
    const result = await act(second, {
      action: "activity.create",
      kind: "gathering",
      access: "public",
      capacity: 2,
      durationMs: 6000,
    });
    assert.equal(result.status, "succeeded");
    return result;
  }
  const shared = await gathering();
  const join = {
    action: "activity.join",
    target: shared.target,
    expectedVersion: shared.version,
  };
  const contenders = await Promise.all(
    [first, resting].map(async (id) => ({ id, result: await act(id, join) })),
  );
  const winner = contenders.find(({ result }) => result.status === "succeeded");
  const loser = contenders.find(({ result }) => result.status === "rejected");
  assert.ok(winner && loser);
  assert.equal(loser.result.reason, "GAIA_VERSION_CONFLICT");
  await available(second, "activity.start", shared.target);
  const contribution = await available(
    winner.id,
    "activity.contribute",
    shared.target,
    { contribution: "prepare" },
  );
  assert.ok(contribution.eventSeq);
  const finished = await available(second, "activity.end", shared.target);

  const state = (r, id) => r.memory.bind(id).state("@gaia-life");
  const candidate = (r, id, seq) =>
    state(r, id).queue.find(
      ({ source }) => source.type === completion && source.seq === seq,
    );
  async function dispatch(r) {
    for (const id of roles) r.gaiaLife.tick(r.agent(id));
    r.subject.tick();
    await settle(r);
  }
  for (const id of roles) {
    const m = store.bind(id);
    m.setState(subject, {
      ...m.state(subject),
      // One observation leaves the first resident below 8. The others can afford two.
      stamina: { amount: id === first ? 10 : 12, lastRefillAt: now },
    });
  }
  await dispatch(runtime);
  assert.deepEqual(Object.values(submissions), [1, 1, 1]);
  assert.deepEqual(
    roles.map((id) => store.bind(id).state(subject).stamina.amount),
    [6, 8, 8],
  );
  assert.ok(roleRest(runtime, runtime.agent(resting)));
  const experience = (mem, id, seq) =>
    mem.db
      .prepare(
        `SELECT count(*) AS n FROM events WHERE agent_id=? AND kind='gaia.experience'
      AND json_extract(payload,'$.societyFact.seq')=?`,
      )
      .get(id, seq).n;
  assert.deepEqual(
    roles.map((id) => experience(store, id, finished.eventSeq)),
    [1, 1, 1],
  );

  now += 31_000;
  runtime.syncGaia();
  const later = await gathering();
  await available(second, "activity.start", later.target);
  const laterFinished = await available(second, "activity.end", later.target);
  await dispatch(runtime);
  assert.deepEqual(Object.values(submissions), [1, 2, 1]);
  assert.equal(
    candidate(runtime, first, laterFinished.eventSeq).status,
    "pending",
  );
  assert.equal(
    candidate(runtime, second, laterFinished.eventSeq).status,
    "presented",
  );
  const queuedBefore = candidate(runtime, resting, laterFinished.eventSeq);
  assert.equal(queuedBefore.status, "pending");
  const beforeRestartEvents = worldEvents();
  for (const transport of runtime.transports.values())
    assert.equal(transport.sent.length, 0);
  await runtime.close();

  const reopenedMemory = new MemoryStore(store.file);
  const restarted = new Runtime({
    configStore,
    memory: reopenedMemory,
    backendFactory,
    transportFactory: () => new FakeTransport(),
    clock: () => new Date(now),
  });
  t.after(async () => {
    await restarted.close();
    reopenedMemory.close();
  });
  restarted.initializeRuntime();
  activeRuntime = restarted;
  for (const transport of restarted.transports.values()) transport.close();
  assert.equal(restarted.gaia.boundWorld(first).status().worldId, worldId);
  assert.equal(
    candidate(restarted, resting, laterFinished.eventSeq).id,
    queuedBefore.id,
  );
  assert.ok(roleRest(restarted, restarted.agent(resting)));
  assert.deepEqual(
    roles.map((id) => experience(reopenedMemory, id, finished.eventSeq)),
    [1, 1, 1],
  );
  await dispatch(restarted);
  assert.deepEqual(Object.values(submissions), [1, 2, 1]);

  const restUntil = roleRest(restarted, restarted.agent(resting)).until;
  assert.ok(restUntil > now);
  now = restUntil + 1;
  restarted.syncGaia();
  await dispatch(restarted);
  assert.deepEqual(Object.values(submissions), [1, 2, 2]);
  assert.equal(
    candidate(restarted, resting, laterFinished.eventSeq).status,
    "presented",
  );
  assert.equal(experience(reopenedMemory, resting, laterFinished.eventSeq), 1);
  assert.equal(experience(reopenedMemory, first, laterFinished.eventSeq), 0);
  assert.equal(roleRest(restarted, restarted.agent(resting)), null);

  // Generate enough real events to require more than one Life poll. The
  // role has spent its budget, so polling and inference stay independent.
  const initialCursor = state(restarted, first).worldSeq;
  let lastBurstEvent;
  for (let index = 0; index < 18; index++) {
    const activity = await gathering();
    await available(second, "activity.start", activity.target);
    lastBurstEvent = (await available(second, "activity.end", activity.target))
      .eventSeq;
  }
  restarted.gaiaLife.tick(restarted.agent(first));
  const firstPage = state(restarted, first);
  assert.ok(firstPage.worldSeq > initialCursor);
  assert.ok(firstPage.worldSeq < lastBurstEvent);
  restarted.gaiaLife.tick(restarted.agent(first));
  const drained = state(restarted, first);
  assert.equal(drained.worldSeq, lastBurstEvent);
  const pendingCount = drained.queue.filter(
    ({ status }) => status === "pending",
  ).length;
  assert.ok(pendingCount > 0 && pendingCount <= 8);
  await dispatch(restarted);
  assert.deepEqual(Object.values(submissions), [1, 2, 2]);

  now += 8 * HOUR;
  restarted.syncGaia();
  const view = restarted.gaia.observeFor(first);
  assert.equal(
    view.entities.find(({ id }) => id === "garden-plant:" + legacyPlant.plantId)
      .state.stage,
    "mature",
  );
  for (const id of [firstRose, secondRose]) {
    assert.equal(
      view.entities.find((entry) => entry.id === id).state.stage,
      "bloom",
    );
  }
  for (const transport of restarted.transports.values())
    assert.equal(transport.sent.length, 0);
  t.diagnostic(
    JSON.stringify({
      simulatedMs: now - 1000,
      worldEventsBeforeRestart: beforeRestartEvents,
      worldEventsAfterRecovery: restarted.gaia
        .boundWorld(first)
        .db.prepare("SELECT count(*) AS n FROM events")
        .get().n,
      initialBacklogMs: batches[0].backlogMs,
      catchupBatches: batches.length,
      lifeBurstEvents: lastBurstEvent - initialCursor,
      lifeEventsLeftAfterFirstPoll: lastBurstEvent - firstPage.worldSeq,
      opportunitiesPendingAfterPoll: pendingCount,
      injectedFailures: 1,
      committedBlooms: 2,
      contestedSeats: { accepted: 1, rejected: 1, reason: loser.result.reason },
      inferenceSubmissions: submissions,
      inferenceToolCalls: toolCalls,
      roleStamina: Object.fromEntries(
        roles.map((id) => [
          id,
          restarted.memory.bind(id).state(subject).stamina.amount,
        ]),
      ),
      confirmedExperiences: Object.fromEntries(
        roles.map((id) => [
          id,
          reopenedMemory.db
            .prepare(
              "SELECT count(*) AS n FROM events WHERE agent_id=? AND kind='gaia.experience'",
            )
            .get(id).n,
        ]),
      ),
      restoredOpportunityStatus: candidate(
        restarted,
        resting,
        laterFinished.eventSeq,
      ).status,
      qqSends: 0,
      elapsedMs: Math.round(performance.now() - started),
    }),
  );
});
