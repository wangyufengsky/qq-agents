import assert from "node:assert/strict";
import test from "node:test";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, context, fixture } from "./helpers.mjs";

function experienceFixture(t) {
  const cfg = config(2);
  cfg.gaia = { enabled: true, avatarRoles: cfg.agents.map(({ id }) => id) };
  for (const role of cfg.agents) role.tools.push(...GAIA_TOOLS);
  const result = fixture(t, { cfg });
  result.runtime.clock = () => new Date(100);
  result.runtime.initializeRuntime();
  return {
    ...result,
    ctx: context(result.runtime),
  };
}

function rows(store, agentId = "agent-0") {
  return store.db
    .prepare(
      "SELECT * FROM events WHERE agent_id=? AND kind='gaia.experience' ORDER BY seq",
    )
    .all(agentId);
}

function encode(value) {
  const text = JSON.stringify(value);
  return { text, wire: text };
}

function stage(runtime, ctx, name = "gaia_observe", args = {}) {
  return runtime.callModelTool(ctx, name, args, { deferInput: true });
}

function finalize(runtime, ctx, result, options = {}) {
  return runtime.finalizeToolOutput(ctx, result, { encode, ...options });
}

test("staging, an unacknowledged response, and altered or truncated wires do not create experiences", async (t) => {
  const { runtime, store, ctx } = experienceFixture(t);
  const staged = await stage(runtime, ctx);
  assert.equal(rows(store).length, 0);
  const unconfirmed = await finalize(runtime, ctx, staged);
  assert.ok(unconfirmed.receipt);
  assert.equal(rows(store).length, 0);

  const altered = await finalize(runtime, ctx, await stage(runtime, ctx));
  assert.equal(
    runtime.commitToolOutput(ctx, altered.receipt, '{"status":"truncated"}'),
    false,
  );
  assert.equal(
    runtime.commitToolOutput(ctx, altered.receipt, altered.wire),
    false,
  );

  const truncated = await finalize(runtime, ctx, await stage(runtime, ctx), {
    encode(value) {
      if (value.observationId)
        return encode({ worldId: value.worldId, entities: [] });
      return encode(value);
    },
  });
  assert.equal(truncated.receipt, undefined);
  assert.deepEqual(JSON.parse(truncated.wire), { status: "withheld" });
  const oversize = await finalize(runtime, ctx, await stage(runtime, ctx), {
    maxBytes: 32,
  });
  assert.equal(oversize.receipt, undefined);
  assert.deepEqual(JSON.parse(oversize.wire), { status: "withheld" });
  assert.equal(rows(store).length, 0);
});

test("a confirmed observation and action are each archived once and readable across the same role's sessions", async (t) => {
  const { runtime, store, ctx } = experienceFixture(t);
  const raw = await stage(runtime, ctx);
  const first = await finalize(runtime, ctx, raw);
  assert.equal(runtime.commitToolOutput(ctx, first.receipt, first.wire), true);
  assert.equal(runtime.commitToolOutput(ctx, first.receipt, first.wire), false);
  const again = await finalize(runtime, ctx, await stage(runtime, ctx));
  assert.deepEqual(JSON.parse(again.wire), raw);
  assert.equal(runtime.commitToolOutput(ctx, again.receipt, again.wire), true);
  assert.equal(rows(store).length, 1);

  const affordance = raw.availableActions.find(
    ({ action }) => action === "set-moisture",
  );
  assert.ok(affordance);
  const action = await stage(runtime, ctx, "gaia_act", {
    ...affordance,
    requestId: "dry-plant",
    moist: false,
  });
  assert.equal(action.status, "succeeded");
  assert.equal(
    rows(store).length,
    1,
    "a world commit alone cannot create a personal experience",
  );
  const delivered = await finalize(runtime, ctx, action);
  assert.equal(
    runtime.commitToolOutput(ctx, delivered.receipt, delivered.wire),
    true,
  );
  const replay = await finalize(
    runtime,
    ctx,
    await stage(runtime, ctx, "gaia_action_status", { requestId: "dry-plant" }),
  );
  assert.equal(
    runtime.commitToolOutput(ctx, replay.receipt, replay.wire),
    true,
  );
  const [observed, acted] = rows(store);
  assert.equal(rows(store).length, 2);
  assert.equal(JSON.parse(observed.payload).observationId, raw.observationId);
  assert.equal(JSON.parse(acted.payload).eventSeq, action.eventSeq);

  const anotherConversation = context(runtime, ctx.agentId, "group:20001");
  const otherRole = context(runtime, "agent-1", "group:20001");
  const query = { type: "event", kind: "gaia.experience", query: "plant" };
  const search = await runtime.callTool(
    anotherConversation,
    "memory_search",
    query,
  );
  assert.ok(search.items.some(({ id }) => id === observed.id));
  const read = await runtime.callTool(anotherConversation, "memory_read", {
    id: observed.id,
  });
  assert.equal(read.nextOffset, null);
  assert.match(JSON.parse(read.chunk).body, /plant/);
  const otherSearch = await runtime.callTool(otherRole, "memory_search", query);
  assert.deepEqual(otherSearch.items, []);
  assert.equal(rows(store, otherRole.agentId).length, 0);
  assert.ok(
    (
      await runtime.callTool(anotherConversation, "diary_write", {
        title: "天气",
        body: "记下窗外的云。",
      })
    ).id,
  );
});

test("losing role access after staging or the current conversation after finalization withholds experience", async (t) => {
  const { runtime, store, ctx } = experienceFixture(t);
  const raw = await stage(runtime, ctx);
  runtime.config.gaia.avatarRoles = ["agent-1"];
  const revoked = await finalize(runtime, ctx, raw);
  assert.equal(revoked.receipt, undefined);
  assert.deepEqual(JSON.parse(revoked.wire), { status: "withheld" });
  runtime.config.gaia.avatarRoles.push(ctx.agentId);
  const finalized = await finalize(runtime, ctx, await stage(runtime, ctx));

  const memory = store.bind(ctx.agentId);
  memory.setState(ctx.conversation, {
    ...memory.state(ctx.conversation),
    paused: true,
  });
  assert.equal(
    runtime.commitToolOutput(ctx, finalized.receipt, finalized.wire),
    false,
  );
  assert.deepEqual(rows(store), []);
});

test("a scene that has become unreadable is withheld before presentation and cannot be confirmed later", async (t) => {
  const { runtime, store, ctx } = experienceFixture(t);
  const world = runtime.gaia.boundWorld(ctx.agentId);
  const raw = await stage(runtime, ctx);
  const beforeCommit = await finalize(runtime, ctx, await stage(runtime, ctx));
  world.db.exec(
    "UPDATE places SET access='private',owner='agent-1' WHERE id='garden'",
  );
  const denied = await finalize(runtime, ctx, raw);
  assert.equal(denied.receipt, undefined);
  assert.deepEqual(JSON.parse(denied.wire), { status: "withheld" });
  assert.equal(
    runtime.commitToolOutput(ctx, beforeCommit.receipt, beforeCommit.wire),
    false,
  );
  assert.deepEqual(rows(store), []);
});

test("visibility is rechecked after an asynchronous encoder yields", async (t) => {
  const { runtime, store, ctx } = experienceFixture(t);
  const world = runtime.gaia.boundWorld(ctx.agentId);
  const raw = await stage(runtime, ctx);
  const move = raw.availableActions.find(({ action }) => action === "move");
  assert.ok(move);
  const response = await finalize(runtime, ctx, raw, {
    async encode(value) {
      if (value.observationId) {
        await Promise.resolve();
        world.act(ctx.agentId, { ...move, requestId: "concurrent-move" });
      }
      return encode(value);
    },
  });
  assert.equal(response.receipt, undefined);
  assert.deepEqual(JSON.parse(response.wire), { status: "withheld" });
  assert.deepEqual(rows(store), []);
});

test("ordinary world progression preserves a previously encoded observation", async (t) => {
  const { runtime, store, ctx } = experienceFixture(t);
  const raw = await stage(runtime, ctx);
  const output = await finalize(runtime, ctx, raw);
  runtime.clock = () => new Date(2100);
  runtime.syncGaia();
  assert.equal(
    runtime.gaia
      .boundWorld(ctx.agentId)
      .observe(ctx.agentId)
      .entities.find(({ id }) => id === "plant").state.stage,
    "flower",
  );
  assert.equal(
    runtime.commitToolOutput(ctx, output.receipt, output.wire),
    true,
  );
  const [observed] = rows(store);
  assert.equal(
    JSON.parse(observed.payload).objects.find(({ id }) => id === "plant").stage,
    "seed",
  );
});

test("losing the input epoch prevents an otherwise valid receipt from creating history", async (t) => {
  const { runtime, store, ctx } = experienceFixture(t);
  const confirmed = await finalize(runtime, ctx, await stage(runtime, ctx));
  ctx.inputEpoch++;
  assert.equal(
    runtime.commitToolOutput(ctx, confirmed.receipt, confirmed.wire),
    false,
  );
  assert.deepEqual(rows(store), []);
});

test("an action identifier containing a retired capability is rejected before any world or memory write", async (t) => {
  const { runtime, store, ctx } = experienceFixture(t);
  const observation = await stage(runtime, ctx);
  const move = observation.availableActions.find(
    ({ action }) => action === "move",
  );
  assert.ok(move);
  const world = runtime.gaia.boundWorld(ctx.agentId);
  const eventCount = world.events().length;
  const requestId = "fixture:" + ctx.token;
  runtime.rotateCapability(ctx);
  await assert.rejects(
    stage(runtime, ctx, "gaia_act", { ...move, requestId }),
    /SENSITIVE_OUTPUT_BLOCKED/,
  );
  assert.equal(world.events().length, eventCount);
  assert.throws(
    () => world.actionStatus(ctx.agentId, requestId),
    /GAIA_ACTION_NOT_FOUND/,
  );
  assert.equal(rows(store).length, 0);
});
