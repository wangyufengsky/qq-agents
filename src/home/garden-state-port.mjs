// @ts-check
import { defaultWeather } from "./garden-weather.mjs";
import { legacyEvents } from "./garden-event-rules.mjs";
import { withExpandedCrops } from "./garden-rules.mjs";

/** @typedef {import("./garden-rules.mjs").Settings} Settings */

/** Normalize the old settings shape before applying or importing its rules.
 * @param {ReturnType<typeof JSON.parse>} saved @returns {Settings}
 */
export function normalizeSavedGardenSettings(saved) {
  return {
    roles: {},
    giftBudgets: { total: 0, roles: {} },
    giftBudgetGenerations: {},
    delegationHours: 24,
    weather: defaultWeather,
    events: legacyEvents,
    careMode: "classic",
    ...saved,
    crops: withExpandedCrops(saved.crops),
  };
}
