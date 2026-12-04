// @ts-check
import {
  gardenEventArtId,
  isGardenArtImage,
} from "../../public/garden-art/art.js";
import {
  gardenCropStages,
  gardenStageAt,
} from "../../public/garden-art/stages.js";
import { PAPER_MOON } from "./garden-rules.mjs";

/** @typedef {import("./garden-rules.mjs").Plant} Plant */
/** @typedef {import("./garden-rules.mjs").Settings} Settings */

const kinds = {
  blessing: { option: "地块祝福", label: "花园祝福" },
  nuisance: { option: "捣蛋来客", label: "捣蛋事件" },
  weather_flip: { option: "天气反转", label: "天气变化" },
  harvest_bonus: { option: "收获与写生", label: "园艺奖励" },
  mystery_box: { option: "周末盲盒", label: "种子盲盒" },
  merchant: { option: "流浪商人", label: "商人来访" },
  thief: { option: "小偷", label: "捣蛋事件" },
  visitor: { option: "幸运访客", label: "花园访客" },
  choice: { option: "花园抉择", label: "花园抉择" },
  story: { option: "花园小景", label: "花园小景" },
  explorer: { option: "花园探索", label: "花园探索" },
  table: { option: "花园小聚", label: "花园小聚" },
  memory: { option: "花园现场记忆", label: "花园现场记忆" },
};
const harvestStages = /** @type {Record<string, Record<string, string>>} */ ({
  "sweet-corn": { tender: "嫩棒", dry: "干棒" },
  "pocket-pumpkin": { tender: "嫩瓜", hard: "硬壳" },
  "drift-gourd": { tender: "嫩葫芦", floating: "可漂流" },
  [PAPER_MOON]: { bloom: "正开花", green: "青荚", silver: "银荚" },
});

const effectCopy = /** @type {Record<string,string>} */ ({
  cat: "日终仍未哄走时，它会撤掉一座现有的棚。",
  aphids: "虫害期间生长减慢，日终仍未除虫时会损失品质。",
  meteor: "流星划过时，生长中的作物获得成长与品质加成。",
  dew: "清晨的露水滋润了田间的幼苗。",
  firefly: "喜阴植物沐浴在萤火虫的微光里。",
  sketch: "让不同的作物同时出现在花圃里，达标后可领奖。",
});

/** @param {string} id */
function cropAppearance(id) {
  return {
    art: isGardenArtImage(`plant-${id}-mature.webp`) ? id : "generic",
    stages: gardenCropStages(id),
    harvestStages: Object.hasOwn(harvestStages, id) ? harvestStages[id] : {},
  };
}

/** @param {Pick<Settings, "crops" | "events">} settings */
export function gardenCatalog(settings) {
  return {
    crops: Object.fromEntries(
      Object.entries(settings.crops).map(([id, crop]) => [
        id,
        { name: crop.name, ...cropAppearance(id) },
      ]),
    ),
    events: Object.fromEntries(
      Object.entries(settings.events.entries).map(([id, entry]) => [
        id,
        {
          name: entry.name,
          ...gardenEventPresentation({ ...entry, id, kind: entry.effect.kind }),
        },
      ]),
    ),
    eventKinds: Object.fromEntries(
      Object.entries(kinds).map(([id, kind]) => [id, kind.option]),
    ),
  };
}

/** Project the visible plant state without exact water or progress values.
 * @param {Plant} plant
 */
export function gardenPlantSnapshot(plant) {
  const { art, stages } = cropAppearance(plant.cropId);
  const stage = gardenStageAt(plant);
  return {
    cropId: plant.cropId,
    name: plant.variantName || plant.crop.name,
    status: plant.status,
    stage,
    stageLabel: stages[stage],
    art,
    soil: /** @type {"low"|"saturated"|"normal"} */ (
      plant.water < plant.rules.lowWater
        ? "low"
        : plant.water === 100
          ? "saturated"
          : "normal"
    ),
  };
}

/** @param {{id:string,kind:keyof typeof kinds,description?:string,effect?:unknown}} event */
export function gardenEventPresentation(event) {
  const variant =
    event.effect &&
    typeof event.effect === "object" &&
    "effect" in event.effect &&
    typeof event.effect.effect === "string"
      ? event.effect.effect
      : "";
  return {
    art: gardenEventArtId(event),
    label: kinds[event.kind].label,
    description: event.description ?? effectCopy[variant],
  };
}
