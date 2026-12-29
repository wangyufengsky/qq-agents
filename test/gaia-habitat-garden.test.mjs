import { seedRuntimeGenesisPlant } from "./fixtures/gaia-genesis-plant.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { withExport } from "../src/memory/export.mjs";
import { actor as societyActor } from "../src/gaia/society-state.mjs";
import { createSocietyItem } from "../src/gaia/society-items.mjs";
import { createGardenProperty } from "../src/gaia/property-items.mjs";
import { Runtime } from "../src/core/runtime.mjs";
import { DESKTOP_CONVERSATION } from "../src/home/desktop-decision.mjs";
import test from "node:test";
import { habitatGardenProjection } from "../src/gaia/habitat-garden.mjs";
import { withImmediateTransaction } from "../src/core/sqlite-transaction.mjs";
import { propertyTransferFor } from "../src/gaia/property-items.mjs";
import { propertyPrincipalKey } from "../src/gaia/property-ownership.mjs";
import {
  addGardenHarvest,
  readGardenEconomy,
} from "../src/gaia/property-economy.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { installWorldPack } from "../src/gaia/world-packs.mjs";
import {
  adminGardenView,
  performGardenAction,
  subjectGardenView,
  subjectGardenGifts,
} from "../src/home/garden-console.mjs";
import { DAY, HOUR, defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { fixedWeather } from "./garden-fixtures.mjs";
import { config, context, fixture } from "./helpers.mjs";

function setup(
  t,
  configure = () => {},
  enableGaia = false,
  enableDesktop = false,
  avatarRoles,
  agentCount = 2,
) {
  const cfg = config(agentCount);
  cfg.desktopHome.enabled = enableDesktop;
  if (enableGaia) {
    cfg.gaia = { avatarRoles: avatarRoles ?? cfg.agents.map(({ id }) => id) };
    for (const role of cfg.agents) {
      role.home.enabled = true;
      role.subject.enabled = true;
      role.subject.offlineReview = true;
      role.tools.push(...GAIA_TOOLS, "garden_read");
    }
  }
  cfg.agents[0].subject.enabled = true;
  cfg.agents[0].subject.offlineReview = true;
  let now = 1000;
  const { runtime, root, store } = fixture(t, {
    cfg,
    clock: () => new Date(now),
  });
  runtime.initializeRuntime();
  const garden = runtime.home.garden;
  const settings = defaultGardenSettings();
  settings.weather = fixedWeather("cloud");
  settings.events.rate = 0;
  settings.roles = { "agent-0": runtime.home.generation("agent-0") };
  configure(settings, runtime);
  garden.initialize(now, settings);
  runtime.syncGardenClock();
  const advance = (ms) => (now += ms);
  return { runtime, garden, root, store, advance };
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

test("a booted admin garden writes the blackboard and receives daily events only after a world tick", (t) => {
  const { runtime, garden, advance } = setup(t);
  const opened = adminGardenView(runtime);
  assert.equal(opened.running, true);
  assert.equal(opened.pauseReason, null);
  action(runtime, "booted-garden-blackboard", {
    kind: "set_board_note",
    scope: "garden",
    text: "日初记在黑板上",
  });
  const { settings, settingsRevision } = garden.requireState();
  settings.events.rate = 1;
  for (const [id, entry] of Object.entries(settings.events.entries))
    entry.enabled = id === "thief";
  garden.configure(runtime.now(), settingsRevision, settings);
  advance(DAY);
  const stillCommitted = adminGardenView(runtime);
  assert.equal(stillCommitted.day, 1);
  assert.equal(stillCommitted.event, null);
  assert.equal(stillCommitted.boardNotes.garden.text, "日初记在黑板上");

  runtime.syncGaia();
  const nextDay = adminGardenView(runtime);
  assert.equal(nextDay.day, 2);
  assert.equal(nextDay.event.id, "2:thief");
  const before = nextDay.balance;
  action(runtime, "booted-garden-thief", {
    kind: "chase_thief",
    eventId: nextDay.event.id,
  });
  assert.equal(adminGardenView(runtime).balance, before + 15);
});

test("the same World Loop retries failed checkpoints and preserves legacy global pause and restart time", (t) => {
  const { runtime, garden, advance } = setup(t);
  advance(20_000);
  runtime.gaia.publicWorld().sampleTime(runtime.now());
  garden.db.exec(
    "CREATE TRIGGER checkpoint_failure BEFORE UPDATE OF elapsed ON ecology_garden BEGIN SELECT RAISE(ABORT, 'fixture'); END",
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

  assert.equal(garden.requireState().clock, 20_000);
});

function plantPackRose(runtime, world, prefix) {
  const manifest = JSON.parse(
    readFileSync(
      new URL("../src/gaia/packs/rose.json", import.meta.url),
      "utf8",
    ),
  );
  installWorldPack(world, manifest);
  const pack = { packId: manifest.packId, version: manifest.version };
  const packAction = (kind, fields) => {
    const receipt = runtime.gaia.creationActFor("agent-0", {
      requestId: prefix + "-" + kind,
      action: kind,
      ...fields,
    });
    assert.equal(receipt.status, "succeeded", receipt.reason);
    return { target: receipt.target, expectedVersion: receipt.version };
  };
  packAction("materials.claim", pack);
  const crafted = packAction("item.craft", { ...pack, recipeId: "rose" });
  const planted = packAction("item.plant", crafted);
  packAction("item.water", planted);
  return planted;
}

test("a paused world freezes both planted ecosystems and resumes each from its own clock", (t) => {
  const { runtime, garden, advance } = setup(
    t,
    (settings) => {
      settings.speed = 2;
    },
    true,
  );
  const legacy = action(runtime, "legacy-dual-plant", {
    kind: "plant",
    plot: 2,
    cropId: "clover",
  });
  const world = runtime.gaia.worldFor("agent-0");
  const planted = plantPackRose(runtime, world, "dual");

  advance(500);
  world.command("admin", { requestId: "dual-pause", type: "pause" });
  advance(DAY);
  runtime.syncGaia();
  assert.equal(world.status().targetMs, 500);
  assert.equal(habitatGardenProjection(runtime).activeMs, 1000);
  assert.equal(garden.requireState().plots[1].plant.id, legacy.plantId);
  assert.equal(garden.calendar.latest().day, 1);
  assert.equal(garden.requireState().balance, legacy.balance);
  const bloomTimes = () =>
    world.db
      .prepare(
        "SELECT at_ms AS at FROM events WHERE type='creation.item.bloomed' AND entity_id=?",
      )
      .all(planted.target)
      .map(({ at }) => at);
  assert.deepEqual(bloomTimes(), []);
  assert.throws(
    () =>
      action(runtime, "dual-paused-water", {
        kind: "water",
        plot: 2,
        plantId: legacy.plantId,
      }),
    /GARDEN_PAUSED/,
  );
  assert.equal(
    action(runtime, "legacy-dual-plant", {
      kind: "plant",
      plot: 2,
      cropId: "clover",
    }).replayed,
    true,
  );

  world.command("admin", { requestId: "dual-resume", type: "resume" });
  advance(500);
  runtime.syncGaia();
  const state = garden.snapshot(runtime.now());
  assert.equal(state.clock, 2000);
  assert.deepEqual(bloomTimes(), [1000]);
  runtime.syncGaia();
  assert.deepEqual(bloomTimes(), [1000]);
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

test("a current flower can be grown, harvested, made into a gift, and displayed from its one inventory", async (t) => {
  const { runtime, garden, advance } = setup(
    t,
    (settings) => {
      settings.crops["morning-glory"].hours = 4;
      settings.baseQuality = 100;
      settings.turnLimit = 12;
      settings.giftBudgets = { total: 200, roles: { "agent-0": 200 } };
      settings.giftBudgetGenerations = { ...settings.roles };
    },
    true,
  );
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
  const readFor = async (agentId, conversation = "@subject") => {
    const ctx = context(runtime, agentId, conversation);
    ctx.turnId = "fixture-gardening-read";
    const key = agentId + "|" + conversation;
    runtime.running.set(key, ctx);
    t.after(() => runtime.running.delete(key));
    const view = await runtime.callTool(ctx, "gaia_observe", {});
    const service = view.services.find(({ id }) => id === "service:garden");
    assert.ok(service?.operations.some(({ tool }) => tool === "garden_read"));
    assert.ok(view.entities.some(({ kind }) => kind === "garden-plot"));
    assert.equal(view.stock, undefined);
    assert.equal(view.balance, undefined);
    return runtime.callTool(ctx, "gaia_act", {
      action: "use-service",
      target: service.id,
      operation: "garden_read",
      expectedVersion: service.version,
      parameters: {},
      requestId:
        "gaia-garden-stock-" +
        agentId +
        "-" +
        (conversation === "@subject" ? "subject" : "chat"),
    });
  };
  const authorized = await readFor(gardener.id);
  const committed = habitatGardenProjection(runtime, gardener.id);
  assert.equal(authorized.balance, committed.balance);
  assert.deepEqual(authorized.stock, committed.stock);
  assert.ok(
    authorized.stock.harvests.some(({ id }) => id === harvest.harvestId),
  );
  const ordinary = await readFor(recipient.id);
  assert.equal(ordinary.initialized, true);
  assert.equal(ordinary.balance, undefined);
  assert.equal(ordinary.stock, undefined);
  const inChat = await readFor(gardener.id, "group:20000");
  assert.equal(inChat.initialized, true);
  assert.equal(inChat.balance, undefined);
  assert.equal(inChat.stock, undefined);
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
  const { settings, settingsRevision } = garden.requireState();
  settings.roles[recipient.id] = runtime.home.generation(recipient.id);
  garden.configure(runtime.now(), settingsRevision, settings);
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

test("both garden ecosystems keep growing after the last resident leaves", async (t) => {
  const { runtime, garden, root, advance } = setup(
    t,
    (settings) => {
      settings.speed = 2;
      settings.crops["morning-glory"].hours = 4;
    },
    true,
  );
  const legacy = action(runtime, "empty-world-legacy-plant", {
    kind: "plant",
    plot: 2,
    cropId: "morning-glory",
    buyPrice: garden.requireState().settings.crops["morning-glory"].seedPrice,
  });
  action(runtime, "empty-world-legacy-water", {
    kind: "water",
    plot: 2,
    plantId: legacy.plantId,
  });
  const world = runtime.gaia.worldFor("agent-0");
  const before = world.observe("agent-0");
  const rose = plantPackRose(runtime, world, "empty-world-rose");
  const inspector = new WorldKernel(join(root, "gaia", "gaia.sqlite"));
  t.after(() => inspector.close());
  const changeResidents = async (ids) => {
    const next = structuredClone(runtime.config);
    next.gaia.avatarRoles = ids;
    await runtime.changeConfig(next, runtime.configStore.revision);
  };
  await changeResidents([]);
  assert.equal(runtime.gaia.boundWorld("agent-0"), undefined);
  assert.equal(runtime.gaia.boundWorld("agent-1"), undefined);
  assert.throws(() => runtime.gaia.worldFor("agent-0"), /TOOL_DISABLED/);

  advance(8 * HOUR);
  runtime.syncGaia();
  assert.equal(inspector.status().worldId, before.worldId);
  assert.equal(inspector.status().logicalMs, 8 * HOUR);
  const blooming = inspector
    .events()
    .filter(
      (event) =>
        event.type === "creation.item.bloomed" &&
        event.entityId === rose.target,
    );
  assert.deepEqual(
    blooming.map(({ atMs }) => atMs),
    [1000],
  );
  const legacyView = habitatGardenProjection(runtime);
  assert.equal(legacyView.activeMs, 16 * HOUR);
  assert.equal(findPlant(legacyView).id, "garden-plant:" + legacy.plantId);
  assert.equal(findPlant(legacyView).state.stage, "mature");
  assert.equal(garden.requireState().balance, legacy.balance);

  await changeResidents(["agent-0"]);
  const after = runtime.gaia.worldFor("agent-0").observe("agent-0");
  assert.equal(after.worldId, before.worldId);
  assert.equal(after.avatar.id, before.avatar.id);
  assert.equal(
    inspector
      .events()
      .filter(
        (event) =>
          event.type === "creation.item.bloomed" &&
          event.entityId === rose.target,
      ).length,
    1,
  );
});

test("the garden follows the same world clock with or without residents", (t) => {
  const { runtime, garden, advance } = setup(t);
  advance(20_000);
  runtime.syncGaia();
  assert.equal(habitatGardenProjection(runtime).activeMs, 20_000);
  const id = runtime.gaia.hostState().worldId;

  runtime.config.gaia.avatarRoles = ["agent-0"];
  runtime.syncGaia();
  const world = runtime.gaia.worldFor("agent-0");
  world.command("admin", { type: "pause", requestId: "pause-world" });
  advance(DAY);
  runtime.config.gaia.avatarRoles = [];
  runtime.syncGaia();
  assert.equal(runtime.gaia.hostState().worldId, id);
  assert.equal(garden.snapshot(runtime.now()).clock, 20_000);

  world.command("admin", { type: "resume", requestId: "resume-world" });
  advance(20_000);
  runtime.syncGaia();
  assert.equal(habitatGardenProjection(runtime).activeMs, 40_000);
});

test("online activity gates discard time without rewinding the world target", (t) => {
  const { runtime, garden, advance } = setup(t, undefined, true);
  const world = runtime.gaia.worldFor("agent-0");
  const clock = () => garden.snapshot(runtime.now()).clock;
  advance(4000);
  runtime.config.globalPaused = true;
  runtime.syncGardenClock();
  assert.equal(clock(), 4000);
  advance(20_000);
  runtime.config.globalPaused = false;
  runtime.syncGardenClock();
  assert.equal(clock(), 4000);

  advance(2000);
  runtime.config.mode = "isolated";
  runtime.syncGardenClock();
  advance(20_000);
  runtime.config.mode = "live";
  runtime.syncGardenClock();
  assert.equal(clock(), 6000);

  advance(3000);
  runtime.maintenance.begin();
  advance(20_000);
  runtime.updateMaintenance = false;
  runtime.maintenance.clear();
  assert.equal(clock(), 9000);

  advance(4000);
  runtime.syncGaia();
  const beforeRollback = world.clockState();
  assert.equal(clock(), 13_000);
  advance(-8000);
  runtime.syncGaia();
  assert.deepEqual(world.clockState(), beforeRollback);
  assert.equal(clock(), 13_000);
  advance(9000);
  runtime.syncGaia();
  assert.equal(world.clockState().targetMs, beforeRollback.targetMs + 1000);
  assert.equal(clock(), 14_000);
});

test("a failed world sample still closes the old garden's active window", (t) => {
  const { runtime, garden, advance } = setup(t, undefined, true);
  const world = runtime.gaia.worldFor("agent-0");
  advance(4000);
  runtime.syncGaia();

  const sample = world.sampleTime;
  world.sampleTime = () => {
    throw Error("GAIA_CLOCK_INVALID");
  };
  runtime.config.globalPaused = true;
  runtime.syncGardenClock();
  world.sampleTime = sample;
  advance(DAY);
  runtime.syncGaia();
  assert.equal(garden.requireState().clock, 4000);
  runtime.config.globalPaused = false;
  runtime.syncGardenClock();
  advance(2000);
  runtime.syncGaia();
  assert.equal(garden.snapshot(runtime.now()).clock, 6000);
});

test("a garden action retains its exact sample if another world writer advances", (t) => {
  const { runtime, garden, advance } = setup(t, undefined, true);
  const world = runtime.gaia.worldFor("agent-0");
  const original = world.settleActionTime.bind(world);
  world.settleActionTime = () => {
    assert.equal(world.db.isTransaction, true);
    return original();
  };
  advance(2000);
  action(runtime, "concurrent-world-writer", {
    kind: "plant",
    plot: 2,
    cropId: "clover",
  });
  assert.equal(garden.requireState().clock, 2000);
  advance(4000);
  assert.equal(garden.snapshot(runtime.now()).clock, 2000);
  runtime.syncGaia();
  assert.equal(garden.snapshot(runtime.now()).clock, 6000);
});

test("native backlog is bounded independently and the garden consumes each admitted interval once", (t) => {
  const { runtime, garden, advance } = setup(t, undefined, true);
  const world = runtime.gaia.worldFor("agent-0");
  seedRuntimeGenesisPlant(runtime);
  world.batchSize = 1;
  const before = world.clockState();
  advance(20_000);
  garden.snapshot(runtime.now());
  assert.deepEqual(world.clockState(), before);
  assert.equal(garden.requireState().clock, 0);

  runtime.syncGaia();
  assert.equal(world.status().logicalMs, 1000);
  assert.equal(world.status().targetMs, 20_000);
  assert.equal(world.status().backlogged, true);
  assert.equal(habitatGardenProjection(runtime).activeMs, 0);

  runtime.syncGaia();
  assert.equal(world.status().logicalMs, 2000);
  runtime.syncGaia();
  assert.equal(world.status().logicalMs, 20_000);
  assert.equal(world.status().backlogged, false);
  assert.equal(habitatGardenProjection(runtime).activeMs, 20_000);
});

test("the garden does not fall back to wall time during a failure of an enabled world", (t) => {
  const { runtime, garden, advance } = setup(t, undefined, true);
  const world = runtime.gaia.worldFor("agent-0");
  advance(20_000);
  runtime.syncGaia();
  const original = world.advance;
  world.advance = () => {
    throw Error("GAIA_RULE_VERSION_UNSUPPORTED");
  };
  advance(DAY);
  runtime.syncGaia();
  assert.equal(garden.snapshot(runtime.now()).running, false);
  assert.equal(habitatGardenProjection(runtime).activeMs, 20_000);
  world.advance = original;

  advance(DAY);
  runtime.syncGaia();
  assert.equal(world.clockState().targetMs, 20_000 + 2 * DAY);
  assert.equal(garden.snapshot(runtime.now()).clock, 20_000);
  advance(20_000);
  runtime.syncGaia();
  assert.equal(habitatGardenProjection(runtime).activeMs, 40_000);
});

test("restart admits native catch-up without adding offline time to the old garden", async (t) => {
  const { runtime, store, advance } = setup(t, undefined, true);
  const legacyTables = () =>
    store.db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'garden_*'",
      )
      .all();
  assert.deepEqual(legacyTables(), []);
  const receipt = action(runtime, "before-restart", {
    kind: "plant",
    plot: 2,
    cropId: "clover",
  });
  const before = runtime.gaia.worldFor("agent-0").clockState();
  advance(1250);
  await runtime.close();

  advance(DAY);
  const reopened = new Runtime({
    memory: store,
    configStore: runtime.configStore,
    backendFactory: runtime.backendFactory,
    transportFactory: runtime.transportFactory,
    clock: runtime.clock,
  });
  try {
    reopened.initializeRuntime();
    assert.deepEqual(legacyTables(), []);
    const world = reopened.gaia.worldFor("agent-0");
    assert.equal(world.clockState().worldId, before.worldId);
    assert.equal(world.clockState().targetMs, before.targetMs + 1250 + DAY);
    assert.equal(world.status().logicalMs, world.status().targetMs);
    assert.equal(reopened.home.garden.requireState().clock, 1250);
    assert.equal(
      reopened.home.garden.requireState().plots[1].plant.id,
      receipt.plantId,
    );
    assert.equal(reopened.home.garden.requireState().balance, receipt.balance);
    assert.equal(reopened.home.garden.calendar.latest().day, 1);

    advance(2000);
    reopened.syncGaia();
    assert.equal(reopened.home.garden.snapshot(reopened.now()).clock, 3250);
    assert.equal(
      action(reopened, "before-restart", {
        kind: "plant",
        plot: 2,
        cropId: "clover",
      }).replayed,
      true,
    );
  } finally {
    await reopened.close();
  }
});

function registerGardenTurn(t, runtime, ctx) {
  const key = ctx.agentId + "|" + ctx.conversation;
  ctx.turnId = randomUUID();
  runtime.running.set(key, ctx);
  t.after(() => runtime.running.delete(key));
  return ctx;
}

async function observeGardenService(runtime, ctx) {
  const view = await runtime.callTool(ctx, "gaia_observe", {});
  const service = view.services.find(({ id }) => id === "service:garden");
  assert.ok(service?.operations.some(({ tool }) => tool === "garden_read"));
  return service;
}

function useGardenService(runtime, ctx, service, operation, parameters = {}) {
  return runtime.callTool(ctx, "gaia_act", {
    requestId: randomUUID(),
    action: "use-service",
    target: service.id,
    expectedVersion: service.version,
    operation,
    parameters,
  });
}

test("an authorized garden manager's QQ chat observes public data and keeps the separate watering delegation entry", async (t) => {
  const { runtime } = setup(t, undefined, true);
  const subject = registerGardenTurn(
    t,
    runtime,
    context(runtime, gardener.id, "@subject"),
  );
  const subjectService = await observeGardenService(runtime, subject);
  assert(subjectService.operations.some(({ tool }) => tool === "garden_act"));
  assert(
    (await useGardenService(runtime, subject, subjectService, "garden_read"))
      .stock,
  );
  const action = {
    kind: "set_board_note",
    args: { scope: "garden", text: "主人格园艺" },
  };
  await useGardenService(
    runtime,
    subject,
    subjectService,
    "garden_act",
    action,
  );

  const ctx = registerGardenTurn(
    t,
    runtime,
    context(runtime, gardener.id, "private:30000"),
  );
  const service = await observeGardenService(runtime, ctx);
  assert(!service.operations.some(({ tool }) => tool === "garden_act"));
  assert(
    runtime
      .toolsForContext(runtime.agent(gardener.id), ctx)
      .includes("garden_act"),
  );
  const read = await useGardenService(runtime, ctx, service, "garden_read");
  assert.equal(read.stock, undefined);
  assert.equal(read.balance, undefined);
  for (const parameters of [
    action,
    { kind: "delegate_water", args: { eventId: randomUUID() } },
  ])
    await assert.rejects(
      useGardenService(runtime, ctx, service, "garden_act", parameters),
      {
        message: "GAIA_TARGET_UNAVAILABLE",
      },
    );
});

test("an attended desktop turn loses Gaia gardening access when the active visit ends", async (t) => {
  const { runtime } = setup(t, undefined, true, true);
  runtime.desktopVisits.command({ client: randomUUID(), action: "sync" });
  const live = runtime.desktopVisits.live;
  assert(live);
  live.room.members[gardener.id] = "here";
  live.visits.set(gardener.id, {});
  const ctx = registerGardenTurn(
    t,
    runtime,
    runtime.makeContext(gardener.id, DESKTOP_CONVERSATION, {
      controller: new AbortController(),
      assertCurrent() {},
      decide() {},
      unified: true,
      kind: "activity",
    }),
  );
  ctx.backendInputEpoch = ctx.inputEpoch;
  const attended = await observeGardenService(runtime, ctx);
  assert(attended.operations.some(({ tool }) => tool === "garden_act"));
  assert((await useGardenService(runtime, ctx, attended, "garden_read")).stock);
  const action = {
    kind: "set_board_note",
    args: { scope: "garden", text: "桌面园艺" },
  };
  await useGardenService(runtime, ctx, attended, "garden_act", action);

  live.visits.delete(gardener.id);
  const departed = await observeGardenService(runtime, ctx);
  assert(!departed.operations.some(({ tool }) => tool === "garden_act"));
  assert.equal(
    (await useGardenService(runtime, ctx, departed, "garden_read")).stock,
    undefined,
  );
  await assert.rejects(
    useGardenService(runtime, ctx, attended, "garden_act", action),
    {
      message: "GAIA_TARGET_UNAVAILABLE",
    },
  );
});

test("old garden_act and a Gaia service replay share one committed world economy receipt", async (t) => {
  const { runtime, garden } = setup(t, undefined, true);
  runtime.config.agents[0].tools.push("garden_act");
  runtime.syncGaia();
  const world = runtime.gaia.boundWorld("agent-0");
  const base = readGardenEconomy(world.db);
  const oldBalance = garden.requireState().balance;
  const agent = registerGardenTurn(
    t,
    runtime,
    context(runtime, "agent-0", "@subject"),
  );
  const service = await observeGardenService(runtime, agent);
  const request = {
    requestId: "one-garden-purchase",
    kind: "buy_fertilizer",
    args: {
      quantity: 1,
      price: garden.requireState().settings.fertilizerPrice,
    },
  };
  const original = await runtime.callTool(agent, "garden_act", request);
  assert.equal(original.replayed, false);
  const replay = {
    requestId: request.requestId,
    action: "use-service",
    target: service.id,
    operation: "garden_act",
    expectedVersion: service.version,
    parameters: { kind: request.kind, args: request.args },
  };
  await assert.rejects(
    runtime.callTool(agent, "gaia_act", {
      ...replay,
      parameters: {
        kind: request.kind,
        args: { quantity: 2, price: request.args.price * 2 },
      },
    }),
    /GARDEN_REQUEST_CONFLICT/,
  );
  const duplicate = await runtime.callTool(agent, "gaia_act", replay);
  assert.deepEqual(duplicate, { ...original, replayed: true });
  assert.equal(readGardenEconomy(world.db).fertilizer, base.fertilizer + 1);
  assert.equal(
    readGardenEconomy(world.db).balance,
    base.balance - request.args.price,
  );
  assert.equal(garden.requireState().balance, oldBalance - request.args.price);
  assert.equal(
    world.db
      .prepare(
        "SELECT count(*) n FROM property_garden_actions WHERE request_id=?",
      )
      .get(request.requestId).n,
    1,
  );
  const status = await runtime.callTool(agent, "gaia_action_status", {
    requestId: request.requestId,
  });
  assert.equal(status.status, "succeeded");
  assert.equal(status.source.revision, original.revision);

  const noteTurn = registerGardenTurn(
    t,
    runtime,
    context(runtime, "agent-0", "@subject"),
  );
  const currentService = await observeGardenService(runtime, noteTurn);
  const note = {
    requestId: "one-garden-note",
    kind: "set_board_note",
    args: { scope: "garden", text: "合成留言" },
  };
  const noteRequest = {
    requestId: note.requestId,
    action: "use-service",
    target: currentService.id,
    operation: "garden_act",
    expectedVersion: currentService.version,
    parameters: { kind: note.kind, args: note.args },
  };
  const fromGaia = await runtime.callTool(noteTurn, "gaia_act", noteRequest);
  assert.equal(fromGaia.replayed, false);
  assert.deepEqual(await runtime.callTool(noteTurn, "garden_act", note), {
    ...fromGaia,
    replayed: true,
  });
  assert.deepEqual(await runtime.callTool(noteTurn, "gaia_act", noteRequest), {
    ...fromGaia,
    replayed: true,
  });
  const nextTurn = registerGardenTurn(
    t,
    runtime,
    context(runtime, "agent-0", "@subject"),
  );
  await assert.rejects(
    runtime.callTool(nextTurn, "gaia_act", {
      ...noteRequest,
      requestId: "new-with-stale-version",
      expectedVersion: noteRequest.expectedVersion + 5,
    }),
    /GAIA_VERSION_CONFLICT/,
  );
});

test("the administrator can craft and buy in Gaia and immediately gift to a role without an avatar", (t) => {
  const { runtime, garden } = setup(
    t,
    (settings, rt) => {
      settings.roles["agent-1"] = rt.home.generation("agent-1");
    },
    true,
    false,
    ["agent-0"],
  );
  runtime.syncGaia();
  const world = runtime.gaia.boundWorld("agent-0");
  const lot = randomUUID();
  const owner = {
    kind: "agent",
    id: "agent-1",
    generation: runtime.home.generation("agent-1"),
  };
  withImmediateTransaction(world.db, () => {
    addGardenHarvest(world.db, {
      id: lot,
      cropId: "sunflower",
      plantedBy: "agent-0",
      quality: "perfect",
      quantity: 1,
      harvestedAt: runtime.now(),
      plantId: "original-flower",
    });
    world.db.exec(
      "CREATE TABLE IF NOT EXISTS ecology_garden_events(day INTEGER PRIMARY KEY,value TEXT)",
    );
    world.db
      .prepare(
        "INSERT INTO ecology_garden_events VALUES(1,?) ON CONFLICT(day) DO UPDATE SET value=excluded.value",
      )
      .run(
        JSON.stringify({
          kind: "merchant",
          id: "1:welcome-merchant",
          status: "open",
          seedOffers: [],
          giftOffers: [{ giftId: "catnip-candy", stock: 1, price: 12 }],
          offers: [{ cropId: "sunflower", rates: { fine: 27 } }],
        }),
      );
  });
  assert.equal(runtime.gaia.boundWorld(owner.id), undefined);
  const before = readGardenEconomy(world.db).balance;
  const command = {
    kind: "craft_gift",
    recipeId: "craft-pressed-flower",
    harvestIds: [lot],
    price: 10,
    recipient: { kind: "agent", id: owner.id },
    note: "For your room",
  };
  const crafted = action(runtime, "craft-world-flower", command);
  assert.equal(crafted.craftMeta.ingredients[0].plantId, "original-flower");
  assert.deepEqual(action(runtime, "craft-world-flower", command), {
    ...crafted,
    replayed: true,
  });
  assert.equal(
    world.db
      .prepare("SELECT quantity FROM property_garden_harvests WHERE id=?")
      .get(lot).quantity,
    0,
  );
  assert.equal(readGardenEconomy(world.db).balance, before - 10);
  const gift = propertyTransferFor(
    world.db,
    crafted.transferId,
    propertyPrincipalKey(owner),
  );
  assert.equal(gift.note, "For your room");
  assert.equal(
    propertyTransferFor(
      world.db,
      crafted.transferId,
      propertyPrincipalKey({ ...owner, generation: "wrong" }),
    ),
    undefined,
  );
  assert.equal(
    world.db
      .prepare("SELECT count(*) n FROM avatars WHERE agent_id=?")
      .get(owner.id).n,
    0,
  );
  const purchased = action(runtime, "buy-world-candy", {
    kind: "buy_gift",
    eventId: "1:welcome-merchant",
    giftId: "catnip-candy",
    price: 12,
    recipient: { kind: "agent", id: owner.id },
  });
  assert.equal(purchased.balance, before - 22);
  assert.equal(
    world.db
      .prepare(
        "SELECT json_extract(value,'$.giftOffers[0].stock') AS stock FROM ecology_garden_events",
      )
      .get().stock,
    0,
  );
  assert.equal(adminGardenView(runtime).event.giftOffers[0].stock, 0);
  assert.equal(
    subjectGardenView(runtime, gardener.id, gardener.turnId, false).event
      .giftOffers[0].stock,
    0,
  );
  const received = subjectGardenGifts(runtime, owner.id).personalGifts;
  assert.deepEqual(
    new Set(received.items.map(({ id }) => id)),
    new Set([crafted.itemId, purchased.itemId]),
  );
  assert.equal(
    received.received.find(({ id }) => id === crafted.transferId).note,
    "For your room",
  );
  assert.equal(
    subjectGardenGifts(runtime, "agent-0").personalGifts.items.length,
    0,
  );
  const harvestId = randomUUID();
  withImmediateTransaction(world.db, () =>
    addGardenHarvest(world.db, {
      id: harvestId,
      cropId: "sunflower",
      plantedBy: "agent-0",
      quality: "fine",
      quantity: 2,
      harvestedAt: runtime.now(),
    }),
  );
  const giftCommand = {
    kind: "gift",
    harvestId,
    quantity: 1,
    recipient: { kind: "agent", id: owner.id },
  };
  const batch = action(runtime, "batch-to-absentee", giftCommand);
  assert.deepEqual(action(runtime, "batch-to-absentee", giftCommand), {
    ...batch,
    replayed: true,
  });
  assert.equal(
    subjectGardenGifts(runtime, owner.id).personalGifts.receivedBatches[0].id,
    batch.receivedBatchId,
  );
  assert.equal(
    world.db
      .prepare("SELECT quantity FROM property_garden_harvests WHERE id=?")
      .get(harvestId).quantity,
    1,
  );
  const forwarded = {
    kind: "gift",
    harvestId: batch.receivedBatchId,
    quantity: 1,
    recipient: { kind: "admin", id: "administrator" },
  };
  assert.throws(
    () => action(runtime, "wrong-batch-owner", forwarded, gardener),
    /GARDEN_STOCK_UNAVAILABLE/,
  );
  const regift = action(runtime, "owned-batch-forward", forwarded, recipient);
  assert.equal(
    world.db
      .prepare(
        "SELECT source_harvest_id FROM property_garden_received_batches WHERE id=?",
      )
      .get(regift.receivedBatchId).source_harvest_id,
    harvestId,
  );
  const lineage = world.db
    .prepare(
      "SELECT harvest_id,input_batch_id FROM property_garden_batch_transfers WHERE id=?",
    )
    .get(regift.giftId);
  assert.equal(lineage.harvest_id, harvestId);
  assert.equal(lineage.input_batch_id, batch.receivedBatchId);
  assert.equal(
    subjectGardenGifts(runtime, owner.id).personalGifts.receivedBatches.length,
    0,
  );
  const sold = action(runtime, "merchant-sale", {
    kind: "merchant_sell",
    eventId: "1:welcome-merchant",
    harvestId,
    quantity: 1,
    price: 27,
  });
  assert.equal(sold.balance, before - 22 + 27);
  const rack = {
    kind: "build_facility",
    facilityId: "drying_rack",
    price: 420,
  };
  const built = action(runtime, "build-world-rack", rack);
  assert.equal(built.balance, before - 22 + 27 - 420);
  assert.deepEqual(action(runtime, "build-world-rack", rack), {
    ...built,
    replayed: true,
  });
  assert.throws(
    () => action(runtime, "build-world-rack-again", rack),
    /GARDEN_FACILITY_ALREADY_BUILT/,
  );
  assert.equal(garden.requireState().balance, built.balance);
});

test("native and compatible gifts archive once after receipt and export only proven owner-generation evidence", async (t) => {
  const { runtime, store } = setup(t, undefined, true);
  runtime.syncGaia();
  const world = runtime.gaia.boundWorld("agent-0");
  const sender = registerGardenTurn(
    t,
    runtime,
    context(runtime, "agent-0", "@subject"),
  );
  const receiver = registerGardenTurn(
    t,
    runtime,
    context(runtime, "agent-1", "@subject"),
  );
  const generation = runtime.home.generation(receiver.agentId);
  const modelGiftItem = withImmediateTransaction(world.db, () =>
    createSocietyItem(
      { db: world.db },
      { itemType: "memento", owner: societyActor(world.db, sender.agentId) },
    ),
  );
  const native = await runtime.callTool(sender, "gaia_act", {
    action: "item.offer",
    target: modelGiftItem,
    expectedVersion: 1,
    recipient: receiver.agentId,
    requestId: "delivery-native-confirm",
  });
  assert.equal(native.status, "succeeded");
  const oldGiftItem = withImmediateTransaction(world.db, () =>
    createGardenProperty(world.db, {
      owner: {
        kind: "admin",
        id: "administrator",
        generation: "instance",
        name: "Administrator",
      },
      giftId: "catnip-candy",
      name: "Candy",
      usable: true,
    }),
  );
  const compatibility = action(runtime, "delivery-compatible-confirm", {
    kind: "send_gift",
    itemId: oldGiftItem,
    recipient: { kind: "agent", id: receiver.agentId },
    note: "private-fixture-paper-note",
  });
  const harvestId = randomUUID();
  withImmediateTransaction(world.db, () =>
    addGardenHarvest(world.db, {
      id: harvestId,
      cropId: "sunflower",
      plantedBy: sender.agentId,
      quality: "fine",
      quantity: 1,
      harvestedAt: runtime.now(),
    }),
  );
  const batch = action(runtime, "delivery-batch-confirm", {
    kind: "gift",
    harvestId,
    quantity: 1,
    recipient: { kind: "agent", id: receiver.agentId },
  });
  const receiverRows = () =>
    store.db
      .prepare(
        `SELECT id,payload,body FROM events
    WHERE agent_id=? AND json_type(payload,'$.propertyGift')='object' ORDER BY seq`,
      )
      .all(receiver.agentId);
  assert.equal(receiverRows().length, 0);
  const prepare = async (tool, args) => {
    const result = await runtime.callModelTool(receiver, tool, args, {
      deferInput: true,
    });
    return runtime.finalizeToolOutput(receiver, result, {
      encode(value) {
        const wire = JSON.stringify(value);
        return { text: wire, wire };
      },
    });
  };
  const nativeView = await prepare("gaia_observe", {});
  assert.equal(receiverRows().length, 0);
  assert.ok(
    runtime.commitToolOutput(receiver, nativeView.receipt, nativeView.wire),
  );
  assert.equal(receiverRows().length, 1);
  const gardenView = await prepare("garden_read", { view: "gifts" });
  assert.match(gardenView.wire, /private-fixture-paper-note/);
  assert.ok(
    runtime.commitToolOutput(receiver, gardenView.receipt, gardenView.wire),
  );
  assert.deepEqual(
    receiverRows().map((row) => JSON.parse(row.payload).propertyGift.id),
    [native.target, compatibility.transferId, batch.giftId],
  );
  assert.deepEqual(
    receiverRows().map((row) => JSON.parse(row.payload).counterpart),
    [
      {
        agentId: sender.agentId,
        generation: runtime.home.generation(sender.agentId),
        role: "giver",
      },
      undefined,
      undefined,
    ],
  );
  assert.doesNotMatch(
    JSON.stringify(receiverRows()),
    /private-fixture-paper-note/,
  );
  assert.ok(
    subjectGardenGifts(runtime, receiver.agentId).items.some(({ evidenceId }) =>
      receiverRows().some(({ id }) => id === evidenceId),
    ),
  );
  const inline = () =>
    store
      .bind(receiver.agentId)
      .export()
      .tables.events.filter((row) => JSON.parse(row.payload).propertyGift);
  const streamed = () =>
    withExport(store, receiver.agentId, ({ path }) =>
      JSON.parse(readFileSync(path, "utf8")).tables.events.filter(
        (row) => JSON.parse(row.payload).propertyGift,
      ),
    );
  assert.equal(inline().length, 3);
  assert.equal((await streamed()).length, 3);

  // A reused role ID cannot see receipts for the prior recipient generation.
  world.db
    .prepare("UPDATE habitat_residents SET generation=? WHERE agent_id=?")
    .run(generation + "-renewed", receiver.agentId);
  assert.equal(inline().length, 0);
  assert.equal((await streamed()).length, 0);
});

for (const allowed of [true, false])
  test(
    "garden watering request preserves the helper's existing access: " +
      allowed,
    async (t) => {
      const { runtime, garden } = setup(
        t,
        (settings, r) => {
          if (allowed)
            settings.roles[recipient.id] = r.home.generation(recipient.id);
        },
        true,
      );
      runtime.syncGaia();
      const author = registerGardenTurn(
        t,
        runtime,
        context(runtime, gardener.id, "@subject"),
      );
      const friend = registerGardenTurn(
        t,
        runtime,
        context(runtime, recipient.id, "@subject"),
      );
      const planted = action(
        runtime,
        "care-seed",
        { kind: "plant", plot: 1, cropId: "clover" },
        gardener,
      );
      const call = (ctx, action, params) =>
        runtime.callTool(ctx, "gaia_act", {
          action,
          requestId: randomUUID(),
          ...params,
        });
      const requests = async (ctx) =>
        (await runtime.callTool(ctx, "gaia_observe", { detail: "full" }))
          .society.careRequests;
      const ask = await call(author, "care.request", {
        plantId: "garden-plant:" + planted.plantId,
        recipient: recipient.id,
      });
      assert.equal(ask.status, "succeeded");
      const [pending] = await requests(friend);
      assert.equal(pending.canRespond, true);
      const accepted = await call(friend, "care.respond", {
        target: pending.id,
        expectedVersion: pending.version,
        decision: "accept",
      });
      assert.equal(accepted.status, "succeeded");
      const request = {
        kind: "water",
        args: { plantId: planted.plantId, plot: 1 },
        requestId: "care-water",
      };
      const water = () => runtime.callTool(friend, "garden_act", request);
      if (!allowed) {
        await assert.rejects(water(), /GARDEN_ROLE_UNAVAILABLE/);
        assert.equal((await requests(author))[0].state, "accepted");
        action(runtime, "another-water", { kind: "water", ...request.args });
        assert.equal((await requests(friend))[0].state, "changed");
        return;
      }
      const receipt = await water();
      assert.ok(receipt.careFactId);
      const service = await observeGardenService(runtime, friend);
      const replay = await call(friend, "use-service", {
        target: service.id,
        operation: "garden_act",
        expectedVersion: service.version,
        requestId: request.requestId,
        parameters: { kind: request.kind, args: request.args },
      });
      assert.equal(replay.replayed, true);
      assert.equal(garden.turnUsed(recipient.id, friend.turnId), 1);
      const [item] = await requests(author);
      assert.equal(item.state, "fulfilled");
      assert.equal(item.proof.careFactId, receipt.careFactId);
      assert.deepEqual((await requests(friend))[0].proof, item.proof);
    },
  );

test("world discovery offers the live garden route and keeps the subject's separate management tools", async (t) => {
  const { scopedCatalog } = await import("../src/tools/catalog.mjs");
  const { safeToolFailure } = await import("../src/tools/errors.mjs");
  const { toolSpecs } = await import("../src/tools/specs.mjs");
  const { runtime } = setup(t, undefined, true);
  const id = gardener.id;
  const ctx = registerGardenTurn(t, runtime, context(runtime, id, "@world"));
  ctx.worldTurn = {
    world: runtime.gaia.worldFor(id),
    presence: runtime.worldResidents.presence(id),
  };
  const allowed = runtime.toolsForContext(runtime.agent(id), ctx);
  assert.ok(allowed.includes("garden_read"));
  ctx.allowedTools = allowed;
  const direct = toolSpecs(allowed, { worldTurn: true, desktopUnified: true });
  for (const name of ["garden_read", "garden_act"]) {
    assert.ok(!direct.some((t) => t.name === name));
    assert.throws(
      () => scopedCatalog(runtime, ctx, { names: [name] }),
      /TOOL_DISABLED/,
    );
  }
  const subject = registerGardenTurn(
    t,
    runtime,
    context(runtime, id, "@subject"),
  );
  assert.equal(
    scopedCatalog(runtime, subject, { names: ["garden_read", "garden_act"] })
      .tools.length,
    2,
  );
  const q = { focus: "services" };
  const { inlineGaia } = await import("./fixtures/gaia-wire.mjs");
  const v = await inlineGaia(runtime, ctx, q);
  const garden = v.services.find((s) => s.id === "service:garden");
  assert.ok(garden);
  const op = garden.operations.find((o) => o.tool === "garden_read");
  assert.ok(!garden.operations.some((o) => o.tool === "garden_act"));
  const draft = op.draft;
  assert.deepEqual(draft, {
    action: "use-service",
    target: garden.id,
    expectedVersion: garden.version,
    operation: "garden_read",
    parameters: {},
  });
  const result = await runtime.callModelTool(ctx, "gaia_act", {
    ...draft,
    requestId: randomUUID(),
  });
  assert.equal(result.stock, undefined);
  assert.equal(result.balance, undefined);
  assert.ok(result);
  const errors = [
    [
      "gaia_act",
      { ...draft, parameters: undefined, args: {}, requestId: randomUUID() },
      /parameters/,
    ],
    ["gaia_action_status", {}, /requestId.*gaia_observe/],
    ["gaia_act", { kind: "item.use" }, /action/],
    ["gaia_act", { kind: "move" }, /action/],
    [
      "gaia_act",
      { type: "astral.post", operation: "read", requestId: "sensitive-body" },
      /action/,
    ],
    [
      "gaia_act",
      { action: "astral.post", operation: "read", requestId: "sensitive-body" },
      /read.*requestId/,
    ],
    [
      "gaia_act",
      {
        action: "astral.post",
        operation: "books",
        requestId: "sensitive-body",
      },
      /books.*requestId/,
    ],
    [
      "gaia_act",
      { action: "astral.post", operation: "claim", bottleId: "sensitive-body" },
      /claim.*requestId/,
    ],
  ];
  for (const [name, input, pattern] of errors) {
    await assert.rejects(runtime.callModelTool(ctx, name, input), (e) => {
      const f = safeToolFailure(e);
      assert.equal(f.code, "INVALID_TOOL_ARGUMENTS");
      assert.match(f.hint, pattern);
      assert.doesNotMatch(JSON.stringify(f), /sensitive-body/);
      return true;
    });
    assert.equal(ctx.toolCalls.at(-1).code, "INVALID_TOOL_ARGUMENTS");
  }
  await assert.rejects(
    runtime.callModelTool(subject, "gaia_act", {
      action: "astral.post",
      operation: "read",
    }),
    (e) => {
      const f = safeToolFailure(e);
      assert.equal(f.code, "TOOL_DISABLED");
      assert.match(f.hint, /世界回合/);
      return true;
    },
  );
  subject.subjectToolBudget = 30;
  subject.subjectToolReservations = 30;
  await assert.rejects(
    runtime.callModelTool(subject, "gaia_act", {
      action: "exhibition.invite",
      requestId: randomUUID(),
      target: "old",
      expectedVersion: 1,
      recipient: "agent-1",
    }),
    (e) => {
      const f = safeToolFailure(e);
      assert.equal(f.code, "SUBJECT_TOOL_BUDGET");
      assert.match(f.hint, /subject_log/);
      return true;
    },
  );
  assert.match(
    safeToolFailure(Error("GAIA_SPEECH_LIMIT")).hint,
    /一条.*requestId/,
  );
  assert.ok((await runtime.callModelTool(ctx, "gaia_observe", q)).services);
  ctx.allowedTools = ["gaia_observe", "garden_read"];
  const limited = await runtime.callModelTool(ctx, "gaia_observe", q);
  assert(!limited.services.some((s) => s.operations.some((o) => o.draft)));
});

test("one garden tray serves real food to two peers and the administrator exactly once", async (t) => {
  const { runtime, garden } = setup(
    t,
    (settings, rt) => {
      settings.turnLimit = 1;
      settings.roles["agent-1"] = rt.home.generation("agent-1");
    },
    true,
    false,
    undefined,
    3,
  );
  runtime.syncGaia();
  const host = registerGardenTurn(
    t,
    runtime,
    context(runtime, gardener.id, "@subject"),
  );
  const guest = registerGardenTurn(
    t,
    runtime,
    context(runtime, recipient.id, "@subject"),
  );
  const owner = {
    kind: "agent",
    id: gardener.id,
    name: "Host",
    generation: runtime.home.generation(gardener.id),
  };
  const db = garden.db;
  const [corn, tea, tea2, bell] = withImmediateTransaction(db, () =>
    [
      "craft-roasted-corn",
      "craft-mint-tea",
      "craft-mint-tea",
      "raindrop-bell",
    ].map((giftId) =>
      createGardenProperty(db, {
        owner,
        giftId,
        name: giftId,
        usable: giftId.startsWith("craft-"),
      }),
    ),
  );
  host.subjectToolBudget = 12;
  const overview = await runtime.callTool(host, "garden_read", {
    view: "overview",
  });
  const { toolSpecs } = await import("../src/tools/specs.mjs");
  assert.match(toolSpecs(["garden_act"])[0].description, /serve_food/);
  assert.ok(overview.giftActions.serve_food);
  const gifts = await runtime.callTool(host, "garden_read", { view: "gifts" });
  assert.deepEqual(gifts.tray, overview.tray);
  assert.deepEqual(
    gifts.tray.food.map((f) => f.itemId).sort(),
    [corn, tea, tea2].sort(),
  );
  assert.equal(gifts.tray.guests.length, 3);
  const serve = (itemId, id, note) => ({
    itemId,
    recipient: gifts.tray.guests.find((g) => g.recipient.id === id).recipient,
    note,
  });
  const servings = [
    serve(corn, recipient.id, "first"),
    serve(tea, "agent-2", "second"),
    serve(tea2, admin.id, "third"),
  ];
  const request = {
    requestId: randomUUID(),
    kind: "serve_food",
    args: { servings },
  };
  const call = (rows) =>
    runtime.callTool(host, "garden_act", {
      ...request,
      args: { servings: rows },
    });
  await assert.rejects(
    call([
      servings[0],
      serve(tea, admin.id, ["Bearer", "x".repeat(24)].join(" ")),
    ]),
    /SENSITIVE_OUTPUT_BLOCKED/,
  );
  await assert.rejects(
    call([servings[0], serve(bell, admin.id)]),
    /GARDEN_ITEM_NOT_USABLE/,
  );
  await assert.rejects(
    call([servings[0], serve(corn, admin.id)]),
    /GARDEN_FOOD_NOT_DIVISIBLE/,
  );
  await assert.rejects(
    call([
      servings[0],
      { itemId: tea, recipient: { kind: "agent", id: gardener.id } },
    ]),
    /GARDEN_RECIPIENT_UNAVAILABLE/,
  );
  await assert.rejects(
    call([
      servings[0],
      { itemId: tea, recipient: { kind: "agent", id: "absent" } },
    ]),
    /GARDEN_RECIPIENT_UNAVAILABLE/,
  );
  assert.equal(
    subjectGardenGifts(runtime, gardener.id).personalGifts.sent.length,
    0,
  );
  assert.equal(
    subjectGardenGifts(runtime, recipient.id).personalGifts.received.length,
    0,
  );
  assert.equal(garden.turnUsed(gardener.id, host.turnId), 0);
  const receipt = await call(servings);
  assert.equal(receipt.balance, overview.balance);
  assert.deepEqual(
    receipt.served.map((s) => [s.itemId, s.recipient.id]),
    servings.map((s) => [s.itemId, s.recipient.id]),
  );
  assert.equal(new Set(receipt.served.map((s) => s.transferId)).size, 3);
  assert.equal(garden.turnUsed(gardener.id, host.turnId), 1);
  assert.deepEqual(await call(servings), { ...receipt, replayed: true });
  await assert.rejects(call(servings.slice(1)), /GARDEN_REQUEST_CONFLICT/);
  await assert.rejects(
    runtime.callTool(host, "garden_act", {
      ...request,
      requestId: randomUUID(),
    }),
    /GARDEN_TURN_LIMIT/,
  );
  const remaining = subjectGardenGifts(runtime, gardener.id).personalGifts;
  assert.deepEqual(
    remaining.items.map((i) => i.id),
    [bell],
  );
  assert.equal(remaining.sent.length, 3);
  const received = await runtime.callTool(guest, "garden_read", {
    view: "gifts",
  });
  assert.deepEqual(
    received.personalGifts.received.map((g) => g.note),
    ["first"],
  );
  assert.deepEqual(
    subjectGardenGifts(runtime, "agent-2").personalGifts.received.map(
      (g) => g.note,
    ),
    ["second"],
  );
  const consoleView = adminGardenView(runtime);
  assert.deepEqual(
    consoleView.personalGifts.received.map((g) => g.note),
    ["third"],
  );
  assert.ok(!consoleView.activity.some((e) => e.action === "serve_food"));
  await runtime.callTool(guest, "garden_act", {
    requestId: randomUUID(),
    kind: "use_gift",
    args: { itemId: corn },
  });
  action(runtime, randomUUID(), { kind: "use_gift", itemId: tea2 });
  assert.equal(
    subjectGardenGifts(runtime, recipient.id).personalGifts.items.length,
    0,
  );
  assert.equal(adminGardenView(runtime).personalGifts.items.length, 0);
  assert.equal(
    subjectGardenGifts(runtime, "agent-2").personalGifts.items.length,
    1,
  );
});

test("one roasted corn and one mint tea can feed three guests without cloning whole dishes", async (t) => {
  const { runtime, garden } = setup(
    t,
    (settings, rt) => {
      settings.roles[recipient.id] = rt.home.generation(recipient.id);
      settings.turnLimit = 6;
      settings.giftBudgetGenerations[gardener.id] = settings.roles[gardener.id];
      settings.giftBudgets = { roles: { [gardener.id]: 16 }, total: 16 };
    },
    true,
    false,
    undefined,
    3,
  );
  runtime.syncGaia();
  const host = registerGardenTurn(
    t,
    runtime,
    context(runtime, gardener.id, "@subject"),
  );
  const foods = [];
  for (const [cropId, recipeId] of [
    ["sweet-corn", "craft-roasted-corn"],
    ["mint", "craft-mint-tea"],
  ]) {
    const id = randomUUID();
    withImmediateTransaction(garden.db, () =>
      addGardenHarvest(garden.db, {
        id,
        cropId,
        quality: "fine",
        plantedBy: gardener.id,
        quantity: 1,
        harvestedAt: runtime.now(),
        ...(cropId === "sweet-corn" && {
          harvestMeta: { harvestStage: "tender" },
        }),
      }),
    );
    const item = await runtime.callTool(host, "garden_act", {
      requestId: randomUUID(),
      kind: "craft_gift",
      args: { recipeId, harvestIds: [id], price: 8 },
    });
    foods.push(item.itemId);
  }
  const { tray, personalGifts } = await runtime.callTool(host, "garden_read", {
    view: "overview",
  });
  assert.equal(personalGifts.budget.available, 0);
  assert.equal(tray.food.length, 2);
  assert.ok(tray.food.every((s) => s.canSplit));
  const servings = tray.guests.flatMap(({ recipient }) =>
    tray.food.map(({ itemId }) => ({ itemId, recipient })),
  );
  const input = {
    kind: "serve_food",
    args: { servings },
    requestId: randomUUID(),
  };
  await assert.rejects(
    runtime.callTool(host, "garden_act", {
      ...input,
      args: { servings: [servings[0], servings[0]] },
    }),
    /GARDEN_RECIPIENT_UNAVAILABLE/,
  );
  const invalid = structuredClone(input);
  invalid.args.servings.at(-1).recipient = { kind: "agent", id: "absent" };
  await assert.rejects(
    runtime.callTool(host, "garden_act", invalid),
    /GARDEN_RECIPIENT_UNAVAILABLE/,
  );
  assert.equal(
    subjectGardenGifts(runtime, gardener.id).personalGifts.items.length,
    2,
  );
  const receipt = await runtime.callTool(host, "garden_act", input);
  assert.equal(receipt.served.length, 6);
  assert.deepEqual(
    receipt.served.map((d) => d.sourceItemId),
    servings.map((s) => s.itemId),
  );
  assert.equal(new Set(receipt.served.map((d) => d.itemId)).size, 6);
  assert.deepEqual(await runtime.callTool(host, "garden_act", input), {
    ...receipt,
    replayed: true,
  });
  assert.equal(
    subjectGardenGifts(runtime, gardener.id).personalGifts.items.length,
    0,
  );
  for (const view of [
    adminGardenView(runtime),
    subjectGardenGifts(runtime, recipient.id),
    subjectGardenGifts(runtime, "agent-2"),
  ]) {
    const { items, received } = view.personalGifts;
    assert.equal(items.length, 2);
    assert.equal(received.length, 2);
    assert.deepEqual(
      items.map((item) => item.craftMeta.ingredients[0].cropId).sort(),
      ["mint", "sweet-corn"],
    );
    assert.ok(
      items.every(
        (item) => item.craftMeta.portions === 3 && item.name.includes("1/3"),
      ),
    );
  }
  const piece = subjectGardenGifts(runtime, recipient.id).tray.food[0];
  assert.equal(piece.canSplit, false);
  assert.throws(
    () =>
      action(
        runtime,
        randomUUID(),
        {
          kind: "serve_food",
          servings: [admin, { kind: "agent", id: gardener.id }].map(
            (recipient) => ({ recipient, itemId: piece.itemId }),
          ),
        },
        recipient,
      ),
    /GARDEN_FOOD_NOT_DIVISIBLE/,
  );
  action(
    runtime,
    randomUUID(),
    { kind: "use_gift", itemId: piece.itemId },
    recipient,
  );
  for (const itemId of foods)
    assert.throws(
      () =>
        action(runtime, randomUUID(), { kind: "use_gift", itemId }, gardener),
      /GARDEN_ITEM_UNAVAILABLE/,
    );
});
