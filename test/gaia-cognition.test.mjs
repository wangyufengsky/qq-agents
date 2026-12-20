import { seedRuntimeGenesisPlant } from "./fixtures/gaia-genesis-plant.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { validateConfig } from "../src/core/config.mjs";
import { commitConfig } from "../src/core/config-updates.mjs";
import { cognitionSupport } from "../src/dream/lineage.mjs";
import { dreamLag } from "../src/dream/scheduler.mjs";
import { allDreamSources, dreamSources } from "../src/dream/source-filter.mjs";
import { restoreExport } from "../src/memory/migrate.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { matchingWorldIntentions } from "../src/memory/world-intentions.mjs";
import { scopedCatalog } from "../src/tools/catalog.mjs";
import { toolSpecs } from "../src/tools/index.mjs";
import { GAIA_INTENTION, GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, context, fixture, raw } from "./helpers.mjs";

function configured() {
  const cfg = config(2);
  cfg.gaia = { avatarRoles: cfg.agents.map(({ id }) => id) };
  for (const role of cfg.agents) {
    role.tools.push(...GAIA_TOOLS, GAIA_INTENTION);
    role.subject.enabled = true;
    role.subject.offlineReview = true;
  }
  return cfg;
}

function setup(t, { cfg = configured(), run } = {}) {
  const f = fixture(t, { cfg, run });
  let now = 100;
  f.runtime.clock = () => new Date(now);
  f.runtime.initializeRuntime();
  seedRuntimeGenesisPlant(f.runtime);
  return {
    ...f,
    tick: (ms) => {
      now += ms;
      f.runtime.syncGaia();
    },
  };
}

const subject = "agent-0";
const other = "agent-1";
const source = (id) => ({ source_id: id, source_type: "event" });

function experienceIds(store, agentId) {
  return store.db
    .prepare(
      "SELECT id,payload FROM events WHERE agent_id=? AND kind='gaia.experience' ORDER BY seq",
    )
    .all(agentId)
    .map(({ id, payload }) => ({ id, ...JSON.parse(payload) }));
}

test("confirmed avatar action and later observation share a single dream evidence root", async (t) => {
  const { runtime, store } = setup(t);
  const ctx = context(runtime, subject);
  ctx.turnId = "fixture-gaia-turn";
  const view = await runtime.callTool(ctx, "gaia_observe", {});
  const movement = view.availableActions.find(
    ({ action }) => action === "move",
  );
  assert.ok(movement);
  const receipt = await runtime.callTool(ctx, "gaia_act", {
    ...movement,
    requestId: "visit-own-room",
  });
  assert.equal(receipt.status, "succeeded");
  await runtime.callTool(ctx, "gaia_observe", {});
  const [, action, observation] = experienceIds(store, subject);
  assert.equal(action.turnId, ctx.turnId);
  assert.equal(observation.turnId, ctx.turnId);
  const reader = dreamSources(
    runtime,
    { agentId: subject, conversation: "@dream" },
    allDreamSources,
  );
  const witness = reader.readLineage(observation.id);
  assert.equal(witness.source.observed, true);
  assert.equal(witness.roots.length, 1);
  assert.equal(
    witness.roots[0].key,
    reader.readLineage(action.id).roots[0].key,
  );
  assert.equal(
    cognitionSupport(
      reader,
      [source(action.id)],
      [source(observation.id)],
      false,
    ),
    "same",
  );

  const outsider = dreamSources(
    runtime,
    { agentId: other, conversation: "@dream" },
    allDreamSources,
  );
  assert.equal(outsider.readLineage(action.id), null);
  const rejected = await runtime.callTool(ctx, "gaia_act", {
    action: "move",
    requestId: "nonexistent-place",
    target: "missing",
    expectedVersion: 2,
  });
  assert.equal(rejected.status, "rejected");
  const denied = experienceIds(store, subject).at(-1);
  const notEvidence = reader.readLineage(denied.id);
  assert.equal(notEvidence.source.observed, false);
  assert.deepEqual(notEvidence.roots, []);
  assert.equal((await dreamLag(runtime, subject)).events, 2);
  assert.equal((await dreamLag(runtime, other)).events, 0);
});

test("real Memory Agent can recall the role's confirmed world experiences by explicit scope", async (t) => {
  const cfg = configured();
  const role = cfg.agents[0];
  role.wake.participation = 0;
  role.ownerIds = ["30000"];
  role.tools.push("memory_recall");
  role.functionalAgents = {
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
  let expected, protectedId, returned;
  const f = setup(t, {
    cfg: validateConfig(cfg),
    async run(p) {
      if (!p.modelSelection) {
        returned = await p.callTool("memory_recall", { query: "plant" });
        return;
      }
      assert.match(p.instructions, /模拟世界经历/);
      const defaultHits = await p.callTool("memory_search", { query: "plant" });
      assert.ok(!defaultHits.items.some(({ id }) => id === expected));
      const hits = await p.callTool("memory_search", {
        query: "plant",
        conversation: "@gaia",
      });
      assert.equal(hits.items[0].id, expected);
      assert.equal(hits.items[0].sourceKind, "world-experience");
      assert(!hits.items.some(({ id }) => id === protectedId));
      const read = await p.callTool("memory_read", { id: expected });
      assert.match(JSON.parse(read.chunk).body, /plant/);
      await p.callTool("functional_agent_result", {
        evidenceIds: [expected],
        contribution: "回想起自己在模拟世界看到的植物。",
      });
    },
  });
  await f.runtime.callTool(context(f.runtime), "gaia_observe", {});
  expected = experienceIds(f.store, subject)[0].id;
  protectedId = f.store.bind(subject).append({
    kind: "gaia.experience",
    origin: "gaia",
    conversation: "@gaia",
    direction: "internal",
    status: "observed",
    dedupe: "protected-world-fixture",
    body: "plant synthetic protected source",
    payload: { protectedOperations: true },
  }).id;
  for (const [index, stage] of [
    "active",
    "no-residents",
    "unbound",
  ].entries()) {
    if (stage !== "active") {
      const next = structuredClone(f.runtime.config);
      next.gaia.avatarRoles = stage === "unbound" ? [other] : [];
      await commitConfig(f.runtime, next, f.configStore.revision);
      assert.equal(f.runtime.gaia.boundWorld(subject), undefined);
    }
    const owner = context(f.runtime, subject, "@subject");
    const ordinary = await f.runtime.callTool(owner, "memory_search", {
      query: "plant",
      conversation: "@gaia",
    });
    assert(
      ordinary.items.some(({ id }) => id === expected),
      stage,
    );
    const ownRead = await f.runtime.callTool(owner, "memory_read", {
      id: expected,
    });
    assert.match(JSON.parse(ownRead.chunk).body, /plant/);
    const peer = await f.runtime.callTool(
      context(f.runtime, other),
      "memory_search",
      {
        query: "plant",
        conversation: "@gaia",
      },
    );
    assert(!peer.items.some(({ id }) => id === expected));
    if (stage !== "active") {
      await assert.rejects(
        f.runtime.callTool(owner, "gaia_observe", {}),
        /TOOL_DISABLED/,
      );
      assert(
        (
          await f.runtime.callTool(owner, "diary_write", {
            title: "日常",
            body: "我重新读到了自己的花园经历。",
          })
        ).id,
      );
    }
    const messageId = index + 1;
    await f.runtime.ingest(
      "qq-0",
      raw(messageId, {
        message: [
          { type: "text", data: { text: "回想你在模拟花园看到的 plant" } },
        ],
      }),
    );
    const input = f.store.db
      .prepare("SELECT seq FROM events WHERE agent_id=? AND message_id=?")
      .get(subject, String(messageId));
    assert.ok(input);
    returned = undefined;
    await f.runtime.runTurn(subject, "group:20000", {
      reasons: [{ reason: "mention", seq: input.seq }],
    });
    assert.ok(
      returned,
      "the dialogue receives the independently reviewed result: " + stage,
    );
    assert.match(JSON.stringify(returned), /world-experience/, stage);
    assert.match(JSON.stringify(returned), new RegExp(expected), stage);
  }
});

test("subject discovery and intention feedback distinguish saving from automatic follow-up", async (t) => {
  const { runtime } = setup(t);
  const ctx = context(runtime, subject, "@subject");
  const names = [GAIA_INTENTION, "gaia_observe", "gaia_act"];
  for (const specs of [
    toolSpecs(names),
    scopedCatalog(runtime, ctx, { names }).tools,
  ]) {
    const intent = specs.find((s) => s.name === GAIA_INTENTION);
    assert.match(intent.description, /conditions/);
    assert.match(intent.description, /calendar/);
    assert.match(JSON.stringify(intent.inputSchema), /"appointmentId"/);
    const act = specs.find((s) => s.name === "gaia_act");
    assert.match(act.description, /appointment\.reschedule/);
    const observe = specs.find((s) => s.name === "gaia_observe");
    assert.match(observe.description, /history\.itemId/);
    assert.match(observe.description, /standLoans/);
    assert.match(observe.description, /pavilionPlans/);
    assert.match(observe.description, /pastryDonation/);
    for (const action of [
      "construct.design",
      "construct.sponsor",
      "construct.manage",
      "donate",
      "harvestIds",
      "teaBatch",
      "construct.taste",
      "construct.cancelTea",
      "construct.tradition",
    ]) {
      assert.ok(act.description.includes(action));
      assert.ok(JSON.stringify(act.inputSchema).includes(action));
    }
    for (const action of [
      "commission.create",
      "commission.respond",
      "commission.fulfill",
      "commission.cancel",
    ]) {
      assert.ok(act.description.includes(action));
      assert.ok(JSON.stringify(act.inputSchema).includes(action));
    }
    assert.match(JSON.stringify(observe.inputSchema), /commissionId/);
    assert.match(act.description, /stand\.respond/);
    assert.match(JSON.stringify(act.inputSchema), /stand\.recall/);
    assert.match(JSON.stringify(observe.inputSchema), /withResident/);
    assert.match(act.description, /exhibition\.contribute/);
    assert.match(JSON.stringify(act.inputSchema), /exhibition\.transfer/);
    assert.match(act.description, /exhibition\.defer/);
    assert.match(JSON.stringify(act.inputSchema), /exhibition\.defer/);
    assert.match(observe.description, /deferred=true/);
    assert.match(
      specs.find((s) => s.name === "gaia_observe").description,
      /exhibitions/,
    );
    assert.match(act.description, /care\.request/);
    assert.match(JSON.stringify(act.inputSchema), /care\.respond/);
    assert.match(
      specs.find((s) => s.name === "gaia_observe").description,
      /careRequests/,
    );
    assert.match(JSON.stringify(act.inputSchema), /appointment\.respond/);
    assert.match(JSON.stringify(intent.inputSchema), /"conditions"/);
    assert.match(
      specs.find((s) => s.name === "gaia_observe").description,
      /@gaia.*worldId/,
    );
  }
  const manage = (args) =>
    runtime.callTool(
      context(runtime, subject, "@subject"),
      GAIA_INTENTION,
      args,
    );
  const { worldId, conditions, lifeEnabled } = await manage({
    operation: "conditions",
  });
  assert.equal(lifeEnabled, false);
  assert.equal(
    worldId,
    (await runtime.callTool(ctx, "gaia_observe", { detail: "l0" })).worldId,
  );
  assert.ok(
    conditions.some(
      (c) =>
        c.eventType === "plant.moisture-set" &&
        c.scope === "local-visible" &&
        c.delivery === "manual",
    ),
  );
  assert.ok(!conditions.some((c) => c.eventType === "future.unknown"));
  await assert.rejects(
    manage({ operation: "conditions", agentId: other }),
    /Unrecognized key/,
  );
  const goal = await manage({
    operation: "create",
    worldId,
    goal: "想看看花",
    eventType: "future.unknown",
  });
  assert.equal(goal.followUp, "unsupported");
  assert.equal(
    (await manage({ operation: "list" })).intentions[0].followUp,
    "unsupported",
  );
  const current = await manage({
    operation: "revise",
    id: goal.id,
    expectedRevision: 1,
    eventType: "plant.grew",
    entityId: "plant",
  });
  assert.equal(current.followUp, "manual");
  runtime.config.gaia.lifeEnabled = true;
  const read = await manage({ operation: "read", id: goal.id });
  assert.equal(read.intention.followUp, "opportunity");
  assert.equal(read.history[1].eventType, "future.unknown");
});

test("the subject can revise a private world intention, verify action feedback, export it, and leave it abandoned", async (t) => {
  const { runtime, store, tick } = setup(t);
  const ctx = context(runtime, subject, "@subject");
  const peer = context(runtime, other, "@subject");
  const observation = await runtime.callTool(ctx, "gaia_observe", {});
  const { worldId } = observation;
  const manage = (args) =>
    runtime.callTool(
      context(runtime, subject, "@subject"),
      GAIA_INTENTION,
      args,
    );
  const proposed = {
    operation: "create",
    worldId,
    goal: "照顾花园的植株",
    eventType: "plant.grew",
    entityId: "plant",
  };
  assert.ok(
    runtime
      .toolsFor(runtime.agent(subject), "@subject")
      .includes(GAIA_INTENTION),
  );
  assert.ok(
    !runtime
      .toolsFor(runtime.agent(subject), "group:20000")
      .includes(GAIA_INTENTION),
  );
  await assert.rejects(
    manage({ ...proposed, entityId: "a-hidden-object" }),
    /GAIA_TARGET_UNAVAILABLE/,
  );
  const intention = await manage(proposed);
  const { id } = intention;
  await assert.rejects(
    runtime.callTool(peer, GAIA_INTENTION, { operation: "read", id }),
    /GAIA_INTENTION_NOT_FOUND/,
  );
  const memory = store.bind(subject);
  assert.equal(
    matchingWorldIntentions(memory, worldId, {
      type: "plant.grew",
      entityId: "plant",
    })[0].id,
    id,
  );

  const paused = await manage({
    operation: "set-status",
    id,
    expectedRevision: 1,
    status: "paused",
  });
  assert.equal(paused.revision, 2);
  assert.deepEqual(
    matchingWorldIntentions(memory, worldId, {
      type: "plant.grew",
      entityId: "plant",
    }),
    [],
  );
  await assert.rejects(
    manage({
      operation: "set-status",
      id,
      expectedRevision: 1,
      status: "active",
    }),
    /GAIA_INTENTION_CONFLICT/,
  );
  let current = await manage({
    operation: "set-status",
    id,
    expectedRevision: 2,
    status: "active",
  });
  current = await manage({
    operation: "revise",
    id,
    expectedRevision: current.revision,
    entityId: null,
    eventType: "activity.completed",
  });
  const care = observation.availableActions.find(
    ({ action }) => action === "start-care",
  );
  const requestId = "my-care";
  const receipt = await runtime.callTool(ctx, "gaia_act", {
    ...care,
    requestId,
  });
  assert.equal(receipt.status, "running");
  await assert.rejects(
    manage({
      operation: "link-action",
      id,
      expectedRevision: current.revision,
      requestId: "missing",
    }),
    /GAIA_ACTION_NOT_FOUND/,
  );
  const binding = { operation: "link-action", id, requestId };
  current = await manage({ ...binding, expectedRevision: current.revision });
  assert.equal(current.action.status, "running");
  assert.deepEqual(
    matchingWorldIntentions(memory, worldId, {
      type: "activity.completed",
      requestId: "other-care",
    }),
    [],
  );
  assert.equal(
    matchingWorldIntentions(memory, worldId, {
      type: "activity.completed",
      payload: { activityId: receipt.activityId },
    })[0].id,
    id,
  );

  tick(1000);
  const received = context(runtime, subject, "@subject");
  const staged = await runtime.callModelTool(
    received,
    "gaia_action_status",
    { requestId },
    { deferInput: true },
  );
  assert.equal(staged.status, "completed");
  assert.equal(
    (await manage({ operation: "read", id })).intention.action.status,
    "running",
  );
  const finalized = await runtime.finalizeToolOutput(received, staged, {
    encode(value) {
      const text = JSON.stringify(value);
      return { wire: text, text };
    },
  });
  assert.equal(
    runtime.commitToolOutput(received, finalized.receipt, finalized.wire),
    true,
  );
  current = (await manage({ operation: "read", id })).intention;
  current = await manage({ ...binding, expectedRevision: current.revision });
  assert.equal(current.action.status, "completed");
  assert.ok(current.action.eventSeq > receipt.eventSeq);
  assert.equal(
    (await manage({ ...binding, expectedRevision: current.revision })).revision,
    current.revision,
  );
  current = await manage({
    operation: "set-status",
    id,
    expectedRevision: current.revision,
    status: "abandoned",
  });
  await assert.rejects(
    manage({
      operation: "set-status",
      id,
      expectedRevision: current.revision,
      status: "active",
    }),
    /GAIA_INTENTION_ABANDONED/,
  );
  const read = await manage({ operation: "read", id });
  assert.deepEqual(
    read.history.map(({ revision }) => revision),
    [7, 6, 5, 4, 3, 2, 1],
  );

  const restored = new MemoryStore(":memory:");
  t.after(() => restored.close());
  restoreExport(restored.bind(subject), memory.export());
  const exported = restored.bind(subject).export();
  assert.deepEqual(
    exported.tables.world_intentions,
    memory.export().tables.world_intentions,
  );
  assert.deepEqual(
    exported.tables.world_intention_revisions,
    memory.export().tables.world_intention_revisions,
  );
});

test("a personal plan can start as a thought and survive rescheduling, completion and export", async (t) => {
  const { runtime, store, tick } = setup(t);
  const manage = (args, id = subject) =>
    runtime.callTool(context(runtime, id, "@subject"), GAIA_INTENTION, args);
  const wish = await manage({ operation: "create", goal: "去海边看看" });
  assert.equal(wish.followUp, "manual");
  const initial = await manage({ operation: "calendar" });
  assert.equal(initial.clock, "world");
  assert.equal(initial.plans[0].id, wish.id);
  const start = initial.logicalMs + 1000;
  const plan = {
    nextStep: "想带一本书",
    placeId: "garden",
    fromMs: start,
    untilMs: start + 1000,
  };
  const revise = {
    operation: "revise",
    id: wish.id,
    expectedRevision: 1,
    plan,
  };
  await assert.rejects(
    manage({ ...revise, plan: { ...plan, untilMs: start } }),
  );
  await assert.rejects(
    manage({ ...revise, plan: { placeId: "absent" } }),
    /GAIA_TARGET_UNAVAILABLE/,
  );
  const scheduled = await manage(revise);
  assert.equal(scheduled.progress.reason, "early");
  assert.equal(
    (await manage({ operation: "calendar", untilMs: start })).plans.length,
    0,
  );
  assert.equal(
    (await manage({ operation: "calendar" }, other)).plans.length,
    0,
  );
  await assert.rejects(manage(revise), /GAIA_INTENTION_CONFLICT/);
  tick(1000);
  const read = async () =>
    (await manage({ operation: "read", id: wish.id })).intention;
  assert.equal((await read()).progress.state, "available");
  tick(1000);
  assert.equal((await read()).progress.state, "expired");
  assert.equal((await manage({ operation: "calendar" })).plans.length, 0);
  const later = await manage({
    ...revise,
    expectedRevision: 2,
    plan: { ...plan, fromMs: start + 5000, untilMs: undefined },
  });
  assert.equal(later.progress.reason, "early");
  await manage({
    operation: "set-status",
    status: "completed",
    id: wish.id,
    expectedRevision: 3,
  });
  assert.equal((await read()).progress.state, "completed");
  const copy = new MemoryStore(":memory:");
  t.after(() => copy.close());
  restoreExport(copy.bind(subject), store.bind(subject).export());
  assert.deepEqual(
    copy.bind(subject).export().tables.world_intention_revisions,
    store.bind(subject).export().tables.world_intention_revisions,
  );
});

test("only the owner's due, unseen plan qualifies an existing opportunity at 8", async (t) => {
  const cfg = configured();
  cfg.gaia.lifeEnabled = true;
  const prompts = [];
  const { runtime, store, tick } = setup(t, {
    cfg,
    run: ({ prompt }) => prompts.push(prompt),
  });
  const manage = (args) =>
    runtime.callTool(
      context(runtime, subject, "@subject"),
      GAIA_INTENTION,
      args,
    );
  const { logicalMs } = await manage({ operation: "calendar" });
  const fromMs = logicalMs + 60000;
  await manage({
    operation: "create",
    goal: "海边散步",
    plan: { fromMs, untilMs: fromMs + 60000 },
  });
  const me = runtime.agent(subject);
  const m = store.bind(subject);
  const reset = (amount) =>
    m.setState("@subject", {
      ...m.state("@subject"),
      nextCheckAt: runtime.now(),
      stamina: { amount, lastRefillAt: runtime.now() },
    });
  const wake = () =>
    runtime.runTurn(subject, "@subject", {
      reasons: [{ reason: "subject-opportunity" }],
    });
  reset(24);
  assert.equal(runtime.subject.checkStatus(me).entry, 24);
  await wake();
  assert.match(prompts[0], /下一项个人计划距开始约 1 分钟/);
  tick(60000);
  reset(8);
  assert.equal(runtime.subject.checkStatus(me).entry, 8);
  assert.equal(runtime.gaiaLife.hasDueSchedule(me, false), false);
  assert.equal(
    runtime.gaiaLife.hasDueSchedule(runtime.agent(other), true),
    false,
  );
  assert.equal(prompts.length, 1);
  await wake();
  assert.match(prompts[1], /个人计划当前可考虑/);
  assert.equal(runtime.subject.checkStatus(me).entry, 24);
});

test("an appointment reports overlapping visits, without claiming a shared activity", async (t) => {
  const cfg = configured();
  cfg.gaia.lifeEnabled = true;
  const { runtime, tick } = setup(t, { cfg });
  const qualifies = () =>
    runtime.gaiaLife.hasDueSchedule(runtime.agent(subject), false);
  const call = (agent, name, args) =>
    runtime.callTool(context(runtime, agent, "@subject"), name, args);
  const calendar = () =>
    call(subject, GAIA_INTENTION, { operation: "calendar", fromMs: 0 });
  const { logicalMs } = await calendar();
  const ask = await call(subject, "gaia_act", {
    action: "appointment.propose",
    recipient: other,
    placeId: "hall",
    fromMs: logicalMs,
    untilMs: logicalMs + 8000,
    requestId: "meet",
  });
  assert.equal(qualifies(), false);
  const ok = await call(other, "gaia_act", {
    action: "appointment.respond",
    target: ask.target,
    expectedVersion: 1,
    decision: "accept",
    requestId: "join",
  });
  assert.equal(ok.status, "succeeded");
  assert.equal(qualifies(), true);
  const move = async (agent, target) => {
    const view = await call(agent, "gaia_observe", { detail: "full" });
    const receipt = await call(agent, "gaia_act", {
      action: "move",
      target,
      expectedVersion: view.avatar.version,
      requestId: "visit-" + target,
    });
    assert.equal(receipt.status, "succeeded");
  };
  await move(subject, "hall");
  tick(500);
  assert.equal((await calendar()).appointments[0].presence, "unconfirmed");
  await move(other, "hall");
  tick(500);
  assert.equal((await calendar()).appointments[0].presence, "together");
  assert.equal(qualifies(), false);
  await move(subject, "garden");
  tick(9000);
  assert.equal((await calendar()).appointments[0].presence, "together");
  assert.equal(
    runtime.gaia
      .worldFor(subject)
      .db.prepare("SELECT count(*) n FROM society_contributions")
      .get().n,
    0,
  );
});
