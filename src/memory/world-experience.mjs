// @ts-check

/**
 * Only events archived through the Gaia presentation receipt may serve as a
 * firsthand observation. The scope by itself could also hold internal logs.
 * @param {{kind?:unknown,origin?:unknown,conversation?:unknown,direction?:unknown,status?:unknown}} row
 */
export function isWorldExperience(row) {
  return (
    row.kind === "gaia.experience" &&
    row.origin === "gaia" &&
    row.conversation === "@gaia" &&
    row.direction === "internal" &&
    row.status === "observed"
  );
}

/** @param {any} payload */
export function worldExperienceRoots(payload) {
  const { worldId, facts, eventSeq, status } = payload ?? {};
  if (typeof worldId !== "string" || !/^[a-f0-9-]{36}$/i.test(worldId))
    return [];
  if (status === "rejected") return [];
  /** @type {unknown[]} */
  const refs = [eventSeq];
  if (Array.isArray(facts))
    for (const fact of facts.slice(0, 12)) refs.push(fact?.seq);
  return [
    ...new Set(
      refs.filter(
        (seq) =>
          typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0,
      ),
    ),
  ].map((seq) => `gaia:${worldId}:${seq}`);
}

/** @param {{db:import("node:sqlite").DatabaseSync,agentId:string}} memory */
export function hasWorldExperience(memory) {
  return Boolean(
    memory.db
      .prepare(
        `SELECT 1 FROM events WHERE agent_id=? AND conversation='@gaia'
      AND kind='gaia.experience' AND origin='gaia' AND direction='internal' AND status='observed' LIMIT 1`,
      )
      .get(memory.agentId),
  );
}
