// @ts-check
import { createHash } from "node:crypto";
import { canonical } from "../backends/session-contract.mjs";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { parseGardenAction } from "../home/garden-service.mjs";
import {
  gardenPlantRules,
  gardenSettingsForPool,
} from "../home/garden-rules.mjs";
import { consumeGardenSeed, readGardenEconomy } from "./property-economy.mjs";
import { recordGardenFact } from "./garden-history.mjs";
import {
  seedPriceForPlanting,
  sowCultivatedPlant,
  waterCultivatedPlant,
} from "./ecology-care.mjs";
import {
  cultivatedGardenCommandsSchema,
  readCultivatedPlots,
  updateCultivatedPlot,
} from "./ecology-plot-store.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {import("../home/garden-rules.mjs").Settings} Settings */
/** @typedef {import("../home/garden-service.mjs").Actor} Actor */

/**
 * Install the command-side data from the verified ecology cutpoint. Property
 * and History schemas are installed by their owners in the same candidate.
 * @param {Db} db
 * @param {unknown} settings
 */
export function installCultivatedGardenCommands(db, settings) {
  if (!db.isTransaction) throw Error("GAIA_RULE_STATE_INVALID");
  const parsed = parseSettings(settings);
  db.exec(cultivatedGardenCommandsSchema);
  const { weather, ...withoutWeather } = parsed;
  const commandSettings = JSON.stringify(withoutWeather);
  const prior = db
    .prepare("SELECT settings FROM ecology_garden_settings WHERE id=1")
    .get();
  if (prior) {
    if (prior.settings !== commandSettings)
      throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
    return;
  }
  // Date draws and command views read one weather pool from ecology_garden.
  if (
    !db
      .prepare("UPDATE ecology_garden SET weather_pool=? WHERE id=1")
      .run(JSON.stringify(weather)).changes
  )
    throw Error("GARDEN_NOT_INITIALIZED");
  db.prepare("INSERT INTO ecology_garden_settings VALUES(1,?)").run(
    commandSettings,
  );
}

/** @param {unknown} raw */
function parseSettings(raw) {
  const settings = /** @type {{events?:{entries?:Record<string,unknown>}}} */ (
    raw
  );
  return gardenSettingsForPool(
    Object.keys(settings?.events?.entries ?? {}).length,
  ).parse(raw);
}

/** @param {Db} db */
function garden(db) {
  const row = db
    .prepare(
      `
    SELECT g.elapsed,g.revision,g.enabled,g.world_logical,g.weather_pool,s.settings
    FROM ecology_garden g JOIN ecology_garden_settings s USING(id) WHERE g.id=1
  `,
    )
    .get();
  if (!row) throw Error("GARDEN_NOT_INITIALIZED");
  return {
    elapsed: Number(row.elapsed),
    revision: Number(row.revision),
    worldLogical: Number(row.world_logical),
    enabled: Boolean(row.enabled),
    settings: /** @type {Settings} */ ({
      ...JSON.parse(String(row.settings)),
      weather: JSON.parse(String(row.weather_pool)),
    }),
  };
}

/** @param {unknown} input */
export function cultivatedGardenHandles(input) {
  const { action } = parseGardenAction(input);
  return action.kind === "plant" || action.kind === "water";
}

/**
 * Commands are invoked with verified channel admission. The subject's
 * original garden generation and per-turn allowance are checked again
 * inside the same transaction as the write.
 * @param {import("./kernel.mjs").WorldKernel} world
 * @param {Actor & {generation:string}} actor
 * @param {unknown} raw
 * @param {()=>string|null} [pauseReason]
 */
export function cultivatedGardenAct(
  world,
  actor,
  raw,
  pauseReason = () => null,
) {
  const { action, requestId } = parseGardenAction(raw);
  if (action.kind !== "plant" && action.kind !== "water")
    throw Error("GARDEN_ACTION_INVALID");
  if (!actor.generation) throw Error("GARDEN_ROLE_UNAVAILABLE");
  const { db } = world;
  const digest = createHash("sha256")
    .update(JSON.stringify(canonical(action)))
    .digest("hex");
  const result = withImmediateTransaction(db, () => {
    let state = garden(db);
    const actorKey = [actor.kind, actor.id, actor.generation];
    if (
      actor.kind === "agent" &&
      state.settings.roles[actor.id] !== actor.generation
    )
      throw Error("GARDEN_ROLE_UNAVAILABLE");
    const prior = db
      .prepare(
        `
      SELECT digest,result,actor_generation FROM property_garden_actions
      WHERE actor_kind=? AND actor_id=? AND request_id=?
    `,
      )
      .get(actor.kind, actor.id, requestId);
    if (prior) {
      if (
        prior.digest !== digest ||
        (actor.kind === "agent" && prior.actor_generation !== actor.generation)
      )
        throw Error("GARDEN_REQUEST_CONFLICT");
      return { ...JSON.parse(String(prior.result)), replayed: true };
    }
    if (!state.enabled || pauseReason() || world.clockState().paused)
      throw Error("GARDEN_PAUSED");
    if (!world.settleActionTime()) return null;
    state = garden(db);
    // The domain calendar must settle all plots and climate effects before
    // allowing a new mutation at that world time.
    if (state.worldLogical !== world.clockState().logicalMs) return null;
    if (actor.kind === "agent") {
      if (!actor.turnId) throw Error("GARDEN_TURN_REQUIRED");
      const used = db
        .prepare(
          `
        SELECT count(*) AS n FROM property_garden_actions
        WHERE actor_kind='agent' AND actor_id=? AND (actor_generation=? OR actor_generation IS NULL)
          AND turn_id=? AND action<>'set_board_note'
      `,
        )
        .get(actor.id, actor.generation, actor.turnId);
      if (Number(used?.n) >= state.settings.turnLimit)
        throw Error("GARDEN_TURN_LIMIT");
    }
    const before = readCultivatedPlots(db).find(({ id }) => id === action.plot);
    if (!before) throw Error("GAIA_RULE_STATE_INVALID");
    const after = structuredClone(before);
    const at = world.clock();
    const account = readGardenEconomy(db);
    if (action.kind === "plant") {
      if (before.plant) throw Error("GARDEN_PLOT_OCCUPIED");
      const crop = state.settings.crops[action.cropId];
      if (!crop) throw Error("GARDEN_CROP_UNKNOWN");
      const autoBuyPrice = seedPriceForPlanting(
        crop,
        account.seeds[action.cropId] ?? 0,
        action.buyPrice,
      );
      consumeGardenSeed(db, { actor, at, cropId: action.cropId, autoBuyPrice });
      after.plant = sowCultivatedPlant({
        cropId: action.cropId,
        crop,
        actorId: actor.id,
        at,
        activeMs: state.elapsed,
        rules: gardenPlantRules(state.settings),
      });
    } else {
      if (!after.plant || after.plant.id !== action.plantId)
        throw Error("GARDEN_PLANT_CHANGED");
      waterCultivatedPlant(after.plant);
    }
    updateCultivatedPlot(db, before, after);
    const plant = after.plant;
    if (action.kind === "water" && before.plantVersion !== null)
      db.prepare(
        `
        UPDATE scheduled_rules
        SET growth_context=json_set(growth_context,'$.expectedVersion',?)
        WHERE entity_id=? AND growth_source='cultivated'
        AND json_extract(growth_context,'$.expectedVersion')=?
      `,
      ).run(
        before.plantVersion + 1,
        "garden-plant:" + plant.id,
        before.plantVersion,
      );
    const plantRef = {
      plantId: plant.id,
      plot: after.id,
      cropId: plant.cropId,
      name: plant.crop.name,
    };
    if (action.kind === "plant")
      db.prepare(
        `
        INSERT INTO history_plant_archive(plant_id,plot,crop_id,name,planted_clock,actor_kind,actor_id,status,snapshot)
        VALUES(?,?,?,?,?,?,?,?,?)
      `,
      ).run(
        plant.id,
        after.id,
        plant.cropId,
        plant.crop.name,
        state.elapsed,
        actor.kind,
        actor.id,
        plant.status,
        JSON.stringify(plant),
      );
    else
      db.prepare(
        "UPDATE history_plant_archive SET status=?,snapshot=? WHERE plant_id=?",
      ).run(plant.status, JSON.stringify(plant), plant.id);
    const careFactId = recordGardenFact(db, {
      type: action.kind === "plant" ? "planted" : "water",
      actor,
      clock: state.elapsed,
      plants: [plantRef],
      detail: { actorGeneration: actor.generation },
      source: "action",
    });
    db.exec("UPDATE ecology_garden SET revision=revision+1 WHERE id=1");
    const dto = {
      action: action.kind,
      revision: state.revision + 1,
      balance: readGardenEconomy(db).balance,
      plot: after.id,
      plantId: plant.id,
      ...(action.kind === "water" && { water: plant.water, careFactId }),
    };
    db.prepare(
      `
      INSERT INTO property_garden_actions(actor_kind,actor_id,actor_generation,turn_id,request_id,action,at,digest,result)
      VALUES(?,?,?,?,?,?,?,?,?)
    `,
    ).run(
      ...actorKey,
      actor.kind === "agent" ? actor.turnId : null,
      requestId,
      action.kind,
      at,
      digest,
      JSON.stringify(dto),
    );
    return { ...dto, replayed: false };
  });
  if (!result) throw Error("GAIA_BACKLOG_PENDING");
  return result;
}
