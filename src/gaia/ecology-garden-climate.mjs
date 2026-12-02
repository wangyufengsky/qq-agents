// @ts-check
import {
  calendarCaretakers,
  calendarDay,
  calendarHarvestCounts,
} from "../home/garden-climate-port.mjs";

/** @typedef {import("../home/garden-weather.mjs").GardenDay} GardenDay */

export class CultivatedGardenClimate {
  /** @param {import("node:sqlite").DatabaseSync} db */
  constructor(db) {
    this.db = db;
  }

  seed() {
    return String(
      this.db
        .prepare("SELECT weather_seed AS seed FROM ecology_garden WHERE id=1")
        .get()?.seed,
    );
  }

  initializeSeed() {
    return this.seed();
  }

  /** @param {number} day */
  weather(day) {
    const row = this.db
      .prepare("SELECT weather FROM ecology_garden_days WHERE day=?")
      .get(day);
    return row ? JSON.parse(String(row.weather)) : null;
  }

  /** @param {number} [before] @returns {GardenDay|null} */
  latest(before) {
    const row =
      before === undefined
        ? this.db
            .prepare(
              "SELECT * FROM ecology_garden_days ORDER BY day DESC LIMIT 1",
            )
            .get()
        : this.db
            .prepare(
              "SELECT * FROM ecology_garden_days WHERE day<? ORDER BY day DESC LIMIT 1",
            )
            .get(before);
    return calendarDay(row);
  }

  /** @param {GardenDay} result */
  save(result) {
    this.db
      .prepare("INSERT INTO ecology_garden_days VALUES(?,?,?,?,?)")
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
          "SELECT crop_id,SUM(quantity) AS count FROM property_garden_harvests WHERE quantity>0 GROUP BY crop_id",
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
      FROM history_garden_facts fact, json_each(fact.plants) ref
      WHERE fact.type IN ('planted','water','fertilize') AND fact.actor_id IS NOT NULL
      AND json_extract(ref.value,'$.plantId') IN (SELECT value FROM json_each(?))
      GROUP BY plantId
    `,
        )
        .all(JSON.stringify(plantIds)),
    );
  }
}
