// @ts-check
import { randomUUID } from "node:crypto";

/** @typedef {import("../home/garden-rules.mjs").Plant} Plant */
/** @typedef {import("../home/garden-rules.mjs").Crop} Crop */

/**
 * A held seed and a direct purchase are mutually exclusive outcomes. The
 * caller settles the chosen outcome with its inventory authority.
 * @param {Crop} crop
 * @param {number} seeds
 * @param {number|undefined} quote
 */
export function seedPriceForPlanting(crop, seeds, quote) {
  if (!crop.enabled) throw Error("GARDEN_SEED_UNAVAILABLE");
  if (seeds > 0) return undefined;
  if (!crop.market || (quote === undefined && crop.seedPrice !== 0))
    throw Error("GARDEN_SEED_UNAVAILABLE");
  if ((quote ?? 0) !== crop.seedPrice) throw Error("GARDEN_PRICE_CHANGED");
  return crop.seedPrice;
}

/**
 * @param {{cropId:string,crop:Crop,actorId:string,at:number,activeMs:number,rules:Plant["rules"]}} input
 * @returns {Plant}
 */
export function sowCultivatedPlant({
  cropId,
  crop,
  actorId,
  at,
  activeMs,
  rules,
}) {
  return {
    id: randomUUID(),
    cropId,
    actorId,
    plantedAt: at,
    sownClock: activeMs,
    settledAt: activeMs,
    water: rules.startingWater,
    growth: 0,
    dry: 0,
    low: 0,
    fertilizer: 0,
    status: "growing",
    quality: null,
    crop,
    rules,
  };
}

/** @param {Plant} plant */
export function waterCultivatedPlant(plant) {
  if (plant.status !== "growing") throw Error("GARDEN_PLANT_STATE");
  if (plant.water >= 100) throw Error("GARDEN_WATER_FULL");
  plant.water = Math.min(100, plant.water + plant.rules.watering);
  plant.dry = 0;
}

/** @param {Plant} plant */
export function checkCultivatedFertilizer(plant) {
  if (plant.status !== "growing") throw Error("GARDEN_PLANT_STATE");
  if (plant.fertilizer >= plant.crop.fertilizer)
    throw Error("GARDEN_FERTILIZER_FULL");
}

/** @param {Plant} plant @param {number} activeMs */
export function cultivatedHarvestState(plant, activeMs) {
  if (plant.status !== "mature" || !plant.quality)
    throw Error("GARDEN_PLANT_STATE");
  const harvestCount = (plant.harvestCount ?? 0) + 1;
  const maxHarvests = plant.crop.maxHarvests ?? 1;
  const regrowing = harvestCount < maxHarvests;
  const next = regrowing
    ? /** @type {Plant} */ ({
        ...plant,
        harvestCount,
        settledAt: activeMs,
        growth: plant.crop.hours * 0.5,
        maturedAt: undefined,
        status: "growing",
        quality: null,
      })
    : null;
  return { harvestCount, maxHarvests, regrowing, next, quality: plant.quality };
}
