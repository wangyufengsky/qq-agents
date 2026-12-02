import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { withImmediateTransaction } from "../src/core/sqlite-transaction.mjs";
import { scheduleCultivatedGrowth } from "../src/gaia/ecology-cultivated-jobs.mjs";
import { creationAct, installWorldPack } from "../src/gaia/world-packs.mjs";
import { seedGenesisPlant } from "./fixtures/gaia-genesis-plant.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import {
  importCultivatedCutpoint,
  readCultivatedCutpoint,
  reconcileCultivatedCutpoint,
} from "../src/gaia/ecology-import.mjs";
import { projectPlant } from "../src/gaia/ecology-cultivated.mjs";
import { defaultGardenSettings, HOUR } from "../src/home/garden-rules.mjs";
import { LegacyGardenService } from "./fixtures/legacy-garden-service.mjs";
import { LegacyGardenMemory } from "./fixtures/legacy-garden-memory.mjs";
import { fixedWeather } from "./garden-fixtures.mjs";

test("a cutpoint captures a partially grown crop without touching the source or replaying facts", (t) => {
  const old = new LegacyGardenMemory(":memory:");
  const world = new WorldKernel(":memory:", { create: true, clock: () => 0 });
  t.after(() => {
    old.close();
    world.close();
  });
  world.initialize();
  assert.equal(readCultivatedCutpoint(old.db), null);
  const garden = new LegacyGardenService(old);
  const settings = defaultGardenSettings();
  settings.speed = 2;
  settings.weather = fixedWeather();
  settings.events.rate = 0;
  garden.initialize(0, settings);
  garden.syncClock(0, true);
  const planted = garden.act(
    0,
    { kind: "admin", id: "administrator" },
    {
      requestId: "fixture-plant-before-cutover",
      action: { kind: "plant", plot: 1, cropId: "clover" },
    },
  );
  garden.syncClock(HOUR, false);
  const sourceChanges = old.db
    .prepare("SELECT total_changes() AS changes")
    .get().changes;
  const head = world.events();
  const cutpoint = readCultivatedCutpoint(old.db);
  assert.equal(cutpoint.elapsed, 2 * HOUR);
  assert.equal(cutpoint.plots[0].plant.id, planted.plantId);
  assert.equal(
    old.db.prepare("SELECT total_changes() AS changes").get().changes,
    sourceChanges,
  );
  const result = importCultivatedCutpoint(world.db, cutpoint);
  assert.deepEqual(importCultivatedCutpoint(world.db, cutpoint), {
    ...result,
    replayed: true,
  });
  assert.throws(
    () => importCultivatedCutpoint(world.db, { ...cutpoint, speed: 4 }),
    /GAIA_RULE_STATE_INVALID/u,
  );
  const entity = world.db
    .prepare("SELECT state,container_id FROM entities WHERE id=?")
    .get("garden-plant:" + planted.plantId);
  const state = JSON.parse(entity.state);
  assert.deepEqual(state, cutpoint.plots[0].plant);
  assert.equal(entity.container_id, "garden-plot:1");
  const weather = JSON.parse(cutpoint.days.at(-1).weather);
  assert.deepEqual(
    projectPlant(state, cutpoint.elapsed + HOUR, weather),
    projectPlant(cutpoint.plots[0].plant, cutpoint.elapsed + HOUR, weather),
  );
  assert.ok(
    projectPlant(state, cutpoint.elapsed + HOUR, weather).growth > state.growth,
  );
  assert.deepEqual(world.events(), head);
  assert.equal(
    world.db.prepare("SELECT count(*) AS n FROM ecology_garden_days").get().n,
    cutpoint.days.length,
  );
  assert.equal(
    world.db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name='garden_state'")
      .get(),
    undefined,
  );
  assert.deepEqual(reconcileCultivatedCutpoint(old.db, world.db), {
    plots: 9,
    plants: 1,
    days: cutpoint.days.length,
    differences: [],
  });
  world.db
    .prepare(
      "UPDATE entities SET state=json_set(state, '$.water', 2) WHERE id=?",
    )
    .run("garden-plant:" + planted.plantId);
  assert.throws(
    () => reconcileCultivatedCutpoint(old.db, world.db),
    /GAIA_HABITAT_MIGRATION_CONFLICT/u,
  );
});

test("all three kinds settle in one WorldKernel batch, with one rollback and no repeated bloom", (t) => {
  let now = 0;
  const old = new LegacyGardenMemory(":memory:");
  const world = new WorldKernel(":memory:", { create: true, clock: () => now });
  t.after(() => {
    old.close();
    world.close();
  });
  world.initialize();
  seedGenesisPlant(world);
  world.setupCommunity();
  world.bindAvatar("agent-a", "generation-a");
  const garden = new LegacyGardenService(old);
  const settings = defaultGardenSettings();
  settings.crops.clover.hours = 0.01;
  settings.speed = 16;
  settings.weather = fixedWeather();
  settings.events.rate = 0;
  garden.initialize(0, settings);
  garden.syncClock(0, true);
  const planted = garden.act(
    0,
    { kind: "admin", id: "administrator" },
    {
      requestId: "fixture-legacy-plant",
      action: { kind: "plant", plot: 1, cropId: "clover" },
    },
  );
  const cutpoint = readCultivatedCutpoint(old.db);
  importCultivatedCutpoint(world.db, cutpoint);

  const manifest = JSON.parse(
    readFileSync(
      new URL("../src/gaia/packs/rose.json", import.meta.url),
      "utf8",
    ),
  );
  manifest.rules[0].delayMs = 3000;
  installWorldPack(world, manifest);
  const pack = { packId: manifest.packId, version: manifest.version };
  const act = (action, requestId, args) => {
    const result = creationAct(world, "agent-a", {
      requestId,
      action,
      ...args,
    });
    assert.equal(result.status, "succeeded", result.reason);
    return result;
  };
  act("materials.claim", "fixture-claim", pack);
  const item = act("item.craft", "fixture-craft", {
    ...pack,
    recipeId: "rose",
  });
  const rose = act("item.plant", "fixture-pack-plant", {
    target: item.target,
    expectedVersion: item.version,
  });
  const water = act("item.water", "fixture-pack-water", {
    target: rose.target,
    expectedVersion: rose.version,
  });
  const entityId = "garden-plant:" + planted.plantId;
  withImmediateTransaction(world.db, () => {
    scheduleCultivatedGrowth(world.db, {
      entityId,
      dueMs: water.dueMs,
      causeSeq: world.events()[0].seq,
      segment: {
        until: water.dueMs * settings.speed,
        expectedVersion: 1,
        weather: JSON.parse(cutpoint.days[0].weather),
        sheltered: false,
        growthMultiplier: 1,
        guarded: false,
      },
    });
  });
  world.command("admin", { type: "pause", requestId: "fixture-pause" });
  now = 50_000;
  assert.equal(world.advance().processed, 0);
  world.command("admin", { type: "resume", requestId: "fixture-resume" });
  const eventsBefore = world.events();
  const clockBefore = world.clockState();
  world.db.exec(`
    CREATE TRIGGER fail_bloom BEFORE INSERT ON events WHEN NEW.type='creation.item.bloomed'
    BEGIN SELECT RAISE(ABORT,'fixture-failure'); END;
  `);
  now += water.dueMs;
  assert.throws(() => world.advance(), /fixture-failure/u);
  assert.deepEqual(world.events(), eventsBefore);
  assert.deepEqual(world.clockState(), clockBefore);
  assert.equal(
    world.db.prepare("SELECT count(*) AS n FROM scheduled_rules").get().n,
    3,
  );
  world.db.exec("DROP TRIGGER fail_bloom");
  assert.equal(world.advance().processed, 4);
  assert.equal(world.advance().processed, 0);
  const occurred = world.events().slice(eventsBefore.length);
  assert.deepEqual(
    occurred.map(({ type }) => type),
    [
      "plant.grew",
      "plant.grew",
      "ecology.crop.mature",
      "creation.item.bloomed",
    ],
  );
  assert.equal(occurred[2].entityId, entityId);
  assert.equal(occurred[3].causeSeq, water.eventSeq);
  const observed = world
    .observe("agent-a")
    .entities.find(({ id }) => id === entityId);
  assert.deepEqual(Object.keys(observed.state).sort(), [
    "cropId",
    "moist",
    "stage",
  ]);
  const crop = JSON.parse(
    world.db.prepare("SELECT state FROM entities WHERE id=?").get(entityId)
      .state,
  );
  assert.equal(crop.status, "mature");
  assert.ok(crop.maturedAt > 0);
});
