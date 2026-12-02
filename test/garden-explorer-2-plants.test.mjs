import { withImmediateTransaction } from "../src/core/sqlite-transaction.mjs";
import { createCultivatedGardenService } from "../src/gaia/ecology-garden-runtime.mjs";
import { installCultivatedGardenCommands } from "../src/gaia/ecology-garden-commands.mjs";
import {
  importCultivatedCutpoint,
  readCultivatedCutpoint,
} from "../src/gaia/ecology-import.mjs";
import { migrateLegacyGardenEconomy } from "../src/gaia/property-economy-import.mjs";
import { importGardenAuxiliary } from "../src/gaia/garden-auxiliary-import.mjs";
import { initializeGardenRuleTables } from "../src/gaia/ecology-rule-schema.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { LegacyGardenMemory } from "./fixtures/legacy-garden-memory.mjs";
import { LegacyGardenService } from "./fixtures/legacy-garden-service.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { gardenCraftOrigin } from "../public/garden-art/gifts.js";
import {
  adminGardenView,
  performGardenAction,
  subjectGardenView,
} from "../src/home/garden-console.mjs";
import { gardenPlantSnapshot } from "../src/home/garden-public.mjs";
import { HOUR, defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { fixedWeather } from "./garden-fixtures.mjs";
import { config, fixture } from "./helpers.mjs";

const admin = { kind: "admin", id: "administrator" };

function setup(t, weather = "cloud", customize = () => {}) {
  const cfg = config(2);
  for (const role of cfg.agents) role.subject.enabled = true;
  let now = Date.UTC(2026, 0, 1);
  const { runtime, store } = fixture(t, { cfg, clock: () => new Date(now) });
  const settings = defaultGardenSettings();
  settings.weather = fixedWeather(weather);
  settings.events.rate = 0;
  settings.roles = Object.fromEntries(
    cfg.agents.map(({ id }) => [id, runtime.home.generation(id)]),
  );
  for (const cropId of ["perilla", "sweet-corn", "pocket-pumpkin"]) {
    settings.crops[cropId].hours = 4;
    settings.crops[cropId].dailyWater = 0;
  }
  settings.giftBudgets = {
    total: 30,
    roles: Object.fromEntries(cfg.agents.map(({ id }) => [id, 15])),
  };
  settings.giftBudgetGenerations = settings.roles;
  customize(settings);
  let garden = runtime.home.garden;
  garden.initialize(now, settings);
  garden.syncClock(now, true);
  const act = (action, requestId = randomUUID(), actor = admin) =>
    performGardenAction(runtime, actor, { requestId, action });
  const role = cfg.agents[0].id;
  return {
    runtime,
    store,
    role,
    recipient: {
      kind: "agent",
      id: cfg.agents[1].id,
      turnId: "bookmark-display",
    },
    act,
    get garden() {
      return garden;
    },
    overview: () => subjectGardenView(runtime, role, "explorer-plants"),
    sow: (plot, cropId) =>
      act({
        kind: "plant",
        plot,
        cropId,
        buyPrice: settings.crops[cropId].seedPrice,
      }).plantId,
    harvest: (plot, plantId) => act({ kind: "harvest", plot, plantId }),
    read: () => garden.read(now),
    card(plantId) {
      const state = garden.observe(now);
      const history = garden.plantHistory({ plantId }, { publicView: true });
      return gardenPlantSnapshot(state, history, {
        running: state.running,
        now,
      });
    },
    advance(hours) {
      now += hours * HOUR;
      garden.syncClock(now, true);
    },
    reopen() {
      garden.syncClock(now, false);
      runtime.gaia.close();
      garden = runtime.home.garden;
      garden.syncClock(now, true);
    },
  };
}

test("perilla records both sides in the almanac and carries the same print through the harvest and craft", (t) => {
  const f = setup(t);
  const plantId = f.sow(1, "perilla");
  const shown = f.card(plantId).explorer;
  assert.ok(shown.leafFront && shown.leafBack);
  f.advance(6);
  const lot = f.harvest(1, plantId);
  assert.equal(lot.leafFront, shown.leafFront);
  assert.equal(lot.leafBack, shown.leafBack);
  assert.equal(lot.surprises.length, 2);
  assert.ok(lot.surprises.every(({ kind }) => kind === "almanac_unlock"));
  const inventory = f.overview().inventory.harvests[0];
  assert.equal(inventory.leafFront, shown.leafFront);
  assert.equal(inventory.leafBack, shown.leafBack);
  assert.deepEqual(
    f.garden
      .almanac()
      .entries[0].variants.map(({ id }) => id)
      .sort(),
    ["leaf-veins", "sunset-print"],
  );
  assert.equal(f.garden.almanac().entries[0].harvestCount, 1);
  const print = f.act({
    kind: "craft_gift",
    recipeId: "craft-perilla-print",
    harvestIds: [lot.harvestId],
    price: 10,
  });
  assert.equal(print.craftMeta.ingredients[0].plantId, plantId);
  assert.match(gardenCraftOrigin(print.craftMeta), new RegExp(shown.leafFront));
  assert.match(gardenCraftOrigin(print.craftMeta), new RegExp(shown.leafBack));
});

test("one corn plant yields a tender first ear and a dried second ear across a restart and a long jump", (t) => {
  const f = setup(t);
  const plantId = f.sow(1, "sweet-corn");
  f.advance(6);
  const first = f.harvest(1, plantId);
  assert.equal(first.ear, 1);
  assert.equal(first.harvestStage, "tender");
  assert.equal(first.regrowing, true);
  f.reopen();
  f.advance(30);
  const second = f.harvest(1, plantId);
  assert.equal(second.ear, 2);
  assert.equal(second.harvestStage, "dry");
  assert.equal(second.regrowing, false);
  assert.equal(f.read().plots[0].plant, null);
  const make = (recipeId, harvestId, price, recipient) =>
    f.act(
      {
        kind: "craft_gift",
        recipeId,
        harvestIds: [harvestId],
        price,
        ...(recipient && { recipient }),
      },
      randomUUID(),
      recipient ? { kind: "agent", id: f.role, turnId: "prepare-corn" } : admin,
    );
  assert.throws(
    () => make("craft-corn-rattle", first.harvestId, 12),
    /GARDEN_RECIPE_INGREDIENTS/,
  );
  assert.throws(
    () => make("craft-roasted-corn", second.harvestId, 8),
    /GARDEN_RECIPE_INGREDIENTS/,
  );
  const roasted = make("craft-roasted-corn", first.harvestId, 8, admin);
  assert.equal(roasted.craftMeta.ingredients[0].ear, 1);
  assert.equal(
    adminGardenView(f.runtime).personalGifts.received[0].giftId,
    "craft-roasted-corn",
  );
  const rattle = make("craft-corn-rattle", second.harvestId, 12);
  assert.equal(rattle.craftMeta.ingredients[0].ear, 2);
  assert.equal(rattle.craftMeta.ingredients[0].harvestStage, "dry");
  assert.equal(rattle.craftMeta.ingredients[0].plantId, plantId);
});

test("tender pumpkins are harvestable immediately while only a hard pumpkin can be carved and displayed", (t) => {
  const f = setup(t);
  const early = f.sow(1, "pocket-pumpkin");
  const late = f.sow(2, "pocket-pumpkin");
  f.advance(6);
  assert.equal(f.card(early).explorer.harvestStage, "tender");
  const tender = f.harvest(1, early).harvestId;
  f.reopen();
  f.advance(23);
  assert.equal(f.card(late).explorer.harvestStage, "hard");
  const hard = f.harvest(2, late).harvestId;
  const carve = (harvestId) =>
    f.act({
      kind: "craft_gift",
      recipeId: "craft-pumpkin-lantern",
      harvestIds: [harvestId],
      price: 14,
    });
  assert.throws(() => carve(tender), /GARDEN_RECIPE_INGREDIENTS/);
  const lamp = carve(hard);
  assert.equal(lamp.craftMeta.ingredients[0].harvestStage, "hard");
  f.act({ kind: "display_gift", itemId: lamp.itemId, slot: 16 });
  assert.equal(
    adminGardenView(f.runtime).personalGifts.shelf[0].giftId,
    "craft-pumpkin-lantern",
  );
});

test("the second corn ear can be harvested tender before the dry threshold", (t) => {
  const f = setup(t);
  const plantId = f.sow(1, "sweet-corn");
  f.advance(4);
  f.harvest(1, plantId);
  f.advance(13);
  assert.equal(f.card(plantId).explorer.harvestStage, "tender");
  const second = f.harvest(1, plantId);
  assert.equal(second.ear, 2);
  assert.equal(second.harvestStage, "tender");
  assert.equal(second.regrowing, false);
});

test("opening old crop settings and an old harvest schema retains preexisting lots and custom presets", (t) => {
  const old = new LegacyGardenMemory(":memory:");
  const world = new WorldKernel(":memory:", { create: true, clock: () => 0 });
  t.after(() => {
    old.close();
    world.close();
  });
  const legacy = new LegacyGardenService(old);
  const settings = defaultGardenSettings();
  settings.weather = fixedWeather("cloud");
  settings.events.rate = 0;
  settings.crops.clover.hours = 4;
  settings.crops.clover.name = "花园三叶草";
  legacy.initialize(0, settings);
  legacy.syncClock(0, true);
  const actor = { kind: "admin", id: "administrator" };
  const act = (now, action) =>
    legacy.act(now, actor, { requestId: randomUUID(), action });
  const { plantId } = act(0, { kind: "plant", plot: 1, cropId: "clover" });
  const { harvestId } = act(8 * HOUR, { kind: "harvest", plot: 1, plantId });
  for (const id of ["perilla", "sweet-corn", "pocket-pumpkin"])
    delete settings.crops[id];
  old.db
    .prepare("UPDATE garden_state SET settings=?")
    .run(JSON.stringify(settings));
  old.db.exec("ALTER TABLE garden_harvests DROP COLUMN harvest_meta");
  world.initialize();
  const cutpoint = readCultivatedCutpoint(old.db);
  importCultivatedCutpoint(world.db, cutpoint);
  withImmediateTransaction(world.db, () => {
    installCultivatedGardenCommands(world.db, cutpoint.settings);
    migrateLegacyGardenEconomy(old.db, world.db);
    initializeGardenRuleTables(world.db);
    importGardenAuxiliary(old.db, world.db);
  });
  const garden = createCultivatedGardenService(world);
  const native = garden.read(0);
  assert.equal(native.settings.crops.clover.name, "花园三叶草");
  assert.equal(native.settings.crops["sweet-corn"].maxHarvests, 2);
  assert.equal(native.settings.crops.perilla.market, true);
  assert.equal(native.settings.crops["pocket-pumpkin"].market, true);
  assert.equal(native.harvests[0].id, harvestId);
  assert.equal(native.harvests[0].plant_id, plantId);
  assert.equal(native.harvests[0].harvest_meta, null);
});
