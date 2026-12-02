import assert from "node:assert/strict";
import test from "node:test";
import { withImmediateTransaction } from "../src/core/sqlite-transaction.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { CultivatedGardenState } from "../src/gaia/ecology-garden-state.mjs";
import { CultivatedGardenClimate } from "../src/gaia/ecology-garden-climate.mjs";
import { installCultivatedCalendarQueue } from "../src/gaia/ecology-calendar-queue.mjs";
import { importGardenHistory } from "../src/gaia/garden-history.mjs";
import {
  attachCultivatedGardenCalendar,
  createCultivatedGardenService,
} from "../src/gaia/ecology-garden-runtime.mjs";
import { GardenCalendar } from "../src/home/garden-calendar.mjs";
import { LegacyGardenJournal } from "./fixtures/legacy-garden-journal.mjs";
import { DAY, defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { initializeGardenTables } from "./fixtures/legacy-garden-schema.mjs";
import { fixedWeather } from "./garden-fixtures.mjs";

test("Gaia settles garden day boundaries in bounded world batches without counting offline or frozen time", (t) => {
  let now = 0;
  let running = false;
  const world = new WorldKernel(":memory:", {
    clock: () => now,
    create: true,
    batchSize: 1,
  });
  t.after(() => world.close());
  world.initialize();
  const { db } = world;
  // Build the old calendar effect fixtures in the same database. Climate and
  // current plots/account/day are reached only through their Gaia ports.
  initializeGardenTables(db);
  importGardenHistory(null, db);
  const climate = new CultivatedGardenClimate(db);
  const garden = new CultivatedGardenState(db);
  const settings = defaultGardenSettings();
  settings.speed = 2;
  settings.events.rate = 0;
  settings.weather = fixedWeather();
  const journal = new LegacyGardenJournal(db);
  const calendar = new GardenCalendar(
    db,
    () => assert.fail("fixture has no priced rule"),
    journal,
    () => [],
    (state, clock) => garden.closeDays(state, clock),
    () => garden.clock(),
    (state, clock) => garden.recordStock(state, clock),
    climate,
  );
  withImmediateTransaction(db, () => {
    garden.initialize(
      settings,
      Array.from({ length: 9 }, (_, i) => ({
        id: i + 1,
        plant: null,
        sheltered: false,
      })),
    );
    calendar.initialize(garden.load());
    installCultivatedCalendarQueue(db);
  });
  attachCultivatedGardenCalendar(world, calendar, () => running);
  now += DAY;
  assert.equal(world.advance().processed, 0);
  assert.equal(garden.clock(), 0);
  running = true;
  now += 1.5 * DAY;
  const first = world.advance();
  assert.equal(first.processed, 1);
  assert.equal(first.backlogged, true);
  assert.equal(garden.clock(), DAY);
  assert.equal(climate.latest().day, 2);
  const pause = { type: "pause", requestId: "fixture-calendar-pause" };
  assert.throws(() => world.command("admin", pause), /GAIA_BACKLOG_PENDING/);
  assert.equal(world.clockState().paused, false);
  world.command("admin", pause);
  now += DAY;
  assert.equal(world.advance().processed, 0);
  assert.equal(garden.clock(), 3 * DAY);
  world.command("admin", {
    type: "resume",
    requestId: "fixture-calendar-resume",
  });
  now += DAY;
  db.exec(`CREATE TRIGGER fail_day BEFORE INSERT ON ecology_garden_days WHEN NEW.day=5
    BEGIN SELECT RAISE(ABORT,'fixture-day-failed'); END;`);
  const prior = world.clockState();
  assert.throws(() => world.advance(), /fixture-day-failed/u);
  assert.deepEqual(world.clockState(), prior);
  assert.equal(garden.clock(), 3 * DAY);
  assert.equal(climate.latest().day, 4);
  db.exec("DROP TRIGGER fail_day");
  assert.equal(world.advance().backlogged, true);
  assert.equal(world.advance().backlogged, false);
  assert.equal(garden.clock(), 5 * DAY);
  assert.equal(climate.latest().day, 6);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM ecology_garden_windows").get().n,
    0,
  );
  assert.equal(world.advance().processed, 0);
  running = false;
  now += DAY;
  assert.equal(world.advance().processed, 0);
  assert.equal(garden.clock(), 5 * DAY);
});

test("native garden uses one world database for plots, journal, receipts and elapsed days", (t) => {
  let now = 0;
  const world = new WorldKernel(":memory:", { create: true, clock: () => now });
  t.after(() => world.close());
  world.initialize();
  const { db } = world;
  db.exec(
    "CREATE TABLE habitat_residents(agent_id TEXT PRIMARY KEY,generation TEXT NOT NULL,active INTEGER NOT NULL)",
  );
  const garden = createCultivatedGardenService(world);
  t.after(() => garden.syncClock(now, false, false));
  const settings = defaultGardenSettings();
  settings.weather = fixedWeather();
  settings.events.rate = 0;
  garden.initialize(now, settings);
  garden.syncClock(now, true, false);
  const actor = { kind: "admin", id: "admin" };
  const request = {
    requestId: "native-plant-clover",
    action: { kind: "plant", plot: 1, cropId: "clover" },
  };
  const planted = garden.act(now, actor, request);
  assert.equal(garden.act(now, actor, request).replayed, true);
  assert.equal(garden.snapshot(now, true).plots[0].plant.id, planted.plantId);
  now += DAY;
  world.advance();
  assert.equal(garden.snapshot(now, true).clock, DAY);
  assert.ok(
    db.prepare("SELECT count(*) AS n FROM history_garden_facts").get().n > 0,
  );
  assert.deepEqual(
    db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'garden_*'",
      )
      .all(),
    [],
  );
});
