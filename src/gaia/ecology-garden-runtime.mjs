// @ts-check
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { GardenService } from "../home/garden-service.mjs";
import { WorldGardenJournal } from "../home/garden-journal.mjs";
import { gardenHistorySchema } from "./garden-history.mjs";
import { installCultivatedCalendarQueue } from "./ecology-calendar-queue.mjs";
import { CultivatedGardenClimate } from "./ecology-garden-climate.mjs";
import { activeHabitatGardenResidents } from "./ecology-garden-residents.mjs";
import { cultivatedGardenCommandsSchema } from "./ecology-plot-store.mjs";
import { initializeGardenRuleTables } from "./ecology-rule-schema.mjs";
import { bindNativeGardenTables } from "./ecology-rule-tables.mjs";
import { CultivatedGardenState } from "./ecology-garden-state.mjs";

/**
 * Attach the same gardener-facing calendar to the world rules. The caller
 * supplies the complete, migrated effect services before opening the world.
 * @param {import("./kernel.mjs").WorldKernel} world
 * @param {import("../home/garden-calendar.mjs").GardenCalendar} calendar
 * @param {()=>boolean} online
 */
export function attachCultivatedGardenCalendar(world, calendar, online) {
  if (calendar.db !== world.db) throw Error("GAIA_RULE_STATE_INVALID");
  const state = new CultivatedGardenState(world.db);
  world.bindCultivatedCalendar({
    running: online,
    settle: ({ activeMs, wallMs, worldMs }) => {
      const apply = () => {
        const committed = state.load();
        if (!committed) throw Error("GARDEN_NOT_INITIALIZED");
        calendar.advance(committed, activeMs, wallMs);
        state.checkpoint(committed, activeMs);
      };
      if (calendar.journal instanceof WorldGardenJournal)
        calendar.journal.withWorldTime(worldMs, apply);
      else apply();
    },
  });
}

/** The production service after cutover and on new worlds. All port checks
 * bind to one connection before recurring reads or writes can start.
 * @param {import("./kernel.mjs").WorldKernel} world
 */
export function createCultivatedGardenService(world) {
  const { db } = world;
  bindNativeGardenTables(db);
  const store = {
    db,
    /** @template T @param {()=>T} apply */
    transaction(apply) {
      return db.isTransaction ? apply() : withImmediateTransaction(db, apply);
    },
  };
  const garden = store.transaction(() => {
    const previousGarden = db
      .prepare("SELECT 1 FROM ecology_garden WHERE id=1")
      .get();
    db.exec(cultivatedGardenCommandsSchema + gardenHistorySchema);
    initializeGardenRuleTables(db, { seed: !previousGarden });
    installCultivatedCalendarQueue(db);
    const journal = new WorldGardenJournal(db);
    return new GardenService(
      store,
      undefined,
      () => activeHabitatGardenResidents(db),
      new CultivatedGardenState(db),
      new CultivatedGardenClimate(db),
      { world, journal },
    );
  });
  attachCultivatedGardenCalendar(
    world,
    garden.calendar,
    () => garden.runtimeActive,
  );
  return garden;
}
