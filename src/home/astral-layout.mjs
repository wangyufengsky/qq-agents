// @ts-check
import {
  checkAstralBlueprintSize,
  validateAstralBlueprint,
} from "../../public/home-space/astral-blueprint.mjs";

/** @param {unknown} value @param {{allowPreset?:boolean,skinKeys?:Set<string>}} [options] */
export function validateSavedBlueprint(
  value,
  { allowPreset = false, skinKeys } = {},
) {
  try {
    checkAstralBlueprintSize(JSON.stringify(value));
    return validateAstralBlueprint(value, { allowPreset, skinKeys });
  } catch (cause) {
    throw Error("HOME_SCENE_INVALID", { cause });
  }
}
