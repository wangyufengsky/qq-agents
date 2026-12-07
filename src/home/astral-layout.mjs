// @ts-check
import {
  checkAstralBlueprintSize,
  validateAstralBlueprint,
} from "../../public/home-space/astral-blueprint.mjs";

/** @template T @param {T} layout */
export function astralGeometry(layout) {
  if (!layout || typeof layout !== "object" || !("diy" in layout))
    return layout;
  const { diy, ...geometry } = layout;
  return geometry;
}

/** @param {unknown} value @param {{allowPreset?:boolean,allowGrid?:boolean,skinKeys?:Set<string>,requiredAnchors?:string[]}} [options] */
export function validateSavedBlueprint(
  value,
  { allowPreset = false, allowGrid = false, skinKeys, requiredAnchors } = {},
) {
  try {
    checkAstralBlueprintSize(JSON.stringify(value));
    return validateAstralBlueprint(value, {
      allowPreset,
      allowGrid,
      skinKeys,
      requiredAnchors,
    });
  } catch (cause) {
    throw Error("HOME_SCENE_INVALID", { cause });
  }
}
