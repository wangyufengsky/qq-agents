import assert from "node:assert/strict";
import test from "node:test";
import { habitatGardenProjection } from "../src/gaia/habitat-garden.mjs";
import {
  performGardenAction,
  subjectGardenGifts,
} from "../src/home/garden-console.mjs";
import { DAY, HOUR, defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { GardenService } from "../src/home/garden-service.mjs";
import { fixedWeather } from "./garden-fixtures.mjs";
import { config, context, fixture } from "./helpers.mjs";

function setup(t, configure = () => {}) {
  const cfg = config(2);
  cfg.agents[0].subject.enabled = true;
  cfg.agents[0].subject.offlineReview = true;
  const { runtime, store } = fixture(t, { cfg });
  let now = 1000;
  runtime.clock = () => new Date(now);
  runtime.initializeRuntime();
  const garden = runtime.home.garden;
  const settings = defaultGardenSettings();
  settings.weather = fixedWeather("cloud");
  settings.events.rate = 0;
  settings.roles = { "agent-0": runtime.home.generation("agent-0") };
  configure(settings);
  garden.initialize(now, settings);
  runtime.syncGardenClock();
  const advance = (ms) => (now += ms);
  return { runtime, garden, store, advance };
}

const admin = { kind: "admin", id: "administrator" };
const gardener = { kind: "agent", id: "agent-0", turnId: "fixture-gardening" };
const recipient = { kind: "agent", id: "agent-1", turnId: "fixture-receive" };

function action(runtime, requestId, value, actor = admin) {
  return performGardenAction(runtime, actor, { requestId, action: value });
}

function findPlant(view) {
  return view.entities.find(({ kind }) => kind === "garden-plant");
}

test("the Habitat view reads old plots and stock without projecting a future date or claiming any rewards", (t) => {
  const { runtime, garden, store, advance } = setup(t);
  const created = action(runtime, "legacy-planter", {
    kind: "plant",
    plot: 2,
    cropId: "clover",
  });
  const bought = action(runtime, "legacy-seeds", {
    kind: "buy_seed",
    cropId: "sunflower",
    quantity: 2,
    price: 120,
  });
  assert.equal(created.plantId.length, 36);
  const changes = () =>
    Number(store.db.prepare("SELECT total_changes() AS n").get().n);
  const before = changes();
  const committed = habitatGardenProjection(runtime);
  assert.equal(committed.entities.length, 10);
  assert.equal(findPlant(committed).id, "garden-plant:" + created.plantId);
  assert.equal(findPlant(committed).state.stage, "growing");
  assert.equal(findPlant(committed).state.cropId, "clover");
  assert.equal(committed.balance, undefined);
  assert.equal(habitatGardenProjection(runtime, "agent-1").stock, undefined);
  const managed = habitatGardenProjection(runtime, "agent-0");
  assert.equal(managed.balance, bought.balance);
  assert.equal(managed.stock.seeds.sunflower, 2);
  assert.deepEqual(managed.stock.harvests, []);
  advance(DAY + HOUR);
  assert.deepEqual(habitatGardenProjection(runtime), committed);
  assert.equal(changes(), before);
  assert.equal(garden.calendar.latest().day, 1);
  runtime.syncGaia();
  const after = habitatGardenProjection(runtime);
  assert.equal(after.day, 2);
  assert.equal(after.activeMs, DAY + HOUR);
  assert.ok(after.cursor.latestFact >= committed.cursor.latestFact);
  assert.equal(
    habitatGardenProjection(runtime, "agent-0").stock.seeds.sunflower,
    2,
  );
});

test("the same World Loop retries failed checkpoints and preserves legacy global pause and restart time", (t) => {
  const { runtime, garden, advance } = setup(t);
  advance(20_000);
  garden.db.exec(
    "CREATE TRIGGER checkpoint_failure BEFORE UPDATE OF clock ON garden_state BEGIN SELECT RAISE(ABORT, 'fixture'); END",
  );
  runtime.syncGaia();
  assert.equal(habitatGardenProjection(runtime).activeMs, 0);
  runtime.config.globalPaused = true;
  runtime.syncGardenClock();
  garden.db.exec("DROP TRIGGER checkpoint_failure");
  runtime.syncGaia();
  assert.equal(habitatGardenProjection(runtime).activeMs, 20_000);
  advance(DAY);
  runtime.syncGaia();
  assert.equal(habitatGardenProjection(runtime).activeMs, 20_000);
  assert.equal(habitatGardenProjection(runtime).day, 1);

  const reopened = new GardenService(garden.store);
  reopened.syncClock(runtime.now(), true);
  assert.equal(reopened.requireState().clock, 20_000);
  reopened.syncClock(runtime.now() + 17_000, false);
  assert.equal(reopened.requireState().clock, 37_000);
});

test("a real role uses the existing admission, request ledger and plot ownership for garden writes", async (t) => {
  const { runtime, garden } = setup(t);
  const plant = action(runtime, "legacy-planter", {
    kind: "plant",
    plot: 3,
    cropId: "clover",
  });
  const admit = (id) => {
    const ctx = context(runtime, id, "@subject");
    ctx.turnId = "fixture:" + id;
    runtime.running.set(id + "|@subject", ctx);
    return ctx;
  };
  const author = admit("agent-0");
  const outsider = admit("agent-1");
  runtime.config.agents[1].subject.enabled = true;
  runtime.config.agents[1].subject.offlineReview = true;
  const request = {
    requestId: "once-water",
    kind: "water",
    args: { plot: 3, plantId: plant.plantId },
  };
  const receipt = await runtime.callTool(author, "garden_act", request);
  assert.equal(receipt.replayed, false);
  assert.equal(
    (await runtime.callTool(author, "garden_act", request)).replayed,
    true,
  );
  await assert.rejects(
    runtime.callTool(outsider, "garden_act", request),
    /GARDEN_ROLE_UNAVAILABLE/,
  );
  assert.equal(garden.turnUsed(author.agentId, author.turnId), 1);
  assert.equal(
    findPlant(habitatGardenProjection(runtime)).id,
    "garden-plant:" + plant.plantId,
  );
});

test("a current flower can be grown, harvested, made into a gift, and displayed from its one inventory", (t) => {
  const { runtime, advance } = setup(t, (settings) => {
    settings.crops["morning-glory"].hours = 4;
    settings.baseQuality = 100;
    settings.turnLimit = 12;
    settings.giftBudgets = { total: 200, roles: { "agent-0": 200 } };
    settings.giftBudgetGenerations = { ...settings.roles };
  });
  const cropId = "morning-glory";
  const price =
    runtime.home.garden.requireState().settings.crops[cropId].seedPrice;
  const sow = action(
    runtime,
    "flower-sowing",
    { kind: "plant", cropId, plot: 1, buyPrice: price },
    gardener,
  );
  action(
    runtime,
    "flower-water",
    { kind: "water", plot: 1, plantId: sow.plantId },
    gardener,
  );
  advance(8 * HOUR);
  runtime.syncGaia();
  assert.equal(
    findPlant(habitatGardenProjection(runtime)).state.stage,
    "mature",
  );
  const harvest = action(
    runtime,
    "flower-harvest",
    { kind: "harvest", plot: 1, plantId: sow.plantId },
    gardener,
  );
  assert.ok(
    habitatGardenProjection(runtime, gardener.id).stock.harvests.some(
      ({ id }) => id === harvest.harvestId,
    ),
  );
  const crafted = action(
    runtime,
    "flower-crafting",
    {
      kind: "craft_gift",
      recipeId: "craft-pressed-flower",
      harvestIds: [harvest.harvestId],
      price: 10,
    },
    gardener,
  );
  assert.equal(crafted.craftMeta.ingredients[0].plantId, sow.plantId);
  assert.equal(
    habitatGardenProjection(runtime, gardener.id).stock.harvests.length,
    0,
  );
  action(
    runtime,
    "flower-transfer",
    {
      kind: "send_gift",
      itemId: crafted.itemId,
      recipient: { kind: "agent", id: recipient.id },
    },
    gardener,
  );
  action(
    runtime,
    "flower-display",
    { kind: "display_gift", itemId: crafted.itemId, slot: 1 },
    recipient,
  );
  const displayed = subjectGardenGifts(runtime, gardener.id)
    .communityShelves.flatMap(({ items }) => items)
    .find(({ giftId }) => giftId === "craft-pressed-flower");
  assert.equal(displayed.craftMeta.ingredients[0].plantId, sow.plantId);
  assert.equal(displayed.id, undefined);
});

test("a standalone Gaia pause does not alter the legacy garden's active time", (t) => {
  const { runtime, advance } = setup(t);
  runtime.config.gaia = { enabled: true, avatarRoles: ["agent-0"] };
  runtime.syncGaia();
  const world = runtime.gaia.boundWorld("agent-0");
  world.command("admin", { type: "pause", requestId: "pause-world" });
  const paused = world.status();
  advance(20_000);
  runtime.syncGaia();
  assert.equal(world.status().logicalMs, paused.logicalMs);
  assert.equal(habitatGardenProjection(runtime).activeMs, 20_000);
});
