// @ts-check

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {{agentId:string,generation:string}} GardenResident */
/** @typedef {()=>GardenResident[]} GardenResidents */

/**
 * Habitat membership controls ownership references for garden stories.
 * Joining or leaving the simulation does not change the home generation.
 * @param {Db} db
 * @returns {GardenResident[]}
 */
export function activeHabitatGardenResidents(db) {
  return db
    .prepare(
      "SELECT agent_id, generation FROM habitat_residents WHERE active=1",
    )
    .all()
    .map(({ agent_id, generation }) => ({
      agentId: String(agent_id),
      generation: String(generation),
    }));
}

/**
 * @param {GardenResidents} residents
 */
export function gardenActiveOwnerKeys(residents) {
  return JSON.stringify([
    JSON.stringify(["admin", "administrator", "instance"]),
    ...residents().map(({ agentId, generation }) =>
      JSON.stringify(["agent", agentId, generation]),
    ),
  ]);
}
