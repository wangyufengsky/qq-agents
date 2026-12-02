// @ts-check
import { createHash } from "node:crypto";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { PLOT_COUNT } from "../home/garden-rules.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {import("../home/garden-rules.mjs").Plant} Plant */
/** @typedef {{id:number,sheltered:boolean,plant:Plant|null}} Plot */

function invalid() {
  return Error("GAIA_RULE_STATE_INVALID");
}

/**
 * Read only a frozen, normalized legacy source. U6 owns freezing, matching
 * the pair and normalizing any older source shape on an isolated copy.
 * @param {Db} old
 */
export function readCultivatedCutpoint(old) {
  if (
    !old
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE name='garden_state' AND type='table'",
      )
      .get()
  )
    return null;
  const row = old
    .prepare(
      "SELECT clock,revision,settings_revision,settings,plots FROM garden_state WHERE id=1",
    )
    .get();
  if (!row) return null;
  const elapsed = Number(row.clock);
  const settings = JSON.parse(String(row.settings));
  const plots = /** @type {Plot[]} */ (JSON.parse(String(row.plots)));
  if (
    !Number.isFinite(elapsed) ||
    elapsed < 0 ||
    !Number.isSafeInteger(row.revision) ||
    !Number.isSafeInteger(row.settings_revision) ||
    typeof settings?.enabled !== "boolean" ||
    !Number.isFinite(settings.speed) ||
    settings.speed <= 0 ||
    !Array.isArray(plots) ||
    plots.length !== PLOT_COUNT ||
    new Set(plots.map((plot) => plot.id)).size !== PLOT_COUNT
  )
    throw invalid();
  const planted = new Set();
  for (const plot of plots) {
    if (
      !Number.isSafeInteger(plot.id) ||
      plot.id < 1 ||
      plot.id > PLOT_COUNT ||
      typeof plot.sheltered !== "boolean"
    )
      throw invalid();
    if (plot.plant === null) continue;
    const plant = plot.plant;
    if (
      typeof plant?.id !== "string" ||
      !plant.id ||
      planted.has(plant.id) ||
      typeof plant.cropId !== "string" ||
      !["growing", "mature", "withered"].includes(plant.status) ||
      !Number.isFinite(plant.settledAt) ||
      plant.settledAt < 0 ||
      plant.settledAt > elapsed ||
      !Number.isFinite(plant.growth) ||
      plant.growth < 0 ||
      !Number.isFinite(plant.water) ||
      plant.water < 0 ||
      plant.water > 100 ||
      !Number.isFinite(plant.crop?.hours) ||
      !plant.rules
    )
      throw invalid();
    planted.add(plant.id);
  }
  const seed = old
    .prepare("SELECT seed FROM garden_weather_seed WHERE id=1")
    .get()?.seed;
  const days = old
    .prepare(
      "SELECT day,rules_revision,weather,kind_streak,id_streak FROM garden_days ORDER BY day",
    )
    .all();
  if (typeof seed !== "string" || !seed || !days.length) throw invalid();
  for (const day of days) {
    if (
      !Number.isSafeInteger(day.day) ||
      Number(day.day) < 1 ||
      typeof JSON.parse(String(day.weather))?.id !== "string"
    )
      throw invalid();
  }
  return {
    elapsed,
    revision: Number(row.revision),
    settingsRevision: Number(row.settings_revision),
    enabled: settings.enabled,
    speed: Number(settings.speed),
    seed,
    weatherPool: settings.weather,
    settings,
    plots,
    days,
  };
}

/**
 * Stage the ecological portion of one old Garden cutpoint in the Gaia world.
 * Import is silent; U6 opens live commands only when the other domains,
 * their receipts and the ecology calendar have been reconciled as a set.
 * @param {Db} world
 * @param {NonNullable<ReturnType<typeof readCultivatedCutpoint>>} cutpoint
 */
export function importCultivatedCutpoint(world, cutpoint) {
  const digest = createHash("sha256")
    .update(JSON.stringify(cutpoint))
    .digest("hex");
  return withImmediateTransaction(world, () => {
    const existing = world
      .prepare("SELECT digest FROM ecology_garden WHERE id=1")
      .get();
    if (existing) {
      if (existing.digest !== digest) throw invalid();
      return { digest, replayed: true };
    }
    const clock = world.prepare("SELECT logical_ms,target_ms FROM world").get();
    if (!clock) throw invalid();
    world
      .prepare(
        `
      INSERT INTO ecology_garden(id,elapsed,world_target,world_logical,revision,settings_revision,enabled,speed,weather_seed,weather_pool,digest)
      VALUES(1,?,?,?,?,?,?,?,?,?,?)
    `,
      )
      .run(
        cutpoint.elapsed,
        Number(clock.target_ms),
        Number(clock.logical_ms),
        cutpoint.revision,
        cutpoint.settingsRevision,
        Number(cutpoint.enabled),
        cutpoint.speed,
        cutpoint.seed,
        JSON.stringify(cutpoint.weatherPool ?? null),
        digest,
      );
    const place = world.prepare(
      "INSERT INTO entities(id,place_id,kind,version,state,container_id) VALUES(?,'garden',?,1,?,?)",
    );
    for (const plot of cutpoint.plots) {
      const plotId = "garden-plot:" + plot.id;
      place.run(
        plotId,
        "garden-plot",
        JSON.stringify({ plot: plot.id, sheltered: plot.sheltered }),
        null,
      );
      if (plot.plant)
        place.run(
          "garden-plant:" + plot.plant.id,
          "cultivated-plant",
          JSON.stringify(plot.plant),
          plotId,
        );
    }
    const day = world.prepare(
      "INSERT INTO ecology_garden_days VALUES(?,?,?,?,?)",
    );
    for (const row of cutpoint.days)
      day.run(
        row.day,
        row.rules_revision,
        row.weather,
        row.kind_streak,
        row.id_streak,
      );
    return { digest, replayed: false };
  });
}
