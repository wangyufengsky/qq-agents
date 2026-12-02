// @ts-check
import { defaultWeather } from "../home/garden-weather.mjs";

/** @typedef {import("../home/garden-rules.mjs").Plant} Plant */

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const hydrangea = "hydrangea";

export const lightDefaults = {
  sun: { high: 1.25, medium: 1, low: 0.75 },
  neutral: { high: 1, medium: 1, low: 0.85 },
  shade: { high: 0.8, medium: 1, low: 1.15 },
};

export const gardenVariants = /** @type {const} */ ({
  rain_blue: "雨蓝绣球",
  sun_pink: "晴粉绣球",
  mist_lilac: "雾紫绣球",
});

/** @param {Plant} plant */
function rawQualityScore(plant) {
  const { crop, rules } = plant;
  const fertilizer = crop.fertilizer
    ? (rules.fertilizerBonus * plant.fertilizer) / crop.fertilizer
    : 0;
  return (
    rules.baseQuality +
    fertilizer -
    (rules.dryQualityLoss * plant.low) / 24 -
    (plant.floodLoss ?? 0) +
    (plant.qualityAdjustment ?? 0)
  );
}

/** @param {number} value */
function clampScore(value) {
  return Math.min(100, Math.max(0, value));
}

/** @param {Plant} plant @param {number} amount */
export function adjustPlantQuality(plant, amount) {
  if (!amount) return 0;
  const raw = rawQualityScore(plant);
  const before = clampScore(raw);
  const after = clampScore(before + amount);
  plant.qualityAdjustment = (plant.qualityAdjustment ?? 0) + after - raw;
  return after - before;
}

/** @param {Plant} plant */
export function qualityOf(plant) {
  const { rules } = plant;
  const score = clampScore(rawQualityScore(plant));
  return score >= rules.perfectQuality
    ? "perfect"
    : score >= rules.fineQuality
      ? "fine"
      : "ordinary";
}

/** @param {Plant} plant @param {number} clock */
function maturePlant(plant, clock) {
  plant.status = "mature";
  plant.maturedAt = clock;
  plant.quality = qualityOf(plant);
  if (plant.cropId !== hydrangea) return;
  const rain = plant.rainHours ?? 0;
  const sun = plant.sunHours ?? 0;
  const total = plant.weatherHours ?? rain + sun;
  plant.variant =
    total > 0 && rain / total >= 0.55
      ? "rain_blue"
      : total > 0 && sun / total >= 0.55
        ? "sun_pink"
        : "mist_lilac";
  plant.variantName = gardenVariants[plant.variant];
}

/** @param {Plant} plant @param {WeatherEntry} weather @param {boolean} sheltered @param {number} clock @param {number} hours */
function trackHydrangeaWeather(plant, weather, sheltered, clock, hours) {
  if (plant.cropId !== hydrangea || hours <= 0) return;
  const rain =
    !sheltered && (weather.kind === "drizzle" || weather.kind === "storm");
  const day = Math.floor(clock / DAY) + 1;
  plant.weatherHours =
    (plant.weatherHours ?? (plant.rainHours ?? 0) + (plant.sunHours ?? 0)) +
    hours;
  if (rain) plant.rainHours = (plant.rainHours ?? 0) + hours;
  if (weather.kind === "sun") plant.sunHours = (plant.sunHours ?? 0) + hours;
  if (rain && weather.kind === "drizzle" && plant.drizzleBonusDay !== day) {
    adjustPlantQuality(plant, 5);
    plant.drizzleBonusDay = day;
  }
}

/** @param {Plant} plant @param {number} hours */
export function grantGrowth(plant, hours) {
  const before = plant.growth;
  plant.growth = Math.min(plant.crop.hours, before + hours);
  if (plant.growth === plant.crop.hours) maturePlant(plant, plant.settledAt);
  return plant.growth - before;
}

/** @typedef {import("../home/garden-weather.mjs").WeatherEntry} WeatherEntry */
const cloud = defaultWeather.entries.cloud;
const shelteredLight = /** @type {const} */ ({
  high: "medium",
  medium: "low",
  low: "low",
});

/** @param {Plant} plant @param {WeatherEntry} weather @param {boolean} sheltered @param {boolean} [guarded] */
export function moistureRate(plant, weather, sheltered, guarded = false) {
  const demand =
    guarded && weather.kind === "sun" ? weather.demand * 0.85 : weather.demand;
  return ((sheltered ? 0 : weather.rain) - plant.crop.dailyWater * demand) / 24;
}

/** @param {Plant} original @param {number} elapsed @param {WeatherEntry} [weather] @param {boolean} [sheltered] @param {number} [growthMultiplier] @param {(before:number,after:number,clock:number,clockPerGrowth:number,plant:Plant)=>void} [onGrowth] @param {boolean} [guarded] */
export function projectPlant(
  original,
  elapsed,
  weather = cloud,
  sheltered = false,
  growthMultiplier = 1,
  onGrowth,
  guarded = false,
) {
  if (original.status !== "growing" || elapsed < original.settledAt)
    return original;
  const plant = { ...original };
  const flooded = weather.kind === "storm" && !sheltered;
  if (flooded) {
    plant.water = 100;
    plant.dry = 0;
  }
  const rate = flooded ? 0 : moistureRate(plant, weather, sheltered, guarded);
  const light = sheltered ? shelteredLight[weather.light] : weather.light;
  const lightGrowth =
    plant.crop.lightRates?.[light] ?? lightDefaults[plant.crop.light][light];
  const { lowWater, dryHours } = plant.rules;
  const gentle = plant.rules.careMode === "gentle";
  const outdoorGrowth = flooded && gentle ? 0 : weather.outdoorGrowth;
  const weatherGrowth =
    lightGrowth *
    (sheltered ? 1 : outdoorGrowth) *
    (guarded ? (1 + growthMultiplier) / 2 : growthMultiplier);
  let remaining = (elapsed - plant.settledAt) / HOUR;
  // Exact threshold crossings keep incremental actions and lazy reads equivalent.
  while (remaining > 0 && plant.status === "growing") {
    const wet =
      plant.water > lowWater || (plant.water === lowWater && rate >= 0);
    const watered = plant.water > 0 || rate > 0;
    const growthRate = weatherGrowth * (wet ? 1 : watered ? 0.5 : 0);
    const boundary = rate > 0 || wet ? lowWater : 0;
    const untilBoundary =
      (rate > 0 && plant.water < lowWater) ||
      (rate < 0 && plant.water > boundary)
        ? (boundary - plant.water) / rate
        : Infinity;
    const untilMature = growthRate
      ? (plant.crop.hours - plant.growth) / growthRate
      : Infinity;
    const untilWithered = watered || gentle ? Infinity : dryHours - plant.dry;
    const time = Math.min(remaining, untilBoundary, untilMature, untilWithered);
    const before = plant.growth;
    const clock = elapsed - remaining * HOUR;
    trackHydrangeaWeather(plant, weather, sheltered, clock, time);
    plant.growth += time * growthRate;
    if (!wet && !gentle) plant.low += time;
    plant.dry = watered ? 0 : plant.dry + time;
    plant.water =
      time === untilBoundary
        ? boundary
        : Math.min(100, Math.max(0, plant.water + rate * time));
    remaining -= time;
    if (time === untilMature) {
      plant.growth = plant.crop.hours;
      maturePlant(plant, elapsed - remaining * HOUR);
    } else if (time === untilWithered) {
      plant.status = "withered";
      plant.witheredReason = "drought";
    }
    if (growthRate && time > 0)
      onGrowth?.(before, plant.growth, clock, HOUR / growthRate, plant);
  }
  plant.settledAt = elapsed - remaining * HOUR;
  return plant;
}

/** @param {Plant} plant @param {WeatherEntry} weather @param {boolean} sheltered */
export function closePlantDay(plant, weather, sheltered) {
  if (plant.status !== "growing" || plant.rules.careMode === "gentle")
    return plant;
  const storm = !sheltered && weather.kind === "storm";
  const drizzle =
    !sheltered &&
    weather.kind === "drizzle" &&
    plant.cropId !== hydrangea &&
    (plant.crop.rainSensitive ?? plant.cropId === "strawberry");
  const floodDays = storm ? (plant.floodDays ?? 0) + 1 : 0;
  const floodLoss =
    (plant.floodLoss ?? 0) + (storm || drizzle ? weather.qualityLoss : 0);
  return {
    ...plant,
    floodDays,
    floodLoss,
    ...(floodDays >= plant.crop.floodDays && {
      status: /** @type {const} */ ("withered"),
      witheredReason: /** @type {const} */ ("flood"),
    }),
  };
}
