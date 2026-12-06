import { seedRuntimeGenesisPlant } from "./fixtures/gaia-genesis-plant.mjs";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { commitConfig } from "../src/core/config-updates.mjs";
import { allDreamSources, dreamSources } from "../src/dream/source-filter.mjs";
import { defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, context, fixture } from "./helpers.mjs";

function setup(t, enabled = true) {
  const cfg = config(2);
  cfg.gaia = { avatarRoles: enabled ? ["agent-0", "agent-1"] : [] };
  cfg.board.enabled = true;
  for (const role of cfg.agents) {
    role.home.enabled = true;
    role.subject.enabled = true;
    role.subject.offlineReview = true;
    role.tools.push(...GAIA_TOOLS);
  }
  const f = fixture(t, { cfg });
  f.runtime.clock = () => new Date(100);
  f.runtime.initializeRuntime();
  if (enabled) seedRuntimeGenesisPlant(f.runtime);
  return f;
}

const actor = (runtime, agentId = "agent-0", conversation = "group:20000") => {
  const ctx = context(runtime, agentId, conversation);
  ctx.turnId = "fixture-gaia-route-" + agentId;
  return ctx;
};

async function move(runtime, ctx, target, requestId) {
  const view = await runtime.callTool(ctx, "gaia_observe", {});
  const chosen = view.availableActions.find(
    (action) => action.action === "move" && action.target === target,
  );
  assert.ok(chosen, target);
  const result = await runtime.callTool(ctx, "gaia_act", {
    ...chosen,
    requestId,
  });
  assert.equal(result.status, "succeeded");
}

function source(runtime, ctx, target, operation, parameters, requestId) {
  const service = runtime.gaia
    .observeFor(ctx.agentId, ctx)
    .services.find(({ id }) => id === target);
  const expectedVersion = service?.version ?? 1;
  return {
    action: "use-service",
    target,
    operation,
    parameters,
    requestId,
    expectedVersion,
  };
}

test("the connected community enforces room generations and checks occurrence locality", async (t) => {
  const { runtime, configStore } = setup(t);
  const host = actor(runtime);
  const guest = actor(runtime, "agent-1");
  assert.equal(runtime.gaia.observeFor(host.agentId).place.id, "garden");
  assert.deepEqual(
    runtime.gaia.observeFor(host.agentId).exits.map(({ id }) => id),
    ["hall", "living"],
  );
  await move(runtime, host, "hall", "host-hall");
  await move(runtime, guest, "hall", "guest-hall");
  const hall = runtime.gaia.observeFor(host.agentId);
  const ownerRoom = hall.exits.find(
    ({ ownerAgentId }) => ownerAgentId === host.agentId,
  ).id;
  assert.ok(hall.entities.some(({ kind }) => kind === "furniture"));
  assert.ok(
    runtime.gaia
      .observeFor(guest.agentId)
      .exits.some(
        ({ id, doorMode }) => id === ownerRoom && doorMode === "open",
      ),
  );
  await runtime.callTool(host, "gaia_act", {
    action: "room.door",
    requestId: "close-door",
    mode: "dnd",
  });
  assert.equal(
    (
      await runtime.callTool(guest, "gaia_act", {
        action: "move",
        target: ownerRoom,
        expectedVersion: runtime.gaia.observeFor(guest.agentId).avatar.version,
        requestId: "do-not-disturb",
      })
    ).reason,
    "GAIA_ROOM_DND",
  );
  await move(runtime, host, ownerRoom, "host-enter-room");
  const privateView = runtime.gaia.observeFor(host.agentId);
  assert.equal(privateView.place.ownerAgentId, host.agentId);
  assert.equal(
    privateView.place.label,
    runtime.agent(host.agentId).name + "的房间",
  );
  const facts = runtime.gaia.visibleEventsFor(host.agentId);
  assert(
    facts.events.some(
      ({ type, placeId }) => type === "avatar.moved" && placeId === ownerRoom,
    ),
  );
  assert(facts.events.every(({ placeId }) => placeId === ownerRoom));
  assert(
    !runtime.gaia
      .visibleEventsFor(guest.agentId)
      .events.some(({ placeId }) => placeId === ownerRoom),
  );

  const originalConfig = structuredClone(runtime.config);
  const removing = structuredClone(originalConfig);
  removing.agents = removing.agents.filter(({ id }) => id !== host.agentId);
  removing.gaia.avatarRoles = [guest.agentId];
  await commitConfig(runtime, removing, configStore.revision);
  runtime.syncGaia();
  await commitConfig(runtime, originalConfig, configStore.revision);
  runtime.syncGaia();
  const rebound = runtime.gaia.observeFor(host.agentId);
  assert.equal(rebound.place.id, "garden");
  assert.notEqual(rebound.avatar.id, privateView.avatar.id);
  assert(!rebound.exits.some(({ id }) => id === ownerRoom));
});

test("role board routing writes the real ledger and reconciles independent request keys after reopening", async (t) => {
  const { runtime } = setup(t);
  const contexts = [actor(runtime), actor(runtime, "agent-1")];
  for (const ctx of contexts) {
    const params = source(
      runtime,
      ctx,
      "service:board",
      "board_post",
      { title: "同一编号", body: "合成留言" },
      "board-key",
    );
    await assert.rejects(
      runtime.callTool(ctx, "gaia_act", params),
      /GAIA_TARGET_UNAVAILABLE/,
    );
    await move(runtime, ctx, "hall", "to-hall");
    await move(runtime, ctx, "living", "to-living");
    await runtime.callTool(ctx, "gaia_act", params);
    await runtime.callTool(ctx, "gaia_act", params);
    const exit = runtime.gaia
      .observeFor(ctx.agentId, ctx)
      .availableActions.find(
        ({ action, target }) => action === "move" && target === "hall",
      );
    assert.ok(exit);
    await assert.rejects(
      runtime.callTool(ctx, "gaia_act", {
        ...exit,
        requestId: params.requestId,
      }),
      /GAIA_REQUEST_CONFLICT/,
    );
    await assert.rejects(
      runtime.callTool(ctx, "gaia_act", { ...params, requestId: "to-living" }),
      /GAIA_REQUEST_CONFLICT/,
    );
  }
  const rows = runtime.gaia
    .layoutDatabase()
    .prepare(
      "SELECT author_id, request_id FROM habitat_board_entries ORDER BY seq",
    )
    .all();
  assert.deepEqual(
    rows.map(({ author_id }) => author_id),
    ["agent-0", "agent-1"],
  );
  assert.notEqual(rows[0].request_id, rows[1].request_id);
  runtime.gaia.close();
  runtime.syncGaia();
  for (const ctx of contexts) {
    const status = await runtime.callTool(ctx, "gaia_action_status", {
      requestId: "board-key",
    });
    assert.equal(status.status, "succeeded");
    assert.equal(status.operation, "board_post");
  }
  await move(runtime, contexts[0], "hall", "after-post");
  await assert.rejects(
    runtime.callTool(contexts[0], "gaia_action_status", {
      requestId: "board-key",
    }),
    /GAIA_ACTION_NOT_FOUND/,
  );
});

test("the actual garden replaces sample entities and a resident's action reaches the original stock ledger", async (t) => {
  const { runtime } = setup(t);
  const settings = defaultGardenSettings();
  settings.roles = { "agent-0": runtime.home.generation("agent-0") };
  const garden = runtime.home.garden;
  garden.initialize(runtime.now(), settings);
  runtime.syncGardenClock();
  const owner = actor(runtime, "agent-0", "@subject");
  owner.subjectToolBudget = 16;
  const peer = actor(runtime, "agent-1", "@subject");
  runtime.running.set(owner.agentId + "|" + owner.conversation, owner);
  t.after(() =>
    runtime.running.delete(owner.agentId + "|" + owner.conversation),
  );
  const view = runtime.gaia.observeFor(owner.agentId);
  assert.ok(view.entities.some(({ kind }) => kind === "garden-plot"));
  assert.ok(!view.entities.some(({ id }) => id === "plant"));
  assert.ok(
    !view.availableActions.some(({ action }) => action === "start-care"),
  );
  await assert.rejects(
    runtime.callTool(owner, "gaia_act", {
      requestId: "fixture-forgery",
      action: "set-moisture",
      target: "plant",
      expectedVersion: 1,
      moist: false,
    }),
    /GAIA_TARGET_UNAVAILABLE/,
  );
  const parameters = {
    kind: "buy_seed",
    args: { cropId: "sunflower", quantity: 1, price: 60 },
  };
  const req = source(
    runtime,
    owner,
    "service:garden",
    "garden_act",
    parameters,
    "buy-seed-key",
  );
  await assert.rejects(
    runtime.callTool(peer, "gaia_act", req),
    /GARDEN_ROLE_UNAVAILABLE|GAIA_TARGET_UNAVAILABLE/,
  );
  await assert.rejects(
    runtime.callTool(owner, "gaia_act", {
      ...req,
      parameters: {
        kind: "buy_seed",
        args: { cropId: "sunflower", price: 60 },
      },
    }),
    /quantity/,
  );
  await assert.rejects(
    runtime.callTool(owner, "gaia_action_status", { requestId: req.requestId }),
    /GAIA_ACTION_NOT_FOUND/,
  );
  const committed = await runtime.callTool(owner, "gaia_act", req);
  await runtime.callTool(owner, "gaia_act", req);
  const rows = garden.db
    .prepare(
      "SELECT seq,at FROM property_garden_actions WHERE actor_kind='agent' AND actor_id='agent-0'",
    )
    .all();
  assert.equal(rows.length, 1);
  const status = await runtime.callTool(owner, "gaia_action_status", {
    requestId: req.requestId,
  });
  assert.equal(status.status, "succeeded");
  assert.deepEqual(status.source, {
    domain: "garden",
    id: String(rows[0].seq),
    revision: committed.revision,
    committedAt: new Date(rows[0].at).toISOString(),
  });
});

test("an owner patches the actual layout using the local scene affordance", async (t) => {
  const { runtime } = setup(t);
  const ctx = actor(runtime, "agent-0", "@subject");
  ctx.subjectToolBudget = 16;
  await move(runtime, ctx, "hall", "owner-hall");
  const privateRoom = runtime.gaia
    .observeFor(ctx.agentId)
    .exits.find(({ ownerAgentId }) => ownerAgentId === ctx.agentId).id;
  await move(runtime, ctx, privateRoom, "owner-room");
  const read = source(
    runtime,
    ctx,
    "service:layout",
    "room_scene_read",
    {},
    "layout-read",
  );
  const before = await runtime.callTool(ctx, "gaia_act", read);
  const patch = source(
    runtime,
    ctx,
    "service:layout",
    "room_scene_patch",
    {
      identityGeneration: before.identityGeneration,
      operations: [{ action: "palette", palette: "blue" }],
    },
    "layout-write",
  );
  const receipt = await runtime.callTool(ctx, "gaia_act", patch);
  assert.equal(receipt.committed, true);
  assert.equal(
    runtime.home.habitatScene("room", { ownerAgentId: ctx.agentId }).layout
      .palette,
    "blue",
  );
  const replay = await runtime.callTool(ctx, "gaia_act", patch);
  assert.equal(replay.operationId, receipt.operationId);
  assert.equal(replay.layoutRevision, receipt.layoutRevision);
  assert.equal(replay.replayed, true);
  const status = await runtime.callTool(ctx, "gaia_action_status", {
    requestId: patch.requestId,
  });
  assert.equal(status.status, "succeeded");
  assert.deepEqual(status.source, {
    domain: "layout",
    id: receipt.operationId,
    revision: receipt.layoutRevision,
    committedAt: receipt.committedAt,
  });
  assert.equal(
    (await runtime.callTool(ctx, "room_scene_read", { type: "room" }))
      .layoutRevision,
    status.source.revision,
  );
});

test("an uncommitted source action stays unknown across a world reopen and retries only the original request", async (t) => {
  const { runtime } = setup(t);
  const ctx = actor(runtime);
  await move(runtime, ctx, "hall", "retry-hall");
  await move(runtime, ctx, "living", "retry-living");
  const parameters = { title: "待确认", body: "合成恢复例" };
  const req = source(
    runtime,
    ctx,
    "service:board",
    "board_post",
    parameters,
    "reopen-board",
  );
  runtime.gaia
    .layoutDatabase()
    .exec(
      "CREATE TRIGGER interrupt_post BEFORE INSERT ON habitat_board_entries BEGIN SELECT RAISE(ABORT, 'synthetic board write failure'); END;",
    );
  await assert.rejects(
    runtime.callTool(ctx, "gaia_act", req),
    /synthetic board write failure/,
  );
  runtime.gaia.close();
  runtime.syncGaia();
  assert.equal(
    (
      await runtime.callTool(ctx, "gaia_action_status", {
        requestId: req.requestId,
      })
    ).status,
    "unknown",
  );
  await assert.rejects(
    runtime.callTool(ctx, "gaia_act", {
      ...req,
      parameters: { ...parameters, title: "改写" },
    }),
    /GAIA_REQUEST_CONFLICT/,
  );
  runtime.gaia.layoutDatabase().exec("DROP TRIGGER interrupt_post");
  await runtime.callTool(ctx, "gaia_act", req);
  assert.equal(
    (
      await runtime.callTool(ctx, "gaia_action_status", {
        requestId: req.requestId,
      })
    ).status,
    "succeeded",
  );
  assert.equal(
    runtime.gaia
      .layoutDatabase()
      .prepare(
        "SELECT count(*) AS n FROM habitat_board_entries WHERE author_id='agent-0'",
      )
      .get().n,
    1,
  );
});

test("invalid service parameters do not consume the avatar's request ID", async (t) => {
  const { runtime } = setup(t);
  const ctx = actor(runtime);
  await move(runtime, ctx, "hall", "validation-hall");
  await move(runtime, ctx, "living", "validation-living");
  const req = source(
    runtime,
    ctx,
    "service:board",
    "board_post",
    { title: "更正参数" },
    "validate-board",
  );
  await assert.rejects(runtime.callTool(ctx, "gaia_act", req));
  await assert.rejects(
    runtime.callTool(ctx, "gaia_action_status", { requestId: req.requestId }),
    /GAIA_ACTION_NOT_FOUND/,
  );
  const result = await runtime.callTool(ctx, "gaia_act", {
    ...req,
    parameters: { ...req.parameters, body: "补全后提交" },
  });
  assert.equal(result.body, "补全后提交");
});

test("a committed service action can be reconciled after losing the outer result", async (t) => {
  const { runtime } = setup(t);
  const ctx = actor(runtime);
  await move(runtime, ctx, "hall", "lost-output-hall");
  await move(runtime, ctx, "living", "lost-output-living");
  const req = source(
    runtime,
    ctx,
    "service:board",
    "board_post",
    { title: "合成留言", body: "只保留来源引用" },
    "lost-output",
  );
  const dispatch = runtime.executeTool;
  runtime.executeTool = async function (context, name, args) {
    const result = await dispatch.call(this, context, name, args);
    if (name === "board_post") throw Error("SYNTHETIC_RESULT_LOST");
    return result;
  };
  try {
    await assert.rejects(
      runtime.callTool(ctx, "gaia_act", req),
      /SYNTHETIC_RESULT_LOST/,
    );
  } finally {
    runtime.executeTool = dispatch;
  }
  runtime.gaia.close();
  runtime.syncGaia();
  const status = await runtime.callTool(ctx, "gaia_action_status", {
    requestId: req.requestId,
  });
  assert.equal(status.status, "succeeded");
  const result = await runtime.callTool(ctx, "gaia_act", req);
  assert.deepEqual(status.source, {
    domain: "board",
    id: result.id,
    committedAt: result.createdAt,
  });
  assert.equal(result.duplicate, true);
  assert.equal(
    runtime.gaia
      .layoutDatabase()
      .prepare("SELECT count(*) AS n FROM habitat_board_entries")
      .get().n,
    1,
  );

  await runtime.callTool(ctx, "board_retract", { id: result.id });
  await assert.rejects(
    runtime.callTool(ctx, "gaia_act", req),
    /BOARD_ENTRY_NOT_FOUND/,
  );
  const withdrawn = await runtime.callTool(ctx, "gaia_action_status", {
    requestId: req.requestId,
  });
  assert.equal(withdrawn.status, "succeeded");
  assert.deepEqual(withdrawn.source, {
    domain: "board",
    visibility: "withdrawn",
  });
});

test("a withdrawn board thread stays hidden when checking or replaying its comment", async (t) => {
  const { runtime } = setup(t);
  const ctx = actor(runtime);
  const post = await runtime.callTool(ctx, "board_post", {
    title: "可撤回的帖子",
    body: "合成测试留言",
  });
  await move(runtime, ctx, "hall", "withdraw-hall");
  await move(runtime, ctx, "living", "withdraw-living");
  const req = source(
    runtime,
    ctx,
    "service:board",
    "board_comment",
    { postId: post.id, body: "合成测试评论" },
    "withdraw-comment",
  );
  await runtime.callTool(ctx, "gaia_act", req);
  await runtime.callTool(ctx, "board_retract", { id: post.id });

  const status = await runtime.callTool(ctx, "gaia_action_status", {
    requestId: req.requestId,
  });
  assert.equal(status.status, "succeeded");
  await assert.rejects(
    runtime.callTool(ctx, "gaia_act", req),
    /BOARD_POST_NOT_FOUND/,
  );
  assert.deepEqual(status.source, { domain: "board", visibility: "withdrawn" });
});

test("both tool entries present one garden care fact with a shared Dream root", async (t) => {
  const { runtime, store } = setup(t);
  const owner = actor(runtime, "agent-0", "@subject");
  owner.subjectToolBudget = 16;
  const key = owner.agentId + "|" + owner.conversation;
  runtime.running.set(key, owner);
  t.after(() => runtime.running.delete(key));

  const settings = defaultGardenSettings();
  settings.turnLimit = 12;
  settings.roles = { [owner.agentId]: runtime.home.generation(owner.agentId) };
  const garden = runtime.home.garden;
  garden.initialize(runtime.now(), settings);
  runtime.syncGardenClock();
  const sow = (plot) =>
    runtime.callTool(owner, "garden_act", {
      requestId: "garden-sow-" + plot,
      kind: "plant",
      args: { plot, cropId: "clover" },
    });
  const { plantId } = await sow(2);
  const watering = { kind: "water", args: { plot: 2, plantId } };
  const request = source(
    runtime,
    owner,
    "service:garden",
    "garden_act",
    watering,
    "same-garden-care",
  );
  const memories = () =>
    store.db
      .prepare(
        "SELECT id,payload FROM events WHERE agent_id=? AND kind='gaia.experience' AND json_type(payload,'$.gardenCareFact')='object' ORDER BY seq",
      )
      .all(owner.agentId)
      .map(({ id, payload }) => ({ id, ...JSON.parse(payload) }));
  const encode = (value) => {
    const text = JSON.stringify(value);
    return { text, wire: text };
  };
  const staged = await runtime.callModelTool(owner, "gaia_act", request, {
    deferInput: true,
  });
  const undelivered = await runtime.finalizeToolOutput(owner, staged, {
    encode,
  });
  assert.ok(undelivered.receipt);
  assert.deepEqual(memories(), []);
  const status = await runtime.callTool(owner, "gaia_action_status", {
    requestId: request.requestId,
  });
  assert.equal(status.status, "succeeded");
  assert.deepEqual(memories(), []);

  const delivered = await runtime.callTool(owner, "gaia_act", request);
  assert.equal(delivered.careFactId, JSON.parse(undelivered.wire).careFactId);
  assert.equal(delivered.replayed, true);
  const [first] = memories();
  assert.equal(first.gardenCareFact.id, delivered.careFactId);
  assert.equal(first.gardenCareFact.plantId, plantId);
  const world = runtime.gaia.worldFor(owner.agentId);
  const { source_key: requestId } = world.db
    .prepare("SELECT source_key FROM habitat_requests WHERE request_id=?")
    .get(request.requestId);
  const legacyReplay = await runtime.callTool(owner, "garden_act", {
    ...watering,
    requestId,
  });
  assert.equal(legacyReplay.careFactId, delivered.careFactId);
  assert.equal(legacyReplay.replayed, true);
  assert.equal(memories().length, 1);

  const secondPlant = await sow(3);
  const direct = await runtime.callTool(owner, "garden_act", {
    requestId: "legacy-direct-care",
    kind: "water",
    args: { plot: 3, plantId: secondPlant.plantId },
  });
  const [unchanged, second] = memories();
  assert.deepEqual(unchanged, first);
  assert.equal(second.gardenCareFact.id, direct.careFactId);
  assert.notEqual(direct.careFactId, delivered.careFactId);
  assert.equal(
    garden.db
      .prepare(
        "SELECT count(*) AS n FROM history_garden_facts WHERE type='water'",
      )
      .get().n,
    2,
  );

  runtime.gaia.close();
  const lookup = () =>
    runtime.callTool(context(runtime), "memory_search", {
      query: "野生三叶草",
      kind: "gaia.experience",
      conversation: "@gaia",
    });
  assert.deepEqual(
    new Set((await lookup()).items.map(({ id }) => id)),
    new Set([first.id, second.id]),
  );
  const dream = () =>
    dreamSources(
      runtime,
      { agentId: owner.agentId, conversation: "@dream" },
      allDreamSources,
    );
  assert.equal(
    dream().readLineage(first.id).roots[0].key,
    `gaia:${first.worldId}:garden:${first.gardenCareFact.id}`,
  );
  runtime.gaia
    .publicWorld()
    .db.prepare("DELETE FROM history_garden_facts WHERE id=?")
    .run(direct.careFactId);
  assert.deepEqual(
    (await lookup()).items.map(({ id }) => id),
    [first.id],
  );
  assert.equal(dream().readLineage(second.id), null);
});

test("legacy garden care works while the Gaia world has no active residents", async (t) => {
  const { runtime, store, root } = setup(t, false);
  const owner = actor(runtime, "agent-0", "@subject");
  const key = owner.agentId + "|" + owner.conversation;
  runtime.running.set(key, owner);
  t.after(() => runtime.running.delete(key));
  const settings = defaultGardenSettings();
  settings.roles = { [owner.agentId]: runtime.home.generation(owner.agentId) };
  runtime.home.garden.initialize(runtime.now(), settings);
  runtime.syncGardenClock();
  const { plantId } = await runtime.callTool(owner, "garden_act", {
    requestId: "standalone-sow",
    kind: "plant",
    args: { plot: 2, cropId: "clover" },
  });
  const receipt = await runtime.callTool(owner, "garden_act", {
    requestId: "standalone-care",
    kind: "water",
    args: { plot: 2, plantId },
  });
  assert.equal(receipt.plantId, plantId);
  assert.equal(receipt.careFactId, undefined);
  assert.equal(existsSync(join(root, "gaia")), true);
  assert.equal(
    store.db
      .prepare("SELECT count(*) AS n FROM events WHERE kind='gaia.experience'")
      .get().n,
    0,
  );
});
