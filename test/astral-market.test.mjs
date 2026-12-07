import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { loadAstralContent } from "../src/gaia/astral-content.mjs";
import { CultivatedGardenState } from "../src/gaia/ecology-garden-state.mjs";
import { performGardenAction } from "../src/home/garden-console.mjs";
import { saveAstralTopology } from "../src/gaia/astral-topology.mjs";
import { astralWorld, savePublicBlueprint } from "../src/gaia/astral-world.mjs";
import { runAstralNpcTurn } from "../src/gaia/astral-npcs.mjs";
import {
  addGardenHarvest,
  readGardenEconomy,
} from "../src/gaia/property-economy.mjs";
import { withImmediateTransaction } from "../src/core/sqlite-transaction.mjs";
import { DAY, HOUR, defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import {
  visualFrame,
  visualPath,
  bubbleDelay,
} from "../public/home-space/astral-pixel-motion.mjs";
import { pixelWalkable } from "../public/home-space/astral-tiles.mjs";
import { buildNpcCardModel } from "../public/home-space/astral-npc-view.mjs";
import { config, context, fixture } from "./helpers.mjs";

const [a, b, c] = ["agent-0", "agent-1", "agent-2"];
const merchant = "seed-keeper";

function setup(t, { sponsor, rain } = {}) {
  const cfg = config(3);
  cfg.gaia.avatarRoles = [a, b, c];
  if (sponsor) cfg.gaia.npcModelRole = a;
  for (const agent of cfg.agents) {
    agent.home.enabled = true;
    agent.tools.push(...GAIA_TOOLS);
  }
  let at = 0;
  const { runtime } = fixture(t, { cfg, clock: () => new Date(at) });
  runtime.initializeRuntime();
  const settings = defaultGardenSettings();
  const weather = rain ? "drizzle" : "sun";
  settings.weather.fallback = weather;
  for (const [id, entry] of Object.entries(settings.weather.entries))
    entry.enabled = id === weather;
  for (const entry of Object.values(settings.events.entries))
    entry.enabled = false;
  settings.turnLimit = 16;
  settings.roles = {
    [a]: runtime.home.generation(a),
    [b]: runtime.home.generation(b),
  };
  runtime.home.garden.initialize(runtime.now(), settings);
  const island = saveAstralTopology(runtime, {
    action: "create-island",
    name: "潮汐市集",
    from: "garden",
    requestId: randomUUID(),
  }).placeId;
  const board = loadAstralContent().blueprints.get("tide-market");
  const publish = (blueprint, expectedRevision = 0) =>
    savePublicBlueprint(runtime, {
      placeId: island,
      blueprint,
      expectedRevision,
      requestId: randomUUID(),
    });
  publish(board);
  const world = () => runtime.gaia.worldFor(a);
  const advance = (value) => {
    assert.ok(value >= at);
    at = value;
    for (let step = 0; step < 10; step++) {
      runtime.syncGaia();
      if (world().clockState().logicalMs === at) return;
    }
    assert.fail("test clock did not settle");
  };
  const call = (agent, tool, args) => {
    const ctx = context(runtime, agent);
    ctx.turnId = "fixture-npc-" + randomUUID();
    return runtime.callTool(ctx, tool, args);
  };
  const act = (agent, args) =>
    call(agent, "gaia_act", { requestId: randomUUID(), ...args });
  const move = (agent, target, mode) =>
    act(agent, {
      action: "move",
      target,
      expectedVersion: world().observe(agent).avatar.version,
      ...(mode && { mode }),
    });
  const interact = (agent, operation, requestId, target = merchant) =>
    act(agent, {
      action: "npc.interact",
      target,
      operation,
      ...(requestId && { requestId }),
    });
  return {
    runtime,
    island,
    board,
    publish,
    world,
    advance,
    call,
    act,
    move,
    interact,
  };
}

test("garden hold survives reopening and a public sellout, then settles once in the island shop", async (t) => {
  const f = setup(t);
  f.advance(12 * HOUR + 10_000);
  const ctx = {
    requestId: "reserve-blue",
    action: "npc.interact",
    target: merchant,
    operation: "reserve",
  };
  const held = await f.act(a, ctx);
  assert.equal(held.status, "succeeded");
  assert.equal((await f.act(a, ctx)).reservation.id, held.reservation.id);
  assert.equal(
    (await f.interact(c, "reserve")).reason,
    "GARDEN_ROLE_UNAVAILABLE",
  );
  const before = readGardenEconomy(f.world().db);
  const oldWorld = f.world();
  f.runtime.gaia.close();
  f.runtime.home.garden.syncClock(f.runtime.now(), false, false);
  f.advance(DAY + 8 * HOUR);
  assert.notEqual(f.world(), oldWorld);
  for (const agent of [b, a, c])
    assert.equal(
      (await f.move(agent, "tide-market/seed-shop")).status,
      "succeeded",
    );
  const publicView = await f.call(b, "gaia_observe", {
    detail: "l1",
    focus: "npc",
  });
  assert.doesNotMatch(JSON.stringify(publicView), /reserve-blue|held/);
  const ownView = await f.call(a, "gaia_observe", {
    detail: "l1",
    focus: "npc",
  });
  assert.equal(
    ownView.npcs.find(({ id }) => id === merchant).holds[0].status,
    "held",
  );
  const sales = await Promise.all([
    f.interact(b, "buy", "last-public"),
    f.interact(b, "buy", "would-oversell"),
  ]);
  assert.deepEqual(
    sales.map(({ status }) => status),
    ["succeeded", "rejected"],
  );
  assert.equal(sales[1].reason, "GARDEN_STOCK_UNAVAILABLE");
  assert.equal(
    (await f.interact(b, "collect")).reason,
    "GAIA_NPC_HOLD_UNAVAILABLE",
  );
  const [collected, repeated] = await Promise.all([
    f.interact(a, "collect", "collect-blue"),
    f.interact(a, "collect", "collect-blue"),
  ]);
  assert.equal(collected.status, "succeeded");
  assert.deepEqual(repeated, collected);
  const refreshed = await f.call(a, "gaia_observe", {
    detail: "l1",
    focus: "npc",
  });
  assert.equal(
    refreshed.npcs.find(({ id }) => id === merchant).holds[0].status,
    "collected",
  );
  const after = readGardenEconomy(f.world().db);
  assert.equal(
    after.balance,
    before.balance - sales[0].price - collected.price,
  );
  assert.equal(after.seeds.hydrangea, (before.seeds.hydrangea ?? 0) + 2);
  assert.equal(
    (await f.interact(a, "collect", "second-collect")).reason,
    "GAIA_NPC_HOLD_UNAVAILABLE",
  );
  const cartWorld = astralWorld(f.runtime);
  const card = buildNpcCardModel(
    cartWorld,
    cartWorld.places.find(({ id }) => id === f.island),
    merchant,
  );
  assert.equal(card.holds.length, 0);
  f.advance(DAY + 12 * HOUR + 10_000);
  const updated = astralWorld(f.runtime);
  assert.equal(
    buildNpcCardModel(
      updated,
      updated.places.find(({ id }) => id === f.island),
      merchant,
    ).placeId,
    "garden",
  );
});

test("holds expire back into the same counter and a rule-only bird recognizes verified feed", async (t) => {
  const f = setup(t);
  f.advance(8 * HOUR);
  const db = f.world().db;
  withImmediateTransaction(db, () =>
    addGardenHarvest(db, {
      cropId: "strawberry",
      plantedBy: a,
      quality: "normal",
      quantity: 4,
      harvestedAt: 0,
    }),
  );
  const feeds = [];
  for (let i = 0; i < 3; i++)
    feeds.push(await f.interact(a, "feed", "feed-" + i, "tail-bird"));
  assert.equal(feeds[1].familiar, true);
  assert.equal(feeds[2].gift, "strawberry");
  await f.interact(a, "feed", "feed-2", "tail-bird");
  assert.equal(
    Number(
      db
        .prepare(
          "SELECT interactions FROM astral_npc_kinship WHERE npc_id='tail-bird'",
        )
        .get().interactions,
    ),
    3,
  );
  db.prepare(
    "UPDATE astral_npc_kinship SET interactions=101,rewarded_day=NULL WHERE npc_id='tail-bird'",
  ).run();
  assert.equal(
    (await f.interact(a, "feed", "past-display-cap", "tail-bird")).gift,
    "strawberry",
  );
  await f.move(a, "tide-market/seed-shop");
  assert.equal((await f.interact(a, "reserve")).status, "succeeded");
  f.advance(2 * DAY + 9 * HOUR);
  const view = await f.call(a, "gaia_observe", { detail: "l1", focus: "npc" });
  assert.equal(
    view.npcs.find(({ id }) => id === merchant).holds[0].status,
    "expired",
  );
  assert.equal(view.npcs.find(({ id }) => id === merchant).offer.quantity, 2);
  assert.equal(
    db
      .prepare(
        "SELECT count(*) n FROM astral_npc_turns WHERE npc_id='tail-bird'",
      )
      .get().n,
    0,
  );
});

test("a spoken blue fish landmark guides a first visit with compact observation, local map and valid movement", async (t) => {
  const f = setup(t);
  const board = structuredClone(f.board);
  const fish = board.objects.find(({ id }) => id === "blue-fish");
  fish.name = "蓝鱼花铺";
  fish.at = [2, 5];
  f.publish(board, 1);
  f.advance(21 * HOUR);
  f.world().publishResidentSpeech(f.world().residentPresence(a), {
    requestId: "oral-directions",
    text: "请去潮汐市集，认准蓝鱼招牌。关门就看门牌，白天下雨往茶摊找。",
  });
  assert.match(
    f.world().pendingResidentSignals(b, f.runtime.home.generation(b)).heard[0]
      .text,
    /蓝鱼招牌/,
  );
  const nativeGarden = await f.call(b, "gaia_observe", {});
  assert.ok(nativeGarden.services);
  assert.equal(nativeGarden.residents[0].agentId, a);
  const heard = f
    .world()
    .pendingResidentSignals(b, f.runtime.home.generation(b)).heard[0].text;
  const [, destination, landmark] = heard.match(/去([^，]+)，认准([^。]+)/);
  const way = await f.call(b, "gaia_observe", { detail: "l0" });
  assert.equal(way.seen.residents[0].id, a);
  const route = way.exits.find(({ label }) => label === destination);
  assert.equal(route.via, "path");
  await f.move(b, route.to);
  const brief = await f.call(b, "gaia_observe", {});
  assert.deepEqual(brief.here.id, f.island);
  assert.ok(brief.seen.landmarks.includes(landmark));
  assert.equal(brief.here.sign, undefined);
  assert.equal(
    brief.seen.npcs.find(({ id }) => id === merchant).label,
    "花籽杂货铺掌柜",
  );
  assert.doesNotMatch(
    JSON.stringify(brief),
    /换了|base|definitions|toneHint|agent-0/,
  );
  assert.ok(Buffer.byteLength(JSON.stringify(brief)) < 1150);
  assert.equal((await f.move(b, landmark)).status, "succeeded");
  const closed = await f.call(b, "gaia_observe", {
    detail: "l1",
    focus: "map",
    sinceSeq: brief.as_of.seq,
  });
  assert.match(closed.here.sign, /打烊/);
  assert.equal(closed.map.grid.split("\n").length, 12);
  assert.equal((await f.move(b, [0, 11])).reason, "GAIA_TARGET_UNAVAILABLE");
  assert.equal((await f.move(b, "避雨茶摊", "walk")).status, "running");
  f.advance(21 * HOUR + 7000);
  assert.equal((await f.call(b, "gaia_observe", {})).here.anchor, "tea-stall");
});

test("a timed voyage settles its original receipt and a nearby speech can stop a local walk", async (t) => {
  const f = setup(t);
  saveAstralTopology(f.runtime, {
    action: "connect",
    from: "garden",
    to: f.island,
    requestId: randomUUID(),
    route: {
      kind: "sea-route",
      requiresBoat: true,
      travelSeconds: 3,
      openWhen: "day",
      toAnchorId: "pier",
    },
  });
  f.advance(21 * HOUR);
  const pilot = await f.act(a, {
    action: "move",
    target: "tide-market/seed-shop",
    requestId: "take-ferry",
    expectedVersion: f.world().observe(a).avatar.version,
  });
  assert.equal(pilot.status, "running");
  const sailing = await f.call(a, "gaia_observe", { detail: "l0" });
  assert.equal(sailing.my.journey.mode, "boat");
  assert.deepEqual(sailing.cancel, { action: "cancel", target: "take-ferry" });
  assert.equal((await f.interact(a, "talk")).reason, "GAIA_ACTIVITY_BUSY");
  assert(
    !f
      .world()
      .observe(a)
      .availableActions.some(({ action }) => action === "move"),
  );
  f.advance(DAY + 6 * HOUR + 2_000);
  assert.equal(f.world().observe(a).place.id, "garden");
  f.advance(DAY + 6 * HOUR + 4_000);
  assert.equal(
    (await f.call(a, "gaia_action_status", { requestId: "take-ferry" })).status,
    "completed",
  );
  assert.equal((await f.call(a, "gaia_observe", {})).here.anchor, "seed-shop");
  await f.move(b, "tide-market/seed-shop");
  f.advance(DAY + 6 * HOUR + 8_000);
  const start = f
    .world()
    .pendingResidentSignals(b, f.runtime.home.generation(b)).arrivals.length;
  const walk = await f.act(b, {
    action: "move",
    target: "避雨茶摊",
    mode: "walk",
    requestId: "walk-to-tea",
    expectedVersion: f.world().observe(b).avatar.version,
  });
  assert.equal(walk.status, "running");
  const walking = await f.call(b, "gaia_observe", { detail: "full" });
  assert.ok(
    !walking.availableActions.some(({ action }) => action === "npc.interact"),
  );
  const beforeWalkingTrade = readGardenEconomy(f.world().db);
  assert.equal(
    (await f.interact(b, "buy", "walking-buy")).reason,
    "GAIA_ACTIVITY_BUSY",
  );
  assert.deepEqual(readGardenEconomy(f.world().db), beforeWalkingTrade);
  f.advance(DAY + 6 * HOUR + 8_450);
  assert.equal(f.world().residentTraveling(b), true);
  assert.equal(
    f.world().pendingResidentSignals(b, f.runtime.home.generation(b)).arrivals
      .length,
    start,
  );
  f.world().publishResidentSpeech(f.world().residentPresence(a), {
    requestId: "wait-on-path",
    text: "先等一下，我就在这里。",
    mentions: [b],
  });
  assert.equal(f.world().residentTraveling(b), false);
  assert.equal(
    (await f.call(b, "gaia_action_status", { requestId: "walk-to-tea" }))
      .status,
    "interrupted",
  );
  assert.deepEqual(
    (await f.call(b, "gaia_observe", { detail: "full" })).astral.position,
    [6, 5],
  );
  const next = await f.move(b, "避雨茶摊", "walk");
  f.advance(DAY + 6 * HOUR + 8_900);
  const midway = (await f.call(b, "gaia_observe", { detail: "full" })).astral
    .position;
  const notYours = await f.act(a, {
    action: "cancel",
    target: next.activityId,
  });
  assert.equal(notYours.reason, "GAIA_TARGET_UNAVAILABLE");
  assert.equal(
    (await f.act(b, { action: "cancel", target: next.activityId })).status,
    "canceled",
  );
  assert.deepEqual(
    (await f.call(b, "gaia_observe", { detail: "full" })).astral.position,
    midway,
  );
});

test("a move receipt retains the digest used by a published pre-market world", async (t) => {
  const f = setup(t);
  const { avatar } = f.world().observe(a);
  const legacy = {
    requestId: "legacy-move",
    action: "move",
    target: "hall",
    expectedVersion: avatar.version,
  };
  const first = await f.act(a, legacy);
  assert.equal(first.status, "succeeded");
  const digest = createHash("sha256")
    .update(JSON.stringify(legacy))
    .digest("hex");
  assert.equal(
    f
      .world()
      .db.prepare(
        "SELECT digest FROM avatar_receipts WHERE avatar_id=? AND request_id=?",
      )
      .get(avatar.id, legacy.requestId).digest,
    digest,
  );
  assert.deepEqual(await f.act(a, legacy), first);
});

test("the optional merchant turn spends the existing budget once and receives only its own local facts", async (t) => {
  const f = setup(t, { sponsor: true, rain: true });
  f.advance(6 * HOUR + 10_000);
  const adapter = f.runtime.backendConnections.adapter(f.runtime.agent(a));
  adapter.config = { type: "openai", model: "fixture-model" };
  const calls = [];
  adapter.request = async (path, { body }) => {
    assert.equal(path, "/chat/completions");
    calls.push(JSON.parse(body.messages[1].content));
    return {
      choices: [
        {
          message: {
            content:
              calls.length === 1
                ? "```json\n" +
                  JSON.stringify({ type: "trade", topic: "reservation" }) +
                  "\n```"
                : "慢慢看，檐下还算暖和。",
          },
        },
      ],
    };
  };
  await runAstralNpcTurn(f.runtime, f.world());
  assert.equal(calls.length, 0);
  await f.move(a, "tide-market/tea-stall");
  await f.move(b, "tide-market/tea-stall");
  await f.interact(a, "buy");
  await f.interact(b, "buy");
  const waiting = await f.interact(b, "reserve", "when-rain-ends");
  assert.equal(waiting.reservation.status, "waiting");
  assert.deepEqual(await f.interact(b, "reserve", "when-rain-ends"), waiting);
  await f.move(b, "garden");
  f.runtime.gaia.close();
  f.runtime.home.garden.syncClock(f.runtime.now(), false, false);
  f.advance(DAY + 6 * HOUR + 10_000);
  const pending = f
    .world()
    .pendingResidentSignals(b, f.runtime.home.generation(b));
  assert.equal(pending.notices[0].crop, "蓝雨绣球");
  assert.equal(
    f.world().pendingResidentSignals(a, f.runtime.home.generation(a)).notices
      .length,
    0,
  );
  assert.equal(f.world().observe(c).place.id, "garden");
  const noticesFor = (agent) =>
    f.runtime.gaia
      .visibleEventsFor(agent, pending.notices[0].eventSeq - 1)
      .events.filter(({ type }) => type === "astral.npc-hold-ready");
  assert.equal(noticesFor(b).length, 1);
  assert.equal(noticesFor(c).length, 0);
  const confirmed = await f.call(b, "gaia_observe", { detail: "l0" });
  assert.equal(confirmed.my.reservations[0].status, "held");
  assert.match(confirmed.my.reservations[0].notice, /补货后已确认/);
  await runAstralNpcTurn(f.runtime, f.world());
  await runAstralNpcTurn(f.runtime, f.world());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].trigger, "restock");
  assert.equal(calls[0].ownHold, true);
  const talk = await f.interact(a, "talk");
  assert.equal(talk.status, "succeeded");
  assert.match(talk.message, /雨/);
  await runAstralNpcTurn(f.runtime, f.world());
  assert.equal(calls.length, 2);
  assert.equal(calls[1].ownHold, false);
  assert.equal(calls[1].anchor, "tea-stall");
  assert.doesNotMatch(JSON.stringify(calls), /room:|definitions|agent-1/);
  assert.equal(
    (await f.call(a, "gaia_observe", { detail: "l1", focus: "npc" })).npcs.find(
      ({ id }) => id === merchant,
    ).bubble.text,
    "慢慢看，檐下还算暖和。",
  );
});

test("publishing preserves standing tiles, routes in progress, and the tea stall anchor", async (t) => {
  const f = setup(t);
  await f.move(a, f.island);
  await f.move(a, [8, 3]);
  const draft = structuredClone(f.board);
  draft.base.rows[3] =
    draft.base.rows[3].slice(0, 8) + "~" + draft.base.rows[3].slice(9);
  assert.throws(
    () => f.publish(draft, 1),
    (error) =>
      error.cause?.layout.blockedCells.some(([x, y]) => x === 8 && y === 3),
  );
  const walk = await f.move(a, [8, 1], "walk");
  assert.equal(walk.status, "running");
  const pathDraft = structuredClone(f.board);
  pathDraft.base.rows[2] =
    pathDraft.base.rows[2].slice(0, 8) + "~" + pathDraft.base.rows[2].slice(9);
  assert.throws(
    () => f.publish(pathDraft, 1),
    (error) =>
      error.cause?.layout.blockedCells.some(([x, y]) => x === 8 && y === 2),
  );
  const missing = structuredClone(f.board);
  missing.anchors = missing.anchors.filter(({ id }) => id !== "tea-stall");
  assert.throws(
    () => f.publish(missing, 1),
    (error) => error.cause?.anchorId === "tea-stall",
  );
  assert.equal(
    astralWorld(f.runtime).places.find(({ id }) => id === f.island)
      .blueprintRevision,
    1,
  );
});

test("the garden and market share action budgets and retain sold-price holds after a crop is disabled", async (t) => {
  const f = setup(t);
  f.advance(8 * HOUR);
  await f.move(a, "tide-market/seed-shop");
  const db = f.world().db;
  const garden = new CultivatedGardenState(db);
  const settings = garden.settings();
  settings.turnLimit = 2;
  withImmediateTransaction(db, () => garden.expandSettings(settings));
  const ctx = context(f.runtime, a);
  const writeNpc = (operation) =>
    f.runtime.callTool(ctx, "gaia_act", {
      action: "npc.interact",
      operation,
      target: merchant,
      requestId: randomUUID(),
    });
  const normal = (turnId) =>
    performGardenAction(
      f.runtime,
      { kind: "agent", id: a, turnId },
      {
        requestId: randomUUID(),
        action: {
          kind: "buy_seed",
          cropId: "clover",
          quantity: 1,
          price: settings.crops.clover.seedPrice,
        },
      },
    );
  ctx.turnId = "shared-market-turn";
  normal(ctx.turnId);
  assert.equal((await writeNpc("reserve")).status, "succeeded");
  assert.throws(() => normal(ctx.turnId), /GARDEN_TURN_LIMIT/);
  assert.equal((await writeNpc("buy")).reason, "GARDEN_TURN_LIMIT");
  ctx.turnId = "subsequent-market-turn";
  settings.crops.hydrangea.enabled = false;
  withImmediateTransaction(db, () => garden.expandSettings(settings));
  assert.equal((await writeNpc("buy")).reason, "GARDEN_SEED_UNAVAILABLE");
  assert.equal((await writeNpc("collect")).status, "succeeded");
});

test("visual retargeting follows the same walkable cells, with a bounded bubble delay", () => {
  const board = loadAstralContent().blueprints.get("tide-market");
  const walkable = pixelWalkable(board);
  assert.equal(walkable.has("9,9"), true);
  assert.equal(walkable.has("0,0"), false);
  const move = visualPath(
    walkable,
    { x: 152, y: 8, goal: [9, 0] },
    [5, 5],
    0,
    false,
  );
  assert.ok(move.duration <= 1600);
  const first = visualFrame(move, 300);
  const redirected = visualPath(
    walkable,
    { x: first.at[0], y: first.at[1], goal: [5, 5], motion: move },
    [13, 4],
    300,
    false,
  );
  assert.deepEqual(redirected.points[0], first.at);
  assert.deepEqual(visualFrame(redirected, 1900).at, [216, 72]);
  assert.equal(
    visualPath(walkable, { x: 152, y: 8, goal: [9, 0] }, [5, 5], 0, true),
    undefined,
  );
  assert.deepEqual([0, 1, 2, 3].map(bubbleDelay), [0, 550, 550, 0]);
});
