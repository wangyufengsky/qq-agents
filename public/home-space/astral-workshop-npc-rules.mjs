// @ts-check
import { pixelSymbols, tileSize } from "./astral-tiles.mjs";

export const npcShifts = {
  day: "白天常在",
  rain: "下雨躲去",
  night: "夜晚歇脚",
};

export const npcFarewell =
  "暂别后不再现身走动，过往的小镇志与合影仍会好好留着。";

/** @param {{label:string,shift:string}[]} [entries] */
export function npcDependencyMessage(entries) {
  if (!entries?.length) return "";
  return (
    entries
      .map(
        ({ label, shift }) =>
          `「${label}」的${shift.replace(/^正在/u, "行程：正在")}`,
      )
      .join("、") + "受影响。请先改班或等街坊走完这段路。"
  );
}

/** @param {{id:string,conflictsWith:string[]}|undefined} a
 * @param {{id:string,conflictsWith:string[]}|undefined} b */
export function compatibleNpcTraits(a, b) {
  return Boolean(
    a &&
    b &&
    a.id !== b.id &&
    !a.conflictsWith.includes(b.id) &&
    !b.conflictsWith.includes(a.id),
  );
}

/** @param {{ref:string,at:number[]}[]} parts
 * @param {{id:string,frames:string[][]}[]} tiles
 * @param {{hex:string}[]} palette
 * @param {string} [slot] @param {string} [color] */
export function npcStandingPixels(parts, tiles, palette, slot, color) {
  return parts.flatMap(({ ref, at }) => {
    const [frame] = tiles.find(({ id }) => id === ref)?.frames ?? [];
    if (!frame) throw Error("GAIA_RULE_STATE_INVALID");
    return frame.flatMap((row, y) =>
      [...row].flatMap((symbol, x) => {
        const hex =
          symbol === slot ? color : palette[pixelSymbols.indexOf(symbol)]?.hex;
        return hex
          ? [{ x: x + at[0] * tileSize, y: y + at[1] * tileSize, color: hex }]
          : [];
      }),
    );
  });
}
