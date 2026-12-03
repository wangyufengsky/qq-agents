// @ts-check
/** @param {import("node:sqlite").DatabaseSync} memory */
export function registeredWorldId(memory) {
  if (
    !memory
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='gaia_host_identity'",
      )
      .get()
  )
    return undefined;
  return memory
    .prepare("SELECT world_id FROM gaia_host_identity WHERE singleton=1")
    .get()?.world_id;
}

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {{cutId:string,installationId:string,worldId:string}} WorldBinding */
const conflict = () => Error("GAIA_HABITAT_MIGRATION_CONFLICT");

export const generationBindingTable = "gaia_generation_binding";
export const worldIdentityTable = "gaia_host_identity";

/** @param {Db} memory @param {WorldBinding} binding */
export function assertPersonalWorldBinding(memory, binding) {
  if (registeredWorldId(memory) !== binding.worldId) throw conflict();
  const stored = memory
    .prepare(
      "SELECT cut_id,installation_id,world_id FROM gaia_generation_binding WHERE singleton=1",
    )
    .get();
  if (
    stored?.cut_id !== binding.cutId ||
    stored?.installation_id !== binding.installationId ||
    stored?.world_id !== binding.worldId
  )
    throw conflict();
}

/** Persist the full selector only on a new candidate copy. Preserve its prior
 * host association, and reject another installation instead of overwriting it.
 * @param {Db} memory @param {WorldBinding} binding
 */
export function bindPersonalWorldGeneration(memory, binding) {
  if (!memory.isTransaction) throw conflict();
  const prior = registeredWorldId(memory);
  if (prior !== undefined && prior !== binding.worldId) throw conflict();
  memory.exec(`
    CREATE TABLE IF NOT EXISTS gaia_host_identity(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),world_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS gaia_generation_binding(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),cut_id TEXT NOT NULL,
      installation_id TEXT NOT NULL,world_id TEXT NOT NULL
    );
  `);
  memory
    .prepare("INSERT OR IGNORE INTO gaia_host_identity VALUES(1,?)")
    .run(binding.worldId);
  memory
    .prepare("INSERT OR IGNORE INTO gaia_generation_binding VALUES(1,?,?,?)")
    .run(binding.cutId, binding.installationId, binding.worldId);
  assertPersonalWorldBinding(memory, binding);
}
