// @ts-check
import {
  checkAstralBlueprintSize,
  validateAstralBlueprint,
} from "../../public/home-space/astral-blueprint.mjs";

/** @param {unknown} value */
export function validateSavedBlueprint(value) {
  try {
    checkAstralBlueprintSize(JSON.stringify(value));
    return validateAstralBlueprint(value);
  } catch (cause) {
    throw Error("HOME_SCENE_INVALID", { cause });
  }
}
