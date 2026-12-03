// @ts-check
import { gardenSettingsForPool } from "../home/garden-rules.mjs";
import { cultivatedGardenCommandsSchema } from "./ecology-plot-store.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */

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
