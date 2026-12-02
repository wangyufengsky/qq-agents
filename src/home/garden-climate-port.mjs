// @ts-check
import { randomUUID } from "node:crypto";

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

export class LegacyGardenClimate {
  /** @param {import("node:sqlite").DatabaseSync} db */
  constructor(db) {
    this.db = db;
  }

  seed() {
    return String(
      this.db.prepare("SELECT seed FROM garden_weather_seed WHERE id=1").get()
        ?.seed,
    );
  }

  /** @returns {string} */
  initializeSeed() {
    const seed = randomUUID();
    this.db.prepare("INSERT INTO garden_weather_seed VALUES(1,?)").run(seed);
    return seed;
  }

  /** @param {number} day */
  weather(day) {
    const row = this.db
      .prepare("SELECT weather FROM garden_days WHERE day=?")
      .get(day);
    return row ? JSON.parse(String(row.weather)) : null;
  }

  /** @param {number} [before] @returns {GardenDay|null} */
  latest(before) {
    const row =
      before === undefined
        ? this.db
            .prepare("SELECT * FROM garden_days ORDER BY day DESC LIMIT 1")
            .get()
        : this.db
            .prepare(
              "SELECT * FROM garden_days WHERE day<? ORDER BY day DESC LIMIT 1",
            )
            .get(before);
    return calendarDay(row);
  }

  /** @param {GardenDay} result */
  save(result) {
    this.db
      .prepare("INSERT INTO garden_days VALUES(?,?,?,?,?)")
      .run(
        result.day,
        result.revision,
        JSON.stringify(result.weather),
        result.kindStreak,
        result.idStreak,
      );
    return result;
  }

  harvests() {
    return calendarHarvestCounts(
      this.db
        .prepare(
          "SELECT crop_id,SUM(quantity) AS count FROM garden_harvests WHERE quantity>0 GROUP BY crop_id",
        )
        .all(),
    );
  }

  /** @param {string[]} plantIds */
  caretakers(plantIds) {
    return calendarCaretakers(
      this.db
        .prepare(
          `
      SELECT json_extract(ref.value,'$.plantId') AS plantId,
        json_group_array(DISTINCT fact.actor_kind || ':' || fact.actor_id) AS people
      FROM garden_facts fact, json_each(fact.plants) ref
      WHERE fact.type IN ('planted','water','fertilize') AND fact.actor_id IS NOT NULL
      AND json_extract(ref.value,'$.plantId') IN (SELECT value FROM json_each(?))
      GROUP BY plantId
    `,
        )
        .all(JSON.stringify(plantIds)),
    );
  }
}
