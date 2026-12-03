// @ts-check
import { CultivatedGardenState } from "./ecology-garden-state.mjs";
import { CultivatedGardenClimate } from "./ecology-garden-climate.mjs";
import { readCultivatedPlots } from "./ecology-plot-store.mjs";
import { worldGardenStock } from "./property-garden-view.mjs";
import {
  allowsGardenPropertyRole,
  gardenPauseReason,
} from "../home/garden-console.mjs";

/** @typedef {import("../core/runtime.mjs").Runtime} Runtime */

/**
 * Bridge control transitions and the world loop share the active-time window.
 * @param {Runtime} runtime @param {boolean} [sample]
 */
export function advanceHabitatGarden(runtime, sample = true) {
  runtime.home.garden.syncClock(
    runtime.now(),
    !runtime.closed &&
      !runtime.faults.has("gaia") &&
      !gardenPauseReason(runtime),
    sample,
  );
}

/** @param {import("node:sqlite").DatabaseSync} db @param {boolean} manager */
function worldProjection(db, manager) {
  const state = new CultivatedGardenState(db).load();
  const current = new CultivatedGardenClimate(db).latest();
  if (!state || !current)
    return { initialized: false, revision: 0, entities: [] };
  const { clock: activeMs, revision, settingsRevision } = state;
  const latestFact = Number(
    db
      .prepare("SELECT coalesce(max(id),0) AS id FROM history_garden_facts")
      .get()?.id,
  );
  const entities = readCultivatedPlots(db).flatMap(
    ({ id: plot, entityId, version, plant, plantVersion, sheltered }) => {
      const ground = {
        id: entityId,
        kind: "garden-plot",
        version,
        state: {
          plot,
          sheltered,
          ...(plant && { plantId: "garden-plant:" + plant.id }),
        },
      };
      return plant
        ? [
            ground,
            {
              id: "garden-plant:" + plant.id,
              kind: "garden-plant",
              version: Number(plantVersion),
              state: {
                plot,
                sheltered,
                cropId: plant.cropId,
                stage: plant.status,
                moist: plant.water > plant.rules.lowWater,
              },
            },
          ]
        : [ground];
    },
  );
  const { balance, seeds, fertilizer, harvests } = manager
    ? worldGardenStock(db)
    : {};
  return {
    initialized: true,
    revision,
    cursor: { revision, settingsRevision, latestFact, activeMs },
    day: current.day,
    activeMs,
    weather: { id: current.weather.id, kind: current.weather.kind },
    entities,
    ...(manager && {
      balance,
      stock: {
        seeds,
        fertilizer,
        harvests: harvests?.map((row) => ({
          id: String(row.id),
          cropId: String(row.crop_id),
          quality: String(row.quality),
          quantity: Number(row.quantity),
        })),
      },
    }),
  };
}

/** Read the authoritative committed garden without settling time or collecting anything.
 * @param {Runtime} runtime @param {string} [agentId]
 */
export function habitatGardenProjection(runtime, agentId) {
  const db = runtime.home.garden.db;
  const read = () =>
    worldProjection(
      db,
      agentId !== undefined &&
        runtime.config.agents.some(
          (/** @type {{id:string}} */ a) => a.id === agentId,
        ) &&
        allowsGardenPropertyRole(runtime, agentId),
    );
  if (db.isTransaction) return read();
  db.exec("BEGIN");
  try {
    const view = read();
    db.exec("COMMIT");
    return view;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
