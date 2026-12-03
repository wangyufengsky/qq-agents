// @ts-check
import { CHAMOMILE, neighborBuffs } from "../home/garden-rules.mjs";
import { projectPlant } from "./ecology-cultivated.mjs";

/** @typedef {import("../home/garden-service.mjs").Plot} Plot */
/** @typedef {import("../home/garden-rules.mjs").Plant} Plant */
/** @typedef {import("../home/garden-weather.mjs").WeatherEntry} Weather */
/** @typedef {{
 * growth?:(plot:number,previous:Plant,next:Plant,before:number,after:number,clock:number,clockPerGrowth:number)=>void,
 * after?:(plot:number,previous:Plant,next:Plant,plots:Plot[],plantAt:(entry:Plot,clock:number)=>Plant|null)=>void
 * }} Effects */

/** Project one interval with fixed ambient conditions. The calendar supplies
 * weather boundaries and the owning history service handles side effects.
 * @param {Plot[]} plots @param {number} elapsed @param {Weather} weather
 * @param {{slow:number,pausedPlot?:number}} options @param {Effects} [effects]
 * @returns {Plot[]}
 */
export function projectCultivatedPlots(
  plots,
  elapsed,
  weather,
  { slow, pausedPlot },
  effects = {},
) {
  // Protection starts at the exact maturity crossing, even after a long offline jump.
  let until = elapsed;
  for (const { id, plant, sheltered } of plots) {
    if (
      id === pausedPlot ||
      plant?.cropId !== CHAMOMILE ||
      plant.status !== "growing" ||
      plant.settledAt >= until
    )
      continue;
    const preview = projectPlant(
      plant,
      until,
      weather,
      sheltered,
      slow,
      undefined,
      neighborBuffs({ plots }, id).length > 0,
    );
    if (preview.maturedAt !== undefined && preview.status === "mature")
      until = Math.max(plant.settledAt + 0.001, preview.maturedAt);
  }
  until = Math.min(elapsed, until);
  const projected = plots.map((entry) => {
    const original = entry.plant;
    if (!original || original.settledAt >= until) return entry;
    const plant =
      pausedPlot === entry.id && original.status === "growing"
        ? { ...original, settledAt: until }
        : projectPlant(
            original,
            until,
            weather,
            entry.sheltered,
            slow,
            (before, after, clock, clockPerGrowth, projected) =>
              effects.growth?.(
                entry.id,
                original,
                projected,
                before,
                after,
                clock,
                clockPerGrowth,
              ),
            neighborBuffs({ plots }, entry.id).length > 0,
          );
    effects.after?.(entry.id, original, plant, plots, (neighbor, clock) =>
      neighbor.plant && neighbor.id !== pausedPlot
        ? projectPlant(
            neighbor.plant,
            clock,
            weather,
            neighbor.sheltered,
            slow,
            undefined,
            neighborBuffs({ plots }, neighbor.id).length > 0,
          )
        : neighbor.plant,
    );
    return { ...entry, plant };
  });
  return until < elapsed
    ? projectCultivatedPlots(
        projected,
        elapsed,
        weather,
        { slow, pausedPlot },
        effects,
      )
    : projected;
}
