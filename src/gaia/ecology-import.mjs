// @ts-check
import { createHash } from "node:crypto";
import { withImportTransaction } from "../core/sqlite-transaction.mjs";
import { isDeepStrictEqual } from "node:util";
import { normalizeSavedGardenSettings } from "../home/garden-state-port.mjs";
import { DAY, PLOT_COUNT } from "../home/garden-rules.mjs";
import {
  eventPoolStructure,
  withStoryEvents,
} from "../home/garden-event-rules.mjs";
import { explorerPresets } from "../home/garden-explorer-rules.mjs";
import { tablePresets } from "../home/garden-table-rules.mjs";
import { memoryPresets } from "../home/garden-memory-rules.mjs";
import { defaultWeather } from "../home/garden-weather.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {import("../home/garden-rules.mjs").Plant} Plant */
/** @typedef {{id:number,sheltered:boolean,plant:Plant|null}} Plot */

function invalid() {
  return Error("GAIA_RULE_STATE_INVALID");
}

/** @param {Db} old @param {ReturnType<typeof normalizeSavedGardenSettings>} settings */
function completeMissingEditions(old, settings) {
  const hasTable = old.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
  );
  let added = 0;
  if (
    !hasTable.get("garden_story_presets") ||
    !old.prepare("SELECT 1 FROM garden_story_presets WHERE id=1").get()
  ) {
    settings.events = withStoryEvents(settings.events, settings.crops);
    added++;
  }
  const applied = new Set(
    hasTable.get("garden_explorer_editions")
      ? old
          .prepare("SELECT edition FROM garden_explorer_editions")
          .all()
          .map(({ edition }) => edition)
      : [],
  );
  for (const [index, presets] of [
    explorerPresets,
    tablePresets,
    memoryPresets,
  ].entries()) {
    if (applied.has(index + 1)) continue;
    const missing = Object.entries(presets).filter(
      ([id]) => !Object.hasOwn(settings.events.entries, id),
    );
    if (missing.length) {
      settings.events = {
        ...settings.events,
        entries: {
          ...settings.events.entries,
          ...eventPoolStructure.shape.entries.parse(
            Object.fromEntries(missing),
          ),
        },
      };
      added++;
    }
  }
  return added;
}

/**
 * The source stays read-only, including snapshots from before daily weather.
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
  const saved = JSON.parse(String(row.settings));
  const settings = normalizeSavedGardenSettings(saved);
  const editionRevisions = completeMissingEditions(old, settings);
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
  const table = old.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
  );
  const storedSeed = table.get("garden_weather_seed")
    ? old.prepare("SELECT seed FROM garden_weather_seed WHERE id=1").get()?.seed
    : undefined;
  const days = table.get("garden_days")
    ? old
        .prepare(
          `
        SELECT day,rules_revision,weather,kind_streak,id_streak FROM garden_days ORDER BY day
      `,
        )
        .all()
    : [];
  let seed = storedSeed;
  if (seed === undefined && !days.length && saved.weather === undefined) {
    // The first weather-enabled release opened the current legacy day as
    // neutral cloud. The old database had no seed to preserve, so use a
    // stable seed for draws after this cut even when migration is retried.
    seed = createHash("sha256")
      .update("gaia-legacy-weather-v1\0")
      .update(JSON.stringify(row))
      .digest("hex");
    days.push(
      Object.assign(Object.create(null), {
        day: Math.floor(elapsed / DAY) + 1,
        rules_revision: Number(row.settings_revision),
        weather: JSON.stringify({
          ...defaultWeather.entries.cloud,
          id: "cloud",
        }),
        kind_streak: 1,
        id_streak: 1,
      }),
    );
  }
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
    settingsRevision: Number(row.settings_revision) + editionRevisions,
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
  return withImportTransaction(world, () => {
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

/**
 * Compare the frozen source with the candidate by stable plot and plant ID.
 * A mismatch stays a migration error, rather than treating equal totals as proof.
 * @param {Db} old @param {Db} world
 */
export function reconcileCultivatedCutpoint(old, world) {
  const source = readCultivatedCutpoint(old);
  const actualClock = world
    .prepare("SELECT * FROM ecology_garden WHERE id=1")
    .get();
  const expectedPlots = source?.plots ?? [];
  const plots = world
    .prepare(
      `
    SELECT id,version,state FROM entities
    WHERE kind='garden-plot' AND place_id='garden' ORDER BY id
  `,
    )
    .all();
  const plants = world
    .prepare(
      `
    SELECT id,version,state,container_id FROM entities
    WHERE kind='cultivated-plant' AND place_id='garden' AND container_id IS NOT NULL ORDER BY id
  `,
    )
    .all();
  const days = world
    .prepare(
      `
    SELECT day,rules_revision,weather,kind_streak,id_streak FROM ecology_garden_days ORDER BY day
  `,
    )
    .all();
  const differences = [];
  if (Boolean(source) !== Boolean(actualClock))
    differences.push("garden-presence");
  if (source && actualClock) {
    const {
      elapsed,
      revision,
      settingsRevision,
      enabled,
      speed,
      seed,
      weatherPool,
    } = source;
    const anchors = world
      .prepare("SELECT target_ms,logical_ms FROM world")
      .get();
    if (
      actualClock.elapsed !== elapsed ||
      actualClock.revision !== revision ||
      actualClock.settings_revision !== settingsRevision ||
      actualClock.enabled !== Number(enabled) ||
      actualClock.speed !== speed ||
      actualClock.weather_seed !== seed ||
      actualClock.world_target !== anchors?.target_ms ||
      actualClock.world_logical !== anchors?.logical_ms ||
      !isDeepStrictEqual(
        JSON.parse(String(actualClock.weather_pool)),
        weatherPool ?? null,
      )
    )
      differences.push("garden-clock-or-policy");
  }
  for (const plot of expectedPlots) {
    const plotId = "garden-plot:" + plot.id;
    const targetPlot = plots.find(({ id }) => id === plotId);
    if (
      !targetPlot ||
      targetPlot.version !== 1 ||
      !isDeepStrictEqual(JSON.parse(String(targetPlot.state)), {
        plot: plot.id,
        sheltered: plot.sheltered,
      })
    )
      differences.push("plot:" + plot.id);
    const targetPlants = plants.filter(
      ({ container_id }) => container_id === plotId,
    );
    if (
      targetPlants.length !== Number(Boolean(plot.plant)) ||
      (plot.plant &&
        (targetPlants[0]?.version !== 1 ||
          targetPlants[0]?.id !== "garden-plant:" + plot.plant.id ||
          !isDeepStrictEqual(
            JSON.parse(String(targetPlants[0]?.state)),
            plot.plant,
          )))
    )
      differences.push("plot-plant:" + plot.id);
  }
  if (plots.length !== expectedPlots.length) differences.push("plot-count");
  if (plants.length !== expectedPlots.filter(({ plant }) => plant).length)
    differences.push("plant-count");
  if (!isDeepStrictEqual(days, source?.days ?? []))
    differences.push("garden-days");
  if (differences.length)
    throw Error("GAIA_HABITAT_MIGRATION_CONFLICT", { cause: { differences } });
  return {
    plots: plots.length,
    plants: plants.length,
    days: days.length,
    differences,
  };
}
