import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { openOfflineWorld } from "../src/gaia/offline-world.mjs";
import { backup, DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import test from "node:test";
import { allDreamSources, dreamSources } from "../src/dream/source-filter.mjs";
import { createServer } from "../src/server.mjs";
import { astralToday, todayQuery } from "../src/gaia/astral-today.mjs";
import { loadAstralContent } from "../src/gaia/astral-content.mjs";
import { CultivatedGardenState } from "../src/gaia/ecology-garden-state.mjs";
import { performGardenAction } from "../src/home/garden-console.mjs";
import { saveAstralTopology } from "../src/gaia/astral-topology.mjs";
import { publicBlueprintKey } from "../src/gaia/astral-topology-store.mjs";
import { HomeStore } from "../src/home/store.mjs";
import { validateSavedBlueprint } from "../src/home/astral-layout.mjs";
import {
  adminAstralDiy,
  astralWorld,
  savePublicBlueprint,
} from "../src/gaia/astral-world.mjs";
import {
  astralAtmosphere,
  astralAdminAction,
  astralNpcViews,
  astralNpcTransits,
  townHomeLights,
  astralTeaNews,
  marketPlace,
  restoreAstralMarket,
  runAstralNpcTurn,
} from "../src/gaia/astral-npcs.mjs";
import {
  requestNpcText,
  resolveNpcModel,
} from "../src/gaia/astral-npc-model.mjs";
import { validateConfig } from "../src/core/config.mjs";
import { astralChronicle } from "../src/gaia/astral-town.mjs";
import teaPack from "../src/gaia/packs/pavilion-tea.json" with { type: "json" };
import rosePack from "../src/gaia/packs/rose.json" with { type: "json" };
import standManifest from "../src/gaia/packs/flower-stand.json" with { type: "json" };
import { installWorldPack } from "../src/gaia/world-packs.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { createCultivatedGardenService } from "../src/gaia/ecology-garden-runtime.mjs";
import {
  addGardenHarvest,
  readGardenEconomy,
} from "../src/gaia/property-economy.mjs";
import { withImmediateTransaction } from "../src/core/sqlite-transaction.mjs";
import { DAY, HOUR, defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { adminAstralPost } from "../src/gaia/astral-post.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { restoreExport } from "../src/memory/migrate.mjs";
import { listWorldIntentions } from "../src/memory/world-intentions.mjs";
import { GAIA_INTENTION, GAIA_TOOLS } from "../src/tools/names.mjs";
import {
  greetingOffset,
  visualFrame,
  visualPath,
  visualWalk,
  bubbleDelay,
} from "../public/home-space/astral-pixel-motion.mjs";
import { pixelWalkable } from "../public/home-space/astral-tiles.mjs";
import { buildNpcCardModel } from "../public/home-space/astral-npc-view.mjs";
import { config, context, fixture, settle, temp } from "./helpers.mjs";

const [a, b, c] = ["agent-0", "agent-1", "agent-2"];
const merchant = "seed-keeper";

function setup(t, { sponsor, rain, draft, thirdManager, run, subject } = {}) {
  const cfg = config(3);
  cfg.gaia.avatarRoles = [a, b, c];
  if (subject) {
    cfg.agents[0].subject.enabled = true;
    cfg.agents[0].subject.offlineReview = true;
  }
  if (sponsor) cfg.gaia.npcModelRole = a;
  if (run) {
    cfg.gaia.lifeEnabled = true;
    cfg.gaia.lifeRoles = { [a]: "world" };
  }
  for (const agent of cfg.agents) {
    agent.home.enabled = true;
    agent.tools.push(...GAIA_TOOLS);
  }
  let at = 0;
  const { runtime } = fixture(t, { cfg, clock: () => new Date(at), run });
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
    ...(thirdManager && { [c]: runtime.home.generation(c) }),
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
  if (!draft) publish(board);
  const world = () => runtime.gaia.worldFor(a);
  const advance = (value) => {
    assert.ok(value >= at);
    at = value;
    // A day can now contain several timed deadlines per cross-island trip.
    for (let step = 0; step < 32; step++) {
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
  const talk = (agent, text, requestId = randomUUID()) =>
    act(agent, {
      action: "npc.interact",
      target: merchant,
      operation: "talk",
      text,
      requestId,
    });
  const seeMerchant = async (agent) =>
    (
      await call(agent, "gaia_observe", { detail: "l1", focus: "npc" })
    ).npcs.find(({ id }) => id === merchant);
  return {
    runtime,
    island,
    board,
    publish,
    world,
    advance,
    elapseWithoutSync(value) {
      at = value;
    },
    call,
    act,
    move,
    interact,
    talk,
    seeMerchant,
  };
}

const pastry = "pastry-chef";
const donate = (ids) => ({
  action: "npc.interact",
  operation: "donate",
  target: pastry,
  harvestIds: ids,
});
async function teaTrial(t, quantity = 3) {
  const f = setup(t);
  f.advance(8 * HOUR);
  const db = f.world().db;
  installWorldPack(f.world(), rosePack);
  const id = withImmediateTransaction(db, () =>
    addGardenHarvest(db, {
      cropId: "strawberry",
      quality: "normal",
      quantity,
      harvestedAt: 0,
      plantedBy: a,
    }),
  );
  const seen = async (who) => f.call(who, "gaia_observe", { detail: "full" });
  const ok = async (who, command) => {
    const result = await f.act(who, command);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    return result;
  };
  const action = (who, action, ref, extra = {}) =>
    ok(who, {
      action,
      target: ref.target,
      expectedVersion: ref.version,
      ...extra,
    });
  const p = await ok(a, {
    action: "construct.propose",
    packId: "rose-garden",
    version: 1,
    spaceId: "rose-pavilion",
    durationMs: 60000,
  });
  const yes = await action(a, "construct.vote", p, { vote: "yes" });
  const { placeId } = await action(b, "construct.vote", yes, { vote: "yes" });
  const move = async (who, target) =>
    assert.equal((await f.move(who, target)).status, "succeeded");
  const atShop = (who) => move(who, "tide-market/pastry-shop");
  const enter = async (who) => {
    if (f.world().observe(who).place.id !== "garden") await move(who, "garden");
    await move(who, placeId);
  };
  await atShop(a);
  const gift = donate([id, id, id]);
  const tea = async () => (await seen(a)).creation.scenes.tea;
  const atCounter = async (who) => (await seen(who)).pastryDonation;
  const party = (batch) => ({
    action: "construct.activity",
    packId: "rose-garden",
    version: 1,
    activityId: "garden-gathering",
    teaBatch: batch,
  });
  const history = () =>
    astralToday(f.runtime, todayQuery.parse({ place: placeId })).entries.filter(
      (x) => x.title.includes("花亭点心"),
    );
  const quantityLeft = () =>
    f
      .world()
      .db.prepare("SELECT quantity FROM property_garden_harvests WHERE id=?")
      .get(id).quantity;
  return {
    ...f,
    id,
    seen,
    ok,
    action,
    atShop,
    enter,
    placeId,
    gift,
    tea,
    atCounter,
    party,
    history,
    quantityLeft,
  };
}

test("tea trial uses authorized strawberries once, then releases only untouched servings", async (t) => {
  const f = await teaTrial(t);
  assert.equal(await f.atCounter(a), undefined);
  assert.equal((await f.act(a, f.gift)).status, "rejected");
  installWorldPack(f.world(), teaPack);
  const terms = await f.atCounter(a);
  assert.equal(terms.expiresMs, 8 * HOUR + DAY);
  await f.atShop(c);
  assert.equal(await f.atCounter(c), undefined);
  assert.equal((await f.act(c, f.gift)).reason, "GARDEN_ROLE_UNAVAILABLE");
  assert.equal(
    (await f.act(a, donate([f.id, f.id, randomUUID()]))).reason,
    "GARDEN_STOCK_UNAVAILABLE",
  );
  assert.equal(f.quantityLeft(), 3);
  const args = { ...f.gift, requestId: randomUUID() };
  const baked = await f.ok(a, args);
  assert.equal(baked.portions, 3);
  assert.equal(baked.expiresMs, terms.expiresMs);
  const inputs = f
    .world()
    .db.prepare("SELECT payload FROM events WHERE seq=?")
    .get(baked.batch);
  assert.deepEqual(JSON.parse(inputs.payload).inputs, [{ id: f.id, count: 3 }]);
  f.runtime.gaia.close();
  assert.equal((await f.ok(a, args)).batch, baked.batch);
  assert.equal(f.quantityLeft(), 0);
  assert.equal((await f.atCounter(a)).shortfall, 3);
  assert.equal((await f.act(a, f.gift)).reason, "GARDEN_STOCK_UNAVAILABLE");
  await f.enter(a);
  await f.enter(b);
  const cmd = f.party(baked.batch);
  const first = await f.ok(a, cmd);
  assert.equal((await f.tea()).stock[0].reserved, 2);
  assert.equal((await f.act(b, cmd)).status, "rejected");
  await f.action(a, "construct.cancelTea", first);
  assert.equal((await f.tea()).stock[0].reserved, 0);
  const begin = await f.action(a, "activity.start", await f.ok(a, cmd));
  const one = await f.action(a, "construct.taste", begin);
  assert.equal(one.remaining, 2);
  const pin = (await f.tea()).stock[0];
  assert.equal(pin.reserved, 1);
  assert.equal(pin.consumed, 1);
  await f.action(a, "construct.cancelTea", one);
  const released = (await f.tea()).stock[0];
  assert.equal(released.remaining, 2);
  assert.equal(released.reserved, 0);
  assert.equal(f.history().length, 0);
  await f.ok(a, cmd);
  f.advance(8 * HOUR + 300001);
  assert.equal((await f.tea()).stock[0].reserved, 0);
  f.advance(8 * HOUR + DAY);
  assert.equal((await f.tea()).lost, 2);
  assert.deepEqual((await f.tea()).stock, []);
  assert.equal((await f.act(a, cmd)).status, "rejected");
});

test("tea trial preserves each batch, requires two real tasters and leaves traditions voluntary", async (t) => {
  const f = await teaTrial(t, 6);
  installWorldPack(f.world(), teaPack);
  const orders = await Promise.all([f.ok(a, f.gift), f.ok(a, f.gift)]);
  assert.notEqual(orders[0].batch, orders[1].batch);
  assert.equal(f.quantityLeft(), 0);
  await f.enter(a);
  await f.enter(b);
  await f.enter(c);
  const tradition = { action: "construct.tradition", target: f.placeId };
  for (const order of orders) {
    const room = await f.ok(a, f.party(order.batch));
    const joined = await f.action(b, "activity.join", room);
    const started = await f.action(a, "activity.start", joined);
    const requestId = randomUUID();
    const one = await f.action(a, "construct.taste", started, { requestId });
    assert.equal(
      (await f.action(a, "construct.taste", started, { requestId })).eventSeq,
      one.eventSeq,
    );
    for (const who of [a, c])
      assert.equal(
        (
          await f.act(who, {
            action: "construct.taste",
            target: one.target,
            expectedVersion: one.version,
          })
        ).status,
        "rejected",
      );
    assert.equal((await f.act(a, tradition)).status, "rejected");
    const two = await f.action(b, "construct.taste", one);
    assert.equal(two.remaining, 1);
    await f.action(a, "activity.end", two);
    const batch = (await f.tea()).stock.find((x) => x.batch === order.batch);
    assert.deepEqual(
      [
        batch.portions,
        batch.remaining,
        batch.consumed,
        batch.reserved,
        batch.lost,
      ],
      [3, 1, 2, 0, 0],
    );
  }
  assert.equal(f.history().length, 2);
  assert.doesNotMatch(JSON.stringify(await f.tea()), new RegExp(f.id));
  await f.ok(b, tradition);
  assert.equal((await f.act(b, tradition)).status, "rejected");
  f.advance(8 * HOUR + DAY);
  assert.equal((await f.tea()).lost, 2);
  assert.equal(f.history().length, 2);
});

test("tea trial reports actual shortage and refuses an out-of-hours donation", async (t) => {
  const f = await teaTrial(t, 2);
  installWorldPack(f.world(), teaPack);
  assert.equal((await f.atCounter(a)).shortfall, 1);
  assert.equal((await f.act(a, f.gift)).reason, "GARDEN_STOCK_UNAVAILABLE");
  f.advance(22 * HOUR);
  assert.equal(await f.atCounter(a), undefined);
  assert.equal((await f.act(a, f.gift)).reason, "GAIA_TARGET_UNAVAILABLE");
  assert.equal(f.quantityLeft(), 2);
});

test("tea trial traces three separately picked berries and commits only one competing donation", async (t) => {
  const f = setup(t);
  installWorldPack(f.world(), rosePack);
  installWorldPack(f.world(), teaPack);
  const grow = (action) =>
    performGardenAction(
      f.runtime,
      { kind: "agent", id: a, turnId: randomUUID() },
      { action, requestId: randomUUID() },
    );
  const crops = [1, 2, 3].map((plot) => ({
    plot,
    plantId: grow({ kind: "plant", plot, cropId: "strawberry", buyPrice: 90 })
      .plantId,
  }));
  for (let hour = 12; hour <= 60; hour += 12) {
    f.advance(hour * HOUR);
    for (const crop of crops) grow({ kind: "water", ...crop });
  }
  f.advance(3 * DAY + 8 * HOUR);
  const ids = crops.map((crop) => grow({ kind: "harvest", ...crop }).harvestId);
  for (const who of [a, b])
    assert.equal(
      (await f.move(who, "tide-market/pastry-shop")).status,
      "succeeded",
    );
  const results = await Promise.all(
    [a, b].map((who) => f.act(who, donate(ids))),
  );
  assert.equal(results.filter((r) => r.status === "succeeded").length, 1);
  assert.equal(
    results.filter((r) => r.reason === "GARDEN_STOCK_UNAVAILABLE").length,
    1,
  );
  const db = f.world().db;
  for (const [i, id] of ids.entries()) {
    const row = db
      .prepare(
        "SELECT plant_id,quantity,last_use FROM property_garden_harvests WHERE id=?",
      )
      .get(id);
    assert.equal(row.plant_id, crops[i].plantId);
    assert.equal(row.last_use, "pavilion-tea");
    assert.equal(row.quantity, 0);
  }
  assert.equal(
    db
      .prepare("SELECT count(*) n FROM events WHERE type='creation.tea.baked'")
      .get().n,
    1,
  );
});

test("tea trial excludes private gifts and other crops, shares garden turn limits and identifies the original receipt", async (t) => {
  const f = await teaTrial(t, 9);
  const db = f.world().db;
  installWorldPack(f.world(), teaPack);
  const { receivedBatchId } = performGardenAction(
    f.runtime,
    { kind: "agent", id: a, turnId: randomUUID() },
    {
      requestId: randomUUID(),
      action: {
        kind: "gift",
        harvestId: f.id,
        quantity: 3,
        recipient: { kind: "agent", id: b },
      },
    },
  );
  const carrot = withImmediateTransaction(db, () =>
    addGardenHarvest(db, {
      cropId: "carrot",
      quality: "normal",
      quantity: 3,
      harvestedAt: 0,
      plantedBy: a,
    }),
  );
  await f.atShop(b);
  const focused = await f.call(b, "gaia_observe", {
    detail: "l1",
    focus: "npc",
  });
  assert.deepEqual(focused.pastryDonation, await f.atCounter(b));
  assert.equal(focused.pastryDonation.shortfall, 0);
  for (const id of [carrot, receivedBatchId])
    assert.equal(
      (await f.act(b, donate([id, id, id]))).reason,
      "GARDEN_STOCK_UNAVAILABLE",
    );
  assert.equal(f.quantityLeft(), 6);
  const garden = new CultivatedGardenState(db);
  const settings = garden.settings();
  settings.turnLimit = 1;
  withImmediateTransaction(db, () => garden.expandSettings(settings));
  const ctx = context(f.runtime, b);
  ctx.turnId = randomUUID();
  const requestId = randomUUID();
  const order = (id) =>
    f.runtime.callTool(ctx, "gaia_act", { ...f.gift, requestId: id });
  const result = await order(requestId);
  assert.equal(result.status, "succeeded");
  assert.equal((await order(randomUUID())).reason, "GARDEN_TURN_LIMIT");
  assert.equal(
    (await f.call(b, "gaia_action_status", { requestId })).batch,
    result.batch,
  );
  assert.equal(f.quantityLeft(), 3);
  assert.equal(
    db
      .prepare(
        "SELECT quantity FROM property_garden_received_batches WHERE id=?",
      )
      .get(receivedBatchId).quantity,
    3,
  );
  assert.equal(
    db
      .prepare("SELECT quantity FROM property_garden_harvests WHERE id=?")
      .get(carrot).quantity,
    3,
  );
});

const standKit = { packId: "flower-stand", version: 1 };
async function displayStand(t, { flowers = true, sponsor = false } = {}) {
  const f = setup(t, { sponsor });
  f.advance(8 * HOUR);
  const { db } = f.world();
  installWorldPack(f.world(), standManifest);
  if (flowers) {
    withImmediateTransaction(db, () =>
      addGardenHarvest(db, {
        cropId: "strawberry",
        plantedBy: a,
        quality: "normal",
        quantity: 3,
        harvestedAt: 0,
      }),
    );
    for (let n = 0; n < 3; n++)
      assert.equal(
        (await f.interact(a, "feed", undefined, "tail-bird")).status,
        "succeeded",
      );
  }
  const materials = await f.act(a, { action: "materials.claim", ...standKit });
  assert.equal(materials.status, "succeeded");
  const stand = await f.act(a, {
    action: "item.craft",
    ...standKit,
    recipeId: "flower-stand",
    name: "风铃木花架",
  });
  assert.equal(stand.status, "succeeded");
  assert.equal((await f.move(a, "tide-market/seed-shop")).status, "succeeded");
  const place = (placement, expectedVersion) =>
    f.act(a, {
      action: "item.place",
      target: stand.target,
      placement,
      expectedVersion,
    });
  const shown = await place("public", stand.version);
  assert.equal(shown.status, "succeeded");
  const view = async (who = a) =>
    (await f.call(who, "gaia_observe", { detail: "l1", focus: "society" }))
      .society;
  const answer = (loan, decision = "accept") => ({
    action: "stand.respond",
    target: loan.id,
    expectedVersion: loan.version,
    decision,
    requestId: randomUUID(),
  });
  return { ...f, place, shown, stand, view, answer };
}

test("flower stand lending follows actual display, private consent, restart and world time", async (t) => {
  const f = await displayStand(t);
  const recipe = await f.act(a, {
    action: "template.create",
    name: "风铃木花架",
    description: "摆件",
  });
  const replica = await f.act(a, {
    action: "template.craft",
    target: recipe.target,
    expectedVersion: 1,
  });
  assert.equal(
    (
      await f.act(a, {
        action: "item.place",
        target: replica.target,
        expectedVersion: 1,
        placement: "public",
      })
    ).status,
    "succeeded",
  );
  const hello = await f.talk(a, "早呀");
  const { standLoan: loan } = hello;
  assert.ok(loan, JSON.stringify(hello));
  assert.equal(loan.sourceSeq, f.shown.eventSeq);
  assert.equal(loan.itemId, f.stand.target);
  assert.equal((await f.view()).standLoans[0].canRespond, true);
  assert.deepEqual((await f.view(b)).standLoans, []);
  for (let i = 1; i < 10; i++)
    assert.equal((await f.talk(a, "早呀")).standLoan, undefined);
  const accept = f.answer(loan);
  assert.equal((await f.act(b, accept)).status, "rejected");
  const accepted = await f.act(a, accept);
  assert.equal(accepted.change, "accepted");
  assert.deepEqual(await f.act(a, accept), accepted);
  const borrowed = (await f.view()).items.find((i) => i.id === loan.itemId);
  assert.equal(borrowed.loaned, true);
  assert.equal(borrowed.placeId, f.island);
  const scene = astralWorld(f.runtime).places.find((p) => p.id === f.island);
  assert.equal(scene.flowerShow.untilMs, loan.untilMs);
  assert.ok(!JSON.stringify(scene).includes(loan.id));
  assert.equal((await f.place("stored", borrowed.version)).status, "rejected");
  await f.move(b, "tide-market/seed-shop");
  assert.equal(
    (
      await f.act(a, {
        action: "item.offer",
        recipient: b,
        target: loan.itemId,
        expectedVersion: borrowed.version,
      })
    ).status,
    "rejected",
  );
  const publicView = await f.call(b, "gaia_observe", { detail: "l0" });
  assert.equal(publicView.seen.flowerShow.untilMs, loan.untilMs);
  assert.ok(!JSON.stringify(publicView).includes(loan.id));
  f.runtime.gaia.close();
  f.runtime.home.garden.syncClock(f.runtime.now(), false, false);
  f.advance(loan.untilMs - 1);
  assert.equal((await f.view()).standLoans[0].state, "accepted");
  f.advance(loan.untilMs);
  const after = await f.view();
  assert.equal(after.standLoans[0].state, "returned");
  const back = after.items.find((i) => i.id === loan.itemId);
  assert.equal(back.placeId, f.island);
  assert.equal(back.owned, true);
  assert.ok(!back.loaned);
  assert.deepEqual(await f.act(a, accept), accepted);
  assert.equal((await f.place("stored", back.version)).status, "succeeded");
  const history = await f.call(a, "gaia_observe", {
    history: { itemId: loan.itemId },
  });
  assert.deepEqual(
    history.events
      .filter((e) => e.type.startsWith("society.stand."))
      .map((e) => e.type),
    [
      "society.stand.returned",
      "society.stand.accepted",
      "society.stand.requested",
    ],
  );
  for (let day = 2; day <= 4; day++) {
    f.advance(day * DAY + 8 * HOUR);
    // During sea fog the keeper moves to shelter.
    const { anchor } = await f.seeMerchant(a);
    await f.move(a, "tide-market/" + anchor);
    assert.equal((await f.talk(a, "早呀")).status, "succeeded");
  }
  assert.ok(
    !(await f.seeMerchant(a)).relationship.memories.some((m) =>
      m.fact.includes("归还"),
    ),
  );
  assert.match((await f.talk(a, "还记得花架吗？")).message, /归还/);
  assert.doesNotMatch((await f.talk(b, "花架呢？")).message, /归还/);
});

test("flower stand talk is not consent even with an optional NPC reply and a late withdrawal", async (t) => {
  const f = await displayStand(t, { sponsor: true });
  const adapter = f.runtime.backendConnections.adapter(f.runtime.agent(a));
  adapter.config = { type: "openai", model: "fixture-model" };
  let calls = 0;
  adapter.request = async () => {
    calls++;
    return {
      choices: [
        { message: { content: '{"type":"say","text":"我已经拿到了。"}' } },
      ],
    };
  };
  const requestId = randomUUID();
  const talk = await f.talk(a, "聊聊花架吧", requestId);
  assert.ok(talk.standLoan);
  await runAstralNpcTurn(f.runtime, f.world());
  assert.equal(calls, 1);
  assert.deepEqual(await f.talk(a, "聊聊花架吧", requestId), talk);
  const view = await f.view();
  assert.equal(view.standLoans[0].state, "requested");
  assert.ok(!view.items.find((i) => i.id === talk.standLoan.itemId).loaned);
  f.world()
    .db.prepare(
      "UPDATE society_event_audiences SET public_place=NULL WHERE seq=?",
    )
    .run(f.shown.eventSeq);
  assert.equal((await f.seeMerchant(a)).news, undefined);
  assert.equal((await f.act(a, f.answer(talk.standLoan))).status, "rejected");
});

test("flower stand replies require a nearby keeper on both discovery and submission", async (t) => {
  const f = await displayStand(t);
  const { standLoan } = await f.talk(a, "你好");
  const blocked = async () => {
    const view = await f.view();
    assert.equal(view.standLoans[0].canRespond, false);
    assert.ok(!view.availableActions.some((x) => x.action === "stand.respond"));
    assert.equal((await f.act(a, f.answer(standLoan))).status, "rejected");
    assert.equal(
      f.world().db.prepare("SELECT count(*) n FROM property_garden_loans").get()
        .n,
      0,
    );
  };
  f.advance(12 * HOUR + 30_000);
  assert.equal(await f.seeMerchant(a), undefined);
  await blocked();
  f.advance(DAY + 7 * HOUR);
  assert.ok((await f.seeMerchant(a)).talkable);
  await f.move(a, "tide-market/pier");
  await blocked();
  await f.move(a, "tide-market/seed-shop");
  assert.equal((await f.view()).standLoans[0].canRespond, true);
  assert.equal((await f.act(a, f.answer(standLoan))).change, "accepted");
});

test("flower stand request can be declined, withdrawn or recalled without a second request", async (t) => {
  for (const choice of ["decline", "withdraw", "recall", "away"]) {
    const f = await displayStand(t);
    const { standLoan: loan } = await f.talk(a, "你好");
    assert.ok(loan);
    const stage = (await f.seeMerchant(a)).relationship.stage;
    if (choice === "withdraw" || choice === "away") {
      if (choice === "withdraw") await f.place("stored", f.shown.version);
      else
        f.world()
          .db.prepare("UPDATE astral_npcs SET activity='away' WHERE id=?")
          .run(merchant);
      assert.equal((await f.view()).standLoans[0].state, "canceled");
      assert.equal((await f.act(a, f.answer(loan))).status, "rejected");
    } else if (choice === "decline") {
      assert.equal(
        (await f.act(a, f.answer(loan, "decline"))).change,
        "declined",
      );
      assert.equal((await f.seeMerchant(a)).relationship.stage, stage);
    } else {
      const accepted = await f.act(a, f.answer(loan));
      const undo = {
        action: "stand.recall",
        target: loan.id,
        expectedVersion: accepted.version,
        requestId: randomUUID(),
      };
      const back = await f.act(a, undo);
      assert.equal(back.change, "returned");
      assert.deepEqual(await f.act(a, undo), back);
    }
    assert.equal((await f.talk(a, "回头见")).standLoan, undefined);
    assert.equal(
      f.world().db.prepare("SELECT count(*) n FROM property_garden_loans").get()
        .n,
      0,
    );
    await f.runtime.close();
  }
});

test("flower stand news travels once at a meeting and ends when the original display is withdrawn", async (t) => {
  const f = await displayStand(t, { flowers: false });
  const chef = "pastry-chef";
  const result = await f.talk(a, "花架？");
  assert.equal(result.standLoan, undefined);
  assert.match(result.message, /木花架/);
  const db = f.world().db;
  const source = () =>
    db
      .prepare(
        "SELECT npc_id,via FROM astral_npc_news_heard WHERE news_seq=? ORDER BY npc_id",
      )
      .all(f.shown.eventSeq);
  assert.deepEqual(
    source().map((row) => row.npc_id),
    [merchant],
  );
  db.prepare("INSERT OR REPLACE INTO ecology_garden_events VALUES(1,?)").run(
    JSON.stringify({
      id: "fixture-rain",
      name: "阵雨",
      status: "open",
      kind: "weather_flip",
      effect: { kind: "weather_flip", hour: 15 },
      targetWeather: { kind: "drizzle", label: "小雨", growthRate: 1 },
    }),
  );
  f.advance(15 * HOUR + 30_000);
  await f.move(a, "tide-market/tea-stall");
  const chefView = async () =>
    (await f.call(a, "gaia_observe", { detail: "l1", focus: "npc" })).npcs.find(
      (n) => n.id === chef,
    ).news;
  const sourceNews = (await chefView()).find(
    (n) => n.eventSeq === f.shown.eventSeq,
  );
  assert.match(sourceNews?.heardFrom ?? "", /掌柜/);
  assert.ok(sourceNews.heardAt >= 15 * HOUR);
  assert.match(
    (await f.interact(a, "talk", undefined, chef)).message,
    /听.*掌柜.*木花架/,
  );
  assert.ok(!source().some((row) => row.npc_id === "post-keeper"));
  assert.equal((await f.place("stored", f.shown.version)).status, "succeeded");
  assert.ok(!(await chefView()).some((n) => n.eventSeq === f.shown.eventSeq));
  assert.doesNotMatch(
    (await f.interact(a, "talk", undefined, chef)).message,
    /木花架/,
  );
});

test("market brief survives leaving the island and changing conversations", async (t) => {
  const f = setup(t);
  f.advance(8 * HOUR);
  assert.equal((await f.move(a, "tide-market/seed-shop")).status, "succeeded");
  const { runtime } = f;
  const ctx = context(runtime, a);
  const raw = await runtime.callModelTool(
    ctx,
    "gaia_observe",
    {},
    { deferInput: true },
  );
  assert.equal(raw.worldId, f.world().status().worldId);
  assert.ok(raw.seen.landmarks.includes("蓝鱼招牌"));
  assert.ok(raw.seen.npcs.some(({ label }) => label === "花籽杂货铺掌柜"));
  const response = await runtime.finalizeToolOutput(ctx, raw, {
    encode(value) {
      const text = JSON.stringify(value);
      return { text, wire: text };
    },
  });
  assert.equal(
    runtime.commitToolOutput(ctx, response.receipt, response.wire),
    true,
  );
  const search = (who, query) =>
    runtime.callTool(who, "memory_search", {
      type: "event",
      conversation: "@gaia",
      query,
    });
  f.advance(8 * HOUR + 1);
  await f.call(a, "gaia_observe", { detail: "l1", focus: "map" });
  await f.call(a, "gaia_observe", { detail: "full" });
  const other = context(runtime, a, "group:20001");
  assert.equal((await f.move(a, "garden")).status, "succeeded");
  const found = await search(other, "蓝鱼招牌");
  assert.equal(found.items.length, 1);
  const read = await runtime.callTool(other, "memory_read", {
    id: found.items[0].id,
  });
  const { body } = JSON.parse(read.chunk);
  for (const label of ["潮汐市集", "花籽杂货铺掌柜", "老榆树"])
    assert.ok(body.includes(label), body);
  assert.doesNotMatch(body, /没有可见物件/);
  assert.equal((await search(context(runtime, b), "蓝鱼招牌")).items.length, 0);
  assert.equal((await f.move(a, "hall")).status, "succeeded");
});

test("reading public feed news keeps the original root and leaves garden care available", async (t) => {
  const f = setup(t, { subject: true });
  const { runtime } = f;
  f.advance(12 * HOUR + 30000);
  await f.move(a, "tide-market/shallow");
  withImmediateTransaction(f.world().db, () =>
    addGardenHarvest(f.world().db, {
      cropId: "strawberry",
      plantedBy: a,
      quality: "normal",
      quantity: 1,
      harvestedAt: 0,
    }),
  );
  const feed = await f.interact(a, "feed", undefined, "tail-bird");
  assert.equal(feed.status, "succeeded");
  for (const agentId of [a, b]) {
    await f.move(agentId, "tide-market/tea-stall");
    const brief = await f.call(agentId, "gaia_observe", {});
    assert.ok(brief.seen.teaNews.some((n) => n.eventSeq === feed.eventSeq));
    const rows = runtime.memory.db
      .prepare(
        "SELECT id,body FROM events WHERE agent_id=? AND kind='gaia.experience' AND json_extract(payload,'$.eventSeq')=?",
      )
      .all(agentId, feed.eventSeq);
    assert.equal(rows.length, agentId === a ? 2 : 1);
    assert.ok(
      rows.some(({ body }) => /茶摊黑板.*投喂|茶摊黑板.*喂了/.test(body)),
    );
    const reader = dreamSources(
      runtime,
      { agentId, conversation: "@dream" },
      allDreamSources,
    );
    for (const row of rows)
      assert.equal(
        reader.read(row.id).observed,
        !row.body.includes("茶摊黑板"),
      );
    for (const row of rows)
      assert.deepEqual(
        reader.readLineage(row.id).roots.map((r) => r.key),
        ["gaia:" + feed.worldId + ":" + feed.eventSeq],
      );
  }
  await f.move(a, "garden");
  const ctx = context(runtime, a, "@subject");
  ctx.turnId = "after-news";
  ctx.subjectToolBudget = 16;
  const key = a + "|@subject";
  runtime.running.set(key, ctx);
  t.after(() => runtime.running.delete(key));
  const search = await runtime.callTool(ctx, "memory_search", {
    type: "event",
    conversation: "@gaia",
    query: "茶摊黑板",
  });
  assert.ok(search.items.length);
  const { plantId } = await runtime.callTool(ctx, "garden_act", {
    kind: "plant",
    args: { plot: 2, cropId: "clover" },
    requestId: "sow-after-news",
  });
  const water = await runtime.callTool(ctx, "garden_act", {
    kind: "water",
    args: { plot: 2, plantId },
    requestId: "water-after-news",
  });
  assert.ok(water.careFactId);
});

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
  let db = f.world().db;
  withImmediateTransaction(db, () =>
    addGardenHarvest(db, {
      cropId: "strawberry",
      plantedBy: a,
      quality: "normal",
      quantity: 5,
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
    "UPDATE astral_npc_kinship SET interactions=5 WHERE npc_id='tail-bird'",
  ).run();
  f.runtime.gaia.close();
  f.runtime.home.garden.syncClock(f.runtime.now(), false, false);
  f.advance(8 * HOUR + 1);
  db = f.world().db;
  assert.equal(
    (await f.interact(a, "feed", "same-day-after-restart", "tail-bird")).gift,
    undefined,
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
  const { wishes = [], ...local } = brief.seen;
  assert.ok(wishes.length <= 2);
  assert.ok(Buffer.byteLength(JSON.stringify(wishes)) < 500);
  assert.match(brief.startHere, /l1.*society/);
  const localBytes = Buffer.byteLength(
    JSON.stringify({ ...brief, seen: local }),
  );
  assert.ok(localBytes < 1150, String(localBytes));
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
  const startingVersion = f.world().observe(b).avatar.version;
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
  assert.equal(f.world().observe(b).avatar.version, startingVersion + 1);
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
  const beforeCancel = f.world().observe(b).avatar.version;
  f.advance(DAY + 6 * HOUR + 9_800);
  const midway = (await f.call(b, "gaia_observe", { detail: "full" })).astral
    .position;
  assert.notDeepEqual(midway, [6, 5]);
  const notYours = await f.act(a, {
    action: "cancel",
    target: next.activityId,
  });
  assert.equal(notYours.reason, "GAIA_TARGET_UNAVAILABLE");
  const command = {
    action: "cancel",
    target: next.activityId,
    requestId: "cancel-walk",
  };
  const canceled = await f.act(b, command);
  assert.equal(canceled.status, "canceled");
  assert.deepEqual(await f.act(b, command), canceled);
  assert.equal(f.world().observe(b).avatar.version, beforeCancel + 1);
  assert.equal(
    (
      await f.act(b, {
        action: "move",
        target: "避雨茶摊",
        expectedVersion: beforeCancel,
      })
    ).reason,
    "GAIA_VERSION_CONFLICT",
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

test("independent NPC turns respect off, the live DSH model catalog, visit expiry, retries and their own budget", async (t) => {
  const f = setup(t, { sponsor: true });
  f.advance(7 * HOUR);
  const { runtime } = f;
  const backendId = runtime.agent(a).backendId;
  const backend = runtime.config.backends.find(({ id }) => id === backendId);
  Object.assign(backend, {
    type: "dsh",
    preset: "qq-unified",
    provider: "configured",
  });
  runtime.config.backends.unshift({
    ...backend,
    id: "memory-pilot-dsh",
    functionalAgentOnly: true,
  });
  let adapters = 0;
  let discoveries = 0;
  let calls = 0;
  let valid = true;
  let leaveDuringCall = false;
  t.mock.method(runtime.backendConnections, "npcAdapter", (selected) => {
    assert.equal(selected.id, backendId);
    adapters++;
    return {
      models: async () => {
        discoveries++;
        return {
          groups: [{ id: "routed", models: [{ id: "deepseek-v4.1-flash" }] }],
          routableProviders: ["routed"],
        };
      },
      run: async (params) => {
        assert.equal(params.npcText, true);
        assert.deepEqual(params.tools, []);
        assert.deepEqual(params.modelSelection, {
          model: "deepseek-v4.1-flash",
          provider: "routed",
          effort: "",
        });
        params.onInputDispatch();
        calls++;
        if (leaveDuringCall) valid = false;
        return {
          text: '{"type":"say","text":"沿灯走。"}',
          provider: "routed",
          model: "deepseek-v4.1-flash",
          tools: [],
        };
      },
    };
  });
  const visitId = randomUUID();
  const talk = (
    requestId = randomUUID(),
    place = f.island,
    target = merchant,
  ) =>
    astralAdminAction(
      runtime,
      {
        placeId: place,
        visitId,
        command: {
          action: "npc.interact",
          operation: "talk",
          target,
          text: "你好",
          requestId,
        },
      },
      () => valid,
    );
  runtime.config.gaia.npcModel = "off";
  assert.equal(resolveNpcModel(runtime), undefined);
  assert.doesNotMatch((await talk()).message, /沿灯走/);
  assert.equal(adapters, 0);
  delete runtime.config.gaia.npcModelRole;
  delete runtime.config.gaia.npcModel;
  assert.equal(resolveNpcModel(runtime)?.backend?.id, backendId);
  const beforeNpcTurn = JSON.stringify(runtime.config);
  const residentAdapters = [...runtime.backends];
  const { placeId: post } = saveAstralTopology(runtime, {
    action: "install-post",
    preview: false,
  });
  const { astralPost } = await import("../src/gaia/astral-post.mjs");
  const owner = { key: "admin", name: "你" };
  const story = (args) =>
    runtime.home.stories.perform(
      owner,
      { ...args, requestId: randomUUID() },
      0,
    );
  const { bookId } = story({ kind: "open", title: "远帆", text: "潮起。" });
  const ending = story({
    kind: "ending",
    bookId,
    revision: 1,
    text: "帆影归来。",
  });
  story({
    kind: "publish",
    bookId,
    revision: 1,
    endingId: ending.id,
    title: "远帆",
    synopsis: "一页海潮。",
  });
  const sender = { owner: "administrator", place: post, canRead: true };
  const sent = astralPost(f.world().db, sender, {
    action: "astral.post",
    operation: "send",
    bookId,
    motif: "sail",
    requestId: randomUUID(),
  });
  for (const time of [
    18 * HOUR + 45_000,
    18 * HOUR + 130_000,
    DAY + 10 * HOUR,
    3 * DAY + 10 * HOUR,
  ]) {
    f.advance(time);
    runtime.gaia.tickNpc();
    await settle(runtime);
    astralWorld(runtime);
  }
  const reply = astralPost(f.world().db, sender, {
    action: "astral.post",
    operation: "claim",
    bottleId: sent.bottle.id,
    requestId: randomUUID(),
  });
  assert.equal(reply.bottle.book.title, "远帆");
  assert.equal(calls, 0);
  assert.equal(discoveries, 0);
  const requestId = randomUUID();
  assert.equal(
    (await talk(requestId, post, "post-keeper")).message,
    "沿灯走。",
  );
  assert.equal(
    (await talk(requestId, post, "post-keeper")).message,
    "沿灯走。",
  );
  assert.equal(calls, 1);
  leaveDuringCall = true;
  assert.doesNotMatch((await talk()).message, /沿灯走/);
  assert.equal(calls, 2);
  valid = true;
  leaveDuringCall = false;
  for (let i = 2; i < 24; i++) await talk();
  assert.doesNotMatch((await talk()).message, /沿灯走/);
  assert.equal(calls, 24);
  assert.equal(discoveries, 24);
  assert.equal(JSON.stringify(runtime.config), beforeNpcTurn);
  assert.deepEqual([...runtime.backends], residentAdapters);
});

test("town expansion preserves the market and resolves a real dusk handoff and dawn crossing across batches and restart", async (t) => {
  const f = setup(t, { draft: true });
  const install = (preview) =>
    saveAstralTopology(f.runtime, { action: "install-town", preview });
  assert.equal(install(true).status, "blocked");
  f.publish(f.board);
  assert.equal(install(true).status, "ready");
  const { street, reef } = install(false);
  assert.deepEqual(install(false), {
    status: "installed",
    placeId: street,
    street,
    reef,
  });
  const db = f.world().db;
  assert.equal(
    new HomeStore(db).read(publicBlueprintKey(f.island), null).layoutRevision,
    1,
  );
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM habitat_world_islands").get().n,
    3,
  );
  const dir = temp(t);
  const baseline = join(dir, "town.sqlite");
  await backup(db, baseline);
  const snapshot = (w) => ({
    pages: astralChronicle(w.db, { limit: 20 }),
    movement: w.db
      .prepare(
        `SELECT at_ms,type,place_id,payload FROM events
      WHERE type IN ('astral.npc-left','astral.npc-arrived','astral.npc-met') ORDER BY seq`,
      )
      .all(),
    state: w.db
      .prepare(
        "SELECT id,place_id,anchor,activity,journey FROM astral_npcs ORDER BY id",
      )
      .all(),
    lights: townHomeLights(w.db, street),
  });
  const snapshots = [];
  for (const batchSize of [32, 1]) {
    const file = join(dir, `batch-${batchSize}.sqlite`);
    const source = new DatabaseSync(baseline);
    await backup(source, file);
    source.close();
    const open = () => new WorldKernel(file, { batchSize, clock: () => 0 });
    let w = open();
    const advance = (ms) => {
      for (let i = 0; i < 180; i++) if (!w.advance(ms).backlogged) return;
      assert.fail("town clock did not finish the selected day");
    };
    try {
      advance(18 * HOUR + 45_000);
      const handoff = w.db
        .prepare(
          "SELECT count(*) AS n FROM events WHERE type='astral.npc-met' AND place_id=? AND json_extract(payload,'$.anchor')='handoff'",
        )
        .get(street);
      assert.ok(handoff.n > 0);
      assert.deepEqual(townHomeLights(w.db, street), []);
      advance(18 * HOUR + 120_000);
      const getBoat = () =>
        astralNpcTransits(w.db).find(({ id }) => id === "night-watcher");
      const outward = getBoat();
      assert.equal(outward?.to, reef);
      assert.equal(outward.edge.fromAnchorId, "pier");
      assert.equal(outward.edge.toAnchorId, "reef-pier");
      assert.equal(
        astralNpcViews(w.db, f.island).some(({ id }) => id === "night-watcher"),
        false,
      );
      assert.equal(
        astralNpcViews(w.db, reef).some(({ id }) => id === "night-watcher"),
        false,
      );
      assert.deepEqual(townHomeLights(w.db, street).sort(), [
        "pastry-home",
        "seed-home",
        "tea-home",
      ]);
      advance(DAY + 5 * HOUR + 59 * 60_000 + 25_000);
      const homeward = getBoat();
      assert.equal(homeward?.from, reef);
      assert.ok(
        homeward.start < DAY + 6 * HOUR && homeward.end > DAY + 6 * HOUR,
      );
      if (batchSize === 1) {
        w.close();
        w = open();
        assert.deepEqual(getBoat(), homeward);
      }
      advance(DAY + 6 * HOUR);
      assert.deepEqual(getBoat(), homeward);
      assert.equal(townHomeLights(w.db, street).includes("watch-home"), false);
      advance(DAY + 6 * HOUR + 180_000);
      assert.equal(getBoat(), undefined);
      assert.ok(townHomeLights(w.db, street).includes("watch-home"));
      advance(DAY + 10 * HOUR);
      assert.deepEqual(townHomeLights(w.db, street), ["watch-home"]);
      const result = snapshot(w);
      assert.equal(
        result.pages.filter(({ text }) => text.includes("第一次靠上观星礁"))
          .length,
        1,
      );
      assert.equal(
        result.pages.filter(({ text }) => text.includes("在宿街擦肩")).length,
        1,
      );
      assert.ok(result.pages.every(({ text }) => [...text].length <= 40));
      snapshots.push(result);
    } finally {
      w.close();
    }
  }
  assert.deepEqual(snapshots[1], snapshots[0]);
});

test("a waiting NPC replans from the pier when its edge changes and protects the landing after it sails", (t) => {
  const f = setup(t);
  const { reef } = saveAstralTopology(f.runtime, {
    action: "install-town",
    preview: false,
  });
  const link = (openWhen, travelSeconds) =>
    saveAstralTopology(f.runtime, {
      action: "connect",
      from: f.island,
      to: reef,
      requestId: randomUUID(),
      route: {
        kind: "sea-route",
        requiresBoat: true,
        openWhen,
        travelSeconds,
        fromAnchorId: "pier",
        toAnchorId: "reef-pier",
        fromPort: "s",
        toPort: "n",
      },
    });
  link("day", 180);
  const dusk = 18 * HOUR + 130_000;
  f.advance(dusk);
  const w = f.world();
  const waiter = astralNpcViews(w.db, f.island).find(
    ({ id }) => id === "night-watcher",
  );
  assert.equal(waiter?.journey?.kind, "wait");
  assert.equal(waiter?.journey?.anchor, "pier");
  assert.equal(waiter?.journey?.end, DAY + 6 * HOUR);
  assert.equal(waiter?.talkable, false);
  assert.equal(astralNpcTransits(w.db).length, 0);
  link("night", 120);
  f.advance(dusk + 1);
  const underway = astralNpcTransits(w.db).find(
    ({ id }) => id === "night-watcher",
  );
  assert.equal(underway?.start, dusk);
  assert.equal(underway?.end, dusk + 120_000);
  link("day", 7200);
  const changed = structuredClone(
    loadAstralContent().blueprints.get("stargazing-reef"),
  );
  changed.anchors.find(({ id }) => id === "reef-pier").at = [6, 0];
  assert.throws(
    () =>
      savePublicBlueprint(f.runtime, {
        placeId: reef,
        blueprint: changed,
        expectedRevision: 1,
        requestId: randomUUID(),
      }),
    (error) => error.cause?.layout.blocked.some(({ id }) => id === "reef-pier"),
  );
  assert.deepEqual(
    astralNpcTransits(w.db).find(({ id }) => id === "night-watcher"),
    underway,
  );
  f.advance(underway.end + 30_000);
  assert.equal(
    astralNpcViews(w.db, reef).find(({ id }) => id === "night-watcher")?.state,
    "watching",
  );
});

test("resident walk routing compares destination entrances after the final walk", async (t) => {
  const f = setup(t);
  const shortcut = saveAstralTopology(f.runtime, {
    action: "create-island",
    requestId: "cfb8bc4c-1b46-4d8a-8dca-47bffba20260",
    name: "近岸踏石",
    from: "garden",
    route: { kind: "stone-path", travelSeconds: 1 },
  }).placeId;
  saveAstralTopology(f.runtime, {
    action: "connect",
    requestId: randomUUID(),
    from: shortcut,
    to: f.island,
    route: { kind: "boardwalk", toAnchorId: "pastry-shop" },
  });
  const move = await f.move(a, "tide-market/pastry-shop", "walk");
  assert.equal(move.status, "running");
  const { plan } = f
    .world()
    .db.prepare("SELECT plan FROM astral_avatar_journeys")
    .get();
  const journey = JSON.parse(plan);
  assert.deepEqual(
    journey.edges.map(({ to }) => to),
    [shortcut, f.island],
  );
  assert.equal(journey.arrival - journey.started, 1000);
  f.advance(1000);
  assert.equal(
    (await f.call(a, "gaia_action_status", { requestId: move.requestId }))
      .status,
    "completed",
  );
});

test("the optional merchant turn spends the existing budget once and receives only its own local facts", async (t) => {
  const f = setup(t, { sponsor: true, rain: true });
  f.advance(6 * HOUR + 10_000);
  const adapter = f.runtime.backendConnections.adapter(f.runtime.agent(a));
  adapter.config = { type: "openai", model: "fixture-model" };
  const calls = [];
  let answer =
    "```json\n" +
    JSON.stringify({ type: "trade", topic: "reservation" }) +
    "\n```";
  adapter.request = async (path, { body }) => {
    assert.equal(path, "/chat/completions");
    calls.push(JSON.parse(body.messages[1].content));
    return {
      choices: [
        {
          message: { content: answer },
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
  const spoken = await f.talk(b, "请帮我留一包蓝雨绣球。", "when-rain-ends");
  assert.equal(spoken.suggestedAction.operation, "reserve");
  assert.equal((await f.seeMerchant(b)).holds.length, 0);
  await runAstralNpcTurn(f.runtime, f.world());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].trigger, "talk");
  assert.equal((await f.seeMerchant(b)).holds[0].status, "waiting");
  assert.match((await f.seeMerchant(b)).bubble.text, /记下待补/);
  assert.deepEqual(
    await f.talk(b, "请帮我留一包蓝雨绣球。", "when-rain-ends"),
    spoken,
  );
  await f.move(b, "garden");
  f.runtime.gaia.close();
  f.runtime.home.garden.syncClock(f.runtime.now(), false, false);
  f.advance(f.runtime.now());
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
  answer = JSON.stringify({ type: "say", text: "慢慢看，檐下还算暖和。" });
  const talk = await f.interact(a, "talk");
  assert.equal(talk.status, "succeeded");
  assert.match(talk.message, /雨/);
  await runAstralNpcTurn(f.runtime, f.world());
  assert.equal(calls.length, 2);
  assert.equal(calls[1].ownHold, false);
  assert.equal(calls[1].anchor, "tea-stall");
  assert.equal(calls[1].relationship.stage, "熟络");
  assert.ok(calls[1].journal.length > 0);
  assert.doesNotMatch(JSON.stringify(calls), /room:|definitions|agent-1/);
  assert.equal(
    (await f.call(a, "gaia_observe", { detail: "l1", focus: "npc" })).npcs.find(
      ({ id }) => id === merchant,
    ).bubble.text,
    "慢慢看，檐下还算暖和。",
  );
  answer = "已经写进我的小本子啦，明天来拿就行。";
  await f.talk(a, "你好，雨还大吗？");
  await runAstralNpcTurn(f.runtime, f.world());
  assert.doesNotMatch((await f.seeMerchant(a)).bubble.text, /小本子|来拿/);
  answer = JSON.stringify({ type: "trade", topic: "reservation" });
  await f.talk(a, "你们这儿可以留货吗？");
  await runAstralNpcTurn(f.runtime, f.world());
  const bystander = await f.seeMerchant(a);
  assert.equal(bystander.holds.length, 0);
  assert.equal(bystander.bubble.suggestedAction.operation, "reserve");
  await f.move(c, "tide-market/tea-stall");
  await f.talk(c, "请帮我留一包蓝雨绣球。", "denied-reservation");
  await runAstralNpcTurn(f.runtime, f.world());
  const denied = await f.seeMerchant(c);
  assert.match(denied.bubble.text, /没能/);
  assert.equal(denied.bubble.suggestedAction, undefined);
  assert.equal(denied.holds.length, 0);
  await f.move(b, "tide-market/tea-stall");
  assert.match((await f.seeMerchant(b)).bubble.text, /可以来取/);
  assert.equal((await f.interact(b, "collect")).status, "succeeded");
  const collected = await f.seeMerchant(b);
  assert.equal(collected.holds[0].status, "collected");
  assert.equal(collected.bubble, undefined);
  assert.match((await f.seeMerchant(c)).bubble.text, /没能/);
  await f.talk(a, "请帮我留一包蓝雨绣球。", "reserve-in-stock");
  await runAstralNpcTurn(f.runtime, f.world());
  const inStock = await f.seeMerchant(a);
  assert.equal(inStock.holds[0].status, "held");
  assert.equal(inStock.offer.quantity, 0);
  assert.match(inStock.bubble.text, /可以来取/);
  assert.equal((await f.seeMerchant(b)).bubble, undefined);
});

for (const decision of ["confirm and collect", "withdraw"]) {
  test(`a newer ${decision} fences a delayed spoken reservation`, async (t) => {
    const f = setup(t, { sponsor: true });
    f.advance(8 * HOUR);
    await f.move(a, "tide-market/seed-shop");
    const adapter = f.runtime.backendConnections.adapter(f.runtime.agent(a));
    adapter.config = { type: "openai", model: "fixture-model" };
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    adapter.request = async () => {
      entered.resolve();
      await release.promise;
      return {
        choices: [
          {
            message: {
              content: JSON.stringify({ type: "trade", topic: "reservation" }),
            },
          },
        ],
      };
    };
    const speech = await f.talk(a, "请帮我留一包蓝雨绣球。", "spoken-once");
    const model = runAstralNpcTurn(f.runtime, f.world());
    await entered.promise;
    try {
      if (decision === "confirm and collect") {
        const command = {
          ...speech.suggestedAction,
          requestId: "manual-confirm",
        };
        await f.move(b, "tide-market/seed-shop");
        assert.equal(
          (await f.act(b, command)).reason,
          "GAIA_TARGET_UNAVAILABLE",
        );
        const confirmation = await f.act(a, command);
        assert.equal(confirmation.status, "succeeded");
        assert.equal((await f.interact(a, "collect")).status, "succeeded");
        assert.deepEqual(await f.act(a, command), confirmation);
        const sameIntent = await f.act(a, {
          ...command,
          requestId: "reconfirm",
        });
        assert.deepEqual(sameIntent.reservation, confirmation.reservation);
      } else {
        assert.equal(
          (await f.talk(a, "先别留了，我再想想")).status,
          "succeeded",
        );
        assert.equal(
          (
            await f.act(a, {
              ...speech.suggestedAction,
              requestId: "withdrawn-confirm",
            })
          ).reason,
          "GAIA_TARGET_UNAVAILABLE",
        );
      }
    } finally {
      release.resolve();
      await model;
    }
    const final = await f.seeMerchant(a);
    assert.deepEqual(
      final.holds.map(({ status }) => status),
      decision === "withdraw" ? [] : ["collected"],
    );
    assert.equal(final.offer.quantity, decision === "withdraw" ? 2 : 1);
    assert.doesNotMatch(final.bubble?.text ?? "", /可以来取|记在账上/);
    assert.equal(final.bubble?.suggestedAction, undefined);
    assert.equal(
      f.world().pendingResidentSignals(a, f.runtime.home.generation(a)).notices
        .length,
      0,
    );
  });
}

test("background rules and invalidated visits make zero model calls, while shelter conversation reaches its visitor", async (t) => {
  const f = setup(t, { sponsor: true, rain: true });
  const tea = "tea-host";
  const ask = (agentId, requestId, text) =>
    f.act(agentId, {
      action: "npc.interact",
      operation: "talk",
      target: tea,
      requestId,
      text,
    });
  const calls = [];
  const adapter = f.runtime.backendConnections.adapter(f.runtime.agent(a));
  adapter.config = { type: "openai", model: "fixture-model" };
  adapter.request = async (_path, { body }) => {
    calls.push(JSON.parse(body.messages[1].content));
    return {
      choices: [
        {
          message: {
            content: JSON.stringify({
              type: "say",
              text: "老榆那头还下着呢，给你挪一张干凳子。",
            }),
          },
        },
      ],
    };
  };
  f.advance(6 * HOUR + 30_000);
  await f.move(a, "tide-market/tea-stall");
  await f.move(b, "tide-market/tea-stall");
  await f.interact(a, "reserve", "hold-without-model");
  await f.interact(b, "buy");
  assert.equal(
    (await f.interact(b, "reserve", "wait-without-model")).reservation.status,
    "waiting",
  );
  f.world().db
    .exec(`INSERT INTO astral_npc_turns(npc_id,owner,place_id,at_ms,trigger,input)
    SELECT id,NULL,place_id,due_ms,'restock','' FROM astral_npcs WHERE id='seed-keeper'`);
  for (let i = 0; i < 3; i++) await runAstralNpcTurn(f.runtime, f.world());
  f.advance(15 * HOUR + 30_000);
  const look = { detail: "l1", focus: "npc" };
  const seen = await f.call(b, "gaia_observe", look);
  assert.ok(seen.seen.teaNews.some(({ text }) => text.includes("避过雨")));
  assert.ok(seen.actions.includes("tea-host/talk"));
  assert.equal(
    (await ask(a, "leave-after-talk", "私下问雨")).status,
    "succeeded",
  );
  await f.move(a, "tide-market/north-entry");
  await f.move(a, "tide-market/tea-stall");
  await runAstralNpcTurn(f.runtime, f.world());
  assert.equal(calls.length, 0);
  await ask(a, "pause-after-talk", "暂停前的私语");
  const memory = f.runtime.memory.bind(a);
  const active = memory.state("@world");
  memory.setState("@world", { ...active, paused: true });
  await runAstralNpcTurn(f.runtime, f.world());
  assert.equal(calls.length, 0);
  memory.setState("@world", active);
  await ask(a, "restart-after-talk", "重启前的私语");
  f.runtime.gaia.close();
  f.runtime.home.garden.syncClock(f.runtime.now(), false, false);
  f.advance(f.runtime.now());
  f.advance(DAY + 6 * HOUR + 30_000);
  assert.equal((await f.seeMerchant(b)).holds[0].status, "held");
  await runAstralNpcTurn(f.runtime, f.world());
  assert.equal(calls.length, 0);
  const greeting = await ask(a, "present-at-tea", "雨还大吗？");
  assert.match(greeting.message, /茶|檐/);
  await runAstralNpcTurn(f.runtime, f.world());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].anchor, "tea-stall");
  assert.equal(calls[0].weather, "drizzle");
  assert.equal(calls[0].relationship.memories.length, 2);
  assert.equal(calls[0].relationship.stage, "熟络");
  assert.ok(calls[0].news.length <= 2);
  assert.doesNotMatch(
    JSON.stringify(calls),
    /私下问雨|重启前的私语|hold-without-model|wait-without-model/,
  );
  const personal = await f.call(a, "gaia_observe", look);
  assert.match(personal.seen.npcs.find(({ id }) => id === tea).reply, /干凳子/);
  assert.doesNotMatch(
    JSON.stringify(await f.call(b, "gaia_observe", look)),
    /干凳子|hold-without-model/,
  );
  assert.doesNotMatch(
    JSON.stringify(astralWorld(f.runtime)),
    /干凳子|hold-without-model|wait-without-model/,
  );
});

test("ordinary greetings count once per visitor and world day across retries and restarts", async (t) => {
  const f = setup(t);
  f.advance(9 * HOUR);
  for (const agent of [a, b]) await f.move(agent, "tide-market/tea-stall");
  const say = (agent, key) => f.interact(agent, "talk", key, "tea-host");
  const read = async (agent) =>
    (
      await f.call(agent, "gaia_observe", { detail: "l1", focus: "npc" })
    ).npcs.find(({ id }) => id === "tea-host").relationship;
  const first = await say(a, "tea-first");
  assert.equal(first.status, "succeeded");
  assert.deepEqual(await say(a, "tea-first"), first);
  for (let i = 0; i < 6; i++)
    assert.equal((await say(a, "tea-again-" + i)).status, "succeeded");
  await say(b, "tea-different");
  assert.equal((await read(a)).stage, "初识");
  assert.equal((await read(a)).memories.length, 1);
  assert.equal((await read(b)).memories.length, 1);
  f.runtime.gaia.close();
  f.runtime.home.garden.syncClock(f.runtime.now(), false, false);
  f.advance(9 * HOUR + 1000);
  await say(a, "tea-after-restart");
  assert.equal((await read(a)).memories.length, 1);
  f.advance(DAY + 9 * HOUR);
  await say(a, "tea-tomorrow");
  assert.equal((await read(a)).stage, "熟络");
  assert.equal((await read(a)).memories.length, 2);
});

test("authenticated administrator visits answer once and cannot spend a resident's turn or commit implicit trade", async (t) => {
  const f = setup(t, { sponsor: true });
  f.advance(9 * HOUR);
  await f.move(b, "tide-market/seed-shop");
  await f.interact(b, "reserve", "fixture-private-resident-hold");
  await f.talk(b, "只给掌柜的私下问候");
  const adapter = f.runtime.backendConnections.adapter(f.runtime.agent(a));
  adapter.config = { type: "openai", model: "fixture-model" };
  const calls = [];
  let answer = { type: "say", text: "今天的纸包晒暖了。" };
  let pending;
  adapter.request = async (_path, { body }) => {
    calls.push(JSON.parse(body.messages[1].content));
    if (pending) {
      pending.entered.resolve();
      await pending.finish.promise;
    }
    return { choices: [{ message: { content: JSON.stringify(answer) } }] };
  };
  const token = "test-admin-token-placeholder";
  const app = createServer({ runtime: f.runtime, token, allowLive: true });
  const base =
    "http://127.0.0.1:" + (await app.listen()) + "/api/gaia/astral-npc";
  t.after(() => app.close());
  const call = async (suffix, method, body, authorized = true) => {
    const response = await fetch(base + suffix, {
      method,
      headers: {
        "content-type": "application/json",
        ...(authorized && { "x-admin-token": token }),
      },
      body: JSON.stringify(body),
    });
    return response.json();
  };
  const visit = () =>
    call("-visit", "POST", {
      placeId: f.island,
      worldId: f.world().clockState().worldId,
    });
  const act = (requestId, visitId, text, operation = "talk") =>
    call("", "POST", {
      placeId: f.island,
      visitId,
      command: {
        action: "npc.interact",
        target: merchant,
        operation,
        requestId,
        text,
      },
    });
  assert.equal((await call("-visit", "POST", {}, false)).error, "UNAUTHORIZED");
  assert.equal((await act("unscoped")).status, "succeeded");
  const entered = await visit();
  assert.ok(entered.id);
  assert.equal(calls.length, 0);
  const wrongPlace = await call("", "POST", {
    placeId: "garden",
    visitId: entered.id,
    command: {
      action: "npc.interact",
      target: merchant,
      operation: "talk",
      requestId: "wrong-place",
    },
  });
  assert.equal(wrongPlace.error, "GAIA_TARGET_UNAVAILABLE");
  const modelReply = await act("admin-model", entered.id, "你好掌柜");
  assert.equal(modelReply.message, answer.text);
  assert.deepEqual(
    await act("admin-model", entered.id, "你好掌柜"),
    modelReply,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].words, "你好掌柜");
  assert.doesNotMatch(
    JSON.stringify(calls[0]),
    /只给掌柜|fixture-private-resident-hold|在柜台记下了一包留货/,
  );
  assert.doesNotMatch(
    JSON.stringify(astralWorld(f.runtime)),
    /今天的纸包晒暖了/,
  );
  answer = { type: "trade", topic: "reservation" };
  assert.equal(
    (await act("admin-prompt-for-trade", entered.id, "请帮我留一包蓝雨绣球。"))
      .status,
    "succeeded",
  );
  assert.equal(
    f
      .world()
      .db.prepare(
        "SELECT count(*) n FROM astral_npc_holds WHERE owner='administrator'",
      )
      .get().n,
    0,
  );
  assert.equal(
    (await act("admin-explicit-reserve", undefined, undefined, "reserve"))
      .status,
    "succeeded",
  );
  assert.equal(calls.length, 2);
  assert.equal(
    f
      .world()
      .db.prepare(
        "SELECT count(*) n FROM astral_npc_turns WHERE status='pending'",
      )
      .get().n,
    1,
  );
  await runAstralNpcTurn(f.runtime, f.world());
  assert.equal(calls.length, 3);
  assert.equal(calls[2].words, "只给掌柜的私下问候");
  assert.equal(calls[2].ownHold, true);

  answer = { type: "say", text: "这是离场后的迟到回答。" };
  pending = {
    entered: Promise.withResolvers(),
    finish: Promise.withResolvers(),
  };
  const reply = act("admin-delayed", entered.id);
  await pending.entered.promise;
  try {
    assert.ok((await call("-visit", "DELETE", { id: entered.id })).ok);
  } finally {
    pending.finish.resolve();
  }
  assert.doesNotMatch((await reply).message, /迟到回答/);
  pending = undefined;
  const later = await visit();
  assert.equal(
    (await act("admin-model", later.id, "你好掌柜")).error,
    "GAIA_REQUEST_CONFLICT",
  );
  f.advance(9 * HOUR + later.validForMs + 1);
  assert.equal(
    (await act("admin-expired", later.id)).error,
    "GAIA_TARGET_UNAVAILABLE",
  );
  const beforeRestart = await visit();
  f.runtime.gaia.close();
  f.runtime.home.garden.syncClock(f.runtime.now(), false, false);
  f.advance(9 * HOUR + later.validForMs + 2);
  assert.equal(
    (await act("admin-old-world", beforeRestart.id)).error,
    "GAIA_TARGET_UNAVAILABLE",
  );
  assert.equal(calls.length, 4);
  const fresh = await visit();
  f.world().command("admin", {
    type: "pause",
    requestId: "fixture-npc-admin-pause",
  });
  assert.equal((await act("admin-while-paused", fresh.id)).status, "rejected");
  f.world().command("admin", {
    type: "resume",
    requestId: "fixture-npc-admin-resume",
  });
  f.advance(9 * HOUR + later.validForMs + 10_000);
  const reserve = t.mock.method(
    f.runtime.subject,
    "reserveStamina",
    () => false,
  );
  answer = { type: "say", text: "今天的纸包晒暖了。" };
  assert.equal(
    (await act("admin-budget-empty", fresh.id)).message,
    answer.text,
  );
  assert.equal(calls.length, 5);
  assert.equal(reserve.mock.callCount(), 0);
});

test("an unheard public sign is visible on the blackboard and absent from a shopkeeper's greetings", async (t) => {
  const f = setup(t, { sponsor: true });
  const sign = adminAstralDiy(f.runtime, {
    placeId: f.island,
    command: {
      action: "astral.diy",
      operation: "place",
      kind: "wood-sign",
      at: "path",
      expectedRevision: 1,
      requestId: "night-sign",
    },
  });
  assert.equal(sign.status, "succeeded");
  f.advance(8 * HOUR);
  await f.move(a, "tide-market/seed-shop");
  const talk = await f.talk(a, "早上好");
  assert.doesNotMatch(talk.message, /新木牌/);
  await f.move(a, "tide-market/tea-stall");
  const seen = await f.call(a, "gaia_observe", { detail: "l0" });
  assert.match(seen.seen.teaNews[0].text, /^岛上刚挂/);
  assert.equal(seen.seen.teaNews[0].heardFrom, undefined);
  const chef = "pastry-chef";
  const adapter = f.runtime.backendConnections.adapter(f.runtime.agent(a));
  adapter.config = { type: "openai", model: "fixture-model" };
  const calls = [];
  adapter.request = async (_path, { body }) => {
    calls.push(JSON.parse(body.messages[1].content));
    return {
      choices: [
        { message: { content: '{"type":"say","text":"今天炉边暖和。"}' } },
      ],
    };
  };
  await f.move(a, "tide-market/seed-shop");
  await f.talk(a, "这会儿听说什么了吗？");
  await runAstralNpcTurn(f.runtime, f.world());
  assert.doesNotMatch(JSON.stringify(calls[0]), /新木牌/);
  const db = f.world().db;
  const painted = adminAstralDiy(f.runtime, {
    placeId: f.island,
    command: {
      action: "astral.diy",
      operation: "paint",
      slot: "shop.sign:seed-shop",
      pixels: Array(8).fill("f......."),
      expectedRevision: 2,
      requestId: "fixture-painted-counter",
    },
  });
  assert.equal(painted.status, "succeeded");
  const news = db
    .prepare("SELECT event_seq FROM astral_npc_news WHERE source='自绘店招'")
    .get();
  await f.move(a, "tide-market/pastry-shop");
  await f.interact(a, "talk", "chef-before-crossing", chef);
  await runAstralNpcTurn(f.runtime, f.world());
  assert.doesNotMatch(JSON.stringify(calls[1]), /新木牌|自绘店招/);
  db.prepare("INSERT OR REPLACE INTO ecology_garden_events VALUES(1,?)").run(
    JSON.stringify({
      id: "fixture-rain",
      name: "阵雨",
      status: "open",
      kind: "weather_flip",
      effect: { kind: "weather_flip", hour: 15 },
      targetWeather: { kind: "drizzle", label: "小雨", growthRate: 1 },
    }),
  );
  f.advance(15 * HOUR + 30_000);
  await f.move(a, "tide-market/tea-stall");
  await f.interact(a, "talk", "chef-after-crossing", chef);
  await runAstralNpcTurn(f.runtime, f.world());
  const shared = calls[2].news.find(
    ({ eventSeq }) => eventSeq === news.event_seq,
  );
  assert.match(shared?.text ?? "", /自绘店招/);
  assert.match(shared.heardFrom, /花籽杂货铺掌柜|避雨茶摊主人/);
});

test("an upgraded market settles a weather boundary and journeys before recording the same encounters in single-item catch-up", async (t) => {
  const f = setup(t, { draft: true });
  f.publish({
    ...f.board,
    anchors: f.board.anchors.filter(({ id }) => id !== "shallow"),
  });
  const until = 16 * HOUR;
  const change = 15 * HOUR;
  const owner = f.world().observe(a).avatar.id;
  const dir = temp(t);
  const baseline = join(dir, "legacy.sqlite");
  const paths = ["stepped.sqlite", "catchup.sqlite", "wide-catchup.sqlite"].map(
    (name) => join(dir, name),
  );
  await backup(f.world().db, baseline);
  await f.runtime.close();
  const legacy = new DatabaseSync(baseline);
  try {
    legacy.exec(`DROP TABLE astral_npc_meeting_due; DROP TABLE astral_npc_news_heard; DROP TABLE astral_npc_news;
      DROP TABLE astral_npc_moments; DROP TABLE astral_npc_memories;
      DELETE FROM astral_npcs WHERE id='tea-host'`);
    legacy
      .prepare("INSERT INTO astral_npc_kinship VALUES('tail-bird',?,101,0,0)")
      .run(owner);
    legacy
      .prepare("INSERT OR REPLACE INTO ecology_garden_events VALUES(1,?)")
      .run(
        JSON.stringify({
          id: "fixture-rain",
          name: "市集转雨",
          status: "open",
          kind: "weather_flip",
          effect: { kind: "weather_flip", hour: 15 },
          targetWeather: { kind: "drizzle", label: "小雨", growthRate: 1 },
        }),
      );
    for (const file of paths) await backup(legacy, file);
  } finally {
    legacy.close();
  }
  const snapshots = [];
  const snapshot = ({ db }) => [
    db
      .prepare(
        `SELECT e.at_ms,m.npc_id,m.anchor,m.journal FROM astral_npc_moments m
      JOIN events e ON e.seq=m.event_seq ORDER BY e.at_ms,m.npc_id,m.journal`,
      )
      .all(),
    db
      .prepare(
        `SELECT e.at_ms,m.npc_id,m.owner,m.fact FROM astral_npc_memories m
      JOIN events e ON e.seq=m.event_seq ORDER BY e.at_ms,m.npc_id,m.owner,m.fact`,
      )
      .all(),
    db
      .prepare(
        `SELECT e.at_ms,n.source,n.fact,h.npc_id,h.via,heard.at_ms AS heard_at
      FROM astral_npc_news n JOIN events e ON e.seq=n.event_seq
      JOIN astral_npc_news_heard h ON h.news_seq=n.event_seq JOIN events heard ON heard.seq=h.heard_seq
      ORDER BY e.at_ms,n.source,n.fact,h.npc_id`,
      )
      .all(),
  ];
  for (const [index, file] of paths.entries()) {
    const open = () =>
      new WorldKernel(file, {
        clock: () => 0,
        batchSize: index === 1 ? 1 : 32,
      });
    let world = open();
    try {
      restoreAstralMarket(world.db);
      const garden = createCultivatedGardenService(world);
      garden.syncClock(0, true, false);
      assert.equal(
        world.db
          .prepare(
            "SELECT interactions FROM astral_npc_kinship WHERE npc_id='tail-bird' AND owner=?",
          )
          .get(owner).interactions,
        101,
      );
      assert.equal(
        astralNpcViews(world.db, f.island, owner).find(
          ({ id }) => id === "tea-host",
        ).state,
        "closed",
      );
      const to = (time, boundary) => {
        for (let n = 0; n < 100; n++) {
          const { backlogged } = world.advance(time);
          if (boundary ? boundary() : !backlogged) return;
        }
        assert.fail("world failed to drain the finite batch");
      };
      to(14 * HOUR);
      withImmediateTransaction(world.db, () =>
        addGardenHarvest(world.db, {
          cropId: "strawberry",
          plantedBy: a,
          quality: "normal",
          quantity: 1,
          harvestedAt: 0,
        }),
      );
      const fed = world.act(a, {
        action: "npc.interact",
        operation: "feed",
        target: "tail-bird",
        requestId: "fixture-public-feed",
      });
      assert.equal(fed.status, "succeeded");
      assert.equal(fed.gift, undefined);
      // An older database can have an already-committed leg ending at the weather deadline.
      world.db
        .prepare(
          "UPDATE astral_npcs SET due_ms=?,activity='walking',journey=? WHERE id='tail-bird'",
        )
        .run(
          change,
          JSON.stringify({
            place: f.island,
            anchor: "old-elm",
            start: change - 4000,
            end: change,
          }),
        );
      if (index) {
        world.sampleTime(until);
        // The previous scheduler kept the entire admitted window in one job.
        world.db
          .prepare(
            `UPDATE scheduled_rules SET due_ms=?,growth_context=json_set(
          growth_context,'$.activeMs',(SELECT end_active FROM ecology_garden_windows ORDER BY end_world LIMIT 1)
        ) WHERE id='garden-calendar'`,
          )
          .run(until);
        world.db.prepare("UPDATE ecology_garden SET speed=2 WHERE id=1").run();
        world.close();
        world = open();
        restoreAstralMarket(world.db);
        createCultivatedGardenService(world);
        if (index === 2) {
          to(until);
          snapshots.push(snapshot(world));
          continue;
        }
        assert.equal(world.advance(until).backlogged, true);
        assert.equal(world.clockState().logicalMs, change);
      }
      const merchants = () =>
        world.db
          .prepare(
            "SELECT id,due_ms,journey FROM astral_npcs WHERE id IN ('seed-keeper','pastry-chef') ORDER BY due_ms,id",
          )
          .all();
      to(
        change,
        index
          ? () =>
              merchants().every(
                ({ journey }) =>
                  journey && JSON.parse(journey).anchor === "tea-stall",
              )
          : undefined,
      );
      const matches = () =>
        world.db
          .prepare(
            `
        SELECT e.seq,e.at_ms,e.payload FROM events e WHERE type='astral.npc-met'
        AND json_extract(payload,'$.npcIds[0]')='pastry-chef'
        AND json_extract(payload,'$.npcIds[1]')='seed-keeper'`,
          )
          .all();
      assert.equal(matches().length, 0);
      const legs = merchants();
      for (const leg of legs)
        assert.equal(JSON.parse(leg.journey).anchor, "tea-stall");
      assert.notEqual(legs[0].due_ms, legs[1].due_ms);
      to(change + 30_000);
      const rumor = world.db
        .prepare(
          `SELECT fact,via FROM astral_npc_news_heard JOIN astral_npc_news ON event_seq=news_seq
        WHERE npc_id='tea-host' AND news_seq=?`,
        )
        .get(fed.eventSeq);
      assert.match(
        (rumor?.via ?? "") + (rumor?.fact ?? ""),
        /花籽杂货铺掌柜.*喂了缺半根尾羽的小鸟/,
      );
      const [meeting] = matches();
      assert.ok(meeting.at_ms >= legs[1].due_ms);
      const { arrivals } = JSON.parse(meeting.payload);
      assert.equal(arrivals.length, 2);
      for (const seq of arrivals)
        assert.equal(
          world.db
            .prepare("SELECT type,place_id FROM events WHERE seq=?")
            .get(seq).place_id,
          f.island,
        );
      assert.match(
        world.db
          .prepare("SELECT fact FROM astral_npc_news WHERE event_seq=?")
          .get(meeting.seq).fact,
        /避过雨/,
      );
      assert.ok(
        world.db
          .prepare(
            "SELECT 1 FROM astral_npc_news_heard WHERE npc_id='pastry-chef' AND news_seq=? AND via IS NOT NULL",
          )
          .get(fed.eventSeq),
      );
      world.db
        .prepare("INSERT INTO astral_npc_meeting_due VALUES(?)")
        .run(meeting.at_ms);
      to(until);
      assert.equal(matches().length, 1);
      snapshots.push(snapshot(world));
      world.command("admin", { type: "pause", requestId: "market-pause" });
      assert.equal(world.advance(until + HOUR).logicalMs, until);
      assert.equal(matches().length, 1);
    } finally {
      world.close();
    }
  }
  assert.deepEqual(snapshots[0], snapshots[1]);
  assert.deepEqual(snapshots[0], snapshots[2]);
});

test("a restart between simultaneous arrivals keeps the meeting pending and a late legacy arrival cannot invent another", (t) => {
  const f = setup(t, { rain: true });
  const at = 15 * HOUR;
  f.advance(at - 1000);
  const world = f.world();
  const { db } = world;
  const arrival = (db, id, end, origin) =>
    db
      .prepare(
        "UPDATE astral_npcs SET anchor=?,activity='walking',journey=?,due_ms=? WHERE id=?",
      )
      .run(
        origin,
        JSON.stringify({
          place: f.island,
          anchor: "tea-stall",
          start: end - 4000,
          end,
        }),
        end,
        id,
      );
  const pairCount = (db) =>
    db
      .prepare(
        `
    SELECT count(*) AS n FROM events WHERE type='astral.npc-met'
    AND json_extract(payload,'$.npcIds[0]')='pastry-chef'
    AND json_extract(payload,'$.npcIds[1]')='seed-keeper'`,
      )
      .get().n;
  arrival(db, "pastry-chef", at, "pastry-shop");
  arrival(db, merchant, at, "seed-shop");
  world.batchSize = 1;
  for (let i = 0; i < 10; i++) {
    assert.equal(world.advance(at).backlogged, true);
    const inTransit = db
      .prepare(
        "SELECT count(*) AS n FROM astral_npcs WHERE id IN ('pastry-chef','seed-keeper') AND journey IS NOT NULL",
      )
      .get().n;
    if (inTransit === 1) break;
  }
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM astral_npcs WHERE id IN ('pastry-chef','seed-keeper') AND journey IS NOT NULL",
      )
      .get().n,
    1,
  );
  assert.equal(pairCount(db), 0);
  assert.ok(
    db.prepare("SELECT 1 FROM astral_npc_meeting_due WHERE due_ms=?").get(at),
  );
  f.runtime.gaia.close();
  f.runtime.home.garden.syncClock(f.runtime.now(), false, false);
  f.advance(at);
  const resumed = f.world().db;
  assert.equal(pairCount(resumed), 1);
  f.advance(at + 1000);
  arrival(resumed, merchant, at - 1, "seed-shop");
  f.advance(at + 1000);
  assert.equal(pairCount(resumed), 1);
  const recovered = resumed
    .prepare(
      `SELECT e.at_ms,m.journal FROM astral_npc_moments m
    JOIN events e ON e.seq=m.event_seq WHERE m.npc_id=? ORDER BY e.seq DESC LIMIT 1`,
    )
    .get(merchant);
  assert.equal(recovered.at_ms, at + 1000);
  assert.match(recovered.journal, /^这会儿/);
  assert.doesNotMatch(recovered.journal, /雨/);
});

test("Wave 2 review: a frozen rainy calendar cannot attest to weather at a later meeting", async (t) => {
  const f = setup(t, { rain: true });
  const world = f.world();
  const { db } = world;
  const garden = createCultivatedGardenService(world);
  garden.syncClock(0, false, false);
  world.advance(14 * HOUR);
  assert.equal(new CultivatedGardenState(db).clock(), 0);
  const first = astralNpcViews(db, f.island, "administrator");
  const rainNews = db.prepare(
    "SELECT fact FROM astral_npc_news WHERE fact LIKE '%避过雨%'",
  );
  assert.deepEqual(rainNews.all(), []);
  assert.equal(
    first.find(({ id }) => id === "pastry-chef").anchor,
    "pastry-shop",
  );
  const at = 15 * HOUR;
  // Previously committed trips still physically arrive when the garden clock is frozen.
  for (const [id, anchor] of [
    [merchant, "seed-shop"],
    ["pastry-chef", "pastry-shop"],
  ]) {
    db.prepare(
      "UPDATE astral_npcs SET place_id=?,anchor=?,activity='walking',journey=?,due_ms=? WHERE id=?",
    ).run(
      f.island,
      anchor,
      JSON.stringify({
        place: f.island,
        anchor: "tea-stall",
        start: at - 4000,
        end: at,
      }),
      at,
      id,
    );
  }
  world.advance(at);
  assert.ok(
    db
      .prepare("SELECT 1 FROM events WHERE at_ms=? AND type='astral.npc-met'")
      .get(at),
  );
  const facts = db
    .prepare(
      `SELECT m.fact FROM astral_npc_memories m JOIN events e ON e.seq=m.event_seq
    WHERE e.at_ms=? AND e.type='astral.npc-met'`,
    )
    .all(at)
    .map(({ fact }) => fact);
  assert.ok(facts.some((fact) => fact.includes("碰过面")));
  assert.ok(facts.every((fact) => !fact.includes("听过檐上的雨")));
  const scenes = db
    .prepare(
      `SELECT json_extract(payload,'$.encounter') AS greeting FROM events
     WHERE type='astral.npc-met' AND at_ms=? AND json_type(payload,'$.encounter')='object'`,
    )
    .all(at);
  assert.equal(scenes.length, 1);
  const { lead, reply } = JSON.parse(scenes[0].greeting);
  assert.doesNotMatch(lead.text + reply.text, /雨|淋/);
  assert.deepEqual(rainNews.all(), []);
  assert.equal(
    db
      .prepare("SELECT count(*) n FROM world_growth_evidence WHERE kind='eave'")
      .get().n,
    0,
  );
});

test("Wave 2 review: resuming a sunny interval in the middle of fog retargets both merchants", async (t) => {
  const f = setup(t);
  const dir = temp(t);
  const files = ["continuous.sqlite", "batch.sqlite", "restarted.sqlite"].map(
    (name) => join(dir, name),
  );
  for (const file of files) await backup(f.world().db, file);
  const start = 2 * DAY + 7.5 * HOUR;
  const minute = 60_000;
  const stop = start + 6 * minute;
  const next = start + 24 * minute;
  const until = 2 * DAY + 9 * HOUR + 30_000;
  const snapshots = [];
  for (const [index, file] of files.entries()) {
    const open = () =>
      new WorldKernel(file, {
        clock: () => 0,
        batchSize: index === 2 ? 1 : 64,
      });
    let world = open();
    try {
      let garden = createCultivatedGardenService(world);
      const drain = (at) => {
        for (let i = 0; i < 300; i++) if (!world.advance(at).backlogged) return;
        assert.fail("fixture clock did not drain");
      };
      const merchants = () =>
        world.db
          .prepare(
            `SELECT id,anchor,journey FROM astral_npcs
        WHERE id IN ('seed-keeper','pastry-chef') ORDER BY id`,
          )
          .all();
      drain(start);
      assert.deepEqual(
        merchants().map(({ anchor }) => anchor),
        ["pastry-shop", "seed-shop"],
      );
      garden.syncClock(start, true, false);
      if (index === 2) {
        world.sampleTime(start + 1000);
        world.advance(start + 1000);
        world.close();
        world = open();
        garden = createCultivatedGardenService(world);
        garden.syncClock(start + 1000, true, false);
      }
      drain(start + 1000);
      const paths = merchants().map(({ journey }) => JSON.parse(journey));
      assert.ok(
        paths.every(
          ({ anchor, path, start: left }) =>
            anchor === "tea-stall" && path.length > 1 && left === start,
        ),
      );
      if (index === 0)
        for (let at = start + minute; at < stop; at += minute) drain(at);
      drain(stop);
      assert.equal(astralAtmosphere(world.db, stop).sky, "sea-fog");
      assert.deepEqual(
        merchants().map(({ anchor }) => anchor),
        ["tea-stall", "tea-stall"],
      );
      const place = { id: f.island, npcs: astralNpcViews(world.db, f.island) };
      assert.equal(
        buildNpcCardModel({ places: [place] }, place, merchant).state,
        "茶摊代售",
      );
      garden.syncClock(stop, false, false);
      drain(next);
      assert.equal(astralAtmosphere(world.db, next).sky, null);
      assert.deepEqual(
        merchants().map(({ anchor }) => anchor),
        ["pastry-shop", "seed-shop"],
      );
      garden.syncClock(next, true, false);
      drain(until);
      assert.equal(astralAtmosphere(world.db, until).sky, null);
      assert.deepEqual(
        merchants().map(({ anchor, journey }) => [anchor, journey]),
        [
          ["pastry-shop", null],
          ["seed-shop", null],
        ],
      );
      const moments = world.db
        .prepare(
          `SELECT e.at_ms,m.npc_id,m.anchor,m.journal FROM astral_npc_moments m
        JOIN events e ON e.seq=m.event_seq WHERE m.journal LIKE '%海雾%' ORDER BY e.at_ms,m.npc_id`,
        )
        .all();
      assert.deepEqual(
        moments.map(({ at_ms }) => at_ms),
        [start, start, next, next],
      );
      snapshots.push({
        moments,
        paths,
        sky: astralAtmosphere(world.db, until),
        weatherMs: world.db
          .prepare("SELECT weather_ms FROM astral_town_clock")
          .get().weather_ms,
        events: world.db
          .prepare(
            "SELECT at_ms,type,payload FROM events WHERE type LIKE 'astral.npc-%' ORDER BY seq",
          )
          .all(),
        elapsed: new CultivatedGardenState(world.db).clock(),
      });
    } finally {
      world.close();
    }
  }
  assert.deepEqual(snapshots[0], snapshots[1]);
  assert.deepEqual(snapshots[0], snapshots[2]);
});

test("Wave 2 review: reopening evaluates old shop sales and waits for an authored slot", async (t) => {
  const f = setup(t);
  const commit = (operation, extra) =>
    adminAstralDiy(f.runtime, {
      placeId: f.island,
      command: {
        action: "astral.diy",
        operation,
        requestId: randomUUID(),
        expectedRevision: view().blueprintRevision,
        ...extra,
      },
    });
  const view = () =>
    astralWorld(f.runtime).places.find(({ id }) => id === f.island);
  f.advance(DAY + 8 * HOUR);
  const occupied = commit("place", { kind: "warm-lamp", at: [16, 8] });
  assert.equal(occupied.status, "succeeded");
  for (const day of [0, DAY])
    for (const id of [a, b])
      f.world()
        .db.prepare(
          "INSERT INTO astral_npc_trades VALUES('pastry-chef',?,?,'buy','strawberry',?)",
        )
        .run(
          f.world().observe(id).avatar.id,
          "fixture-prior-shop-" + day,
          day + 8 * HOUR,
        );
  const source = join(temp(t), "wave-one-sales.sqlite");
  await backup(f.world().db, source);
  const reopen = () => {
    f.runtime.gaia.close();
    f.runtime.home.garden.syncClock(f.runtime.now(), false, false);
    return f.world();
  };
  assert.deepEqual(view().growth, []);
  reopen();
  assert.deepEqual(view().growth, []);
  assert.deepEqual(astralChronicle(f.world().db), []);
  assert.equal(
    commit("remove", { target: occupied.target }).status,
    "succeeded",
  );
  const page = astralChronicle(f.world().db)[0];
  assert.deepEqual(
    view().growth.map(({ kind }) => kind),
    ["basket"],
  );
  assert.deepEqual(astralChronicle(reopen().db), [page]);
  // Open the same old receipts with a free slot, exercising recovery itself.
  const old = new WorldKernel(source, { clock: () => DAY + 8 * HOUR });
  try {
    const key = publicBlueprintKey(f.island);
    const store = new HomeStore(old.db);
    const { layout, layoutRevision } = store.read(key, null);
    store.commit(
      key,
      { expectedRevision: layoutRevision, requestId: randomUUID(), layout },
      null,
      (board) => ({
        ...board,
        objects: board.objects.filter(({ id }) => id !== occupied.target),
      }),
      0,
    );
    for (let i = 0; i < 2; i++) restoreAstralMarket(old.db);
    assert.deepEqual(astralChronicle(old.db), [page]);
    assert.equal(
      old.db.prepare("SELECT at_ms FROM world_growth WHERE kind='basket'").get()
        ?.at_ms,
      DAY + 8 * HOUR,
    );
  } finally {
    old.close();
  }
});

test("Wave 2 review: feed witnesses are local and only blackboard presentation collapses adjacent notes", async (t) => {
  const f = setup(t, { draft: true });
  const board = structuredClone(f.board);
  board.anchors.find(({ id }) => id === "pastry-shop").at = [6, 8];
  f.publish(board);
  const { db } = f.world();
  db.prepare("INSERT OR REPLACE INTO ecology_garden_events VALUES(1,?)").run(
    JSON.stringify({
      id: "fixture-rain",
      name: "试验降雨",
      status: "open",
      kind: "weather_flip",
      effect: { kind: "weather_flip", hour: 15 },
      targetWeather: { kind: "drizzle", label: "小雨", growthRate: 1 },
    }),
  );
  f.advance(12 * HOUR + 30_000);
  assert.equal((await f.move(a, "tide-market/shallow")).status, "succeeded");
  withImmediateTransaction(db, () =>
    addGardenHarvest(db, {
      cropId: "strawberry",
      plantedBy: a,
      quality: "normal",
      quantity: 2,
      harvestedAt: 0,
    }),
  );
  const events = [];
  for (let i = 0; i < 2; i++) {
    const receipt = await f.interact(a, "feed", undefined, "tail-bird");
    assert.equal(receipt.status, "succeeded");
    events.push(receipt.eventSeq);
  }
  const audience = (event) =>
    db
      .prepare(
        "SELECT npc_id,via FROM astral_npc_news_heard WHERE news_seq=? ORDER BY npc_id",
      )
      .all(event);
  for (const seq of events)
    assert.deepEqual(
      audience(seq).map(({ npc_id }) => npc_id),
      ["pastry-chef", "tail-bird"],
    );
  const feedNotes = () =>
    astralTeaNews(db, f.island, f.world().clockState().logicalMs).filter(
      ({ source }) => source === "浅滩投喂",
    );
  assert.deepEqual(
    feedNotes().map(({ eventSeq }) => eventSeq),
    [events[1]],
  );
  assert.equal(
    db
      .prepare("SELECT count(*) n FROM astral_npc_news WHERE source='浅滩投喂'")
      .get().n,
    2,
  );
  saveAstralTopology(f.runtime, {
    action: "connect",
    from: "garden",
    to: f.island,
    requestId: randomUUID(),
    route: { kind: "stone-path", travelSeconds: 60 },
  });
  f.advance(15 * HOUR + 30_000);
  assert.equal(
    audience(events[1]).find(({ npc_id }) => npc_id === "tea-host")?.via,
    "暖炉点心师",
  );
});

test("Wave 2 grows from real local actions, preserves authored slots, and keeps ambient rules off the model", async (t) => {
  const f = setup(t, { sponsor: true });
  const view = () =>
    astralWorld(f.runtime).places.find(({ id }) => id === f.island);
  const kinds = () => view().growth.map(({ kind }) => kind);
  const db = () => f.world().db;
  const evidence = (kind) =>
    db()
      .prepare("SELECT count(*) n FROM world_growth_evidence WHERE kind=?")
      .get(kind).n;
  const pages = () =>
    astralChronicle(db(), { limit: 20 }).filter(({ author }) => !author);
  const calls = [];
  const adapter = f.runtime.backendConnections.adapter(f.runtime.agent(a));
  adapter.config = { type: "openai", model: "fixture-model" };
  adapter.request = async (_path, { body }) => {
    const facts = JSON.parse(body.messages[1].content);
    calls.push(facts);
    return {
      choices: [
        {
          message: {
            content: JSON.stringify({
              type: "say",
              text: facts.townChronicle[0].text,
            }),
          },
        },
      ],
    };
  };
  const diy = (operation, fields) =>
    adminAstralDiy(f.runtime, {
      placeId: f.island,
      command: {
        action: "astral.diy",
        operation,
        requestId: randomUUID(),
        expectedRevision: view().blueprintRevision,
        ...fields,
      },
    });
  const covered = diy("place", { kind: "warm-lamp", at: [18, 3] });
  assert.equal(covered.status, "succeeded");
  const original = diy("place", { kind: "wood-sign", at: [2, 8] });
  assert.equal(original.status, "succeeded");
  const rainOn = (day) => {
    db()
      .prepare("INSERT OR REPLACE INTO ecology_garden_events VALUES(?,?)")
      .run(
        day,
        JSON.stringify({
          id: "fixture-rain",
          name: "试验降雨",
          status: "open",
          kind: "weather_flip",
          effect: { kind: "weather_flip", hour: 15 },
          targetWeather: { kind: "drizzle", label: "小雨", growthRate: 1 },
        }),
      );
  };
  rainOn(1);
  const pastry = "pastry-chef";
  f.advance(8 * HOUR);
  for (const visitor of [a, b]) {
    assert.equal(
      (await f.move(visitor, "tide-market/pastry-shop")).status,
      "succeeded",
    );
    assert.equal(
      (await f.interact(visitor, "taste", undefined, pastry)).status,
      "rejected",
    );
    assert.equal(
      (await f.interact(visitor, "buy", "fixture-pastry-first", pastry)).status,
      "succeeded",
    );
  }
  f.advance(8 * HOUR + 60_000);
  assert.equal(
    (await f.interact(a, "buy", "fixture-same-day-pastry", pastry)).status,
    "succeeded",
  );
  assert.deepEqual(kinds(), []);

  f.advance(12 * HOUR + 30_000);
  const bird = "tail-bird";
  assert.equal(view().tide, "low");
  assert.equal(view().npcs.find(({ id }) => id === bird).anchor, "shallow");
  for (const visitor of [a, c])
    assert.equal(
      (await f.move(visitor, "tide-market/shallow")).status,
      "succeeded",
    );
  assert.equal(
    (await f.interact(c, "feed", undefined, bird)).reason,
    "GARDEN_ROLE_UNAVAILABLE",
  );
  assert.equal(
    (await f.interact(a, "feed", undefined, bird)).reason,
    "GARDEN_STOCK_UNAVAILABLE",
  );
  withImmediateTransaction(db(), () =>
    addGardenHarvest(db(), {
      cropId: "strawberry",
      plantedBy: a,
      quality: "normal",
      quantity: 3,
      harvestedAt: 0,
    }),
  );
  for (const index of [1, 2, 3]) {
    const id = "fixture-shallow-feed-" + index;
    const fed = await f.interact(a, "feed", id, bird);
    assert.equal(fed.status, "succeeded");
    assert.deepEqual(await f.interact(a, "feed", id, bird), fed);
  }
  assert.equal(evidence("flowers"), 3);
  assert.deepEqual(kinds(), []);
  assert.equal(pages().length, 0);
  assert.equal(view().blueprintRevision, 3);
  db()
    .exec(`CREATE TRIGGER reject_growth_page BEFORE INSERT ON astral_town_chronicle
    BEGIN SELECT RAISE(ABORT,'fixture-growth-page-failure'); END;`);
  assert.throws(
    () => diy("remove", { target: covered.target }),
    /fixture-growth-page-failure/,
  );
  db().exec("DROP TRIGGER reject_growth_page");
  assert.equal(view().blueprintRevision, 3);
  assert.equal(db().prepare("SELECT count(*) n FROM world_growth").get().n, 0);
  assert.equal(diy("remove", { target: covered.target }).status, "succeeded");
  assert.deepEqual(kinds(), ["flowers"]);
  const flowerPage = pages()[0];
  const after = diy("place", { kind: "warm-lamp", at: [18, 3] });
  assert.equal(after.status, "succeeded");
  assert.deepEqual(kinds(), []);
  assert.equal(db().prepare("SELECT count(*) n FROM world_growth").get().n, 1);
  assert.equal(diy("remove", { target: after.target }).status, "succeeded");
  assert.deepEqual(kinds(), ["flowers"]);
  assert.deepEqual(pages(), [flowerPage]);

  f.advance(15 * HOUR + 30_000);
  assert.equal(view().weather, "drizzle");
  assert.equal(evidence("eave"), 1);
  assert.deepEqual(kinds(), ["flowers"]);
  f.advance(DAY + 8 * HOUR);
  rainOn(2);
  for (const visitor of [a, b, c])
    assert.equal(
      (await f.move(visitor, "tide-market/pastry-shop")).status,
      "succeeded",
    );
  assert.equal(
    (await f.interact(b, "buy", "fixture-pastry-return", pastry)).status,
    "succeeded",
  );
  assert.deepEqual(kinds(), ["flowers"]);
  assert.equal(
    (await f.interact(a, "buy", "fixture-pastry-return", pastry)).status,
    "succeeded",
  );
  assert.deepEqual(kinds(), ["basket", "flowers"]);
  const available = await f.call(a, "gaia_observe", { detail: "l0" });
  assert.ok(available.actions.includes("pastry-chef/taste"));
  assert.equal(
    (await f.interact(c, "taste", undefined, pastry)).reason,
    "GARDEN_ROLE_UNAVAILABLE",
  );
  const taste = await f.interact(a, "taste", "fixture-spring-taste", pastry);
  assert.equal(taste.snack, "花蜜莓果酥");
  assert.deepEqual(
    await f.interact(a, "taste", "fixture-spring-taste", pastry),
    taste,
  );
  assert.equal(
    (await f.interact(a, "taste", undefined, pastry)).status,
    "rejected",
  );
  assert.equal(evidence("beacon"), 0);

  const dock = saveAstralTopology(f.runtime, {
    action: "create-island",
    name: "渡船试验岛",
    from: f.island,
    requestId: randomUUID(),
    route: {
      kind: "sea-route",
      fromAnchorId: "pier",
      requiresBoat: true,
      travelSeconds: 4,
    },
  }).placeId;
  const dawn = DAY + 8 * HOUR;
  for (const visitor of [a, b])
    assert.equal((await f.move(visitor, dock)).status, "running");
  f.advance(dawn + 60_000);
  assert.equal(evidence("beacon"), 0);
  const canceled = await f.move(a, f.island);
  assert.equal(canceled.status, "running");
  assert.equal(
    (await f.act(a, { action: "cancel", target: canceled.activityId })).status,
    "canceled",
  );
  const voyage = {
    action: "move",
    requestId: "fixture-return-ferry",
    target: f.island,
    expectedVersion: f.world().observe(a).avatar.version,
  };
  assert.equal((await f.act(a, voyage)).status, "running");
  assert.equal((await f.move(b, f.island)).status, "running");
  assert.equal(evidence("beacon"), 0);
  f.advance(dawn + 2 * 60_000);
  assert.equal((await f.act(a, voyage)).status, "completed");
  assert.equal(evidence("beacon"), 2);
  const lamps = (params) =>
    astralToday(f.runtime, todayQuery.parse(params)).entries.filter((e) =>
      e.title.includes("码头点起导航灯"),
    );
  const fromWorld = lamps({});
  assert.equal(fromWorld.length, 1);
  assert.deepEqual(lamps({ place: f.island }), fromWorld);
  const arrivals = fromWorld[0].evidence.filter((e) => e.source === "渡船抵达");
  assert.equal(arrivals.length, 2);
  assert.notEqual(arrivals[0].seq, arrivals[1].seq);
  assert.doesNotMatch(JSON.stringify(fromWorld), /avatar|requestId|agent-/);
  assert.deepEqual(kinds(), ["basket", "beacon", "flowers"]);

  assert.equal(view().blueprintRevision, 6);
  assert.ok(view().blueprint.objects.some(({ id }) => id === original.target));
  assert.equal(
    validateSavedBlueprint(view().blueprint, { allowGrid: true }).grid.unit,
    "tile",
  );
  const separate = view().blueprint;
  const colliding = structuredClone(separate);
  colliding.objects.find(({ id }) => id === "old-elm").at = [10, 1];
  colliding.objects.find(({ id }) => id === "tea-stall").at = [14, 2];
  f.publish(colliding, view().blueprintRevision);
  f.advance(DAY + 15 * HOUR + 30_000);
  assert.equal(evidence("eave"), 2);
  assert.deepEqual(kinds(), ["basket", "beacon", "flowers"]);
  assert.equal(pages().length, 3);
  f.publish(separate, view().blueprintRevision);
  assert.deepEqual(kinds(), ["basket", "beacon", "eave", "flowers"]);
  const lived = pages();
  assert.equal(lived.length, 4);
  f.publish(colliding, view().blueprintRevision);
  assert.equal(
    view().growth.filter(({ at }) => at.join(",") === "13,3").length,
    1,
  );
  assert.equal(db().prepare("SELECT count(*) n FROM world_growth").get().n, 4);
  f.publish(separate, view().blueprintRevision);
  assert.deepEqual(kinds(), ["basket", "beacon", "eave", "flowers"]);
  assert.deepEqual(pages(), lived);
  f.runtime.gaia.close();
  f.runtime.home.garden.syncClock(f.runtime.now(), false, false);
  f.advance(DAY + 15 * HOUR + 30_000);
  f.advance(2 * DAY + HOUR);
  assert.equal(view().sky, "after-rain");
  f.advance(2 * DAY + 7 * HOUR + 30_000);
  assert.equal(view().sky, "sea-fog");
  assert.equal(
    view().npcs.find(({ id }) => id === merchant).anchor,
    "tea-stall",
  );
  assert.equal(view().npcs.find(({ id }) => id === pastry).anchor, "tea-stall");
  assert.deepEqual(pages(), lived);
  f.advance(2 * DAY + 9 * HOUR + 30_000);
  assert.equal(view().sky, null);
  assert.equal(
    view().npcs.find(({ id }) => id === pastry).anchor,
    "pastry-shop",
  );
  f.advance(6 * DAY + 22 * HOUR);
  assert.equal(view().sky, "meteors");
  f.advance(14 * DAY + 10 * HOUR);
  assert.equal(view().season.label, "潮汐夏");
  assert.equal(pages().length, 5);
  assert.ok(pages().every(({ text }) => [...text].length <= 40));
  await f.move(a, "tide-market/pastry-shop");
  assert.equal(
    (await f.interact(a, "taste", undefined, pastry)).snack,
    "海盐莓果冻",
  );
  await runAstralNpcTurn(f.runtime, f.world());
  assert.equal(calls.length, 0);
  assert.equal(
    db().prepare("SELECT count(*) n FROM astral_npc_turns").get().n,
    0,
  );
  const spoken = await f.interact(a, "talk", "fixture-chronicle-talk", pastry);
  assert.match(spoken.message, /潮汐夏/);
  await runAstralNpcTurn(f.runtime, f.world());
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].townChronicle, pages().slice(0, 2));
  assert.match(
    (
      await f.call(a, "gaia_observe", { detail: "l1", focus: "npc" })
    ).seen.npcs.find(({ id }) => id === pastry).reply,
    /潮汐夏/,
  );
});

test("Wave 2 upgrades one old market and settles the same milestones in stepped, narrow and wide catch-up runs", async (t) => {
  const f = setup(t, { draft: true, rain: true });
  f.publish({
    ...f.board,
    anchors: f.board.anchors.filter(({ id }) => id !== "shallow"),
  });
  const sign = adminAstralDiy(f.runtime, {
    placeId: f.island,
    command: {
      action: "astral.diy",
      operation: "place",
      at: [2, 8],
      kind: "wood-sign",
      requestId: randomUUID(),
      expectedRevision: 1,
    },
  });
  assert.equal(sign.status, "succeeded");
  const start = 13 * DAY + 5 * HOUR;
  const activeUntil = 14 * DAY + 16 * HOUR;
  const offlineUntil = 28 * DAY + 3 * HOUR;
  for (let at = DAY; at < start; at += DAY) f.advance(at);
  f.advance(start);
  const dir = temp(t);
  const fixturePath = join(dir, "wave-one.sqlite");
  const saved = (db) =>
    new HomeStore(db).read(publicBlueprintKey(f.island), null);
  const roles = (db) => new CultivatedGardenState(db).settings().roles;
  const permissions = roles(f.world().db);
  const oldLayout = saved(f.world().db);
  await backup(f.world().db, fixturePath);
  const old = new DatabaseSync(fixturePath);
  const files = [
    join(dir, "steps.sqlite"),
    join(dir, "narrow.sqlite"),
    join(dir, "wide.sqlite"),
    join(dir, "unadmitted.sqlite"),
  ];
  try {
    old.exec(`DROP TABLE world_growth; DROP TABLE world_growth_evidence;
      DROP TABLE astral_town_clock; DROP TABLE astral_town_chronicle;`);
    for (const file of files) await backup(old, file);
  } finally {
    old.close();
  }
  const final = [];
  for (const [index, file] of files.entries()) {
    const open = () =>
      new WorldKernel(file, {
        clock: () => start,
        batchSize: index === 1 ? 1 : 64,
      });
    let world = open();
    try {
      restoreAstralMarket(world.db);
      assert.deepEqual(saved(world.db), oldLayout);
      assert.deepEqual(roles(world.db), permissions);
      assert.deepEqual(astralChronicle(world.db), []);
      const drain = (at) => {
        const days = Math.ceil((at - world.clockState().logicalMs) / DAY);
        for (let i = 0; i <= (days + 1) * 64; i++)
          if (!world.advance(at).backlogged) return;
        assert.fail("fixture clock did not drain");
      };
      const garden = createCultivatedGardenService(world);
      garden.syncClock(start, true, false);
      if (index === 0) {
        for (let at = start + HOUR; at <= activeUntil; at += HOUR) {
          if (at === 14 * DAY) {
            world.db
              .exec(`CREATE TRIGGER reject_season BEFORE INSERT ON astral_town_chronicle
              BEGIN SELECT RAISE(ABORT,'fixture-chronicle-failure'); END;`);
            assert.throws(() => world.advance(at), /fixture-chronicle-failure/);
            assert.equal(world.clockState().logicalMs, at - HOUR);
            assert.equal(
              world.db
                .prepare("SELECT next_season_ms FROM astral_town_clock")
                .get().next_season_ms,
              at,
            );
            world.db.exec("DROP TRIGGER reject_season");
          }
          drain(at);
        }
        garden.syncClock(activeUntil, false, false);
      } else {
        const admittedUntil = index === 3 ? 13 * DAY + 8 * HOUR : activeUntil;
        world.sampleTime(admittedUntil);
        world.close();
        world = open();
        createCultivatedGardenService(world).syncClock(
          admittedUntil,
          false,
          false,
        );
      }
      drain(offlineUntil);
      assert.deepEqual(saved(world.db), oldLayout);
      assert.deepEqual(roles(world.db), permissions);
      const chronicle = astralChronicle(world.db, { limit: 12 });
      if (index === 3) {
        assert.equal(
          new CultivatedGardenState(world.db).clock(),
          13 * DAY + 8 * HOUR,
        );
        assert.equal(
          world.db
            .prepare(
              "SELECT count(*) n FROM world_growth_evidence WHERE kind='eave'",
            )
            .get().n,
          1,
        );
        assert.equal(
          world.db.prepare("SELECT count(*) n FROM world_growth").get().n,
          0,
        );
        assert.deepEqual(
          chronicle.map(({ day }) => day),
          [29, 15],
        );
        continue;
      }
      assert.equal(new CultivatedGardenState(world.db).clock(), activeUntil);
      assert.deepEqual(
        chronicle.map(({ day }) => day),
        [29, 15, 15],
      );
      assert.deepEqual(
        world.db
          .prepare("SELECT kind FROM world_growth")
          .all()
          .map(({ kind }) => kind),
        ["eave"],
      );
      const after = world.clockState();
      world.command("admin", {
        type: "pause",
        requestId: "fixture-town-pause",
      });
      drain(offlineUntil + 15 * DAY);
      assert.equal(world.clockState().logicalMs, after.logicalMs);
      world.close();
      world = open();
      restoreAstralMarket(world.db);
      assert.deepEqual(astralChronicle(world.db, { limit: 12 }), chronicle);
      final.push({
        chronicle,
        growth: world.db.prepare("SELECT * FROM world_growth").all(),
        evidence: world.db.prepare("SELECT * FROM world_growth_evidence").all(),
      });
    } finally {
      world.close();
    }
  }
  assert.deepEqual(final[0], final[1]);
  assert.deepEqual(final[0], final[2]);
});

test("a dry sellout leaves a counter trace and the pastry chef takes the elm detour", async (t) => {
  const f = setup(t);
  f.advance(8 * HOUR);
  await f.move(a, "tide-market/seed-shop");
  await f.interact(a, "buy");
  await f.interact(a, "buy");
  f.advance(8 * HOUR + 75_000);
  const away = await f.call(a, "gaia_observe", { detail: "l0" });
  assert.match(away.here.counterTrace, /卖空了花籽/);
  assert.equal(
    away.seen.npcs.find(({ id }) => id === merchant).anchor,
    "tea-stall",
  );
  assert.equal(away.seen.teaNews, undefined);
  assert.equal(
    (await f.talk(a, "留在空柜台远处")).reason,
    "GAIA_TARGET_UNAVAILABLE",
  );
  await f.move(a, "tide-market/tea-stall");
  const rule = await f.interact(a, "talk", "fixture-rule-tea", "tea-host");
  assert.match(rule.message, /茶还热着/);
  assert.equal(
    f
      .world()
      .db.prepare(
        "SELECT count(*) n FROM astral_npc_turns WHERE status='pending'",
      )
      .get().n,
    0,
  );
  f.advance(20 * HOUR + 30_000);
  await f.move(a, "tide-market/old-elm");
  const { npcs } = await f.call(a, "gaia_observe", {
    detail: "l1",
    focus: "npc",
  });
  const chef = npcs.find(({ id }) => id === "pastry-chef");
  assert.equal(chef.anchor, "old-elm");
  assert.equal(chef.state, "strolling");
  assert.ok(chef.journal.some((line) => line.includes("围裙还留着甜香")));
  assert.ok(chef.journal.length >= 4 && chef.journal.length <= 6);
  assert.ok(
    chef.journal.every(
      (line) => [...line].length >= 15 && [...line].length <= 25,
    ),
  );
});

test("a bird-only island does not claim the market before a shop can enroll", async (t) => {
  const f = setup(t, { draft: true });
  const birdIsland = structuredClone(f.board);
  birdIsland.anchors.find(({ id }) => id === "seed-shop").id = "cart-parking";
  birdIsland.access.cart.to = "cart-parking";
  const pastryAnchor = birdIsland.anchors.find(
    ({ id }) => id === "pastry-shop",
  );
  pastryAnchor.at = [0, 11];
  pastryAnchor.required = false;
  assert.equal(f.publish(birdIsland).blueprintRevision, 1);
  const { db } = f.world();
  assert.equal(marketPlace(db), undefined);
  assert.deepEqual(db.prepare("SELECT id FROM astral_npcs").all(), []);

  const market = saveAstralTopology(f.runtime, {
    action: "create-island",
    from: "garden",
    requestId: randomUUID(),
    name: "正式潮汐市集",
  }).placeId;
  assert.equal(
    savePublicBlueprint(f.runtime, {
      placeId: market,
      requestId: randomUUID(),
      expectedRevision: 0,
      blueprint: f.board,
    }).blueprintRevision,
    1,
  );
  assert.equal(marketPlace(db), market);
  f.advance(8 * HOUR);
  await f.move(a, "tide-market/pastry-shop");
  assert.equal(f.world().observe(a).place.id, market);
  const { npcs } = await f.call(a, "gaia_observe", {
    detail: "l1",
    focus: "npc",
  });
  assert.equal(npcs.find(({ id }) => id === "pastry-chef").state, "trade");
  await f.move(a, "tide-market/seed-shop");
  assert.equal((await f.seeMerchant(a)).state, "trade");
  assert.deepEqual(
    db
      .prepare(
        "SELECT npc_id, quantity > 0 AS stocked FROM astral_npc_stock ORDER BY npc_id",
      )
      .all()
      .map(({ npc_id, stocked }) => [npc_id, stocked]),
    [
      ["pastry-chef", 1],
      ["seed-keeper", 1],
    ],
  );
});

test("publishing preserves standing tiles, routes in progress, and the tea stall anchor", async (t) => {
  const f = setup(t, { draft: true });
  const water = structuredClone(f.board);
  const tea = water.anchors.find(({ id }) => id === "tea-stall");
  tea.at = [0, 0];
  tea.required = false;
  assert.throws(
    () => f.publish(water),
    (error) =>
      error.cause?.anchorId === "tea-stall" &&
      error.cause.layout.blockedCells.some(([x, y]) => x === 0 && y === 0) &&
      error.cause.layout.suggest.length > 0,
  );
  assert.equal(marketPlace(f.world().db), undefined);
  assert.equal(f.publish(f.board).blueprintRevision, 1);
  assert.equal(marketPlace(f.world().db), f.island);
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
  await f.act(a, { action: "cancel", target: walk.activityId });
  const missing = structuredClone(f.board);
  missing.anchors = missing.anchors.filter(({ id }) => id !== "tea-stall");
  assert.throws(
    () => f.publish(missing, 1),
    (error) => error.cause?.anchorId === "tea-stall",
  );
  const namedWalk = await f.move(a, "避雨茶摊", "walk");
  assert.equal(namedWalk.status, "running");
  const moved = structuredClone(f.board);
  moved.anchors.find(({ id }) => id === "tea-stall").at = [12, 5];
  assert.ok(pixelWalkable(moved).has("12,5"));
  assert.throws(
    () => f.publish(moved, 1),
    (error) =>
      error.cause?.layout?.blocked.some(({ id }) => id === "tea-stall"),
  );
  assert.equal(
    astralWorld(f.runtime).places.find(({ id }) => id === f.island)
      .blueprintRevision,
    1,
  );
  f.advance(20_000);
  assert.equal(
    (await f.call(a, "gaia_action_status", { requestId: namedWalk.requestId }))
      .status,
    "completed",
  );
  assert.equal(f.publish(moved, 1).blueprintRevision, 2);
});

test("a text-only world turn repairs blocked DIY through real tools and persists the painted shop", async (t) => {
  const instruction =
    "先试摆朝海长椅堵住推车路，看到挡路格后改放海边，再画花籽铺招牌。";
  const pixels = [
    "..ffff..",
    ".ffffff.",
    "ff.ii.ff",
    "ff.ii.ff",
    "ff.ii.ff",
    ".ffffff.",
    "..ffff..",
    "........",
  ];
  let finished = false;
  const f = setup(t, {
    run: async ({ prompt, callTool }) => {
      assert.ok(prompt.includes(instruction));
      const seen = await callTool("gaia_observe", {
        detail: "l1",
        focus: "map",
      });
      assert.equal(seen.diy.blueprintRevision, 1);
      const diy = (fields) =>
        callTool("gaia_act", {
          action: "astral.diy",
          expectedRevision: seen.diy.blueprintRevision,
          requestId: randomUUID(),
          ...fields,
        });
      const invalid = await diy({
        operation: "place",
        kind: "sea-bench",
        at: [9, 7],
        dryRun: true,
      });
      assert.equal(invalid.status, "rejected");
      assert.ok(
        invalid.layout.blockedCells.some(([x, y]) => x === 9 && y === 7),
      );
      assert.ok(invalid.layout.suggest.length);
      const anchor = await diy({
        operation: "place",
        kind: "sea-bench",
        at: [9, 0],
        dryRun: true,
      });
      assert.equal(anchor.anchorId, "north-entry");
      assert.ok(
        anchor.layout.blockedCells.some(([x, y]) => x === 9 && y === 0),
      );
      const preview = await diy({
        operation: "place",
        kind: "sea-bench",
        at: "sea",
        dryRun: true,
      });
      assert.equal(preview.status, "preview");
      assert.equal(preview.blueprintRevision, 1);
      const placed = await diy({
        operation: "place",
        kind: "sea-bench",
        at: preview.at,
      });
      assert.equal(placed.blueprintRevision, 2);
      const image = {
        operation: "paint",
        expectedRevision: 2,
        requestId: randomUUID(),
        slot: "shop.sign:seed-shop",
        pixels,
      };
      const painted = await diy(image);
      assert.equal(painted.blueprintRevision, 3);
      assert.deepEqual(await diy(image), painted);
      const stale = await diy({ operation: "remove", target: placed.target });
      assert.equal(stale.reason, "HOME_REVISION_CONFLICT");
      assert.equal(stale.blueprintRevision, 3);
      finished = true;
      return { text: "海边长椅和招牌已发布。" };
    },
  });
  saveAstralTopology(f.runtime, {
    action: "connect",
    from: "garden",
    to: f.island,
    requestId: randomUUID(),
    route: { kind: "boardwalk", toAnchorId: "north-entry" },
  });
  await f.move(a, f.island);
  await f.move(b, f.island);
  f.world().publishResidentSpeech(f.world().residentPresence(b), {
    requestId: "fixture-diy-speech",
    text: instruction,
  });
  assert.equal(
    f.runtime.worldResidents.wake(a, { kind: "fixture-local-interaction" }),
    true,
  );
  f.runtime.worldResidents.tick();
  await settle(f.runtime);
  assert.equal(finished, true);
  const far = await f.call(b, "gaia_observe", { detail: "l1", focus: "map" });
  const sign = far.diy.surfaces.find(({ id }) => id === "shop.sign:seed-shop");
  assert.deepEqual(sign.pixels, pixels);
  assert.equal(sign.author, undefined);
  await f.move(b, "tide-market/seed-shop");
  const near = await f.call(b, "gaia_observe", { detail: "l0" });
  assert.equal(
    near.diy.signs.find(({ id }) => id === sign.id).author,
    f.runtime.agent(a).name,
  );
  const world = f.world();
  f.runtime.gaia.close();
  const reopened = astralWorld(f.runtime).places.find(
    ({ id }) => id === f.island,
  );
  assert.notEqual(f.world(), world);
  assert.equal(reopened.blueprintRevision, 3);
  assert.deepEqual(
    reopened.surfaces.find(({ id }) => id === sign.id).pixels,
    pixels,
  );
  assert.ok(
    reopened.blueprint.objects.some(({ ref }) => ref === "diy-sea-bench"),
  );
});

test("DIY keeps flag ownership, private places and time-limited public notes within their scope", async (t) => {
  const f = setup(t);
  const edit = (agent, expectedRevision, fields) =>
    f.act(agent, {
      action: "astral.diy",
      expectedRevision,
      ...fields,
    });
  const flag = {
    operation: "paint",
    slot: "flag:" + a,
    pixels: Array(8).fill("f......."),
  };
  await assert.rejects(() => edit(a, 1, flag), /HOME_WRITE_DENIED/);
  await f.move(a, f.island);
  await f.move(b, f.island);
  assert.equal((await edit(a, 1, flag)).blueprintRevision, 2);
  await assert.rejects(() => edit(b, 2, flag), /HOME_WRITE_DENIED/);
  await assert.rejects(
    () => edit(a, 2, { ...flag, author: b }),
    /Unrecognized key.*author/,
  );
  const note = {
    operation: "write",
    target: "tea-stall",
    text: "<清晨海面有小星光>",
  };
  assert.equal((await edit(a, 2, note)).blueprintRevision, 3);
  const far = await f.call(b, "gaia_observe", { detail: "l1", focus: "map" });
  assert.doesNotMatch(JSON.stringify(far), /清晨海面/);
  await f.move(b, "避雨茶摊");
  const near = await f.call(b, "gaia_observe", { detail: "l1", focus: "map" });
  assert.equal(
    near.diy.surfaces.find(({ id }) => id === note.target).text,
    note.text,
  );
  f.advance(2 * DAY);
  const expired = await f.call(b, "gaia_observe", {
    detail: "l1",
    focus: "map",
  });
  assert.doesNotMatch(JSON.stringify(expired), /清晨海面/);
  const memory = f.runtime.memory.bind(b);
  assert.doesNotMatch(JSON.stringify(memory.export()), /清晨海面/);
  const reader = dreamSources(
    f.runtime,
    { agentId: b, conversation: "@dream" },
    allDreamSources,
  );
  const records = memory.db
    .prepare(
      "SELECT id FROM events WHERE agent_id=? AND kind='gaia.experience'",
    )
    .all(b);
  assert.ok(records.length);
  for (const { id } of records)
    assert.doesNotMatch(JSON.stringify(reader.read(id)), /清晨海面/);
  const hits = await f.call(b, "memory_search", {
    type: "event",
    conversation: "@gaia",
    query: "清晨海面",
  });
  assert.deepEqual(hits.items, []);
  assert.equal(
    (await edit(a, 3, { ...flag, pixels: null })).blueprintRevision,
    4,
  );
  assert.equal((await edit(a, 4, flag)).blueprintRevision, 5);
  assert.equal(
    (await edit(b, 5, { ...flag, slot: "flag:" + b })).blueprintRevision,
    6,
  );
  await f.move(c, f.island);
  await assert.rejects(
    () => edit(c, 6, { ...flag, slot: "flag:" + c, dryRun: true }),
    /GAIA_ASTRAL_FLAG_SLOTS_FULL/,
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

test("legacy optional shore markers do not prevent a market from reopening", async (t) => {
  const f = setup(t, { draft: true });
  const legacy = structuredClone(f.board);
  const shop = legacy.anchors.find(({ id }) => id === "pastry-shop");
  legacy.anchors = legacy.anchors.filter((anchor) => anchor !== shop);
  f.publish(legacy);
  f.advance(8 * HOUR);
  await f.move(a, "tide-market/seed-shop");
  const hold = await f.interact(a, "reserve");
  assert.equal(hold.status, "succeeded");
  const old = f.world();
  // Record a blueprint that was legal before the new merchant used this ID.
  const published = validateSavedBlueprint(
    {
      ...legacy,
      anchors: [...legacy.anchors, { ...shop, at: [0, 11], required: false }],
    },
    { allowGrid: true },
  );
  new HomeStore(old.db).commit(
    publicBlueprintKey(f.island),
    {
      expectedRevision: 1,
      requestId: randomUUID(),
      layout: published,
    },
    null,
    (layout) => layout,
    f.runtime.now(),
  );
  f.runtime.gaia.close();
  f.runtime.home.garden.syncClock(f.runtime.now(), false, false);
  const world = f.world();
  assert.notEqual(world, old);
  assert.equal(marketPlace(world.db), f.island);
  assert.equal((await f.seeMerchant(a)).holds[0].id, hold.reservation.id);
  assert.equal(
    world.db.prepare("SELECT 1 FROM astral_npcs WHERE id='pastry-chef'").get(),
    undefined,
  );
  assert.equal(f.publish(f.board, 2).blueprintRevision, 3);
  assert.ok(
    world.db.prepare("SELECT 1 FROM astral_npcs WHERE id='pastry-chef'").get(),
  );
});

test("a committed DIY request stays bound to its authorized island", async (t) => {
  const f = setup(t);
  const other = saveAstralTopology(f.runtime, {
    action: "create-island",
    from: f.island,
    requestId: randomUUID(),
    name: "隔海广场",
  }).placeId;
  savePublicBlueprint(f.runtime, {
    placeId: other,
    requestId: randomUUID(),
    expectedRevision: 0,
    blueprint: f.board,
  });
  await f.move(a, f.island);
  const command = {
    action: "astral.diy",
    operation: "place",
    kind: "warm-lamp",
    at: "path",
    requestId: randomUUID(),
    expectedRevision: 1,
  };
  const { db } = f.world();
  const counts = () =>
    ["habitat_astral_diy_scope", "habitat_scene_operations"].map(
      (table) =>
        db.prepare("SELECT count(*) AS count FROM " + table).get().count,
    );
  const before = counts();
  assert.equal(
    (await f.act(a, { ...command, dryRun: true })).status,
    "preview",
  );
  assert.deepEqual(counts(), before);

  const placed = await f.act(a, command);
  assert.equal(placed.status, "succeeded");
  assert.deepEqual(await f.act(a, command), placed);
  await assert.rejects(
    () => f.act(a, { ...command, kind: "wood-sign" }),
    /HOME_REQUEST_CONFLICT/,
  );
  const placedCounts = counts();
  assert.equal(
    (await f.act(a, { ...command, dryRun: true })).reason,
    "HOME_REVISION_CONFLICT",
  );
  await assert.rejects(
    () => f.act(a, { ...command, kind: "wood-sign", dryRun: true }),
    /HOME_REQUEST_CONFLICT/,
  );
  assert.equal(
    (
      await f.act(a, {
        ...command,
        requestId: randomUUID(),
        expectedRevision: 2,
        dryRun: true,
      })
    ).status,
    "preview",
  );
  assert.deepEqual(counts(), placedCounts);

  const stale = { ...command, requestId: randomUUID(), dryRun: false };
  assert.equal((await f.act(a, stale)).reason, "HOME_REVISION_CONFLICT");
  assert.equal(
    (await f.act(a, { ...stale, dryRun: true })).reason,
    "HOME_REVISION_CONFLICT",
  );
  await f.move(a, other);
  const staleCounts = counts();
  await assert.rejects(
    () => f.act(a, { ...stale, dryRun: true }),
    /HOME_REQUEST_CONFLICT/,
  );
  assert.deepEqual(counts(), staleCounts);
  await assert.rejects(() => f.act(a, command), /HOME_REQUEST_CONFLICT/);
  await assert.rejects(() => f.act(a, stale), /HOME_REQUEST_CONFLICT/);
  assert.equal((await f.call(a, "gaia_observe", {})).diy.blueprintRevision, 1);
});

test("active holds survive five newer closed orders from another shop", async (t) => {
  const f = setup(t);
  f.advance(8 * HOUR);
  await f.move(a, "tide-market/seed-shop");
  const active = await f.interact(a, "reserve");
  assert.equal(active.status, "succeeded");
  for (const [day, orders] of [3, 2].entries()) {
    f.advance(day * DAY + 8 * HOUR);
    await f.move(a, "tide-market/pastry-shop");
    for (let i = 0; i < orders; i++) {
      assert.equal(
        (await f.interact(a, "reserve", randomUUID(), "pastry-chef")).status,
        "succeeded",
      );
      assert.equal(
        (await f.interact(a, "collect", randomUUID(), "pastry-chef")).status,
        "succeeded",
      );
    }
  }
  await f.move(b, "tide-market/pastry-shop");
  assert.equal(
    (await f.interact(b, "buy", randomUUID(), "pastry-chef")).status,
    "succeeded",
  );
  const wait = await f.interact(a, "reserve", randomUUID(), "pastry-chef");
  assert.equal(wait.reservation.status, "waiting");
  await f.move(a, "tide-market/seed-shop");
  const brief = await f.call(a, "gaia_observe", { detail: "l0" });
  assert.deepEqual(
    brief.my.reservations.map(({ npcId, status }) => [npcId, status]),
    [
      ["pastry-chef", "waiting"],
      [merchant, "held"],
    ],
  );
  const details = await f.call(a, "gaia_observe", {
    detail: "l1",
    focus: "npc",
  });
  assert.equal(
    details.reservations.filter(({ status }) => status === "collected").length,
    5,
  );
  assert.equal(
    details.npcs.find(({ id }) => id === merchant).holds[0].id,
    active.reservation.id,
  );
  const world = astralWorld(f.runtime);
  const place = world.places.find(({ id }) => id === f.island);
  // The interaction card receives the same per-owner hold slice as the local view.
  const ownNpc = {
    ...place.npcs.find(({ id }) => id === merchant),
    holds: details.npcs.find(({ id }) => id === merchant).holds,
  };
  const ownPlace = { ...place, npcs: [ownNpc] };
  assert.equal(
    buildNpcCardModel({ ...world, places: [ownPlace] }, ownPlace, merchant)
      .actions.collect,
    true,
  );
  assert.equal((await f.interact(a, "collect")).cropId, "hydrangea");
});

test("both merchants share the configured tea stall while it rains", (t) => {
  const f = setup(t, { rain: true });
  f.advance(15 * HOUR + 30_000);
  const npcs = astralWorld(f.runtime).places.find(
    ({ id }) => id === f.island,
  ).npcs;
  assert.deepEqual(
    npcs.filter(({ offer }) => offer).map(({ anchor, at }) => [anchor, at]),
    [
      ["tea-stall", [13, 4]],
      ["tea-stall", [13, 4]],
    ],
  );
});

test("the configured pastry shop joins an existing market and keeps both stores' cross-day ledgers separate", async (t) => {
  const pastry = "pastry-chef";
  const f = setup(t, { draft: true });
  const old = structuredClone(f.board);
  old.objects = old.objects.filter(
    ({ id }) => !["croissant-sign", "pastry-shop"].includes(id),
  );
  old.anchors = old.anchors.filter(({ id }) => id !== "pastry-shop");
  old.definitions = old.definitions.filter(
    ({ id }) => !["pastry-shop", "sign-croissant", pastry].includes(id),
  );
  old.tiles = old.tiles.filter(
    ({ id }) => !id.startsWith("pastry-") && !id.startsWith("sign-croissant-"),
  );
  assert.equal(f.publish(old).blueprintRevision, 1);
  f.advance(6 * HOUR + 5_000);
  await f.move(a, "tide-market/seed-shop");
  const original = await f.interact(a, "reserve");
  assert.equal(original.status, "succeeded");
  const before = f.world();
  f.runtime.gaia.close();
  f.runtime.home.garden.syncClock(f.runtime.now(), false, false);
  assert.equal(f.publish(f.board, 1).blueprintRevision, 2);
  assert.notEqual(f.world(), before);
  const peek = async (agent) =>
    (
      await f.call(agent, "gaia_observe", { detail: "l1", focus: "npc" })
    ).npcs.find(({ id }) => id === pastry);
  await f.move(a, "tide-market/pastry-shop");
  assert.equal((await peek(a)).state, "closed");
  assert.equal(
    (await f.interact(a, "buy", randomUUID(), pastry)).reason,
    "GAIA_TARGET_UNAVAILABLE",
  );
  f.advance(8 * HOUR);
  assert.equal((await peek(a)).state, "trade");
  assert.equal((await peek(a)).offer.quantity, 3);
  assert.equal(
    (await f.interact(a, "buy", randomUUID(), pastry)).cropId,
    "strawberry",
  );
  const held = await f.interact(a, "reserve", randomUUID(), pastry);
  assert.equal(held.status, "succeeded");
  assert.notEqual(held.reservation.id, original.reservation.id);
  assert.equal((await peek(a)).offer.quantity, 1);
  assert.equal((await f.seeMerchant(a)).offer.quantity, 1);
  f.advance(21 * HOUR + 15_000);
  assert.equal((await peek(a)).state, "closed");
  assert.equal(
    (await f.interact(a, "collect", randomUUID(), pastry)).reason,
    "GAIA_TARGET_UNAVAILABLE",
  );
  f.runtime.gaia.close();
  f.runtime.home.garden.syncClock(f.runtime.now(), false, false);
  f.advance(DAY + 8 * HOUR);
  await f.move(b, "tide-market/pastry-shop");
  assert.equal((await peek(b)).holds.length, 0);
  assert.equal(
    (await f.interact(b, "collect", randomUUID(), pastry)).reason,
    "GAIA_NPC_HOLD_UNAVAILABLE",
  );
  assert.equal((await peek(a)).offer.quantity, 2);
  assert.equal((await peek(a)).holds[0].id, held.reservation.id);
  const order = randomUUID();
  const snack = await f.interact(a, "collect", order, pastry);
  assert.equal(snack.cropId, "strawberry");
  assert.deepEqual(await f.interact(a, "collect", order, pastry), snack);
  await f.move(a, "tide-market/seed-shop");
  assert.equal((await f.seeMerchant(a)).holds[0].id, original.reservation.id);
  assert.equal((await f.interact(a, "collect")).cropId, "hydrangea");
  assert.equal((await peek(a)).offer.quantity, 2);
  for (const [i, kind] of [
    "sea-bench",
    "warm-lamp",
    "wood-sign",
    "star-planter",
  ].entries()) {
    const result = await f.act(a, {
      action: "astral.diy",
      expectedRevision: i + 2,
      operation: "place",
      kind,
      at: "sea",
    });
    assert.equal(result.status, "succeeded");
  }
  const enlarged = astralWorld(f.runtime).places.find(
    ({ id }) => id === f.island,
  ).blueprint;
  assert.equal(enlarged.tiles.length, 98);
  assert.ok(Buffer.byteLength(JSON.stringify(enlarged)) < 64_000);
  t.diagnostic(
    `Tide market: ${f.board.tiles.length} tiles / ${Buffer.byteLength(JSON.stringify(f.board))} bytes. All DIY: ${enlarged.tiles.length} tiles / ${Buffer.byteLength(JSON.stringify(enlarged))} bytes.`,
  );
});

for (const refill of ["expired hold", "unchanged daily shelf"]) {
  test(`waiting holds can be confirmed from an ${refill}`, async (t) => {
    const f = setup(t, { thirdManager: true });
    f.advance(8 * HOUR);
    for (const agent of [a, b, c]) await f.move(agent, "tide-market/seed-shop");
    const first = await f.interact(a, "reserve");
    f.advance(8 * HOUR + 30_000);
    const second = await f.interact(b, "reserve");
    assert.equal(
      second.reservation.expiresAt - first.reservation.expiresAt,
      30_000,
    );
    f.advance(DAY + 9 * HOUR);
    const wait = await f.interact(c, "reserve", "wait-for-stock");
    assert.equal(wait.reservation.status, "waiting");
    for (const agent of [a, b]) {
      await f.interact(agent, "talk");
      assert.match((await f.seeMerchant(agent)).bubble.text, /可以来取/);
    }
    const db = f.world().db;
    const garden = new CultivatedGardenState(db);
    const settings = garden.settings();
    if (refill === "unchanged daily shelf") {
      settings.crops.hydrangea.enabled = false;
      withImmediateTransaction(db, () => garden.expandSettings(settings));
    }
    f.advance(first.reservation.expiresAt + 1);
    const expired = await f.seeMerchant(a);
    assert.equal(expired.holds[0].status, "expired");
    assert.equal(expired.bubble, undefined);
    assert.match((await f.seeMerchant(b)).bubble.text, /可以来取/);
    if (refill === "unchanged daily shelf") {
      f.advance(second.reservation.expiresAt + 1);
      assert.equal((await f.seeMerchant(c)).offer.quantity, 2);
      assert.equal((await f.seeMerchant(c)).holds[0].status, "waiting");
      settings.crops.hydrangea.enabled = true;
      withImmediateTransaction(db, () => garden.expandSettings(settings));
      f.advance(3 * DAY + 6 * HOUR + 10_000);
    }
    const owner = await f.seeMerchant(c);
    assert.equal(owner.holds[0].id, wait.reservation.id);
    assert.equal(owner.holds[0].status, "held");
    assert.equal(owner.offer.quantity, refill === "expired hold" ? 0 : 1);
    assert.match(owner.bubble.text, /可以来取/);
    assert.deepEqual(await f.interact(c, "reserve", "wait-for-stock"), wait);
    assert.equal(
      f.world().pendingResidentSignals(c, f.runtime.home.generation(c)).notices
        .length,
      1,
    );
    assert.equal(
      f.world().pendingResidentSignals(b, f.runtime.home.generation(b)).notices
        .length,
      0,
    );
  });
}

test("greeting gestures lean toward the other actor and return to rest", () => {
  const at = 100;
  const offset = (gesture, elapsed) =>
    greetingOffset({ gesture, at, toward: -1 }, at + elapsed);
  assert.deepEqual(offset("lean", 400), [-3, 1]);
  assert.deepEqual(offset("nod", 400), [0, 2]);
  assert.equal(offset("hop", 200)[1], -4);
  assert.equal(offset("hop", 600)[1], -3);
  for (const gesture of ["lean", "nod", "hop"])
    assert.equal(offset(gesture, 800), undefined);
});

test("repeated dialogue refreshes cannot rewind a walk or restart it after arrival", () => {
  const trip = {
    start: 10000,
    end: 14000,
    path: [
      [1, 3],
      [2, 3],
      [3, 3],
    ],
  };
  const first = visualWalk(trip, undefined, trip.start, 200);
  const same = visualWalk(structuredClone(trip), first, trip.start, 2200);
  assert.deepEqual(visualFrame(same, 2200).at, [40, 56]);
  const done = visualWalk(trip, same, trip.start, 4300);
  assert.deepEqual(visualFrame(done, 4300), { at: [56, 56], remaining: 0 });
  const ahead = visualWalk(trip, same, 13000, 2200);
  assert.deepEqual(visualFrame(ahead, 2200).at, [48, 56]);
  const redirected = visualWalk(
    {
      ...trip,
      path: [
        [1, 3],
        [1, 4],
        [1, 5],
      ],
    },
    done,
    trip.start,
    4300,
  );
  assert.deepEqual(visualFrame(redirected, 4300).at, [24, 56]);
  const later = visualWalk(
    { ...trip, start: 20000, end: 24000 },
    done,
    20000,
    9000,
  );
  assert.equal(visualFrame(later, 9000).remaining, 2);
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

test("review: active town schedules protect a standing keeper and allow a walkable landmark move", (t) => {
  const f = setup(t);
  const { street, reef } = saveAstralTopology(f.runtime, {
    action: "install-town",
    preview: false,
  });
  const source = loadAstralContent().blueprints.get("stargazing-reef");
  const save = (blueprint, preview = false) =>
    savePublicBlueprint(
      f.runtime,
      {
        placeId: reef,
        blueprint,
        expectedRevision: 1,
        requestId: randomUUID(),
      },
      { preview },
    );
  f.advance(20 * HOUR);
  const db = f.world().db;
  const keeper = () =>
    astralNpcViews(db, reef).find(({ id }) => id === "night-watcher");
  assert.equal(keeper()?.anchor, "star-dais");
  const removed = structuredClone(source);
  removed.anchors = removed.anchors.filter(({ id }) => id !== "star-dais");
  const moved = structuredClone(source);
  const landmark = moved.anchors.find(({ id }) => id === "star-dais");
  const originalTile = landmark.at;
  landmark.at = [originalTile[0] + 1, originalTile[1]];
  const blocked = structuredClone(moved);
  const [x, y] = originalTile;
  const sea = Object.keys(blocked.base.legend).find(
    (symbol) => blocked.base.legend[symbol].terrain === "water",
  );
  assert.ok(sea);
  blocked.base.rows[y] =
    blocked.base.rows[y].slice(0, x) + sea + blocked.base.rows[y].slice(x + 1);
  for (const preview of [true, false]) {
    assert.throws(() => save(removed, preview), /HOME_SCENE_INVALID/);
    assert.throws(() => save(null, preview), /HOME_SCENE_INVALID/);
    assert.throws(
      () => save(blocked, preview),
      (error) =>
        error.cause?.layout.blocked.some(({ id }) => id === "night-watcher"),
    );
  }
  const withoutHome = structuredClone(
    loadAstralContent().blueprints.get("starlight-street"),
  );
  withoutHome.anchors = withoutHome.anchors.filter(
    ({ id }) => id !== "watch-home",
  );
  assert.throws(
    () =>
      savePublicBlueprint(f.runtime, {
        placeId: street,
        blueprint: withoutHome,
        expectedRevision: 1,
        requestId: randomUUID(),
      }),
    /HOME_SCENE_INVALID/,
  );
  assert.equal(save(moved, true).blueprintRevision, 1);
  assert.equal(
    db.prepare("SELECT footing FROM astral_npcs WHERE id='night-watcher'").get()
      .footing,
    null,
  );
  assert.equal(save(moved).blueprintRevision, 2);
  assert.deepEqual(keeper().at, originalTile);
  f.advance(DAY + 7 * HOUR);
  assert.ok(townHomeLights(db, street).includes("watch-home"));
});

test("review: decorative landmarks remain editable before town schedules are enabled", (t) => {
  const f = setup(t);
  const reef = saveAstralTopology(f.runtime, {
    action: "create-island",
    blueprintTemplateId: "stargazing-reef",
    name: "观星岛",
    from: f.island,
    requestId: randomUUID(),
  }).placeId;
  const blueprint = structuredClone(
    loadAstralContent().blueprints.get("stargazing-reef"),
  );
  blueprint.anchors = blueprint.anchors.filter(({ id }) => id !== "star-dais");
  assert.equal(
    savePublicBlueprint(f.runtime, {
      placeId: reef,
      blueprint,
      expectedRevision: 1,
      requestId: randomUUID(),
    }).blueprintRevision,
    2,
  );
});

test("review: town route annotation preserves an active legacy walk and its receipt", async (t) => {
  const f = setup(t);
  f.advance(8 * HOUR);
  const active = async () => {
    const walking = await f.move(a, "tide-market/seed-shop", "walk");
    assert.equal(walking.status, "running");
    const status = () =>
      f.call(a, "gaia_action_status", { requestId: walking.requestId });
    return {
      status,
      due: f
        .world()
        .db.prepare("SELECT due_ms FROM astral_avatar_journeys")
        .get().due_ms,
    };
  };
  const trip = await active();
  const install = (preview) =>
    saveAstralTopology(f.runtime, { action: "install-town", preview });
  const db = f.world().db;
  assert.equal(install(true).status, "ready");
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM habitat_connection_routes").get().n,
    0,
  );
  assert.equal(install(false).status, "installed");
  assert.equal((await trip.status()).status, "running");
  f.advance(trip.due);
  const receipt = await trip.status();
  assert.equal(receipt.status, "completed");
  assert.deepEqual(await trip.status(), receipt);
  await f.move(a, "garden");
  const disconnected = await active();
  db.prepare("DELETE FROM connections WHERE from_id='garden' AND to_id=?").run(
    f.island,
  );
  f.advance(disconnected.due);
  assert.equal((await disconnected.status()).status, "interrupted");
});

test("review: handoff participants directly witness their meeting while continuing home", (t) => {
  const f = setup(t);
  const { street } = saveAstralTopology(f.runtime, {
    action: "install-town",
    preview: false,
  });
  saveAstralTopology(f.runtime, {
    action: "connect",
    from: f.island,
    to: street,
    requestId: randomUUID(),
    route: {
      kind: "boardwalk",
      fromAnchorId: "old-elm",
      toAnchorId: "street-gate",
      fromPort: "ne",
      toPort: "s",
      travelSeconds: 53,
    },
  });
  f.advance(18 * HOUR + 65_000);
  const db = f.world().db;
  const meetings = db
    .prepare(
      `SELECT e.seq,e.at_ms,e.payload FROM events e
    JOIN astral_npc_news n ON n.event_seq=e.seq
    WHERE e.type='astral.npc-met' AND e.place_id=? ORDER BY e.seq`,
    )
    .all(street);
  assert.equal(meetings.length, 2);
  for (const { seq, at_ms, payload } of meetings) {
    assert.equal(at_ms, 18 * HOUR + 61_000);
    const { npcIds } = JSON.parse(payload);
    const direct = db
      .prepare(
        "SELECT npc_id FROM astral_npc_news_heard WHERE news_seq=? AND via IS NULL ORDER BY npc_id",
      )
      .all(seq);
    assert.deepEqual(
      direct.map(({ npc_id }) => npc_id),
      npcIds,
    );
    assert.equal(
      db
        .prepare(
          "SELECT count(*) AS n FROM astral_npc_memories WHERE event_seq=?",
        )
        .get(seq).n,
      2,
    );
  }
  assert.equal(
    astralChronicle(db, { limit: 20 }).filter(({ text }) =>
      text.includes("在宿街擦肩"),
    ).length,
    1,
  );
});

test("review: NPC-only backend validates its reference and uses connection check and recovery", async (t) => {
  const f = setup(t);
  const { runtime } = f;
  const c = structuredClone(runtime.config);
  const original = structuredClone(c);
  const roleBackend = c.backends[0];
  c.gaia.npcModel = { backendId: roleBackend.id, model: "unsuitable" };
  const unsupportedRole = () => validateConfig(c);
  assert.throws(unsupportedRole, /CONFIG_NPC_BACKEND_UNSUPPORTED/);
  const selection = { backendId: "npc-only", model: "deepseek-v4.1-flash" };
  c.gaia.npcModel = selection;
  const rejectsMissing = (() => {
    try {
      validateConfig(c);
      return false;
    } catch (error) {
      return error.message === "CONFIG_NPC_BACKEND_MISSING";
    }
  })();
  c.backends.push({
    id: selection.backendId,
    label: "NPC only",
    type: "dsh",
    preset: "qq-unified",
    baseUrl: "http://127.0.0.1:42501",
  });
  runtime.configStore.save(c, runtime.configStore.revision);
  let checked = 0;
  let failing = false;
  t.mock.method(runtime.backendConnections, "npcAdapter", (selected) => {
    assert.equal(selected.model, selection.model);
    return {
      health: async () => {
        checked++;
        if (failing) throw Error("DSH_INSTANCE_UNAVAILABLE");
        return { models: [{ id: selection.model }] };
      },
    };
  });
  const connections = runtime.backendConnections;
  const check = await connections.check(selection.backendId);
  assert.equal(check.state, "ready", check.error);
  assert.equal(rejectsMissing, true);
  failing = true;
  assert.equal(
    (await connections.check(selection.backendId)).state,
    "disconnected",
  );
  failing = false;
  connections.discover = async () => [
    {
      id: "fixture",
      url: c.backends.at(-1).baseUrl,
      followsRestart: false,
    },
  ];
  assert.equal(
    (await connections.recover(selection.backendId, { candidateId: "fixture" }))
      .state,
    "ready",
  );
  assert.equal(checked, 3);
  assert.equal(resolveNpcModel(runtime)?.backend.id, selection.backendId);
  const unsupported = structuredClone(runtime.config);
  unsupported.backends.at(-1).functionalAgentOnly = true;
  assert.throws(
    () => validateConfig(unsupported),
    /CONFIG_NPC_BACKEND_UNSUPPORTED/,
  );
  const off = structuredClone(runtime.config);
  off.gaia.npcModel = "off";
  await runtime.changeConfig(off, runtime.configStore.revision);
  assert.equal(
    (await connections.check(selection.backendId)).error,
    "BACKEND_NO_AGENTS",
  );
  assert.equal(resolveNpcModel(runtime), undefined);
  const on = structuredClone(runtime.config);
  on.gaia.npcModel = selection;
  await runtime.changeConfig(on, runtime.configStore.revision);
  assert.equal(connections.state(selection.backendId).state, "unchecked");
  assert.equal(resolveNpcModel(runtime)?.backend.id, selection.backendId);
  runtime.configStore.save(original, runtime.configStore.revision);
  for (const role of runtime.config.agents)
    connections.adapter(role).health = async () => ({
      models: [{ id: "ordinary-model" }],
    });
  const ordinary = await connections.check(roleBackend.id);
  assert.equal(ordinary.state, "ready");
  assert.equal(ordinary.agents.length, 3);
});

test("a selected NPC-only DSH backend reconnects before the next in-person talk", async (t) => {
  const f = setup(t);
  const { runtime } = f;
  const manager = runtime.backendConnections;
  const start = 7 * HOUR;
  f.advance(start);
  const model = "deepseek-v4.1-flash";
  const primary = {
    id: "npc-only",
    label: "NPC only",
    type: "dsh",
    preset: "qq-unified",
    baseUrl: "http://127.0.0.1:42501",
    recovery: { autoReconnect: true },
  };
  const spare = {
    ...primary,
    id: "npc-spare",
    baseUrl: "http://127.0.0.1:42502",
  };
  const config = structuredClone(runtime.config);
  config.backends.push(primary, spare, {
    ...primary,
    id: "memory-only",
    baseUrl: "http://127.0.0.1:42503",
    functionalAgentOnly: true,
  });
  config.gaia.npcModel = { backendId: primary.id, model };
  runtime.configStore.save(config, runtime.configStore.revision);
  assert.deepEqual(manager.agents(primary.id), []);

  let online = false;
  let catalogs = 0;
  let turns = 0;
  const probes = [];
  t.mock.method(manager, "probeRecallHost", () =>
    assert.fail("unused memory host probed"),
  );
  t.mock.method(manager, "discover", () =>
    assert.fail("fixed NPC endpoint rediscovered"),
  );
  t.mock.method(manager, "npcAdapter", (backend) => ({
    health: async (options) => {
      assert.deepEqual(options, { routable: true });
      assert.equal(backend.model, model);
      assert.equal(
        backend.baseUrl,
        backend.id === primary.id ? primary.baseUrl : spare.baseUrl,
      );
      probes.push(backend.id);
      if (!online) throw Error("DSH_INSTANCE_UNAVAILABLE");
      return { models: [{ id: model }] };
    },
    models: async () => {
      catalogs++;
      return { groups: [{ id: "routed", models: [{ id: model }] }] };
    },
    run: async (params) => {
      assert.equal(backend.id, primary.id);
      assert.deepEqual(params.tools, []);
      params.onInputDispatch();
      turns++;
      return {
        model,
        provider: "routed",
        tools: [],
        text: '{"type":"say","text":"沿灯走。"}',
      };
    },
  }));
  const tick = async () => {
    manager.tick();
    await manager.drain();
  };
  const talk = () =>
    astralAdminAction(
      runtime,
      {
        placeId: f.island,
        visitId: randomUUID(),
        command: {
          action: "npc.interact",
          operation: "talk",
          target: merchant,
          text: "你好",
          requestId: randomUUID(),
        },
      },
      () => true,
    );

  await tick();
  assert.equal(manager.state(primary.id).state, "disconnected");
  assert.doesNotMatch((await talk()).message, /沿灯走/);
  f.advance(start + 4_999);
  await tick();
  assert.deepEqual(probes, [primary.id]);
  f.advance(start + 5_000);
  await tick();
  assert.equal(manager.state(primary.id).attempts, 1);
  assert.equal(manager.state(primary.id).state, "disconnected");
  assert.deepEqual(probes, [primary.id, primary.id]);

  online = true;
  f.advance(start + 9_999);
  await tick();
  assert.equal(manager.state(primary.id).state, "disconnected");
  await runtime.pause("all", true);
  f.advance(start + 10_000);
  await tick();
  assert.deepEqual(probes, [primary.id, primary.id]);
  await runtime.pause("all", false);
  await tick();
  assert.deepEqual(probes, [primary.id, primary.id, primary.id]);
  assert.equal(manager.state(primary.id).state, "ready");
  assert.equal(manager.state(primary.id).attempts, 0);
  assert.deepEqual([catalogs, turns], [0, 0]);
  assert.equal((await talk()).message, "沿灯走。");
  assert.deepEqual([catalogs, turns], [1, 1]);

  const select = async (npcModel) => {
    const next = structuredClone(runtime.config);
    next.gaia.npcModel = npcModel;
    await runtime.changeConfig(next, runtime.configStore.revision);
  };
  await select({ backendId: spare.id, model });
  f.advance(start + 40_000);
  await tick();
  assert.deepEqual(probes, [primary.id, primary.id, primary.id, spare.id]);
  await manager.handle({
    id: spare.id,
    action: "settings",
    autoReconnect: false,
  });
  f.advance(start + 71_000);
  await tick();
  assert.equal(probes.length, 4);
  await manager.handle({
    id: spare.id,
    action: "settings",
    autoReconnect: true,
  });
  await select("off");
  await tick();
  assert.equal(probes.length, 4);
  assert.deepEqual([catalogs, turns], [1, 1]);
});

test("CLI automatic NPC discovery starts on the backend route before selecting a different provider", async (t) => {
  const f = setup(t);
  const backend = {
    id: "fixture",
    type: "dsh",
    dshMode: "cli",
    provider: "default",
    model: "role-model",
  };
  const model = "deepseek-v4.1-flash";
  t.mock.method(f.runtime.backendConnections, "npcAdapter", (route) => ({
    models: async () => {
      assert.equal(route.provider, backend.provider);
      assert.equal(route.model, backend.model);
      return { groups: [{ id: "other", models: [{ id: model }] }] };
    },
    run: async ({ modelSelection, onInputDispatch }) => {
      assert.deepEqual(modelSelection, {
        provider: "other",
        model,
        effort: "",
      });
      onInputDispatch();
      return { model, provider: "other", tools: [], text: "Hello" };
    },
  }));
  assert.equal(
    await requestNpcText(
      f.runtime,
      f.world(),
      { backend, provider: backend.provider, model, automatic: true },
      1,
      [
        { role: "system", content: "Synthetic" },
        { role: "user", content: "Hello" },
      ],
      () => true,
    ),
    "Hello",
  );
});

test("review: missing model catalogs never spend independent input quota", async (t) => {
  const f = setup(t);
  const world = f.world();
  const runtime = f.runtime;
  const backend = { id: "fixture", type: "dsh" };
  const model = "deepseek-v4.1-flash";
  const messages = [
    { role: "system", content: "Synthetic" },
    { role: "user", content: "Hello" },
  ];
  let available = false;
  let calls = 0;
  let catalogs = 0;
  let failure;
  let submitted;
  let release;
  t.mock.method(runtime.backendConnections, "npcAdapter", () => ({
    models: async () => {
      catalogs++;
      return {
        groups: available ? [{ id: "fixture", models: [{ id: model }] }] : [],
      };
    },
    run: async ({ onInputDispatch }) => {
      if (failure === "preparation") throw Error("fixture before input");
      onInputDispatch();
      calls++;
      submitted?.();
      if (release) await release.promise;
      if (failure) throw Error(failure);
      return { model, provider: "fixture", tools: [], text: "Hello" };
    },
  }));
  for (let i = 1; i <= 24; i++)
    assert.equal(
      await requestNpcText(
        runtime,
        world,
        { backend, model },
        i,
        messages,
        () => true,
      ),
      undefined,
    );
  available = true;
  assert.equal(
    await requestNpcText(
      runtime,
      world,
      { backend, model },
      25,
      messages,
      () => true,
    ),
    "Hello",
  );
  assert.equal(calls, 1);
  assert.equal(catalogs, 25);
  const request = (turn, admitted = () => true) =>
    requestNpcText(
      runtime,
      world,
      { backend, model },
      turn,
      messages,
      admitted,
    );
  const ledger = () =>
    world.db
      .prepare("SELECT turn_id FROM astral_npc_model_budget ORDER BY turn_id")
      .all()
      .map(({ turn_id }) => turn_id);
  failure = "preparation";
  await assert.rejects(request(26), /fixture before input/);
  assert.deepEqual(ledger(), [25]);
  let checks = 0;
  failure = undefined;
  await assert.rejects(
    request(26, () => ++checks < 4),
    /GAIA_TARGET_UNAVAILABLE/,
  );
  assert.deepEqual(ledger(), [25]);
  assert.equal(await request(26), "Hello");
  for (const [turn, reason] of [
    [27, "host received input"],
    [28, "submission receipt lost"],
  ]) {
    failure = reason;
    await assert.rejects(request(turn), new RegExp(reason));
    assert.equal(await request(turn), undefined);
  }
  failure = undefined;
  const started = Promise.withResolvers();
  submitted = started.resolve;
  release = Promise.withResolvers();
  const active = request(29);
  await started.promise;
  assert.equal(await request(29), undefined);
  assert.equal(await request(30), undefined);
  release.resolve();
  assert.equal(await active, "Hello");
  assert.deepEqual(ledger(), [25, 26, 27, 28, 29]);
  assert.equal(calls, 5);
});

test("lighthouse installation keeps the shared pier and visitor facts across two offline cycles", async (t) => {
  const f = setup(t);
  const edited = structuredClone(f.board);
  edited.anchors.find(({ id }) => id === "pier").at = [9, 8];
  assert.equal(f.publish(edited, 1).blueprintRevision, 2);
  const sign = adminAstralDiy(f.runtime, {
    placeId: f.island,
    command: {
      action: "astral.diy",
      operation: "place",
      kind: "wood-sign",
      at: "sea",
      expectedRevision: 2,
      requestId: randomUUID(),
    },
  });
  assert.equal(sign.status, "succeeded");
  const revision = new HomeStore(f.world().db).read(
    publicBlueprintKey(f.island),
    null,
  ).layoutRevision;
  const crossing = await f.move(a, "tide-market/seed-shop", "walk");
  assert.equal(crossing.status, "running");
  const due = f
    .world()
    .db.prepare("SELECT due_ms FROM astral_avatar_journeys")
    .get().due_ms;
  const install = (preview) =>
    saveAstralTopology(f.runtime, {
      action: "install-post",
      preview,
    });
  assert.equal(install(true).status, "ready");
  const { placeId: post } = install(false);
  assert.deepEqual(install(false), { status: "installed", placeId: post });
  const current = new HomeStore(f.world().db).read(
    publicBlueprintKey(f.island),
    null,
  );
  assert.equal(current.layoutRevision, revision);
  assert.deepEqual(
    current.layout.anchors.find(({ id }) => id === "pier").at,
    [9, 8],
  );
  assert.equal(
    current.layout.objects.filter(({ id }) => id.startsWith("diy-")).length,
    1,
  );
  f.advance(due);
  assert.equal(
    (await f.call(a, "gaia_action_status", { requestId: crossing.requestId }))
      .status,
    "completed",
  );
  const world = astralWorld(f.runtime);
  const { street, reef } = world.townExpansion;
  const edge = (to) =>
    world.edges.find(
      ({ from, to: destination }) => from === f.island && destination === to,
    ).route;
  assert.equal(edge(post).fromAnchorId, "pier");
  assert.equal(edge(post).openWhen, undefined);
  assert.equal(edge(reef).fromAnchorId, "pier");
  assert.equal(edge(reef).openWhen, "night");
  const baseline = join(temp(t), "baseline.sqlite");
  await backup(f.world().db, baseline);
  const results = [];
  for (const batchSize of [1, 32]) {
    const file = join(temp(t), "replay.sqlite");
    const inDb = new DatabaseSync(baseline);
    await backup(inDb, file);
    inDb.close();
    const open = () => new WorldKernel(file, { batchSize, clock: () => 0 });
    let dbWorld = open();
    function advance(ms) {
      for (let i = 0; i < 3000; i++)
        if (!dbWorld.advance(ms).backlogged) return;
      assert.fail("visitor clock did not settle");
    }
    try {
      if (batchSize === 1) {
        advance(DAY + 8 * HOUR + 60_000);
        assert.equal(
          dbWorld.db.prepare("SELECT phase FROM astral_visitor_visits").get()
            .phase,
          "inbound",
        );
        assert.equal(
          astralNpcViews(dbWorld.db, post).some(({ id }) => id === "sea-poet"),
          false,
        );
        dbWorld.close();
        dbWorld = open();
        advance(DAY + 18 * HOUR + 8 * 60_000);
        assert.ok(townHomeLights(dbWorld.db, street).includes("tide-inn"));
        dbWorld.close();
        dbWorld = open();
        advance(2 * DAY + 12 * HOUR);
        assert.equal(
          townHomeLights(dbWorld.db, street).includes("tide-inn"),
          false,
        );
        assert.equal(
          dbWorld.db
            .prepare("SELECT checkin_ms FROM astral_visitor_visits")
            .get().checkin_ms > 0,
          true,
        );
      }
      advance(10 * DAY);
      const visits = dbWorld.db
        .prepare("SELECT * FROM astral_visitor_visits ORDER BY cycle")
        .all();
      assert.deepEqual(
        visits.map(({ cycle, npc_id, phase }) => [cycle, npc_id, phase]),
        [
          [1, "sea-poet", "departed"],
          [2, "sea-merchant", "departed"],
        ],
      );
      assert.equal(
        astralNpcViews(dbWorld.db, post).some(
          ({ id }) => id === "sea-merchant",
        ),
        false,
      );
      const pages = dbWorld.db
        .prepare(
          "SELECT milestone,day,text FROM astral_town_chronicle WHERE milestone LIKE 'visitor:%' ORDER BY seq",
        )
        .all();
      assert.equal(pages.length, 4);
      results.push({ visits, pages });
    } finally {
      dbWorld.close();
    }
  }
  assert.deepEqual(results[0], results[1]);
});

test("drift mail is idempotent through restart and projects only the current authorized story", async (t) => {
  const { astralPost } = await import("../src/gaia/astral-post.mjs");
  const f = setup(t);
  const { placeId: place } = saveAstralTopology(f.runtime, {
    action: "install-post",
    preview: false,
  });
  const actor = { key: f.runtime.home.generation(a), name: a };
  const create = (title) =>
    f.runtime.home.stories.perform(
      actor,
      {
        kind: "open",
        title,
        text: "只留在书里的正文",
        requestId: randomUUID(),
      },
      0,
    );
  const publish = (title) => {
    const { bookId } = create(title);
    const draft = f.runtime.home.stories.perform(
      actor,
      {
        kind: "ending",
        bookId,
        revision: 1,
        text: "尾声",
        requestId: randomUUID(),
      },
      0,
    );
    f.runtime.home.stories.perform(
      actor,
      {
        kind: "publish",
        bookId,
        endingId: draft.id,
        revision: 1,
        title,
        synopsis: "短笺",
        requestId: randomUUID(),
      },
      0,
    );
    return bookId;
  };
  const sender = { place, owner: actor.key, canRead: true };
  const other = { place, owner: f.runtime.home.generation(b), canRead: true };
  const command = (who, args) =>
    astralPost(f.world().db, who, { action: "astral.post", ...args });
  const unused = {
    operation: "send",
    requestId: randomUUID(),
    motif: "lighthouse",
  };
  assert.throws(
    () => command(sender, { ...unused, bookId: create("在写").bookId }),
    /GAIA_TARGET_UNAVAILABLE/,
  );
  const bookId = publish("远岸旅记");
  const send = { ...unused, bookId };
  const sailing = command(sender, send);
  assert.deepEqual(command(sender, send), sailing);
  assert.throws(
    () => command(sender, { ...send, motif: "shore" }),
    /GAIA_REQUEST_CONFLICT/,
  );
  assert.throws(
    () => command(sender, { ...send, requestId: randomUUID() }),
    /GAIA_ACTIVITY_BUSY/,
  );
  const withdrawn = publish("随潮撤回的故事");
  const otherMail = command(other, {
    ...send,
    requestId: randomUUID(),
    bookId: withdrawn,
  });
  f.world()
    .db.prepare("DELETE FROM habitat_story_books WHERE id=?")
    .run(withdrawn);
  f.runtime.gaia.close();
  f.runtime.home.garden.syncClock(f.runtime.now(), false, false);
  f.advance(2 * DAY);
  const claim = {
    operation: "claim",
    requestId: randomUUID(),
    bottleId: sailing.bottle.id,
  };
  assert.throws(() => command(other, claim), /GAIA_TARGET_UNAVAILABLE/);
  const result = command(sender, claim);
  assert.equal(result.bottle.book.title, "远岸旅记");
  assert.deepEqual(command(sender, claim), result);
  assert.equal(
    command({ ...sender, canRead: false }, claim).bottle.book,
    undefined,
  );
  assert.equal(command(other, { operation: "read" }).bottle.book, undefined);
  const fallback = command(other, { ...claim, bottleId: otherMail.bottle.id });
  assert.equal(fallback.bottle.text, "信纸有些潮，远海捎来一声平安。");
  const db = f.world().db;
  assert.equal(
    db.prepare("SELECT count(*) n FROM astral_post_experiences").get().n,
    2,
  );
  assert.equal(
    db
      .prepare(
        "SELECT count(*) n FROM astral_town_chronicle WHERE milestone LIKE 'post:reply:%'",
      )
      .get().n,
    2,
  );
  const projected = JSON.stringify(astralWorld(f.runtime));
  for (const withheld of [
    "远岸旅记",
    "随潮撤回的故事",
    sender.owner,
    sailing.bottle.id,
  ])
    assert.ok(!projected.includes(withheld));
});

test("merchant sales are per visit and an old successful receipt cannot debit later stock", async (t) => {
  const f = setup(t);
  const { runtime } = f;
  saveAstralTopology(runtime, { action: "install-post", preview: false });
  f.advance(7 * DAY + 10 * HOUR + 8 * 60_000);
  const merchant = astralNpcViews(f.world().db, f.island).find(
    ({ id }) => id === "sea-merchant",
  );
  assert.equal(merchant.state, "trade");
  assert.equal(merchant.visitId, 2);
  for (const agent of [a, b]) await f.move(agent, "tide-market/seed-shop");
  const offer = async (agent) => {
    const seen = await f.call(agent, "gaia_observe", {
      detail: "l1",
      focus: "npc",
    });
    const full = await f.call(agent, "gaia_observe", { detail: "full" });
    return {
      npc: seen.npcs.find(({ id }) => id === "sea-merchant"),
      actions: full.availableActions.filter(
        ({ target }) => target === "sea-merchant",
      ),
      brief: seen.seen.npcs.find(({ id }) => id === "sea-merchant"),
    };
  };
  const firstBuyer = await offer(a);
  const buyAction = firstBuyer.actions.find(
    ({ operation }) => operation === "buy",
  );
  assert.equal(buyAction.vendorVisitId, 2);
  assert.equal(firstBuyer.brief.visitId, 2);
  assert.ok(
    !firstBuyer.actions.some(({ operation }) => operation === "reserve"),
  );
  assert.equal((await f.act(a, buyAction)).status, "succeeded");
  const after = await offer(a);
  assert.equal(after.npc.offer.purchased, true);
  assert.ok(
    !after.actions.some(
      ({ operation }) => operation === "buy" || operation === "reserve",
    ),
  );
  assert.ok(
    (await offer(b)).actions.some(({ operation }) => operation === "buy"),
  );
  const card = () => {
    const atlas = astralWorld(runtime);
    return buildNpcCardModel(
      atlas,
      atlas.places.find(({ id }) => id === f.island),
      "sea-merchant",
    );
  };
  assert.equal(card().actions.buy, true);
  assert.equal(Object.hasOwn(card().actions, "reserve"), false);
  const buy = {
    action: "npc.interact",
    target: "sea-merchant",
    operation: "buy",
    vendorVisitId: merchant.visitId,
    requestId: randomUUID(),
  };
  const counter = (command) =>
    astralAdminAction(runtime, { placeId: f.island, command });
  const first = await counter(buy);
  assert.equal(first.status, "succeeded");
  assert.equal(first.cropId, "strawberry");
  assert.equal(card().actions.buy, false);
  assert.equal(card().offer.purchased, true);
  assert.deepEqual(await counter(buy), first);
  assert.equal(
    (await counter({ ...buy, requestId: randomUUID() })).reason,
    "GAIA_TARGET_UNAVAILABLE",
  );
  assert.equal(
    (
      await counter({
        action: "npc.interact",
        target: "sea-merchant",
        operation: "reserve",
        requestId: randomUUID(),
      })
    ).reason,
    "GAIA_TARGET_UNAVAILABLE",
  );
  for (let day = 8; day <= 25; day++)
    f.advance(day * DAY + 10 * HOUR + 8 * 60_000);
  const next = astralNpcViews(f.world().db, f.island).find(
    ({ id }) => id === "sea-merchant",
  );
  assert.equal(next.visitId, 5);
  assert.equal(next.offer.quantity, 4);
  assert.deepEqual(await counter(buy), first);
  assert.equal(
    (await counter({ ...buy, requestId: randomUUID() })).reason,
    "GAIA_TARGET_UNAVAILABLE",
  );
  assert.equal(
    astralNpcViews(f.world().db, f.island).find(
      ({ id }) => id === "sea-merchant",
    ).offer.quantity,
    4,
  );
});

async function mailFixture(t, run) {
  const f = setup(t, { subject: true, run });
  const { runtime } = f;
  const { placeId } = saveAstralTopology(runtime, {
    action: "install-post",
    preview: false,
  });
  for (const id of [a, b]) {
    const agent = runtime.agent(id);
    agent.tools.push("story_circle", GAIA_INTENTION);
    agent.subject.enabled = true;
    agent.subject.offlineReview = true;
  }
  const owner = { key: "admin", name: "你" };
  const story = (args) =>
    runtime.home.stories.perform(
      owner,
      { ...args, requestId: randomUUID() },
      0,
    );
  const title = "海岛旧信";
  const { bookId } = story({ kind: "open", title, text: "书中页" });
  const ending = story({ kind: "ending", bookId, revision: 1, text: "尾声" });
  story({
    kind: "publish",
    title,
    bookId,
    endingId: ending.id,
    revision: 1,
    synopsis: "短笺",
  });
  const travel = async (id, target) => {
    const r = await f.move(id, target);
    if (r.status === "running") {
      const due = f
        .world()
        .db.prepare("SELECT due_ms FROM astral_avatar_journeys")
        .get().due_ms;
      f.advance(due);
    } else assert.equal(r.status, "succeeded", target);
  };
  const post = (id, operation, args) =>
    runtime.withContext(id, "@world", (ctx) => {
      const world = f.world();
      ctx.worldTurn = { world, presence: world.residentPresence(id) };
      return runtime.callTool(ctx, "gaia_act", {
        action: "astral.post",
        operation,
        ...args,
      });
    });
  const manage = (args, id = a) =>
    runtime.callTool(context(runtime, id, "@subject"), GAIA_INTENTION, args);
  const { worldId, conditions } = await manage({ operation: "conditions" });
  const eventType = "astral.postcard-landed";
  assert.ok(
    conditions.some(
      (c) =>
        c.eventType === eventType &&
        c.scope === "own" &&
        c.delivery === "next-eligible-turn",
    ),
  );
  const watch = {
    operation: "create",
    worldId,
    goal: "想等这封回信",
    eventType,
  };
  const old = await manage(watch, b);
  assert.equal(old.followUp, "unbound");
  const send = () => ({ bookId, requestId: randomUUID(), motif: "sail" });
  for (const id of [a, b]) await travel(id, placeId + "/postbox");
  const { bottle } = await post(a, "send", send());
  await post(b, "send", send());
  adminAstralPost(runtime, {
    placeId,
    command: { action: "astral.post", operation: "send", ...send() },
  });
  const intention = await manage(watch);
  assert.equal(intention.postcard.id, bottle.id);
  assert.equal(intention.postcard.status, "sailing");
  assert.equal(
    (await manage({ operation: "read", id: old.id }, b)).intention.followUp,
    "unbound",
  );
  await assert.rejects(
    manage({ ...watch, entityId: bottle.id }, b),
    /GAIA_TARGET_UNAVAILABLE/,
  );
  await travel(a, "tide-market/pier");
  for (const target of ["garden", "hall", "living", "study"])
    await travel(a, target);
  assert.equal(f.world().residentPresence(a).placeId, "study");
  return {
    ...f,
    manage,
    travel,
    post,
    placeId,
    bottle,
    bookId,
    send,
    intention,
    worldId,
  };
}

test("a watched postcard survives sleep and restart and joins one ordinary turn away from the post office", async (t) => {
  const prompts = [];
  const f = await mailFixture(t, async (params) => prompts.push(params.prompt));
  const { runtime, manage, post, bottle, placeId, intention } = f;
  const check = async () =>
    (await manage({ operation: "read", id: intention.id })).intention;
  const memory = runtime.memory.bind(a);
  memory.setState("@world", {
    ...memory.state("@world"),
    worldRestUntil: 4 * DAY,
  });
  f.world()
    .db.prepare("DELETE FROM habitat_story_books WHERE id=?")
    .run(f.bookId);
  f.advance(3 * DAY);
  const local = () =>
    runtime.gaiaLife.personalOpening({
      agentId: a,
      conversation: "@subject",
      turnId: randomUUID(),
    });
  assert.equal(local(), "");
  assert.equal((await check()).postcard.status, "ready");
  assert.doesNotMatch(
    JSON.stringify(astralWorld(runtime)),
    new RegExp(bottle.id + "|海岛旧信|书中页"),
  );
  assert.equal(
    f
      .world()
      .db.prepare("SELECT count(*) n FROM astral_bottles WHERE status='ready'")
      .get().n,
    3,
  );
  await assert.rejects(post(a, "read"), /GAIA_TARGET_UNAVAILABLE/);
  runtime.gaia.close();
  runtime.home.garden.syncClock(runtime.now(), false, false);
  f.advance(4 * DAY + HOUR);
  assert.equal(prompts.length, 0);
  assert.equal((await check()).postcard.status, "ready");
  runtime.config.gaia.lifeEnabled = false;
  assert.equal((await check()).followUp, "manual");
  assert.equal(local(), "");
  runtime.config.gaia.lifeEnabled = true;
  runtime.config.gaia.lifeRoles[b] = "world";
  const peer = f.world().residentPresence(b);
  assert.equal(peer.placeId, placeId);
  assert.equal(
    runtime.gaiaLife.personalOpening({
      agentId: b,
      conversation: "@subject",
      turnId: randomUUID(),
    }),
    "",
  );
  for (let i = 0; i < 2; i++) {
    await runtime.wake(a, "@subject", { reasons: [{ reason: "manual" }] });
    await settle(runtime);
  }
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /关注的一封回信已到/);
  assert.doesNotMatch(prompts[0], /海岛旧信|书中页|信纸有些潮/);
  assert.doesNotMatch(prompts[1], /关注的一封回信已到/);
  assert.equal((await check()).followUp, "presented");
  assert.equal((await check()).postcard.status, "ready");
  for (const target of ["living", "hall", "garden", placeId + "/postbox"])
    await f.travel(a, target);
  const claim = { bottleId: bottle.id, requestId: randomUUID() };
  const received = await post(a, "claim", claim);
  assert.equal(received.bottle.text, "信纸有些潮，远海捎来一声平安。");
  assert.deepEqual(await post(a, "claim", claim), received);
  assert.equal((await check()).followUp, "ended");
});

test("a full life queue and depleted stamina defer mail to one paid world turn", async (t) => {
  const prompts = [];
  const f = await mailFixture(t, async ({ prompt }) => prompts.push(prompt));
  const { runtime, manage, intention } = f;
  const memory = runtime.memory.bind(a);
  const agent = runtime.agent(a);
  runtime.gaiaLife.tick(agent);
  const queue = Array.from({ length: 8 }, (_, i) => ({
    id: randomUUID(),
    key: "waiting-" + i,
    source: { source: "world", type: "plant.grew", seq: i + 1 },
    status: "pending",
    priority: 1,
    attempts: 0,
    readyAt: 4 * DAY,
    expiresAt: 5 * DAY,
  }));
  memory.setState("@gaia-life", { ...memory.state("@gaia-life"), queue });
  runtime.config.globalPaused = true;
  f.advance(3 * DAY);
  runtime.worldResidents.tick();
  await settle(runtime);
  assert.equal(prompts.length, 0);
  runtime.config.globalPaused = false;
  assert.equal(
    (await manage({ operation: "read", id: intention.id })).intention.postcard
      .status,
    "ready",
  );
  for (const place of ["hall", "living", "study"]) await f.travel(c, place);
  f.world().publishResidentSpeech(f.world().residentPresence(c), {
    requestId: "study-note",
    text: "书房的窗户开着",
  });
  const setAmount = (amount) =>
    memory.setState("@subject", {
      ...memory.state("@subject"),
      stamina: { amount, lastRefillAt: runtime.now() },
    });
  setAmount(0);
  runtime.worldResidents.tick();
  await settle(runtime);
  assert.equal(prompts.length, 0);
  assert.equal(memory.state("@subject").postcardNotice, undefined);
  assert.equal(memory.state("@gaia-life").queue.length, 8);
  setAmount(8);
  runtime.worldResidents.tick();
  await settle(runtime);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /书房的窗户开着/);
  assert.match(prompts[0], /关注的一封回信已到/);
  assert.equal(memory.state("@subject").postcardNotice.status, "presented");
  assert.equal(memory.state("@subject").stamina.amount, 4);
  assert.equal(memory.state("@gaia-life").queue.length, 8);
});

test("private postcard attention stops at pause, abandonment, generation change and the next bottle", async (t) => {
  const f = await mailFixture(t, async () => {});
  const { runtime, intention, manage, post, placeId } = f;
  f.advance(3 * DAY);
  const check = async () =>
    (await manage({ operation: "read", id: intention.id })).intention;
  const opening = () =>
    runtime.gaiaLife.personalOpening({
      agentId: a,
      conversation: "@subject",
      turnId: randomUUID(),
    });
  const status = (status, expectedRevision) =>
    manage({
      operation: "set-status",
      id: intention.id,
      status,
      expectedRevision,
    });
  await status("paused", 1);
  assert.equal(opening(), "");
  await status("active", 2);
  const db = f.world().db;
  const generation = runtime.home.generation(a);
  const replace = db.prepare(
    "UPDATE habitat_residents SET generation=? WHERE agent_id=?",
  );
  replace.run("replacement", a);
  assert.equal(opening(), "");
  replace.run(generation, a);
  assert.equal((await check()).postcard.status, "ready");
  for (const target of ["living", "hall", "garden", placeId + "/postbox"])
    await f.travel(a, target);
  await post(a, "claim", { bottleId: f.bottle.id, requestId: randomUUID() });
  const second = await post(a, "send", f.send());
  assert.equal((await check()).followUp, "ended");
  const edited = await manage({
    operation: "revise",
    id: intention.id,
    goal: "再等等",
    expectedRevision: 3,
  });
  assert.equal(edited.followUp, "ended");
  const watched = await manage({
    operation: "revise",
    id: intention.id,
    eventType: intention.eventType,
    expectedRevision: 4,
  });
  assert.equal(watched.postcard.id, second.bottle.id);
  await status("abandoned", 5);
  f.advance(second.bottle.dueMs);
  assert.equal(opening(), "");
  assert.equal((await check()).postcard, undefined);
});

test("private postcard reservations retry only before submission and survive export", async (t) => {
  const f = await mailFixture(t, async () => {});
  const { runtime, intention, manage } = f;
  f.advance(3 * DAY);
  const life = runtime.gaiaLife;
  const ctx = { agentId: a, conversation: "@subject", turnId: randomUUID() };
  const next = () => ({ ...ctx, turnId: randomUUID() });
  assert.match(life.personalOpening(ctx), /回信/);
  assert.equal(life.personalOpening(next()), "");
  life.settlePostcard(ctx, "not-submitted");
  const pending = next();
  assert.match(life.personalOpening(pending), /回信/);
  life.settlePostcard(ctx, "presented");
  const check = async () =>
    (await manage({ operation: "read", id: intention.id })).intention;
  assert.equal((await check()).followUp, "unknown");
  const exported = runtime.memory.bind(a).export();
  const copy = new MemoryStore(":memory:");
  t.after(() => copy.close());
  const memory = copy.bind(a);
  restoreExport(memory, exported);
  assert.equal(memory.state("@subject").postcardNotice.status, "unknown");
  assert.equal(listWorldIntentions(memory, randomUUID()).length, 0);
  assert.equal(
    listWorldIntentions(memory, f.worldId)[0].postcard.bottleId,
    f.bottle.id,
  );
  assert.equal(life.personalOpening(next()), "");
  life.settlePostcard(pending, "presented");
  life.settlePostcard(pending, "not-submitted");
  assert.equal((await check()).followUp, "presented");
  assert.equal(life.personalOpening(next()), "");
});

test("a landed postcard goes first and preserves the watched commission for the next eligible turn", async (t) => {
  const prompts = [];
  const f = await mailFixture(t, async (params) => prompts.push(params.prompt));
  const { runtime, manage } = f;
  const act = (id, args) =>
    runtime.callModelTool(context(runtime, id, "@subject"), "gaia_act", {
      requestId: randomUUID(),
      ...args,
    });
  const r = await act(a, {
    action: "commission.create",
    recipient: b,
    title: "海风木架",
    requestId: "ocean",
  });
  assert.equal((await manage(r.follow.arguments)).following, true);
  const closed = await act(b, {
    action: "commission.respond",
    target: r.target,
    expectedVersion: r.version,
    decision: "decline",
  });
  assert.equal(closed.commissionStatus, "declined");
  f.advance(3 * DAY);
  const next = async () => {
    await runtime.wake(a, "@subject", { reasons: [{ reason: "manual" }] });
    await settle(runtime);
    return prompts.at(-1);
  };
  assert.equal(prompts.length, 0);
  const first = await next();
  assert.match(first, /回信已到/);
  assert.doesNotMatch(first, /你记挂的/);
  assert.equal(
    (await manage({ operation: "list" })).follows[0].followUp,
    "next-eligible-turn",
  );
  const second = await next();
  assert.doesNotMatch(second, /回信已到/);
  assert.match(second, /你记挂的.*海风木架.*婉拒.*ocean/);
  assert.doesNotMatch(await next(), /你记挂的|回信已到/);
  assert.equal(prompts.length, 3);
});

test("resident postal tools list actual library entries, reject a walking dispatch, and replay a claimed card", async (t) => {
  const f = setup(t);
  const { runtime } = f;
  runtime.agent(a).subject.enabled = true;
  runtime.agent(a).tools.push("story_circle");
  const { placeId } = saveAstralTopology(runtime, {
    action: "install-post",
    preview: false,
  });
  const story = (args) =>
    runtime.callTool(context(runtime, a, "@subject"), "story_circle", {
      ...args,
      requestId: randomUUID(),
    });
  const title = "海岸巡记";
  const { bookId } = await story({
    kind: "open",
    title,
    text: "潮水贴着北岸。",
  });
  const ending = await story({
    kind: "ending",
    bookId,
    revision: 1,
    text: "陆地传来钟声。",
  });
  await story({
    kind: "publish",
    bookId,
    revision: 1,
    endingId: ending.id,
    title,
    synopsis: "一卷海岸见闻。",
  });
  await story({ kind: "open", title: "还在写的手稿", text: "未入馆。" });
  const world = f.world();
  const post = (operation, args) =>
    runtime.withContext(a, "@world", (ctx) => {
      ctx.worldTurn = { world, presence: world.residentPresence(a) };
      return runtime.callTool(ctx, "gaia_act", {
        action: "astral.post",
        operation,
        ...args,
      });
    });
  const reach = await f.move(a, placeId + "/postbox", "walk");
  assert.equal(reach.status, "running");
  const due = () =>
    world.db.prepare("SELECT due_ms FROM astral_avatar_journeys").get().due_ms;
  f.advance(due());
  assert.equal(world.residentPresence(a).placeId, placeId);
  const { scopedCatalog } = await import("../src/tools/catalog.mjs");
  const { inlineGaia } = await import("./fixtures/gaia-wire.mjs");
  const examine = async (ctx) => {
    const schema = scopedCatalog(runtime, ctx, { names: ["gaia_act"] })
      .tools[0];
    const branch = schema.inputSchema.oneOf.filter(
      (x) => x.properties.action.const === "astral.post",
    );
    const seen = (await inlineGaia(runtime, ctx, { detail: "l0" })).seen;
    assert.equal(seen.postOffice, true);
    if (ctx.worldTurn) {
      assert.equal(branch.length, 4);
      assert.match(schema.description, /read 和 books 不带 requestId/);
      assert.deepEqual(seen.post.draft, {
        action: "astral.post",
        operation: "read",
      });
      const receipt = await inlineGaia(
        runtime,
        ctx,
        seen.post.draft,
        "gaia_act",
      );
      assert.equal(receipt.bottle, undefined);
      ctx.allowedTools = ["gaia_observe"];
      assert.equal(
        (await inlineGaia(runtime, ctx, { detail: "l0" })).seen.post.draft,
        undefined,
      );
    } else {
      assert.equal(branch.length, 0);
      assert.equal(seen.post.draft, undefined);
      assert.match(seen.post.hint, /世界回合/);
    }
  };
  await runtime.withContext(a, "@subject", examine);
  await runtime.withContext(a, "@world", (ctx) => {
    ctx.worldTurn = { world, presence: world.residentPresence(a) };
    return examine(ctx);
  });
  const books = await post("books");
  assert.deepEqual(books, { items: [{ id: bookId, title }], nextOffset: null });
  const write = {
    requestId: randomUUID(),
    bookId: books.items[0].id,
    motif: "lighthouse",
  };
  const walk = await f.move(a, placeId + "/bottle-shore", "walk");
  assert.equal(walk.status, "running");
  await assert.rejects(post("send", write), /GAIA_ACTIVITY_BUSY/);
  f.advance(due());
  const sent = await post("send", write);
  assert.equal(sent.bottle.status, "sailing");
  assert.deepEqual(await post("read"), sent);
  assert.deepEqual(await post("send", write), sent);
  f.advance(sent.bottle.dueMs);
  const claim = { requestId: randomUUID(), bottleId: sent.bottle.id };
  const received = await post("claim", claim);
  assert.equal(received.bottle.status, "claimed");
  assert.deepEqual(received.bottle.book, { id: bookId, title });
  assert.deepEqual(await post("claim", claim), received);
  assert.deepEqual(await post("read"), received);
  runtime.agent(a).tools = runtime
    .agent(a)
    .tools.filter((tool) => tool !== "story_circle");
  assert.equal((await post("claim", claim)).bottle.book, undefined);
  await assert.rejects(post("books"), /GAIA_TARGET_UNAVAILABLE/);
  assert.equal(
    world.db.prepare("SELECT count(*) AS n FROM astral_post_experiences").get()
      .n,
    1,
  );
});

test("the post expansion validates the old inn and a departed traveler releases the pier tile", (t) => {
  const f = setup(t);
  const { runtime } = f;
  const { street } = saveAstralTopology(runtime, {
    action: "install-town",
    preview: false,
  });
  const save = (placeId, blueprint, expectedRevision, preview = false) =>
    savePublicBlueprint(
      runtime,
      { placeId, blueprint, expectedRevision, requestId: randomUUID() },
      { preview },
    );
  const host = new HomeStore(f.world().db);
  const read = (place) => host.read(publicBlueprintKey(place), null);
  const original = read(street).layout;
  const withoutInn = {
    ...original,
    anchors: original.anchors.filter(({ id }) => id !== "tide-inn"),
  };
  save(street, withoutInn, 1);
  const install = (preview) =>
    saveAstralTopology(runtime, { action: "install-post", preview });
  assert.deepEqual(install(true), { status: "blocked", missing: ["tide-inn"] });
  assert.deepEqual(install(false), {
    status: "blocked",
    missing: ["tide-inn"],
  });
  assert.equal(read(street).layoutRevision, 2);
  assert.equal(
    f
      .world()
      .db.prepare("SELECT count(*) AS n FROM astral_post_expansion")
      .get().n,
    0,
  );
  save(street, original, 2);
  assert.equal(install(true).status, "ready");
  const { placeId: post } = install(false);
  const changed = structuredClone(read(post).layout);
  changed.anchors.find(({ id }) => id === "post-pier").at = [1, 6];
  changed.base.rows[6] = "~" + changed.base.rows[6].slice(1);
  assert.doesNotThrow(() => save(post, changed, 1, true));
  f.advance(DAY + 8 * HOUR + 180_000);
  assert.throws(() => save(post, changed, 1, true), /HOME_SCENE_INVALID/);
  for (let day = 1; day <= 4; day++) f.advance(day * DAY + 14 * HOUR);
  assert.equal(
    f
      .world()
      .db.prepare("SELECT activity FROM astral_npcs WHERE id='sea-poet'")
      .get().activity,
    "away",
  );
  assert.doesNotThrow(() => save(post, changed, 1, true));
  assert.equal(save(post, changed, 1).blueprintRevision, 2);
});

test("a personal plan checks settled rain and ferry hours, with two private hints per ordinary turn", async (t) => {
  const prompts = [];
  const f = setup(t, {
    rain: true,
    subject: true,
    run: async (p) => prompts.push(p.prompt),
  });
  const { runtime } = f;
  runtime.agent(a).tools.push(GAIA_INTENTION);
  const manage = (args) =>
    runtime.callTool(context(runtime, a, "@subject"), GAIA_INTENTION, args);
  f.advance(12 * HOUR);
  const create = (condition) =>
    manage({
      operation: "create",
      goal: "只记在日历里的理由",
      plan: { condition, fromMs: DAY / 2, untilMs: DAY + HOUR },
    });
  const dry = await create("dry");
  assert.equal(dry.progress.state, "waiting");
  assert.equal(dry.progress.current.weather, "drizzle");
  const night = await create("night-ferry");
  assert.equal(night.progress.state, "waiting");
  const rain = await create("rain");
  assert.equal(rain.progress.state, "available");
  assert.equal(rain.progress.current.atMs, 12 * HOUR);
  const extra = await create("rain");
  f.advance(19 * HOUR);
  const lookup = async (id) =>
    (await manage({ operation: "read", id })).intention;
  assert.equal((await lookup(night.id)).progress.state, "available");
  assert.equal(prompts.length, 0);
  for (let i = 0; i < 3; i++) {
    await runtime.wake(a, "@subject", { reasons: [{ reason: "manual" }] });
    await settle(runtime);
  }
  assert.equal(prompts.length, 3);
  assert.deepEqual(
    prompts.map(
      (text) =>
        [rain, night, extra].filter(({ id }) => text.includes(id)).length,
    ),
    [2, 1, 0],
  );
  assert.ok(
    prompts.every(
      (text) => !text.includes(dry.id) && !text.includes("只记在日历里的理由"),
    ),
  );
  f.advance(DAY + HOUR);
  assert.equal((await lookup(night.id)).progress.state, "expired");
});

for (const cancel of [false, true])
  test(
    cancel
      ? "an interrupted journey allows attendance after returning to the departure place"
      : "a journey does not count as attendance at the departure place",
    async (t) => {
      const f = setup(t, { subject: true });
      f.runtime.agent(a).tools.push(GAIA_INTENTION);
      f.runtime.agent(a).subject.enabled = true;
      saveAstralTopology(f.runtime, {
        action: "connect",
        from: "garden",
        to: f.island,
        requestId: randomUUID(),
        route: {
          kind: "sea-route",
          requiresBoat: true,
          travelSeconds: 3,
          toAnchorId: "pier",
        },
      });
      const now = f.world().clockState().logicalMs;
      const offer = await f.act(a, {
        action: "appointment.propose",
        recipient: b,
        placeId: "garden",
        fromMs: now + 500,
        untilMs: now + 2000,
      });
      const trip = cancel ? await f.move(a, f.island, "walk") : undefined;
      const ok = await f.act(b, {
        action: "appointment.respond",
        target: offer.target,
        expectedVersion: 1,
        decision: "accept",
      });
      assert.equal(ok.status, "succeeded");
      const read = async () =>
        (
          await f.runtime.callTool(
            context(f.runtime, a, "@subject"),
            GAIA_INTENTION,
            { operation: "calendar", fromMs: 0 },
          )
        ).appointments[0].presence;
      assert.equal(
        (trip ?? (await f.move(b, f.island, "walk"))).status,
        "running",
      );
      f.advance(now + 1000);
      assert.equal(await read(), "unconfirmed");
      if (trip) {
        assert.equal(
          (await f.act(a, { action: "cancel", target: trip.activityId }))
            .status,
          "canceled",
        );
        assert.equal(await read(), "unconfirmed");
      }
      f.advance(now + 4000);
      assert.equal(await read(), cancel ? "together" : "unconfirmed");
    },
  );

test("a rainy appointment crosses midnight with a real ferry estimate and no automatic attendance", async (t) => {
  const f = setup(t, { subject: true, rain: true });
  const { runtime } = f;
  for (const id of [a, b, c]) {
    runtime.agent(id).tools.push(GAIA_INTENTION);
    runtime.agent(id).subject.enabled = true;
  }
  saveAstralTopology(runtime, {
    action: "connect",
    from: "garden",
    to: f.island,
    requestId: randomUUID(),
    route: {
      kind: "sea-route",
      requiresBoat: true,
      travelSeconds: 3,
      openWhen: "night",
      toAnchorId: "pier",
    },
  });
  f.advance(12 * HOUR);
  const manage = (agent, args) =>
    runtime.callTool(context(runtime, agent, "@subject"), GAIA_INTENTION, args);
  const calendar = (id, extra) =>
    manage(id, { operation: "calendar", ...extra });
  const slot = { placeId: f.island, fromMs: 23 * HOUR, untilMs: DAY + HOUR };
  const offered = await f.act(a, {
    action: "appointment.propose",
    recipient: b,
    placeId: "garden",
    fromMs: 14 * HOUR,
    untilMs: 15 * HOUR,
  });
  assert.equal(offered.status, "succeeded");
  const view = await f.call(b, "gaia_observe", {
    detail: "l1",
    focus: "society",
  });
  const invitation = view.society.appointments[0];
  assert.equal(invitation.canRespond, true);
  assert.equal(invitation.id, offered.target);
  const accepted = await f.act(b, {
    action: "appointment.respond",
    target: invitation.id,
    expectedVersion: invitation.version,
    decision: "accept",
  });
  assert.equal(accepted.status, "succeeded");
  const change = await f.act(b, {
    action: "appointment.reschedule",
    target: offered.target,
    expectedVersion: accepted.version,
    ...slot,
  });
  const [before] = (await calendar(a)).appointments;
  assert.equal(before.confirmed.fromMs, 14 * HOUR);
  assert.equal(before.pending.fromMs, slot.fromMs);
  assert.equal(
    (
      await f.act(a, {
        action: "appointment.respond",
        target: offered.target,
        expectedVersion: change.version,
        decision: "accept",
      })
    ).status,
    "succeeded",
  );
  const [meeting] = (await calendar(a)).appointments;
  assert.equal(meeting.confirmed.route.arrivalMs, 18 * HOUR + 3000);
  assert.equal(meeting.confirmed.route.latestDepartureMs, slot.untilMs - 3001);
  const personal = {
    operation: "create",
    goal: "另一个私人的理由",
    plan: { appointmentId: offered.target, nextStep: "把草稿藏好" },
  };
  const thought = await manage(a, personal);
  await assert.rejects(manage(c, personal), /GAIA_TARGET_UNAVAILABLE/);
  assert.deepEqual((await calendar(c)).appointments, []);
  assert.doesNotMatch(JSON.stringify(await calendar(b)), /私人的理由|草稿藏好/);
  await manage(a, {
    operation: "set-status",
    id: thought.id,
    expectedRevision: 1,
    status: "abandoned",
  });
  assert.equal((await calendar(b)).appointments[0].confirmed.placeId, f.island);
  f.advance(DAY + 2 * HOUR);
  assert.equal((await calendar(a)).appointments.length, 0);
  const [past] = (await calendar(b, { fromMs: 0 })).appointments;
  assert.equal(past.presence, "unconfirmed");
  assert.equal(f.world().residentPresence(a).placeId, "garden");
  assert.equal(f.world().residentPresence(b).placeId, "garden");
});

test("an exhibition binds one authored library edition and rechecks its scope before delivery", async (t) => {
  const f = setup(t, { subject: true });
  const { runtime } = f;
  for (const id of [a, b]) {
    runtime.agent(id).subject.enabled = true;
    runtime.agent(id).tools.push("story_circle");
  }
  const author = context(runtime, a, "@subject");
  const story = (args) =>
    runtime.callTool(author, "story_circle", {
      ...args,
      requestId: randomUUID(),
    });
  const title = "木桥旁的小船";
  const { bookId } = await story({
    kind: "open",
    title,
    text: "只在书里读到的句子",
  });
  runtime.agent(c).subject.enabled = true;
  runtime.agent(c).tools.push("story_circle");
  await runtime.callTool(context(runtime, c, "@subject"), "story_circle", {
    kind: "append",
    bookId,
    revision: 1,
    text: "桥边的灯",
    requestId: randomUUID(),
  });
  const ending = await story({
    kind: "ending",
    bookId,
    revision: 2,
    text: "回家了",
  });
  const call = (agent, action, args) =>
    runtime.callTool(context(runtime, agent, "@subject"), "gaia_act", {
      action: "exhibition." + action,
      requestId: randomUUID(),
      ...args,
    });
  const start = await call(a, "create", {
    recipient: b,
    placeId: "garden",
    theme: "港湾",
  });
  const send = (agent, action, prior, params) =>
    call(agent, action, {
      target: prior.target,
      expectedVersion: prior.version,
      ...params,
    });
  const ok = await send(b, "respond", start, { decision: "accept" });
  const edition = { kind: "book", id: bookId, publishedAt: runtime.now() };
  const contribute = (agent, source) =>
    send(agent, "contribute", ok, { source });
  assert.equal((await contribute(a, edition)).status, "rejected");
  await story({
    kind: "publish",
    bookId,
    endingId: ending.id,
    title,
    revision: 2,
    synopsis: "短篇",
  });

  assert.equal(
    (await contribute(a, { ...edition, publishedAt: edition.publishedAt + 1 }))
      .status,
    "rejected",
  );
  assert.equal((await contribute(b, edition)).status, "rejected");
  const added = await contribute(a, edition);
  assert.equal(added.status, "succeeded");
  runtime.agent(c).tools.pop();
  const ctx = context(runtime, b, "@subject");
  const read = () => runtime.gaia.observeFor(b, ctx);
  const delivered = () =>
    runtime.callTool(ctx, "gaia_observe", { detail: "l1", focus: "society" });
  const entry = (await delivered()).society.exhibitions[0].entries[0];
  assert.equal(entry.title, title);
  assert.equal(
    entry.authorName,
    [runtime.agent(a).name, runtime.agent(c).name].join("、"),
  );
  assert.doesNotMatch(JSON.stringify(entry), /只在书里读到的句子/);
  const ready = await send(a, "arrange", added, {
    selection: [{ id: entry.id, required: true }],
  });
  const opened = await send(a, "open", ready);
  assert.equal(opened.phase, "open");
  assert.equal(
    (await delivered()).society.exhibitions[0].entries[0].title,
    title,
  );
  assert.doesNotMatch(
    JSON.stringify(runtime.gaia.observeFor(c).society.exhibitions),
    new RegExp(title),
  );
  const data = {
    entryId: entry.id,
    title: "归航",
    description: "夜色中亮起灯",
  };
  assert.equal((await send(c, "derive", opened, data)).status, "rejected");
  const safe = t.mock.method(runtime, "assertSafeOutput");
  const protectedSource = t.mock.method(
    runtime.home.rooms,
    "assertNoProtectedSource",
  );
  const derived = await send(b, "derive", opened, {
    entryId: entry.id,
    title: "归航",
    description: "夜色中亮起灯",
  });
  assert.equal(derived.status, "succeeded");
  assert.ok(protectedSource.mock.callCount() > 0);
  for (const text of [data.title, data.description])
    assert.ok(safe.mock.calls.some((call) => call.arguments[1] === text));
  assert.equal(
    read().society.items.find((x) => x.id === derived.target).work.derivedFrom
      .originalAuthorName,
    entry.authorName,
  );
  assert.doesNotMatch(
    JSON.stringify(read().society.items.find((x) => x.id === derived.target)),
    /木桥旁的小船|只在书里读到的句子/,
  );
  const before = read();
  f.world()
    .db.prepare("DELETE FROM habitat_story_books WHERE id=?")
    .run(bookId);
  assert.equal(runtime.gaia.sameLocalVisibility(ctx, before), false);
  assert.equal((await send(b, "derive", opened, data)).status, "rejected");
  assert.doesNotMatch(JSON.stringify(read().society), new RegExp(title));
  assert.equal((await send(a, "close", opened)).phase, "ended");
  assert.doesNotMatch(JSON.stringify(read().society), new RegExp(title));
});

test("NPC continuation belongs to one world, visitor generation, NPC and selected model", async (t) => {
  const { SessionUnavailableFailure } =
    await import("../src/backends/turn-failure.mjs");
  const f = setup(t);
  const file = join(temp(t), "world.sqlite");
  await backup(f.world().db, file);
  const legacy = new DatabaseSync(file);
  legacy.exec("DROP TABLE astral_npc_sessions");
  legacy.close();
  let world = new WorldKernel(file);
  t.after(() => world.close());
  const runtime = f.runtime;
  const visitor = {
    npcId: merchant,
    owner: "one",
    agentId: a,
    generation: "v1",
  };
  let mode = "ok",
    count = 0,
    model = "flash",
    live = true;
  const seen = [];
  t.mock.method(runtime.backendConnections, "npcAdapter", () => ({
    models: async () => ({
      groups: [{ id: "fixture", models: [{ id: model }] }],
    }),
    isSessionUnavailable: (error) => error instanceof SessionUnavailableFailure,
    run: async ({ npcContinuity, onInputDispatch }) => {
      seen.push(npcContinuity.previous?.id);
      if (mode === "missing" && npcContinuity.previous)
        throw new SessionUnavailableFailure("DSH_SESSION_UNAVAILABLE");
      onInputDispatch();
      count++;
      if (mode === "lost")
        throw new SessionUnavailableFailure("DSH_SESSION_UNAVAILABLE");
      if (mode === "left") live = false;
      return {
        tools: [],
        model,
        provider: "fixture",
        text: "response",
        npcSession: {
          id: npcContinuity.previous?.id ?? "s" + count,
          proof: "proof",
        },
      };
    },
  }));
  const ask = (id, changes = {}) =>
    requestNpcText(
      runtime,
      world,
      { backend: { id: "fixture", type: "dsh" }, model },
      id,
      [
        { role: "system", content: "role" },
        { role: "user", content: "input" },
      ],
      () => live,
      { ...visitor, ...changes },
    );
  await ask(1);
  await ask(2, { owner: "administrator", agentId: null, generation: null });
  await ask(3, { npcId: "post-keeper" });
  world.close();
  world = new WorldKernel(file);
  await ask(4);
  assert.deepEqual(seen, [undefined, undefined, undefined, "s1"]);
  await ask(5, { generation: "v2" });
  await ask(6, { revision: 2 });
  model = "another";
  await ask(7, { revision: 2 });
  assert.deepEqual(seen.slice(-3), [undefined, undefined, undefined]);
  mode = "missing";
  await ask(8, { revision: 2 });
  assert.deepEqual(seen.slice(-2), ["s7", undefined]);
  assert.equal(count, 8);
  mode = "lost";
  await assert.rejects(ask(9, { revision: 2 }), /DSH_SESSION_UNAVAILABLE/);
  assert.equal(count, 9);
  assert.equal(await ask(9, { revision: 2 }), undefined);
  assert.equal(count, 9);
  mode = "left";
  assert.equal(await ask(10, { revision: 2 }), undefined);
  live = true;
  mode = "ok";
  await ask(11, { revision: 2 });
  assert.deepEqual(seen.slice(-2), [undefined, undefined]);
  assert.equal(
    world.db.prepare("SELECT count(*) AS n FROM astral_npc_sessions").get().n,
    3,
  );
});

for (const type of ["opencode2", "claude"])
  test(
    type + " NPC keeps a relationship-specific proof and no role tools",
    async (t) => {
      const f = setup(t),
        world = f.world(),
        runtime = f.runtime;
      const provider = type === "opencode2" ? "" : "deepseek",
        model = provider ? "deepseek-flash" : "opencode-go/demo";
      const backend = {
        id: "fixture",
        type,
        provider,
        model,
        command: "fixture",
      };
      let attempts = 0;
      t.mock.method(runtime.backendConnections, "npcAdapter", (route) => {
        assert.equal(route.effort, "");
        return {
          run: async (p) => {
            assert.deepEqual(p.tools, []);
            assert.deepEqual(p.modelSelection, { provider, model, effort: "" });
            assert.equal(
              p.npcContinuity.previous?.proof,
              attempts === 1 ? "proof" : undefined,
            );
            attempts++;
            p.onInputDispatch();
            return {
              model,
              provider,
              tools: [],
              text: "Hi",
              npcSession: { id: "demo", proof: "proof" },
            };
          },
        };
      });
      for (const [i, owner] of ["a", "a", "b"].entries())
        assert.equal(
          await requestNpcText(
            runtime,
            world,
            { backend, provider, model },
            i + 1,
            [
              { role: "system", content: "Hello" },
              { role: "user", content: "Hi" },
            ],
            () => true,
            { npcId: "demo", owner, agentId: null, generation: 1 },
          ),
          "Hi",
        );
      assert.equal(attempts, 3);
    },
  );

test("Continuum piggybacks on admitted subject and world turns and accepts a world library exhibit", async (t) => {
  const f = setup(t, {
    subject: true,
    run: () => assert.fail("unexpected wake"),
  });
  const { runtime } = f;
  runtime.config.gaia.lifeRoles[b] = "world";
  for (const id of [a, b]) {
    const agent = runtime.agent(id);
    agent.subject.enabled = true;
    agent.subject.offlineReview = true;
    agent.tools.push("story_circle", GAIA_INTENTION);
  }
  const act = (id, conversation, action, args) =>
    runtime.callTool(context(runtime, id, conversation), "gaia_act", {
      requestId: randomUUID(),
      action: "exhibition." + action,
      ...args,
    });
  const opening = (agentId, conversation, extra = {}) =>
    runtime.gaiaLife.personalOpening({
      agentId,
      conversation,
      turnId: randomUUID(),
      ...(conversation === "@world" && {
        worldTurn: { useSharedModelBudget: true },
      }),
      ...extra,
    });
  const mem = runtime.memory.bind(b);
  mem.setState("@world", { ...mem.state("@world"), worldRestUntil: 1000 });
  const start = await act(a, "@subject", "create", {
    theme: "夜航",
    recipient: b,
    placeId: "garden",
    fromMs: 5000,
  });
  assert.equal(opening(b, "@subject"), "");
  assert.equal(opening(b, "@world"), "");
  assert.equal(runtime.gaiaLife.hasDueSchedule(runtime.agent(b), true), false);
  const place = () =>
    astralWorld(runtime).places.find((p) => p.id === "garden").exhibitions;
  const today = () => astralToday(runtime, todayQuery.parse({})).exhibitions;
  assert.equal(place()[0].quiet, true);
  assert.equal(place()[0].theme, "");
  assert.deepEqual(place()[0].entries, []);
  assert.deepEqual(runtime.gaia.observeFor(c).society.exhibitions, []);
  assert.deepEqual(today(), []);
  assert.doesNotMatch(JSON.stringify(place()), /agent-1|5000|pending/);
  f.advance(1100);
  const previous = mem.state("@subject");
  mem.setState("@subject", {
    ...previous,
    stamina: { amount: 0, lastRefillAt: runtime.now() },
  });
  assert.equal(opening(b, "@subject"), "");
  assert.equal(opening(b, "@world"), "");
  mem.setState("@subject", previous);
  const behavior = runtime.agent(b).behavior;
  const rhythm = behavior.rhythm;
  behavior.rhythm = {
    ...rhythm,
    enabled: true,
    timezone: "UTC",
    sleep: { start: "23:00", end: "07:00" },
  };
  assert.equal(opening(b, "@subject"), "");
  assert.equal(opening(b, "@world"), "");
  behavior.rhythm = rhythm;
  for (const entry of ["@subject", "@world"]) {
    const read = await runtime.callTool(
      context(runtime, b, entry),
      "gaia_observe",
      { detail: "l1", focus: "society" },
    );
    assert.equal(read.society.exhibitions[0].pending.fromMs, 5000);
    assert.match(opening(b, entry), /夜航.*expectedVersion/);
    assert.equal(opening(b, entry, { intentOnly: true }), "");
  }
  const ref = (x) => ({ target: x.target, expectedVersion: x.version });
  const counter = await act(b, "@subject", "reschedule", {
    ...ref(start),
    fromMs: 9000,
  });
  assert.match(opening(a, "@world"), /商量换个时间/);
  const agreed = await act(a, "@world", "respond", {
    ...ref(counter),
    decision: "accept",
  });
  assert.match(today()[0].statusLabel, /已定档/);
  const story = (args) =>
    runtime.callTool(context(runtime, a, "@subject"), "story_circle", {
      requestId: randomUUID(),
      ...args,
    });
  const title = "海风中的灯塔";
  const { bookId } = await story({ kind: "open", title, text: "不公开的内页" });
  const ending = await story({
    kind: "ending",
    bookId,
    revision: 1,
    text: "晚安",
  });
  await story({
    kind: "publish",
    title,
    bookId,
    endingId: ending.id,
    revision: 1,
    synopsis: "短篇",
  });
  const source = { kind: "book", id: bookId, publishedAt: runtime.now() };
  assert.equal(
    (await act(a, "group:20000", "contribute", { ...ref(agreed), source }))
      .status,
    "rejected",
  );
  const added = await act(a, "@world", "contribute", {
    ...ref(agreed),
    source,
  });
  assert.equal(added.status, "succeeded");
  assert.equal(place()[0].entries[0].title, title);
  const root = temp(t);
  mkdirSync(join(root, "gaia"));
  writeFileSync(join(root, "config.json"), "{}");
  const snapshot = join(root, "gaia", "gaia.sqlite");
  await backup(f.world().db, snapshot);
  await backup(runtime.memory.db, join(root, "memory.sqlite"));
  const offline = openOfflineWorld(root);
  try {
    offline.world.advance(10000);
    assert.equal(offline.world.clockState().logicalMs, 10000);
    assert.equal(
      offline.world.db
        .prepare(
          "SELECT count(*) n FROM events WHERE type='society.exhibition.opened'",
        )
        .get().n,
      0,
    );
  } finally {
    offline.close();
  }
  const hosted = new WorldKernel(snapshot, { clock: () => 10001 });
  try {
    hosted.exhibitionRuntime = runtime;
    hosted.advance();
    hosted.advance();
    assert.equal(
      hosted.db
        .prepare(
          "SELECT count(*) n FROM events WHERE type='society.exhibition.opened'",
        )
        .get().n,
      1,
    );
  } finally {
    hosted.close();
  }
  f.advance(5100);
  assert.equal(today()[0].phase, "preparing");
  f.advance(9100);
  assert.equal(today()[0].phase, "open");
  const show = runtime.gaia.observeFor(a, context(runtime, a, "@world")).society
    .exhibitions[0];
  const transfer = await act(a, "@world", "transfer", {
    target: show.id,
    expectedVersion: show.version,
  });
  for (const entry of ["@subject", "@world"])
    assert.match(opening(b, entry), /交给你/);
  const taken = await act(b, "@subject", "respond", {
    ...ref(transfer),
    decision: "accept",
    transfer: true,
  });
  const next = await act(b, "@world", "create", {
    continuedFrom: show.id,
    expectedVersion: taken.version,
    seriesName: "夜游",
  });
  for (const entry of ["@subject", "@world"])
    assert.match(opening(b, entry), /第 2 届.*还没定档/);
  const dated = await act(b, "@subject", "reschedule", {
    ...ref(next),
    fromMs: 30000,
  });
  for (const entry of ["@subject", "@world"])
    assert.match(opening(b, entry), /第 2 届.*已定/);
  const invited = await act(b, "@world", "invite", {
    ...ref(dated),
    recipient: a,
  });
  for (const entry of ["@subject", "@world"])
    assert.match(opening(a, entry), /邀请你.*第 2 届/);
  await act(a, "@subject", "reschedule", { ...ref(invited), fromMs: 35000 });
  for (const entry of ["@subject", "@world"]) {
    const hint = opening(a, entry);
    assert.match(hint, /等对方回应.*原定/);
    assert.doesNotMatch(hint, /exhibition.contribute|exhibition.leave/);
  }
  assert.doesNotMatch(
    JSON.stringify(today()),
    /不公开的内页|publishedAt|pending/,
  );
});
for (const futureNote of [false, true])
  test(
    "Continuum arrives with ordinary speech and a subject note without requesting a turn itself, future note=" +
      futureNote,
    async (t) => {
      const prompts = [];
      const f = setup(t, {
        subject: true,
        run: async ({ prompt }) => prompts.push(prompt),
      });
      const { runtime } = f;
      runtime.config.gaia.lifeRoles[b] = "subject";
      for (const id of [a, b]) {
        const agent = runtime.agent(id);
        agent.subject.enabled = true;
        agent.subject.offlineReview = true;
      }
      const invite = (from, to) =>
        runtime.gaia.societyActFor(from, {
          requestId: randomUUID(),
          action: "exhibition.create",
          recipient: to,
          theme: "山间看星",
          placeId: "garden",
          fromMs: 1200000,
        });

      invite(b, a);
      if (futureNote)
        runtime.subject.scheduleNextWake(runtime.makeContext(a, "@subject"), {
          minutes: 10,
          note: "未来的便笺",
        });
      runtime.worldResidents.tick();
      await settle(runtime);
      assert.equal(prompts.length, 0);
      f.world().publishResidentSpeech(f.world().residentPresence(c), {
        requestId: "world-note",
        text: "大家一起来看花",
      });
      runtime.worldResidents.tick();
      await settle(runtime);
      assert.ok(
        prompts.some(
          (p) => p.includes("大家一起来看花") && p.includes("山间看星"),
        ),
      );
      invite(a, b);
      prompts.length = 0;
      runtime.config.gaia.lifeEnabled = !futureNote;
      runtime.subject.scheduleNextWake(runtime.makeContext(b, "@subject"), {
        minutes: 10,
        note: "整理春天的相册",
      });
      f.advance(600000);
      runtime.subject.tick();
      await settle(runtime);
      assert.ok(
        prompts.some(
          (p) => p.includes("整理春天的相册") && p.includes("山间看星"),
        ),
      );
    },
  );

for (const [arranged, manual] of [
  [false, false],
  [true, false],
  [true, true],
])
  test(
    "Continuum first slot stays private until agreement or manual opening, arranged=" +
      arranged +
      ", manual=" +
      manual,
    async (t) => {
      const f = setup(t, { subject: true });
      const { runtime } = f;
      for (const id of [a, c]) runtime.agent(id).tools.push("story_circle");
      const author = context(runtime, a, "@subject");
      const story = (args) =>
        runtime.callTool(author, "story_circle", {
          requestId: randomUUID(),
          ...args,
        });
      const title = "落在岛上的星光",
        theme = "还在商量的展览";
      const { bookId } = await story({ kind: "open", title, text: "第一页" });
      const ending = await story({
        kind: "ending",
        bookId,
        revision: 1,
        text: "最后一页",
      });
      await story({
        kind: "publish",
        title,
        bookId,
        endingId: ending.id,
        revision: 1,
        synopsis: "短篇",
      });
      const view = (id) =>
        runtime.gaia.observeFor(id, context(runtime, id, "@world")).society
          .exhibitions;
      const projections = () => [
        view(c),
        astralWorld(runtime).places.find((p) => p.id === "garden").exhibitions,
        astralToday(runtime, todayQuery.parse({})).exhibitions,
      ];
      const hidden = () => assert.deepEqual(projections(), [[], [], []]);
      const visible = (label) => {
        for (const [show] of projections()) {
          assert.equal(show.theme, theme);
          assert.equal(show.entries[0].title, title);
          assert.match(show.statusLabel, label);
          assert.equal(show.pending, undefined);
        }
      };
      let last;
      const act = (who, action, args = {}) => {
        last = runtime.gaia.societyActFor(
          who,
          {
            action: "exhibition." + action,
            requestId: randomUUID(),
            ...(last && { target: last.target, expectedVersion: last.version }),
            ...args,
          },
          { conversation: "@world" },
        );
        assert.equal(last.status, "succeeded");
      };
      act(a, "create", { theme, placeId: "garden", recipient: b });
      act(b, "respond", { decision: "accept" });
      act(a, "contribute", {
        source: { kind: "book", id: bookId, publishedAt: runtime.now() },
      });
      const arrange = () =>
        act(a, "arrange", {
          selection: [{ id: view(a)[0].entries[0].id, required: false }],
        });
      if (arranged) arrange();
      hidden();
      act(b, "reschedule", { fromMs: 5000 });
      for (const who of [a, b]) assert.equal(view(who)[0].pending.fromMs, 5000);
      hidden();
      act(a, "respond", { decision: "decline" });
      hidden();
      act(b, "reschedule", { fromMs: 6000, expiresAtMs: 1000 });
      hidden();
      f.advance(1100);
      hidden();
      const current = view(a)[0];
      assert.equal(current.pending, undefined);
      last = { target: current.id, version: current.version };
      act(b, "reschedule", { fromMs: 7000 });
      hidden();
      if (manual) {
        act(a, "open");
        visible(/展出中/);
      } else {
        act(a, "respond", { decision: "accept" });
        visible(/已定档/);
        act(b, "reschedule", { fromMs: 9000 });
        visible(/改期协商中/);
        assert.doesNotMatch(
          JSON.stringify(projections()),
          /"(?:scheduledFromMs|fromMs)":9000/,
        );
        act(a, "respond", { decision: "decline" });
        visible(/已定档/);
      }
    },
  );

for (const arriving of [false, true])
  test(
    "Guild first derive settles the ferry before checking visibility arriving=" +
      arriving,
    async (t) => {
      const f = setup(t);
      const { createSocietyItem } =
        await import("../src/gaia/society-items.mjs");
      const { requireActor, state } =
        await import("../src/gaia/society-state.mjs");
      const world = f.world();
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
      f.advance(8 * HOUR);
      const item = createSocietyItem(state(world), {
        itemType: "memento",
        owner: requireActor(world.db, a),
      });
      const doAct = (action, args) =>
        f.runtime.gaia.societyActFor(
          a,
          { requestId: randomUUID(), action, ...args },
          { conversation: "@world" },
        );
      const placed = doAct("item.place", {
        target: item,
        expectedVersion: 1,
        placement: "public",
      });
      const draft = doAct("exhibition.create", {
        placeId: "garden",
        theme: "潮",
        fromMs: 8 * HOUR + 1000,
      });
      const added = doAct("exhibition.contribute", {
        target: draft.target,
        expectedVersion: draft.version,
        source: { kind: "item", id: item, version: placed.version },
      });
      assert.equal(added.status, "succeeded");
      f.advance(8 * HOUR + 1000);
      const show = f.runtime.gaia.observeFor(c, { conversation: "@world" })
        .society.exhibitions[0];
      assert.equal(show.phase, "open");
      assert.equal((await f.move(c, f.island)).status, "running");
      if (arriving) {
        f.advance(8 * HOUR + 4001);
        assert.equal((await f.move(c, "garden")).status, "running");
      }
      f.elapseWithoutSync(8 * HOUR + (arriving ? 7002 : 4001));
      const result = f.runtime.gaia.societyActFor(
        c,
        {
          requestId: randomUUID(),
          action: "exhibition.derive",
          target: show.id,
          expectedVersion: show.version,
          entryId: show.entries[0].id,
          title: "帆",
          description: "海风",
        },
        { conversation: "@world" },
      );
      assert.equal(
        requireActor(world.db, c).place,
        arriving ? "garden" : f.island,
      );
      assert.equal(result.status, arriving ? "succeeded" : "rejected");
    },
  );

test("Forge shares across ordinary turns, crafts in two venues and keeps a live exhibition after use", async (t) => {
  const f = setup(t, {
    subject: true,
    run: () => assert.fail("unexpected wake"),
  });
  const { runtime } = f;
  f.advance(8 * HOUR);
  installWorldPack(f.world(), standManifest);
  for (const who of [b, c]) {
    runtime.config.gaia.lifeRoles[who] = "world";
    runtime.agent(who).subject.enabled = true;
    runtime.agent(who).subject.offlineReview = true;
    assert.equal(
      (await f.act(who, { action: "materials.claim", ...standKit })).status,
      "succeeded",
    );
  }
  const act = async (who, action, params = {}, conversation = "@world") => {
    const receipt = await runtime.callTool(
      context(runtime, who, conversation),
      "gaia_act",
      { action, requestId: randomUUID(), ...params },
    );
    assert.equal(receipt.status, "succeeded", JSON.stringify(receipt));
    return receipt;
  };
  const ref = (r) => ({ target: r.target, expectedVersion: r.version });
  const recipe = await act(
    b,
    "template.create",
    {
      name: "木花架",
      description: "手工榫卯",
      sharedWith: [c],
      materials: [
        { packId: "flower-stand", packVersion: 1, material: "wood", count: 1 },
      ],
      interaction: { label: "放上花枝", effect: "稳稳托住了花枝" },
    },
    "@subject",
  );
  const hint = () =>
    runtime.gaiaLife.personalOpening({
      agentId: c,
      conversation: "@subject",
      turnId: randomUUID(),
    });
  assert.match(hint(), /木花架/);
  assert.doesNotMatch(hint(), /木花架/);
  assert.equal(runtime.gaiaLife.hasDueSchedule(runtime.agent(c), true), false);
  const place = async (who, name) => {
    let draft;
    for (const entry of ["@world", "@subject"])
      for (const options of [
        { detail: "full" },
        { detail: "l1", focus: "society" },
      ]) {
        const view = await runtime.callTool(
          context(runtime, who, entry),
          "gaia_observe",
          options,
        );
        assert.ok(view.society, JSON.stringify(view));
        const [template] = view.society.templates;
        assert.equal(Object.hasOwn(template, "sharedWith"), who === b);
        const seen = view.society.availableActions.find(
          (x) => x.action === "template.craft" && x.target === template.id,
        );
        assert.equal(seen.expectedVersion, template.version);
        if (draft) assert.deepEqual(draft, seen);
        draft = seen;
      }
    const args = { ...draft, name, requestId: randomUUID() };
    const made = await act(who, "template.craft", args);
    assert.deepEqual(await act(who, "template.craft", args, "@subject"), made);
    return act(who, "item.place", { ...ref(made), placement: "public" });
  };
  const garden = await place(b, "花园木花架");
  const show = await act(b, "exhibition.create", {
    theme: "花事",
    placeId: "garden",
    fromMs: 8 * HOUR + 1000,
  });
  await act(b, "exhibition.contribute", {
    ...ref(show),
    source: { kind: "item", id: garden.target, version: garden.version },
  });
  await f.move(c, "tide-market/seed-shop");
  const market = await place(c, "市集木花架");
  assert.equal((await f.talk(c, "早呀")).standLoan, undefined);
  const read = async (who, entry = "@world", detail = "full") =>
    (
      await runtime.callTool(context(runtime, who, entry), "gaia_observe", {
        detail,
        ...(detail === "l1" && { focus: "society" }),
      })
    ).society;
  const revoked = await act(b, "template.update", {
    ...ref(recipe),
    sharedWith: [],
  });
  assert.deepEqual((await read(c)).templates, []);
  assert.equal(
    (await f.act(c, { action: "template.craft", ...ref(revoked) })).status,
    "rejected",
  );
  const changed = await act(b, "template.update", {
    ...ref(revoked),
    visibility: "public",
    name: "新作",
  });
  for (const who of [a, c])
    for (const entry of ["@world", "@subject"])
      for (const detail of ["full", "l1"]) {
        const [visible] = (await read(who, entry, detail)).templates;
        assert.equal(visible.name, "新作");
        assert.ok(!Object.hasOwn(visible, "sharedWith"));
      }
  await act(b, "template.delete", ref(changed));
  assert.deepEqual((await read(c)).templates, []);
  f.advance(8 * HOUR + 1001);
  assert.equal(
    (await f.act(a, { action: "item.use", ...ref(market) })).status,
    "rejected",
  );
  assert.match((await act(a, "item.use", ref(garden))).feedback, /稳稳托住/);
  assert.equal(
    runtime.gaia.observeFor(a).society.exhibitions[0].entries[0].title,
    "花园木花架",
  );
  await f.move(a, "tide-market/seed-shop");
  const brief = await f.call(a, "gaia_observe", { detail: "l0" });
  assert.equal(brief.my.templateCount, 0);
  assert.equal(brief.seen.works[0].name, "市集木花架");
  await f.call(a, "gaia_observe", { detail: "full" });
  await act(a, "item.use", ref(market));
  const island = astralWorld(runtime).places.find((p) => p.id === f.island);
  assert.equal(island.placedItems[0].work.template.version, 1);
  assert.doesNotMatch(
    JSON.stringify(island.placedItems),
    /sharedWith|materials/,
  );
  await f.move(a, "garden");
  const found = await f.call(a, "memory_search", {
    type: "event",
    conversation: "@gaia",
    query: "市集木花架",
  });
  assert.match(JSON.stringify(found), /市集木花架/);
});

test("Forge rechecks the ferry endpoint before the first use in each direction", async (t) => {
  const f = setup(t);
  f.advance(8 * HOUR);
  await f.move(b, "tide-market/seed-shop");
  const act = (who, action, prior, params = {}) =>
    f.runtime.gaia.societyActFor(who, {
      action,
      requestId: randomUUID(),
      ...(prior && { target: prior.target, expectedVersion: prior.version }),
      ...params,
    });
  const template = act(a, "template.create", null, {
    name: "纸风车",
    description: "随风转",
    visibility: "public",
  });
  const display = (who) =>
    act(who, "item.place", act(who, "template.craft", template), {
      placement: "public",
    });
  const garden = display(a),
    market = display(b);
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
  let at = 8 * HOUR;
  for (const [destination, here, away] of [
    [f.island, market, garden],
    ["garden", garden, market],
  ]) {
    assert.equal((await f.move(c, destination)).status, "running");
    at += 4001;
    f.elapseWithoutSync(at);
    assert.equal(act(c, "item.use", here).status, "succeeded");
    assert.equal(act(c, "item.use", away).status, "rejected");
  }
});

test("Forge checks every authored text and refuses a protected source", async (t) => {
  const { runtime } = setup(t);
  const guarded = context(runtime, c, "@world");
  guarded.privateRead.add("operations:fixture");
  const recipe = {
    action: "template.create",
    requestId: "recipe",
    name: "木花架",
    description: "原色木头",
    interaction: { label: "试摆", effect: "花枝摇曳" },
  };
  await assert.rejects(runtime.callTool(guarded, "gaia_act", recipe), {
    message: "HOME_SOURCE_DENIED",
  });
  const safe = t.mock.method(runtime, "assertSafeOutput");
  const call = (args) =>
    runtime.callTool(context(runtime, b, "@world"), "gaia_act", args);
  const created = await call(recipe);
  const updated = await call({
    action: "template.update",
    target: created.target,
    expectedVersion: 1,
    requestId: "edit",
    interaction: { label: "看花", effect: "花开了" },
  });
  await call({
    action: "template.craft",
    target: created.target,
    expectedVersion: updated.version,
    requestId: "make",
    name: "自己的花架",
    description: "深色",
  });
  for (const text of [
    "木花架",
    "原色木头",
    "试摆",
    "花枝摇曳",
    "看花",
    "花开了",
    "自己的花架",
    "深色",
  ])
    assert.ok(
      safe.mock.calls.some((call) => call.arguments[1] === text),
      text,
    );
});

test("Forge protected context can inherit, replay and narrow sharing without submitting text", async (t) => {
  const f = setup(t);
  const create = await f.act(b, {
    action: "template.create",
    name: "风车",
    description: "纸制",
    sharedWith: [c],
  });
  const ctx = context(f.runtime, b, "@world");
  ctx.privateRead.add("operations:fixture");
  const send = (action, expectedVersion, extra = {}) =>
    f.runtime.callTool(ctx, "gaia_act", {
      requestId: randomUUID(),
      action,
      target: create.target,
      expectedVersion,
      ...extra,
    });
  const made = await send("template.craft", 1);
  assert.equal(made.status, "succeeded");
  const { safeToolFailure } = await import("../src/tools/errors.mjs");
  await assert.rejects(send("template.craft", 1, { name: "私稿" }), (e) => {
    const error = safeToolFailure(e);
    assert.equal(error.code, "HOME_SOURCE_DENIED");
    assert.match(error.hint, /继续观察/);
    assert.doesNotMatch(JSON.stringify(error), /私稿|operations:fixture/);
    return true;
  });
  assert.ok(
    (await f.runtime.callModelTool(ctx, "gaia_observe", { detail: "l0" })).here,
  );
  assert.ok(ctx.privateRead.has("operations:fixture"));
  assert.equal(
    (await send("template.update", 1, { sharedWith: [] })).status,
    "succeeded",
  );
  assert.equal(
    (await send("template.update", 2, { visibility: "private" })).status,
    "succeeded",
  );
  assert.equal(
    (await send("template.craft", 1)).reason,
    "GAIA_VERSION_CONFLICT",
  );
  assert.deepEqual(
    await send("template.craft", 1, { requestId: made.requestId }),
    made,
  );
  await assert.rejects(
    send("template.craft", 3, { requestId: made.requestId }),
    /GAIA_REQUEST_CONFLICT/,
  );
});

test("Genesis HTTP enforces admin and origin, isolates a corrupt work and retains chat", async (t) => {
  const { hunt } = await import("./fixtures/hall-game.mjs");
  const { runtime, world } = setup(t);
  const create = (requestId) =>
    runtime.gaia.societyActFor(a, {
      requestId,
      action: "game.create",
      ...hunt,
    });
  const { target } = create("first"),
    other = create("second");
  world()
    .db.prepare(
      "UPDATE hall_games SET definition='!',revision=9223372036854775807 WHERE id=?",
    )
    .run(target);
  const games = () => astralWorld(runtime).places.flatMap((p) => p.games ?? []);
  assert.ok(games().find((g) => g.id === target).unavailable);
  assert.equal(games().find((g) => g.id === other.target).title, hunt.title);
  const token = "test-admin-token-placeholder";
  const app = createServer({ runtime, token, allowLive: true });
  const base = "http://127.0.0.1:" + (await app.listen());
  t.after(() => app.close());
  const post = (headers) =>
    fetch(base + "/api/gaia/astral-game", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({
        operation: "disable",
        gameId: target,
        requestId: "disable",
      }),
    });
  assert.equal((await post({})).status, 401);
  assert.equal(
    (await post({ "x-admin-token": token, origin: "https://example.invalid" }))
      .status,
    403,
  );
  assert.equal(
    (await (await post({ "x-admin-token": token })).json()).status,
    "succeeded",
  );
  assert.equal(games().find((g) => g.id === target).status, "disabled");
  for (const route of [
    "chats",
    "chats/messages?placeId=" + world().observe(a).place.id,
  ])
    assert.equal(
      (
        await fetch(base + "/api/gaia/" + route, {
          headers: { "x-admin-token": token },
        })
      ).status,
      200,
    );
});

test("Genesis checks protected text and settles a ferry before the first play", async (t) => {
  const f = setup(t);
  const guarded = context(f.runtime, c, "@world");
  guarded.privateRead.add("operations:fixture");
  const command = {
    action: "game.create",
    requestId: "one",
    title: "潮水",
    placeId: f.island,
    clues: [{ id: "pier", label: "码头", text: "潮声" }],
    puzzles: [{ id: "sky", prompt: "天色", acceptedAnswers: ["晴"] }],
  };
  await assert.rejects(
    f.runtime.callTool(guarded, "gaia_act", command),
    /HOME_SOURCE_DENIED/,
  );
  const created = await f.act(b, command);
  assert.equal(created.status, "succeeded");
  const play = {
    action: "game.play",
    target: created.target,
    operation: "start",
    gameVersion: 1,
  };
  assert.equal((await f.act(c, play)).status, "rejected");
  f.advance(8 * HOUR);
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
  const origin = await f.act(b, {
    ...command,
    placeId: "garden",
    requestId: "origin",
  });
  const start = { ...play, target: origin.target, requestId: "start-origin" };
  const old = await f.act(c, start);
  assert.ok(old.game);
  assert.equal((await f.move(c, f.island)).status, "running");
  assert.equal(
    (
      await f.act(c, {
        ...start,
        requestId: "at-sea",
        operation: "inspect",
        clueId: "pier",
        runId: old.runId,
      })
    ).reason,
    "GAIA_TARGET_UNAVAILABLE",
  );
  assert.deepEqual(f.runtime.gaia.observeFor(c).society.games, []);
  f.elapseWithoutSync(8 * HOUR + 4001);
  for (const receipt of [
    await f.act(c, start),
    await f.call(c, "gaia_action_status", { requestId: start.requestId }),
  ]) {
    assert.equal(receipt.runId, old.runId);
    assert.equal(receipt.game, undefined);
  }
  const started = f.runtime.gaia.societyActFor(c, {
    ...play,
    requestId: "arrival",
  });
  assert.equal(started.status, "succeeded");
  assert.equal(started.game.title, command.title);
});

test("shelving one invitation follows its recipient across days and both existing conversations", async (t) => {
  const f = setup(t, {
    subject: true,
    run: () => assert.fail("unexpected wake"),
  });
  const { runtime } = f;
  runtime.config.gaia.lifeRoles[b] = "world";
  runtime.agent(b).subject.enabled = true;
  runtime.agent(b).subject.offlineReview = true;
  const guest = (conversation) => context(runtime, b, conversation);
  const opening = (conversation) =>
    runtime.gaiaLife.personalOpening({
      agentId: b,
      conversation,
      turnId: randomUUID(),
      ...(conversation === "@world" && {
        worldTurn: { useSharedModelBudget: true },
      }),
    });
  const read = (ctx) =>
    runtime.callModelTool(ctx, "gaia_observe", {
      detail: "l1",
      focus: "society",
    });
  const act = (ctx, action, args) =>
    runtime.callModelTool(ctx, "gaia_act", {
      action: "exhibition." + action,
      requestId: randomUUID(),
      ...args,
    });
  const start = await act(context(runtime, a, "@world"), "create", {
    theme: "月光",
    placeId: "garden",
    recipient: b,
    fromMs: 2 * DAY,
  });
  const { target } = start;
  const ownerView = (await read(context(runtime, a, "@world"))).society;
  const waiting = ownerView.exhibitions.find((e) => e.id === target);
  assert.match(waiting.invitationHint, /等一位搭档.*仍可投稿/);
  assert.equal(waiting.canInvite, false);
  assert.ok(
    !ownerView.availableActions.some(
      (d) => d.target === target && d.action === "exhibition.invite",
    ),
  );
  const first = guest("@subject");
  const before = await read(first);
  const draft = before.society.availableActions.find(
    (d) => d.action === "exhibition.defer",
  );
  assert.deepEqual(draft, {
    action: "exhibition.defer",
    target,
    expectedVersion: 1,
  });
  assert.match(opening("@world"), /月光.*exhibition.defer/);
  assert.equal(
    (await act(context(runtime, c, "@world"), "defer", draft)).status,
    "rejected",
  );
  const args = { ...draft, requestId: "later" };
  const receipt = await act(first, "defer", args);
  assert.equal(receipt.status, "succeeded");
  assert.equal(receipt.version, 1);
  assert.equal((await act(first, "defer", args)).eventSeq, receipt.eventSeq);
  assert.equal(
    (await read(context(runtime, a, "@world"))).society.exhibitions[0].deferred,
    undefined,
  );
  assert.equal(
    runtime.gaia.societyEventsFor(a, receipt.eventSeq - 1, 1).events.length,
    0,
  );
  await act(context(runtime, c, "@world"), "create", {
    theme: "花影",
    placeId: "garden",
    recipient: b,
  });
  runtime.gaia.close();
  f.advance(DAY + 1000);
  for (const entry of ["@world", "@subject"]) {
    const text = opening(entry);
    assert.doesNotMatch(text, /月光/);
    assert.match(text, /花影/);
    const { society } = await read(guest(entry));
    const row = society.exhibitions.find((e) => e.id === target);
    assert.equal(row.deferred, true);
    assert.equal(row.canRespond, true);
    assert.ok(
      society.availableActions.some(
        (d) => d.target === target && d.decision === "accept",
      ),
    );
    assert.ok(
      !society.availableActions.some(
        (d) => d.target === target && d.action === "exhibition.defer",
      ),
    );
  }
  assert.equal(runtime.gaiaLife.hasDueSchedule(runtime.agent(b), true), false);
  const changed = await act(context(runtime, a, "@subject"), "reschedule", {
    target,
    expectedVersion: 1,
    fromMs: 3 * DAY,
  });
  assert.equal(changed.version, 2);
  assert.equal(
    (await act(guest("@world"), "defer", draft)).reason,
    "GAIA_VERSION_CONFLICT",
  );
  for (const entry of ["@world", "@subject"])
    assert.match(opening(entry), /月光/);
  const next = guest("@world");
  const show = (await read(next)).society.exhibitions.find(
    (e) => e.id === target,
  );
  assert.equal(show.deferred, undefined);
  assert.equal(show.pending.fromMs, 3 * DAY);
  const accepted = await act(next, "respond", {
    target,
    expectedVersion: show.version,
    decision: "accept",
  });
  assert.equal(accepted.status, "succeeded");
  f.advance(2 * DAY + 1000);
  const scheduled = (await read(guest("@subject"))).society.exhibitions.find(
    (e) => e.id === target,
  );
  assert.equal(scheduled.confirmed.fromMs, 3 * DAY);
  assert.equal(scheduled.openBlockedReason, undefined);
  assert.equal(
    (
      await act(context(runtime, a, "@world"), "close", {
        target,
        expectedVersion: scheduled.version,
      })
    ).status,
    "succeeded",
  );
  assert.doesNotMatch(opening("@subject"), /月光/);
});
