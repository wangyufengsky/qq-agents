// @ts-check
import { z } from "zod";

/** @param {any} runtime */
export function habitatResidents(runtime) {
  const { gaia, agents } = runtime.config;
  if (!gaia?.enabled) return [];
  return agents
    .filter((/** @type {{id:string}} */ agent) =>
      gaia.avatarRoles.includes(agent.id),
    )
    .map((/** @type {{id:string,name:string}} */ { id, name }) => ({
      id,
      name,
    }));
}

/** The operator may inspect a resident's local view. This read never
 * acknowledges tool output on behalf of the resident.
 * @param {any} runtime @param {string|null} agentId */
export function habitatClientView(runtime, agentId) {
  if (
    !habitatResidents(runtime).some(
      (/** @type {{id:string}} */ role) => role.id === agentId,
    )
  )
    return { available: false };
  return { available: true, view: runtime.gaia.observeFor(agentId) };
}

/** @param {any} runtime @param {unknown} input */
export function desktopHabitatView(runtime, input) {
  const { client, roomEpoch, agentId } = z
    .strictObject({
      client: z.uuid(),
      roomEpoch: z.uuid(),
      agentId: z.string().min(1).max(64),
    })
    .parse(input);
  const host = runtime.desktopVisits;
  if (
    !host.connected() ||
    host.client?.id !== client ||
    host.live?.room.epoch !== roomEpoch
  )
    throw Error("DESKTOP_VISIT_UNAVAILABLE");
  return habitatClientView(runtime, agentId);
}
