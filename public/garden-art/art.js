// @ts-check
import { gardenStageAt, gardenStageLabel } from "./stages.js";
import { gardenGifts, isGardenMerchantGift } from "./gifts.js";

export { gardenGifts };

export const cropArtIds = [
  "clover",
  "radish",
  "sunflower",
  "mint",
  "strawberry",
  "moonflower",
  "catnip",
  "mistbell",
  "hydrangea",
  "tomato",
  "succulent",
  "chamomile",
  "sunberry",
  "four_leaf_clover",
  "morning-glory",
  "rattle-pea",
  "balsam",
  "lambs-ear",
  "perilla",
  "sweet-corn",
  "pocket-pumpkin",
  "drift-gourd",
  "paper-moon",
  "echo-tuberose",
];
const stages = ["seedling", "growing", "mature", "withered"];
const weatherKinds = ["sun", "cloud", "drizzle", "storm"];
const eventKinds = [
  "merchant",
  "thief",
  "visitor",
  "cat",
  "aphids",
  "blessing",
  "weather-flip",
  "twin",
  "sketch",
  "mystery-box",
];
const eventIcons = new Map([
  ["rain-merchant", "merchant"],
  ["sunny-market", "merchant"],
  ["clearance-oldman", "merchant"],
  ["banquet-buyer", "merchant"],
  ["fox-thief", "thief"],
  ["hedgehog-thief", "thief"],
  ["stray-cat", "cat"],
  ["aphid-squad", "aphids"],
  ["nuisance", "cat"],
  ["weather_flip", "weather-flip"],
  ["weather-blunder", "weather-flip"],
  ["twin-fruit", "twin"],
  ["harvest_bonus", "twin"],
  ["sketch-contest", "sketch"],
  ["mystery_box", "mystery-box"],
  ["mystery-seed-bag", "mystery-box"],
  ...[
    "meteor-shower",
    "morning-dew",
    "firefly-concert",
    "golden-earthworm",
  ].map((id) => /** @type {[string,string]} */ ([id, "blessing"])),
  ...[
    "sparrow-visitor",
    "wind-moonflower",
    "gardener-aid",
    "snail-express",
  ].map((id) => /** @type {[string,string]} */ ([id, "visitor"])),
]);
const artwork = new Set([
  "paper.webp",
  "plant-seedling.webp",
  "supply-fertilizer.webp",
  "gift-wrapped.webp",
  ...Object.keys(gardenGifts)
    .filter(isGardenMerchantGift)
    .map((id) => "gift-" + id + ".webp"),
  ...["normal", "low", "saturated"].map((soil) => `soil-${soil}.webp`),
  "shelter-back.webp",
  "shelter-front.webp",
  ...cropArtIds.flatMap((cropId) =>
    stages.map((stage) => `plant-${cropId}-${stage}.webp`),
  ),
  ...weatherKinds.map((kind) => `weather-${kind}.webp`),
  ...eventKinds.map((kind) => `event-${kind}.webp`),
]);

/** @param {string} file */
export const isGardenArtImage = (file) => artwork.has(file);
/** @param {string} file */
export const isGardenArtResource = (file) =>
  file === "art.js" ||
  file === "gifts.js" ||
  file === "workspace.js" ||
  file === "journal.js" ||
  file === "stages.js" ||
  file === "art.css" ||
  isGardenArtImage(file);

/** @typedef {{file:string, layer:"soil"|"rear"|"plant"|"roof", size?:number}} Layer */
/** @typedef {{cropId:string,status:string,growth:number,variantName?:string,crop:{name:string,hours:number},water:number,rules:{lowWater:number}}} Plant */

/** Keep the visible plant state stable between changes in stage or soil moisture.
 * @param {Plant} plant
 */
export function gardenPlantSnapshot(plant) {
  return {
    cropId: plant.cropId,
    name: plant.variantName || plant.crop.name,
    status: plant.status,
    stage: gardenStageAt(plant),
    soil:
      plant.water < plant.rules.lowWater
        ? "low"
        : plant.water === 100
          ? "saturated"
          : "normal",
  };
}

/** @type {Record<string, {art:string,size:number}>} */
const plantStages = {
  planted: { art: "seedling", size: 17 },
  sprouted: { art: "seedling", size: 17 },
  developed: { art: "growing", size: 23 },
  mature: { art: "mature", size: 26 },
  withered: { art: "withered", size: 23 },
};

/** @param {ReturnType<typeof gardenPlantSnapshot>} plant */
export function gardenPlantArt({ cropId, name, stage, soil }) {
  const { art, size } = plantStages[stage];
  const file =
    stage === "planted" || !cropArtIds.includes(cropId)
      ? "plant-seedling.webp"
      : `plant-${cropId}-${art}.webp`;
  return {
    file,
    size,
    soil,
    label: {
      name,
      stage: gardenStageLabel(cropId, stage),
      moisture: { low: "缺水", saturated: "水分饱和", normal: "" }[soil],
    },
  };
}

/** @param {{plant?:Plant|null, sheltered:boolean}} plot @returns {Layer[]} */
export function gardenLayers({ plant, sheltered }) {
  const appearance = plant && gardenPlantArt(gardenPlantSnapshot(plant));
  /** @type {Layer[]} */
  const layers = [
    {
      file: `soil-${appearance ? appearance.soil : "normal"}.webp`,
      layer: "soil",
    },
  ];
  if (sheltered) layers.push({ file: "shelter-back.webp", layer: "rear" });
  if (appearance)
    layers.push({
      file: appearance.file,
      layer: "plant",
      size: appearance.size,
    });
  if (sheltered) layers.push({ file: "shelter-front.webp", layer: "roof" });
  return layers;
}

/** @param {{kind:string,id?:string,effect?:{effect?:string}|unknown}} event */
export function gardenEventArtId(event) {
  const id = event.id?.split(":").at(-1) ?? "";
  if (eventIcons.has(id)) return id;
  const variant =
    event.effect && typeof event.effect === "object" && "effect" in event.effect
      ? event.effect.effect
      : null;
  return typeof variant === "string" && eventKinds.includes(variant)
    ? variant
    : event.kind;
}

/** @param {"weather"|"event"|"gift"|"crop"|"supply"} group @param {string} kind */
export function gardenIconFile(group, kind) {
  if (group === "gift")
    return Object.hasOwn(gardenGifts, kind)
      ? isGardenMerchantGift(kind)
        ? `gift-${kind}.webp`
        : "gift-wrapped.webp"
      : null;
  if (group === "crop")
    return cropArtIds.includes(kind) ? "plant-" + kind + "-mature.webp" : null;
  if (group === "supply")
    return kind === "fertilizer" ? "supply-fertilizer.webp" : null;
  if (group === "event") kind = eventIcons.get(kind) ?? kind;
  const kinds = group === "weather" ? weatherKinds : eventKinds;
  return kinds.includes(kind) ? `${group}-${kind}.webp` : null;
}

// The HTTP server sets this to the current build's asset query.
const bundledArtQuery = "";

/** @param {string} file */
export function gardenArtUrl(file) {
  return new URL(file + bundledArtQuery, import.meta.url).href;
}

/** @param {Layer[]} layers @param {(file:string)=>string|undefined} [url] */
export function gardenArtMarkup(layers, url = gardenArtUrl) {
  const images = layers
    .map(({ file, layer, size }) => {
      const src = url(file);
      return src
        ? `<img class="garden-art-layer garden-art-${layer}"${size ? ` data-size="${size}"` : ""} src="${src}" alt="" draggable="false">`
        : "";
    })
    .join("");
  return images
    ? `<span class="garden-art-plot" aria-hidden="true">${images}</span>`
    : "";
}

/** @param {"weather"|"event"|"gift"|"crop"|"supply"} group @param {string} kind @param {(file:string)=>string|undefined} [url] */
export function gardenIconMarkup(group, kind, url = gardenArtUrl) {
  const file = gardenIconFile(group, kind);
  const src = file && url(file);
  return src
    ? `<img class="garden-art-icon" src="${src}" alt="" draggable="false">`
    : "";
}

/** @param {Element} root */
export function hideFailedGardenArt(root) {
  root.addEventListener(
    "error",
    (event) => {
      const img = /** @type {HTMLImageElement|null} */ (event.target);
      if (img?.matches?.(".garden-art-layer, .garden-art-icon")) img.remove();
    },
    true,
  );
}

/** @param {ReturnType<typeof gardenPlantSnapshot>|null} plant */
export function gardenPlotStatus(plant) {
  if (!plant) return "可播种";
  if (plant.status === "mature") return "可收成";
  if (plant.status === "withered") return "已枯萎";
  return plant.soil === "low" ? "缺水" : "生长中";
}

/** @param {number} amount */
export function gardenBalanceMarkup(amount) {
  const formatted = amount.toLocaleString("zh-CN");
  return `<span class="garden-coins"><span class="garden-coin-icon" aria-hidden="true">✦</span><span><small>公共金币</small><strong>${formatted}</strong></span></span>`;
}
