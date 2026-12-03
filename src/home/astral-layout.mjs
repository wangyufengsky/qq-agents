// @ts-check
import {
  checkAstralBlueprintSize,
  validateAstralBlueprint,
} from "../../public/home-space/astral-blueprint.mjs";

/** @param {unknown} value @param {{allowPreset?:boolean}} [options] */
export function validateSavedBlueprint(value, { allowPreset = false } = {}) {
  try {
    checkAstralBlueprintSize(JSON.stringify(value));
    return validateAstralBlueprint(value, { allowPreset });
  } catch (cause) {
    throw Error("HOME_SCENE_INVALID", { cause });
  }
}
