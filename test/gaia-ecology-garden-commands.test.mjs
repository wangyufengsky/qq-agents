import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { withImmediateTransaction } from "../src/core/sqlite-transaction.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import {
  importCultivatedCutpoint,
  readCultivatedCutpoint,
} from "../src/gaia/ecology-import.mjs";
import {
  cultivatedGardenAct,
  installCultivatedGardenCommands,
} from "../src/gaia/ecology-garden-commands.mjs";
import { importGardenHistory } from "../src/gaia/garden-history.mjs";
import {
  gardenEconomySchema,
  initializeGardenEconomy,
  readGardenEconomy,
} from "../src/gaia/property-economy.mjs";
import { readCultivatedPlots } from "../src/gaia/ecology-plot-store.mjs";
import { defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { GardenService } from "../src/home/garden-service.mjs";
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
  const legacy = new GardenService(old);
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
    db.exec(gardenEconomySchema);
    initializeGardenEconomy(db, {
      balance: 1000,
      seeds: { clover: 1 },
      fertilizer: 0,
    });
    installCultivatedGardenCommands(db, cutpoint.settings);
    installCultivatedGardenCommands(db, cutpoint.settings);
  });
  const plant = {
    requestId: "garden-test-seed",
    action: { kind: "plant", plot: 3, cropId: "clover" },
  };
  const originalChanges = old.db.prepare("SELECT total_changes() AS n").get().n;
  assert.throws(
    () =>
      cultivatedGardenAct(world, { ...owner, generation: randomUUID() }, plant),
    /GARDEN_ROLE_UNAVAILABLE/u,
  );
  db.exec(`
    CREATE TRIGGER fail_action_receipt BEFORE INSERT ON ecology_garden_actions
    BEGIN SELECT RAISE(ABORT,'fixture-receipt-failure'); END;
  `);
  const priorFacts = world.events();
  assert.throws(
    () => cultivatedGardenAct(world, owner, plant),
    /fixture-receipt-failure/u,
  );
  assert.equal(readGardenEconomy(db).seeds.clover, 1);
  assert.deepEqual(world.events(), priorFacts);
  assert.ok(readCultivatedPlots(db).every((plot) => !plot.plant));
  db.exec("DROP TRIGGER fail_action_receipt");
  const sow = cultivatedGardenAct(world, owner, plant);
  const water = {
    requestId: "garden-test-water",
    action: { kind: "water", plot: 3, plantId: sow.plantId },
  };
  const watered = cultivatedGardenAct(world, owner, water);
  assert.equal(readGardenEconomy(db).seeds.clover, 0);
  assert.equal(readCultivatedPlots(db)[2].plant.id, sow.plantId);
  assert.equal(readCultivatedPlots(db)[2].plantVersion, 2);
  assert.equal(readCultivatedPlots(db)[2].plant.water, watered.water);
  assert.equal(
    db
      .prepare("SELECT type FROM history_garden_facts WHERE id=?")
      .get(watered.careFactId).type,
    "water",
  );
  assert.deepEqual(cultivatedGardenAct(world, owner, water), {
    ...watered,
    replayed: true,
  });
  assert.throws(
    () =>
      cultivatedGardenAct(world, owner, {
        ...plant,
        action: { ...plant.action, plot: 4 },
      }),
    /GARDEN_REQUEST_CONFLICT/u,
  );
  assert.equal(
    old.db.prepare("SELECT total_changes() AS n").get().n,
    originalChanges,
  );
});
