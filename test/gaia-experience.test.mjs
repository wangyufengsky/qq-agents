import { seedRuntimeGenesisPlant } from "./fixtures/gaia-genesis-plant.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { allDreamSources, dreamSources } from "../src/dream/source-filter.mjs";
import { withExport } from "../src/memory/export.mjs";
import { installWorldPack } from "../src/gaia/world-packs.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, context, fixture } from "./helpers.mjs";

function experienceFixture(t) {
  const cfg = config(2);
  cfg.gaia = { avatarRoles: cfg.agents.map(({ id }) => id) };
  for (const role of cfg.agents) role.tools.push(...GAIA_TOOLS);
  const result = fixture(t, { cfg });
  result.runtime.clock = () => new Date(100);
  result.runtime.initializeRuntime();
  seedRuntimeGenesisPlant(result.runtime);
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

test("observation order preserves delivered details without multiplying evidence", async (t) => {
  async function observeInOrder(order) {
    const { runtime, store, ctx } = experienceFixture(t);
    for (const detail of order) {
      const raw = await stage(runtime, ctx, "gaia_observe", { detail });
      const result = await finalize(runtime, ctx, raw);
      assert.equal(
        runtime.commitToolOutput(ctx, result.receipt, result.wire),
        true,
      );
    }
    return rows(store)
      .map(({ body, payload }) => {
        const { facts, objects } = JSON.parse(payload);
        return { body, facts, objects };
      })
      .sort((a, b) => a.body.localeCompare(b.body));
  }
  const first = await observeInOrder(["l0", "full"]);
  const reverse = await observeInOrder(["full", "l0"]);
  assert.deepEqual(first, reverse);
  assert.equal(first.filter(({ body }) => body.includes("测试植物")).length, 1);
  assert.match(JSON.stringify(first), /测试花盆/);
  const brief = await observeInOrder(["l0", "l0"]);
  assert.equal(brief.length, 1);
  assert.doesNotMatch(
    JSON.stringify(brief),
    /没有可见物件|植物|花盆|plant|pot/,
  );
  assert.deepEqual(await observeInOrder(["l0", "full", "full", "l0"]), first);
});

test("old empty observations describe missing detail without rewriting history", async (t) => {
  const { runtime, store, ctx } = experienceFixture(t);
  const body = "在世界地点 花园 看见：没有可见物件。";
  const old = store.bind(ctx.agentId).append({
    dedupe: "old-brief",
    kind: "gaia.experience",
    origin: "gaia",
    conversation: "@gaia",
    direction: "internal",
    status: "observed",
    connectionId: runtime.agent(ctx.agentId).connectionId,
    body,
    payload: {
      tool: "gaia_observe",
      observationId: "old",
      placeId: "garden",
      objects: [],
      facts: [],
    },
  });
  const read = await runtime.callTool(ctx, "memory_read", { id: old.id });
  assert.match(JSON.parse(read.chunk).body, /这次观察没有保存物件详情/);
  assert.equal(rows(store)[0].body, body);
});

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
  const worldPage = await runtime.callTool(
    anotherConversation,
    "memory_search",
    {
      conversation: "@gaia",
      query: "plant",
    },
  );
  assert.ok(worldPage.items.some(({ id }) => id === observed.id));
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
  await runtime.callTool(ctx, "gaia_observe", { detail: "full" });
  await runtime.callTool(ctx, "gaia_observe", { detail: "full" });
  assert.deepEqual(
    rows(store).map(
      ({ payload }) =>
        JSON.parse(payload).objects.find(({ id }) => id === "plant").stage,
    ),
    ["seed", "flower"],
  );
});

test("confirmed work observations retain visible names and historical state under the source audience", async (t) => {
  const { runtime, store, ctx } = experienceFixture(t);
  const observer = context(runtime, "agent-1");
  const world = runtime.gaia.boundWorld(ctx.agentId);
  const manifest = JSON.parse(
    readFileSync(
      new URL("../src/gaia/packs/rose.json", import.meta.url),
      "utf8",
    ),
  );
  installWorldPack(world, manifest);
  const name = "迎春纪念物";
  const description = "晨露".repeat(120);
  const archived = (who) =>
    rows(store, who.agentId).flatMap(({ id, body, payload }) => {
      const entry = JSON.parse(payload);
      return entry.objectSource ? [{ id, body, ...entry }] : [];
    });
  const act = async (who, name, parameters = {}) => {
    const view = runtime.gaia.observeFor(who.agentId, who);
    const action = view.availableActions.find(({ action }) => action === name);
    assert.ok(action);
    const result = await runtime.callTool(who, "gaia_act", {
      ...action,
      requestId: name,
      ...parameters,
    });
    assert.equal(result.status, "succeeded");
    return result;
  };
  await act(ctx, "materials.claim");
  const crafted = await act(ctx, "item.craft", { name, description });
  const storedView = await runtime.callTool(ctx, "gaia_observe", {});
  assert.ok(storedView.creation.items.some(({ id }) => id === crafted.target));
  assert.deepEqual(archived(ctx), []);
  const unseen = await runtime.callTool(observer, "gaia_observe", {});
  assert.ok(!unseen.creation.items.some(({ id }) => id === crafted.target));
  assert.deepEqual(archived(observer), []);

  const planted = await act(ctx, "item.plant");
  const prepared = await stage(runtime, observer);
  const output = await finalize(runtime, observer, prepared);
  assert.ok(output.receipt);
  assert.deepEqual(archived(observer), []);
  await act(ctx, "item.water");
  runtime.clock = () => new Date(2100);
  runtime.syncGaia();
  assert.equal(
    runtime.commitToolOutput(observer, output.receipt, output.wire),
    true,
  );
  assert.equal(
    runtime.commitToolOutput(observer, output.receipt, output.wire),
    false,
  );
  const [first] = archived(observer);
  assert.equal(first.object.label, name);
  assert.equal(first.object.description, description);
  assert.equal(first.object.creatorAvatarId, storedView.avatar.id);
  assert.equal(first.object.stage, "bud");
  assert.equal(first.objectSource.seq, planted.eventSeq);
  assert.notEqual(first.objectSource.rootSeq, crafted.eventSeq);
  assert.ok(!JSON.stringify(first).includes("availableActions"));
  assert.ok(!JSON.stringify(first).includes("dueMs"));

  await runtime.callTool(observer, "gaia_observe", {});
  await runtime.callTool(observer, "gaia_observe", {});
  const [historical, current] = archived(observer);
  assert.equal(archived(observer).length, 2);
  assert.deepEqual(historical, first);
  assert.equal(current.object.stage, "bloom");
  assert.equal(historical.objectSource.rootSeq, current.objectSource.rootSeq);
  const source = () =>
    dreamSources(
      runtime,
      { agentId: observer.agentId, conversation: "@dream" },
      allDreamSources,
    );
  assert.equal(
    source().readLineage(historical.id).roots[0].key,
    source().readLineage(current.id).roots[0].key,
  );
  const other = context(runtime, observer.agentId, "group:20001");
  const lookup = () =>
    runtime.callTool(other, "memory_search", {
      query: name,
      kind: "gaia.experience",
      conversation: "@gaia",
    });
  assert.deepEqual(
    new Set((await lookup()).items.map(({ id }) => id)),
    new Set([historical.id, current.id]),
  );

  const inline = () => store.bind(observer.agentId).export().tables.events;
  const streamed = () =>
    withExport(
      store,
      observer.agentId,
      ({ path }) => JSON.parse(readFileSync(path, "utf8")).tables.events,
    );
  for (const exported of [inline(), await streamed()])
    assert.ok(exported.some((row) => row.id === first.id));
  world.db.exec(
    "UPDATE places SET access='private',owner='agent-0' WHERE id='garden'",
  );
  assert.deepEqual((await lookup()).items, []);
  await assert.rejects(
    runtime.callTool(other, "memory_read", { id: first.id }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.equal(source().readLineage(first.id), null);
  for (const exported of [inline(), await streamed()])
    assert.ok(
      !exported.some((row) => row.id === first.id || row.body.includes(name)),
    );
  assert.ok(archived(observer).some((row) => row.id === first.id));
  assert.ok(
    (
      await runtime.callTool(other, "diary_write", {
        title: "天气",
        body: "云层散开了。",
      })
    ).id,
  );
});

test("a public work and its society fact are observable again by a recreated avatar", async (t) => {
  const { runtime, store, ctx } = experienceFixture(t);
  const observer = context(runtime, "agent-1");
  const world = runtime.gaia.boundWorld(ctx.agentId);
  installWorldPack(
    world,
    JSON.parse(
      readFileSync(
        new URL("../src/gaia/packs/rose.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  const act = (who, command, fields = {}) =>
    runtime.callTool(who, "gaia_act", {
      ...command,
      requestId: command.action,
      ...fields,
    });
  const draft = (who, name, target) =>
    runtime.gaia
      .observeFor(who.agentId)
      .availableActions.find(
        ({ action, target: entity }) =>
          action === name && (target === undefined || target === entity),
      );
  await act(ctx, draft(ctx, "materials.claim"));
  const created = await act(ctx, draft(ctx, "item.craft"), {
    name: "晨间摆件",
    description: "花园长桌上的第一束花。",
  });
  const placed = await act(ctx, draft(ctx, "item.place", created.target), {
    placement: "public",
  });
  assert.equal(placed.status, "succeeded");
  const firstView = await runtime.callTool(observer, "gaia_observe", {});
  const placementRows = () =>
    rows(store, observer.agentId).filter(({ payload }) => {
      const value = JSON.parse(payload);
      return (value.objectSource ?? value.societyFact)?.seq === placed.eventSeq;
    });
  assert.equal(placementRows().length, 2);
  // Reproduce rows written before avatar-scoped deduplication was deployed.
  for (const row of placementRows()) {
    const { worldId, placeId, object, objectSource, societyFact } = JSON.parse(
      row.payload,
    );
    const key = objectSource
      ? [
          worldId,
          "object",
          placeId,
          object.id,
          object.version,
          objectSource.seq,
        ]
      : [worldId, "society", societyFact.seq];
    const digest = createHash("sha256")
      .update(JSON.stringify(key))
      .digest("hex");
    store.db
      .prepare("UPDATE events SET dedupe=? WHERE id=?")
      .run("gaia-experience:" + digest, row.id);
  }
  await runtime.callTool(observer, "gaia_observe", {});
  assert.equal(placementRows().length, 2);
  const archived = rows(store, observer.agentId).find(({ body }) =>
    body.includes("晨间摆件"),
  );
  assert.ok(archived);
  const { objectSource } = JSON.parse(archived.payload);
  assert.equal(objectSource.seq, placed.eventSeq);
  assert.equal(objectSource.rootSeq, placed.eventSeq);
  assert.notEqual(objectSource.rootSeq, created.eventSeq);
  const move = await act(observer, draft(observer, "move", "hall"));
  assert.equal(move.status, "succeeded");
  const recalled = await runtime.callTool(observer, "memory_read", {
    id: archived.id,
  });
  assert.match(JSON.parse(recalled.chunk).body, /花园长桌上的第一束花/);
  await runtime.changeConfig(
    {
      ...runtime.config,
      gaia: { ...runtime.config.gaia, avatarRoles: [ctx.agentId] },
    },
    runtime.configStore.revision,
  );
  runtime.syncGaia();
  assert.equal(runtime.gaia.boundWorld(observer.agentId), undefined);
  const query = {
    query: "晨间摆件",
    kind: "gaia.experience",
    conversation: "@gaia",
  };
  const lookup = () => runtime.callTool(observer, "memory_search", query);
  assert.equal((await lookup()).items[0].id, archived.id);
  const lineage = () =>
    dreamSources(
      runtime,
      {
        agentId: observer.agentId,
        conversation: "@dream",
      },
      allDreamSources,
    ).readLineage(archived.id);
  assert.ok(lineage());
  runtime.homeSocial.db
    .prepare("UPDATE habitat_residents SET generation=? WHERE agent_id=?")
    .run("synthetic-recreated-role", observer.agentId);
  assert.deepEqual((await lookup()).items, []);
  assert.equal(lineage(), null);

  await runtime.changeConfig(
    {
      ...runtime.config,
      gaia: {
        ...runtime.config.gaia,
        avatarRoles: [ctx.agentId, observer.agentId],
      },
    },
    runtime.configStore.revision,
  );
  const newObserver = context(runtime, observer.agentId);
  const currentView = await runtime.callTool(newObserver, "gaia_observe", {});
  assert.notEqual(currentView.avatar.id, firstView.avatar.id);
  assert.deepEqual(
    currentView.entities.find(({ id }) => id === created.target),
    firstView.entities.find(({ id }) => id === created.target),
  );
  const found = await runtime.callTool(newObserver, "memory_search", query);
  const newRows = placementRows()
    .map(({ payload }) => JSON.parse(payload))
    .filter(
      ({ observedAvatarId }) => observedAvatarId === currentView.avatar.id,
    );
  assert.deepEqual(
    {
      namedMemories: found.items.length,
      workObservations: newRows.filter(({ objectSource }) => objectSource)
        .length,
      societyObservations: newRows.filter(({ societyFact }) => societyFact)
        .length,
    },
    { namedMemories: 1, workObservations: 1, societyObservations: 1 },
  );
  assert.notEqual(found.items[0].id, archived.id);
  await assert.rejects(
    runtime.callTool(newObserver, "memory_read", { id: archived.id }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  const dream = dreamSources(
    runtime,
    { agentId: observer.agentId, conversation: "@dream" },
    allDreamSources,
  );
  assert.equal(placementRows().length, 4);
  for (const { id, payload } of placementRows()) {
    const evidence = dream.readLineage(id);
    if (JSON.parse(payload).observedAvatarId !== currentView.avatar.id)
      assert.equal(evidence, null);
    else
      assert.equal(
        evidence.roots[0].key,
        "gaia:" + currentView.worldId + ":" + placed.eventSeq,
      );
  }
  await runtime.callTool(newObserver, "gaia_observe", {});
  assert.equal(placementRows().length, 4);
});

test("Gaia experiences saved before labels or object sources remain readable", async (t) => {
  const { runtime, store, ctx } = experienceFixture(t);
  const world = runtime.gaia.boundWorld(ctx.agentId);
  const old = store.bind(ctx.agentId).append({
    dedupe: "fixture-legacy-gaia-observation",
    kind: "gaia.experience",
    origin: "gaia",
    conversation: "@gaia",
    direction: "internal",
    status: "observed",
    connectionId: runtime.agent(ctx.agentId).connectionId,
    body: "在世界地点 garden 看见：plant seed。",
    payload: {
      worldId: world.status().worldId,
      logicalMs: 0,
      tool: "gaia_observe",
      observationId: "legacy-observation-id",
      placeId: "garden",
      objects: [{ id: "plant", kind: "plant", version: 1, stage: "seed" }],
      facts: [],
    },
  });
  const read = await runtime.callTool(ctx, "memory_read", { id: old.id });
  assert.match(JSON.parse(read.chunk).body, /garden.*plant seed/);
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
