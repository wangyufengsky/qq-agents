import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { createServer } from "../src/server.mjs";
import { config, context, fixture } from "./helpers.mjs";

async function setup(t, cfg) {
  const { runtime } = fixture(t, { cfg });
  runtime.initializeRuntime();
  const token = randomBytes(32).toString("hex");
  const server = createServer({ runtime, token, allowLive: true });
  const port = await server.listen();
  t.after(() => server.close());
  const request = async (input) => {
    const response = await fetch(
      "http://127.0.0.1:" + port + "/api/gaia/membership",
      {
        method: input ? "PUT" : "GET",
        headers: { "x-admin-token": token },
        ...(input && { body: JSON.stringify(input) }),
      },
    );
    return { status: response.status, data: await response.json() };
  };
  const update = async (residents) => {
    const { status, data } = await request({
      residents,
      revision: runtime.configStore.revision,
    });
    assert.equal(status, 200, JSON.stringify(data));
    return data.membership;
  };
  return { runtime, request, update };
}

test("membership keeps custom rates until a preset is selected and leaves prices alone", async (t) => {
  const cfg = config(1);
  const a = cfg.agents[0];
  a.subject.staminaRules.rates = { awake: 11, rest: 32 };
  a.subject.staminaRules.idleEntry = 32;
  const { runtime, update } = await setup(t, cfg);
  const view = await update([{ id: a.id, access: "observe" }]);
  assert.equal(view.residents[0].customRates, true);
  assert.equal(view.residents[0].stamina.ratePerHour, 11);
  const changed = await update([{ id: a.id, staminaTier: "balanced" }]);
  assert.equal(changed.residents[0].customRates, false);
  assert.equal(changed.residents[0].stamina.ratePerHour, 10);
  assert.equal(runtime.agent(a.id).subject.staminaRules.idleEntry, 32);
});

test("console selections use the real world tools and grant only explicitly selected life work", async (t) => {
  const { runtime, request, update } = await setup(t, config(2));
  const [a, b] = runtime.config.agents.map((r) => r.id);
  const old = await request();
  const base = structuredClone(runtime.agent(a));
  let view = await update([{ id: a, access: "observe" }]);
  runtime.syncGaia();
  assert.equal(view.residents[0].life, false);
  const avatar = (
    await runtime.callTool(context(runtime, a), "gaia_observe", {})
  ).avatar.id;
  assert.equal(runtime.subject.lifeAvailable(runtime.agent(a)), false);
  assert(
    !runtime.toolsFor(runtime.agent(a), "group:20000").includes("gaia_act"),
  );
  view = await update([
    { id: a, access: "act", life: true, staminaTier: "relaxed" },
  ]);
  assert.equal(view.residents[0].staminaTier, "relaxed");
  assert.equal(runtime.subject.internalAllowed(runtime.agent(a), true), true);
  assert.equal(runtime.subject.internalAllowed(runtime.agent(a)), false);
  assert.equal(runtime.subject.lifeAvailable(runtime.agent(b)), false);
  assert.equal((await request()).data.residents[0].state, "waiting-event");
  const world = runtime.gaia.worldFor(a);
  world.command("admin", { type: "pause", requestId: "pause-life" });
  assert.equal((await request()).data.residents[0].state, "world-paused");
  world.command("admin", { type: "resume", requestId: "resume-life" });
  const ctx = context(runtime, a);
  const seen = await runtime.callTool(ctx, "gaia_observe", {});
  const move = seen.availableActions.find(
    (v) => v.action === "move" && v.target === "hall",
  );
  assert.equal(
    (
      await runtime.callTool(ctx, "gaia_act", {
        ...move,
        requestId: "join-move",
      })
    ).status,
    "succeeded",
  );
  for (const key of [
    "apps",
    "files",
    "github",
    "operations",
    "network",
    "home",
    "allow",
    "paused",
  ])
    assert.deepEqual(runtime.agent(a)[key], base[key]);
  assert.deepEqual(
    runtime.agent(a).tools.filter((tool) => !tool.startsWith("gaia_")),
    base.tools,
  );
  await update([{ id: a, life: false }]);
  assert.equal(runtime.subject.internalAllowed(runtime.agent(a), true), false);
  await update([{ id: a, access: "leave" }]);
  assert.equal(runtime.gaia.boundWorld(a), undefined);
  await update([{ id: a, access: "observe" }]);
  assert.equal(
    (await runtime.callTool(context(runtime, a), "gaia_observe", {})).avatar.id,
    avatar,
  );
  assert.notEqual(
    (
      await request({
        revision: old.data.revision,
        enabled: false,
        residents: [],
      })
    ).status,
    200,
  );
  assert.ok((await request()).data.clock.worldId);
  assert.equal((await request()).data.enabled, undefined);
});

test("an untouched custom tool selection and an existing subject survive another resident joining", async (t) => {
  const cfg = config(3);
  const [a, b, c] = cfg.agents;
  cfg.gaia = { lifeEnabled: true, avatarRoles: [a.id, b.id] };
  a.tools.push("gaia_observe");
  a.subject.enabled = true;
  a.subject.offlineReview = true;
  b.tools.push("gaia_action_status");
  const { runtime, update } = await setup(t, cfg);
  const initial = runtime.config.agents.map((agent) => structuredClone(agent));
  await update([{ id: c.id, access: "act" }]);
  assert.deepEqual(runtime.config.agents.slice(0, 2), initial.slice(0, 2));
  assert.deepEqual(runtime.config.gaia.lifeRoles, {
    [a.id]: "subject",
    [b.id]: "subject",
  });
  const edited = structuredClone(runtime.config);
  edited.agents[0].subject.enabled = false;
  await runtime.changeConfig(edited, runtime.configStore.revision);
  assert.equal(
    runtime.subject.internalAllowed(runtime.agent(a.id), true),
    false,
  );
  edited.agents[0].subject.enabled = true;
  await runtime.changeConfig(edited, runtime.configStore.revision);
  assert.equal(
    runtime.subject.internalAllowed(runtime.agent(a.id), true),
    true,
  );
  assert(!runtime.subject.lifeAvailable(runtime.agent(c.id)));
  assert(
    !runtime
      .toolsFor(runtime.agent(b.id), "group:20000")
      .includes("gaia_observe"),
  );
  await update([{ id: a.id, life: false }]);
  assert(runtime.agent(a.id).subject.enabled);
  assert.equal(
    runtime.subject.internalAllowed(runtime.agent(a.id), true),
    false,
  );
  assert.equal(runtime.subject.internalAllowed(runtime.agent(a.id)), true);
});

test("explicit subject tool restrictions keep a selected resident out of world inference", async (t) => {
  const cfg = config(1);
  const [agent] = cfg.agents;
  agent.functionalAgents = {
    subject: { kind: "subject", tools: ["memory_search"] },
  };
  const { runtime, update } = await setup(t, cfg);
  await update([{ id: agent.id, access: "act", life: true }]);
  runtime.syncGaia();
  const view = await update([]);
  assert.equal(view.residents[0].state, "observation-disabled");
  assert.equal(runtime.subject.lifeAvailable(runtime.agent(agent.id)), false);
  assert.deepEqual(runtime.agent(agent.id).functionalAgents.subject.tools, [
    "memory_search",
  ]);
});

test("reading a ready opportunity at the sleep boundary preserves the stored rhythm", async (t) => {
  const cfg = config(1);
  const id = cfg.agents[0].id;
  cfg.agents[0].behavior.rhythm = {
    enabled: true,
    timezone: "UTC",
    sleep: { start: "23:00", end: "08:00" },
  };
  const { runtime, request, update } = await setup(t, cfg);
  let now = Date.parse("2030-05-11T22:59:59Z");
  runtime.clock = () => new Date(now);
  await update([{ id, access: "act", life: true }]);
  runtime.syncGaia();
  runtime.gaiaLife.next = () => {
    now = Date.parse("2030-05-11T23:00:00Z");
    return { id: "synthetic-pending-event" };
  };
  const memory = runtime.memory.bind(id);
  const initial = memory.state("@subject").rhythmSleep;
  const { data } = await request();
  assert.equal(data.residents[0].state, "waiting-priority");
  assert.deepEqual(memory.state("@subject").rhythmSleep, initial);
});
