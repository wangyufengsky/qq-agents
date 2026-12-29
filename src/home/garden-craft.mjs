// @ts-check
import { z } from "zod";
import { gardenGifts } from "../../public/garden-art/gifts.js";

/** @typedef {import("./garden-rules.mjs").HarvestMeta} HarvestMeta */
/** @typedef {{id:string,cropId:string,quality:string,plantId?:string,leafShape?:string,meta?:HarvestMeta}} Lot */
/** @typedef {{cropId:string,cropName:string,quality:string,plantId?:string,maturedDay?:number,carers?:string[],leafShape?:string} & HarvestMeta} Ingredient */
/** @typedef {{kind:string,id:string,name:string}} CraftMaker */
/** @typedef {{recipeId:string,ingredients:(Ingredient & {maker?:string,makerRef?:CraftMaker,color?:string})[],makers?:string[],makerRefs?:CraftMaker[],mothMark?:boolean,portions?:number}} CraftMeta */
/** @typedef {{price:number,count:number,crops:string[],quality?:string,facility?:true,leaf?:true,stage?:HarvestMeta["harvestStage"],print?:true,requirements:string[]}} Recipe */

const flowers = [
  "sunflower",
  "moonflower",
  "catnip",
  "mistbell",
  "hydrangea",
  "chamomile",
  "morning-glory",
  "balsam",
];

/** @type {Record<string,Recipe>} */
const recipes = {
  "craft-pressed-flower": {
    price: 10,
    count: 1,
    crops: flowers,
    quality: "perfect",
    requirements: ["1 份完美品质的花类收成"],
  },
  "craft-lambs-ear-bookmark": {
    price: 10,
    count: 1,
    crops: ["lambs-ear"],
    leaf: true,
    requirements: ["1 份带完整绒叶的绒耳草收成"],
  },
  "craft-paper-moon-string": {
    price: 12,
    count: 1,
    crops: ["paper-moon"],
    stage: "silver",
    requirements: ["1 份成熟的纸月花银荚"],
  },
  "craft-perilla-print": {
    price: 10,
    count: 1,
    crops: ["perilla"],
    print: true,
    requirements: ["1 份保有双面印纹的晚霞紫苏"],
  },
  "craft-roasted-corn": {
    price: 8,
    count: 1,
    crops: ["sweet-corn"],
    stage: "tender",
    requirements: ["1 份奶油甜玉米嫩穗"],
  },
  "craft-corn-rattle": {
    price: 12,
    count: 1,
    crops: ["sweet-corn"],
    stage: "dry",
    requirements: ["1 份干熟的第二穗奶油甜玉米"],
  },
  "craft-pumpkin-lantern": {
    price: 14,
    count: 1,
    crops: ["pocket-pumpkin"],
    stage: "hard",
    requirements: ["1 份适合雕刻的硬皮口袋南瓜"],
  },
  "craft-strawberry-jam": {
    price: 12,
    count: 1,
    crops: ["strawberry", "sunberry"],
    requirements: ["1 份奶油草莓或蜜糖太阳莓"],
  },
  "craft-mint-tea": {
    price: 8,
    count: 1,
    crops: ["mint"],
    requirements: ["1 份薄荷收成"],
  },
  "craft-chamomile-sachet": {
    price: 12,
    count: 1,
    crops: ["chamomile"],
    requirements: ["1 份晚风洋甘菊收成"],
  },
  "craft-flower-bouquet": {
    price: 18,
    count: 2,
    crops: flowers,
    facility: true,
    requirements: ["2 份不同品种的花类收成"],
  },
  "craft-mistbell-jar": {
    price: 20,
    count: 1,
    crops: ["mistbell"],
    facility: true,
    requirements: ["1 份星雾铃收成"],
  },
};

export const gardenRecipeId = z.enum(
  /** @type {[string,...string[]]} */ (Object.keys(recipes)),
);

/** @param {Recipe} recipe @param {Lot} lot */
function accepts(recipe, lot) {
  return (
    recipe.crops.includes(lot.cropId) &&
    (!recipe.quality || lot.quality === recipe.quality) &&
    (!recipe.leaf || !!lot.leafShape) &&
    (!recipe.stage || lot.meta?.harvestStage === recipe.stage) &&
    (!recipe.print || !!(lot.meta?.leafFront && lot.meta.leafBack))
  );
}

/** @param {Lot[]} lots @param {boolean} hasRack */
export function gardenCraftRecipesFromLots(lots, hasRack) {
  return Object.entries(recipes).map(([id, recipe]) => {
    const gift = gardenGifts[/** @type {keyof typeof gardenGifts} */ (id)];
    const locked = Boolean(recipe.facility && !hasRack);
    const available = locked ? [] : lots.filter((lot) => accepts(recipe, lot));
    const picked = [
      ...new Map(available.map((lot) => [lot.cropId, lot.id])).values(),
    ].slice(0, recipe.count);
    const ready = picked.length === recipe.count;
    return {
      id,
      name: gift.name,
      price: hasRack ? recipe.price / 2 : recipe.price,
      usable: gift.usable,
      locked,
      ready,
      ingredientCount: recipe.count,
      requirements: locked ? ["需要干花晾晒架"] : recipe.requirements,
      harvestIds: available.map(({ id }) => id),
      suggestedHarvestIds: ready ? picked : [],
    };
  });
}

/** @param {{recipeId:string, harvestIds:string[],price:number}} action
 * @param {boolean} hasRack @param {Lot[]} available @param {(lot:Lot)=>Ingredient} describe */
export function prepareGardenCraftFromLots(
  action,
  hasRack,
  available,
  describe,
) {
  const recipe = recipes[action.recipeId];
  if (!recipe || (recipe.facility && !hasRack))
    throw Error("GARDEN_RECIPE_LOCKED");
  const price = hasRack ? recipe.price / 2 : recipe.price;
  if (action.price !== price) throw Error("GARDEN_PRICE_CHANGED");
  const lots = new Map(available.map((row) => [row.id, row]));
  const picked = action.harvestIds.flatMap((id) => {
    const lot = lots.get(id);
    return lot && accepts(recipe, lot) ? [lot] : [];
  });
  if (
    action.harvestIds.length !== recipe.count ||
    picked.length !== recipe.count ||
    new Set(picked.map(({ cropId }) => cropId)).size !== recipe.count
  )
    throw Error("GARDEN_RECIPE_INGREDIENTS");
  return {
    price,
    giftId: /** @type {keyof typeof gardenGifts} */ (action.recipeId),
    craftMeta: {
      recipeId: action.recipeId,
      ingredients: picked.map(describe),
    },
  };
}
