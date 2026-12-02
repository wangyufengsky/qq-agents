// @ts-check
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
    settle: ({ activeMs, wallMs }) => {
      const committed = state.load();
      if (!committed) throw Error("GARDEN_NOT_INITIALIZED");
      calendar.advance(committed, activeMs, wallMs);
      state.checkpoint(committed, activeMs);
    },
  });
}
