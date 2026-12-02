// @ts-check
import { gardenPropertyPolicy } from "./property-garden-actions.mjs";
import { worldGardenStock } from "./property-garden-view.mjs";
import {
  allowsGardenPropertyRole,
  gardenPauseReason,
} from "../home/garden-console.mjs";

/** @typedef {import("../core/runtime.mjs").Runtime} Runtime */
/** @typedef {import("../home/garden-service.mjs").GardenService} GardenService */

/**
 * Bridge control transitions and the world loop share the active-time window.
 * @param {Runtime} runtime @param {boolean} [sample]
 */
export function advanceHabitatGarden(runtime, sample = true) {
  runtime.home.garden.syncClock(
    runtime.now(),
    !runtime.closed && !gardenPauseReason(runtime),
    sample,
  );
}

/** @param {GardenService} garden @param {boolean} manager */
function projection(garden, manager) {
  if (!garden.initialized())
    return { initialized: false, revision: 0, entities: [] };
  const { state, current } = garden.committedEcology();
  const activeMs = state.clock;
  const weather = current.effectiveWeather;
  // Admin/role commands and automatic milestones are independently monotonic.
  // Exposing a compound source fence avoids mistaking it for a Gaia CAS version.
  const latestFact = garden.journal.latestId();
  const version = state.revision + latestFact + 1;
  const entities = state.plots.flatMap(({ id: plot, sheltered, plant }) => {
    const ground = {
      id: `garden-plot:${plot}`,
      kind: "garden-plot",
      version,
      state: {
        plot,
        sheltered,
        ...(plant && { plantId: `garden-plant:${plant.id}` }),
      },
    };
    if (!plant) return [ground];
    return [
      ground,
      {
        id: `garden-plant:${plant.id}`,
        kind: "garden-plant",
        version,
        state: {
          plot,
          sheltered,
          cropId: plant.cropId,
          stage: plant.status,
          moist:
            plant.water > (plant.rules?.lowWater ?? state.settings.lowWater),
        },
      },
    ];
  });
  const stock = manager
    ? {
        seeds: state.seeds,
        fertilizer: state.fertilizer,
        harvests: garden.db
          .prepare(
            "SELECT id,crop_id AS cropId,quality,quantity FROM garden_harvests WHERE quantity>0 ORDER BY id",
          )
          .all()
          .map(({ id, cropId, quality, quantity }) => ({
            id: String(id),
            cropId: String(cropId),
            quality: String(quality),
            quantity: Number(quantity),
          })),
      }
    : undefined;
  return {
    initialized: true,
    revision: state.revision,
    cursor: {
      revision: state.revision,
      settingsRevision: state.settingsRevision,
      latestFact,
      activeMs,
    },
    day: current.day,
    activeMs,
    weather: { id: weather.id, kind: weather.kind },
    entities,
    ...(stock && { balance: state.balance, stock }),
  };
}

/** Read the authoritative committed garden without settling time or collecting anything.
 * @param {Runtime} runtime @param {string} [agentId]
 */
export function habitatGardenProjection(runtime, agentId) {
  /** @type {GardenService} */
  const garden = runtime.home.garden;
  const read = () => {
    const manager =
      agentId !== undefined &&
      runtime.config.agents.some(
        (/** @type {{id:string}} */ a) => a.id === agentId,
      ) &&
      allowsGardenPropertyRole(runtime, agentId);
    const view = projection(garden, manager);
    const world = runtime.gaia.gardenPropertyWorld();
    if (!manager || !world || !gardenPropertyPolicy(world.db)) return view;
    const { balance, seeds, fertilizer, harvests } = worldGardenStock(world.db);
    return {
      ...view,
      balance,
      stock: {
        seeds,
        fertilizer,
        harvests: harvests.map((row) => ({
          id: String(row.id),
          cropId: String(row.crop_id),
          quality: String(row.quality),
          quantity: Number(row.quantity),
        })),
      },
    };
  };
  if (garden.db.isTransaction) return read();
  garden.db.exec("BEGIN");
  try {
    const view = read();
    garden.db.exec("COMMIT");
    return view;
  } catch (error) {
    if (garden.db.isTransaction) garden.db.exec("ROLLBACK");
    throw error;
  }
}
