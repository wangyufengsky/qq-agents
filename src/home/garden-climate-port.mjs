// @ts-check

/** @typedef {import("./garden-weather.mjs").GardenDay} GardenDay */

/** @param {Record<string,import("node:sqlite").SQLOutputValue>|undefined} row @returns {GardenDay|null} */
export function calendarDay(row) {
  return row
    ? {
        day: Number(row.day),
        revision: Number(row.rules_revision),
        weather: JSON.parse(String(row.weather)),
        kindStreak: Number(row.kind_streak),
        idStreak: Number(row.id_streak),
      }
    : null;
}

/** @param {Record<string,import("node:sqlite").SQLOutputValue>[]} rows */
export function calendarHarvestCounts(rows) {
  return Object.fromEntries(
    rows.map((row) => [String(row.crop_id), Number(row.count)]),
  );
}

/** @param {Record<string,import("node:sqlite").SQLOutputValue>[]} rows */
export function calendarCaretakers(rows) {
  return Object.fromEntries(
    rows.map(({ plantId, people }) => [
      String(plantId),
      JSON.parse(String(people)),
    ]),
  );
}
