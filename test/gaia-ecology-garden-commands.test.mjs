import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createCultivatedGardenService } from "../src/gaia/ecology-garden-runtime.mjs";
import { initializeGardenRuleTables } from "../src/gaia/ecology-rule-schema.mjs";
import { importGardenAuxiliary } from "../src/gaia/garden-auxiliary-import.mjs";
import { habitatGardenProjection } from "../src/gaia/habitat-garden.mjs";
import { performGardenAction } from "../src/home/garden-console.mjs";
import { withImmediateTransaction } from "../src/core/sqlite-transaction.mjs";
import { CultivatedGardenClimate } from "../src/gaia/ecology-garden-climate.mjs";
import { CultivatedGardenState } from "../src/gaia/ecology-garden-state.mjs";
import { sowCultivatedPlant } from "../src/gaia/ecology-care.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import {
  importCultivatedCutpoint,
  readCultivatedCutpoint,
} from "../src/gaia/ecology-import.mjs";
import { installCultivatedGardenCommands } from "../src/gaia/ecology-garden-commands.mjs";
import { importGardenHistory } from "../src/gaia/garden-history.mjs";
import {
  addGardenHarvest,
  initializeGardenEconomy,
  readGardenEconomy,
} from "../src/gaia/property-economy.mjs";
import { readCultivatedPlots } from "../src/gaia/ecology-plot-store.mjs";
import {
  defaultGardenSettings,
  gardenPlantRules,
} from "../src/home/garden-rules.mjs";
import { LegacyGardenService } from "./fixtures/legacy-garden-service.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { fixedWeather } from "./garden-fixtures.mjs";

test("an old garden command shape plants and waters the authoritative object with property, history and replay", (t) => {
  const old = new MemoryStore(":memory:");
  const world = new WorldKernel(":memory:", { create: true, clock: () => 0 });
  t.after(() => {
    old.close();
    world.close();
  });
  world.initialize();
  const owner = {
    kind: "agent",
    id: "agent-a",
    generation: randomUUID(),
    turnId: "fixture-turn",
  };
  const legacy = new LegacyGardenService(old);
  const settings = defaultGardenSettings();
  settings.roles = { [owner.id]: owner.generation };
  settings.weather = fixedWeather();
  settings.events.rate = 0;
  legacy.initialize(0, settings);
  const cutpoint = readCultivatedCutpoint(old.db);
  importCultivatedCutpoint(world.db, cutpoint);
  importGardenHistory(old.db, world.db);
  const { db } = world;
  withImmediateTransaction(db, () => {
    initializeGardenEconomy(db, {
      balance: 1000,
      seeds: { clover: 1 },
      fertilizer: 0,
    });
    installCultivatedGardenCommands(db, cutpoint.settings);
    installCultivatedGardenCommands(db, cutpoint.settings);
    initializeGardenRuleTables(db);
    importGardenAuxiliary(old.db, db);
  });
  const garden = createCultivatedGardenService(world);
  garden.syncClock(0, true, false);
  const act = (actor, value) =>
    garden.act(0, actor, value, undefined, undefined, {
      owner: { ...actor, name: actor.id },
      recipient: () => undefined,
    });
  const plant = {
    requestId: "garden-test-seed",
    action: { kind: "plant", plot: 3, cropId: "clover" },
  };
  const originalChanges = old.db.prepare("SELECT total_changes() AS n").get().n;
  assert.throws(
    () => act({ ...owner, generation: randomUUID() }, plant),
    /GARDEN_ROLE_UNAVAILABLE/u,
  );
  db.exec(`
    CREATE TRIGGER fail_action_receipt BEFORE INSERT ON property_garden_actions
    BEGIN SELECT RAISE(ABORT,'fixture-receipt-failure'); END;
  `);
  const climate = new CultivatedGardenClimate(db);
  assert.equal(climate.seed(), cutpoint.seed);
  assert.deepEqual(climate.weather(1), JSON.parse(cutpoint.days[0].weather));
  const priorFacts = world.events();
  assert.throws(() => act(owner, plant), /fixture-receipt-failure/u);
  assert.equal(readGardenEconomy(db).seeds.clover, 1);
  assert.deepEqual(world.events(), priorFacts);
  assert.ok(readCultivatedPlots(db).every((plot) => !plot.plant));
  db.exec("DROP TRIGGER fail_action_receipt");
  withImmediateTransaction(db, () => {
    db.prepare(
      `INSERT INTO property_garden_actions(actor_kind,actor_id,actor_generation,request_id,action,at,digest,result)
      VALUES('agent',?,NULL,'garden-tombstone','plant',0,'not-available','{}')`,
    ).run(owner.id);
  });
  assert.throws(
    () =>
      act(owner, {
        ...plant,
        requestId: "garden-tombstone",
      }),
    /GARDEN_REQUEST_CONFLICT/u,
  );

  const runtime = {
    config: { mode: "live", agents: [{ id: owner.id, name: "试验住户" }] },
    maintenance: { active: false },
    now: () => 0,
    gaia: { gardenPropertyWorld: () => world, publicWorld: () => world },
    home: { garden, generation: () => owner.generation },
  };
  const sow = performGardenAction(runtime, owner, plant);
  const water = {
    requestId: "garden-test-water",
    action: { kind: "water", plot: 3, plantId: sow.plantId },
  };
  const watered = performGardenAction(runtime, owner, water);
  assert.equal(readGardenEconomy(db).seeds.clover, 0);
  assert.equal(readCultivatedPlots(db)[2].plant.id, sow.plantId);
  assert.equal(readCultivatedPlots(db)[2].plantVersion, 2);
  assert.equal(readCultivatedPlots(db)[2].plant.water, watered.water);
  assert.equal(
    habitatGardenProjection(runtime, owner.id).entities.find(
      ({ id }) => id === "garden-plant:" + sow.plantId,
    ).state.stage,
    "growing",
  );
  runtime.config.globalPaused = true;
  assert.deepEqual(performGardenAction(runtime, owner, water), {
    ...watered,
    replayed: true,
  });
  assert.throws(
    () =>
      performGardenAction(runtime, owner, {
        ...water,
        requestId: "garden-fresh-while-paused",
      }),
    /GARDEN_PAUSED/u,
  );

  assert.equal(
    db
      .prepare("SELECT type FROM history_garden_facts WHERE id=?")
      .get(watered.careFactId).type,
    "water",
  );
  assert.deepEqual(act(owner, water), {
    ...watered,
    replayed: true,
  });
  assert.throws(
    () =>
      act(owner, {
        ...plant,
        action: { ...plant.action, plot: 4 },
      }),
    /GARDEN_REQUEST_CONFLICT/u,
  );
  assert.deepEqual(climate.caretakers([sow.plantId]), {
    [sow.plantId]: ["agent:agent-a"],
  });
  withImmediateTransaction(db, () =>
    addGardenHarvest(db, {
      cropId: "clover",
      plantedBy: owner.id,
      quality: "fine",
      quantity: 4,
      harvestedAt: 0,
      plantId: sow.plantId,
    }),
  );
  assert.deepEqual(climate.harvests(), { clover: 4 });
  assert.equal(
    old.db.prepare("SELECT total_changes() AS n").get().n,
    originalChanges,
  );
});

test("the Gaia garden state port writes entity, weather and Property state under one owner", (t) => {
  const world = new WorldKernel(":memory:", { create: true, clock: () => 0 });
  t.after(() => world.close());
  world.initialize();
  const { db } = world;
  const owner = { kind: "admin", id: "administrator" };
  const settings = defaultGardenSettings();
  settings.weather = fixedWeather();
  const garden = new CultivatedGardenState(db);
  withImmediateTransaction(db, () => {
    garden.initialize(
      settings,
      Array.from({ length: 9 }, (_, i) => ({
        id: i + 1,
        sheltered: false,
        plant: null,
      })),
    );
    garden.recordLedger(
      0,
      owner,
      "initialize",
      settings.initialBalance,
      settings.initialBalance,
    );
  });
  const initial = garden.load();
  assert.equal(initial.balance, settings.initialBalance);
  assert.equal(initial.plots.length, 9);
  const plant = sowCultivatedPlant({
    cropId: "clover",
    crop: settings.crops.clover,
    actorId: owner.id,
    at: 0,
    activeMs: 0,
    rules: gardenPlantRules(settings),
  });
  const edited = structuredClone(initial);
  edited.plots[0].plant = plant;
  edited.seeds.clover = 3;
  edited.fertilizer = 1;
  assert.throws(
    () =>
      withImmediateTransaction(db, () => {
        garden.recordLedger(
          10,
          owner,
          "buy_seed",
          -10,
          settings.initialBalance - 10,
        );
        garden.commitAction(edited);
        throw Error("fixture-state-failure");
      }),
    /fixture-state-failure/u,
  );
  assert.deepEqual(garden.load(), initial);
  withImmediateTransaction(db, () => garden.commitAction(edited));
  const updated = garden.load();
  assert.equal(updated.plots[0].plant.id, plant.id);
  assert.equal(updated.seeds.clover, 3);
  assert.equal(updated.fertilizer, 1);
  assert.equal(updated.revision, initial.revision + 1);
  assert.equal(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE name='garden_state'").get(),
    undefined,
  );
});
