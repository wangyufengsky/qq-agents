// @ts-check
import { gameSummary } from "./hall-games.mjs";
import { z } from "zod";
import { societyItemCursor } from "./society-protocol.mjs";

/** @param {any} runtime */
export function habitatResidents(runtime) {
  const { gaia, agents } = runtime.config;
  if (!gaia) return [];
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
 * @param {any} runtime @param {string|null} agentId @param {string} [itemAfter] */
export function habitatClientView(runtime, agentId, itemAfter) {
  if (
    !habitatResidents(runtime).some(
      (/** @type {{id:string}} */ role) => role.id === agentId,
    )
  )
    return { available: false };
  const view = runtime.gaia.observeFor(
    agentId,
    undefined,
    societyItemCursor.optional().parse(itemAfter),
  );
  // The operator is observing a resident, not playing as that resident.
  const commissions = view.society.commissions.map((/** @type {any} */ c) => ({
    title: c.title,
    status: c.status,
    role: c.role,
    peerName:
      runtime.config.agents.find((/** @type {any} */ a) => a.id === c.peer)
        ?.name ?? c.peer,
    exchange: c.exchange.kind,
  }));
  const withoutDrafts = (/** @type {any[]} */ rows) =>
    rows.filter((row) => !row.action.startsWith("commission."));
  const games = view.society.games.map(gameSummary);
  return {
    available: true,
    view: {
      ...view,
      availableActions: withoutDrafts(view.availableActions),
      society: {
        ...view.society,
        games,
        commissions,
        availableActions: withoutDrafts(view.society.availableActions),
      },
    },
  };
}

/** @param {any} runtime @param {unknown} input */
export function desktopHabitatView(runtime, input) {
  const { client, roomEpoch, agentId, itemAfter } = z
    .strictObject({
      client: z.uuid(),
      roomEpoch: z.uuid(),
      agentId: z.string().min(1).max(64),
      itemAfter: societyItemCursor.optional(),
    })
    .parse(input);
  const host = runtime.desktopVisits;
  if (!host.canReadRoom(client, roomEpoch))
    throw Error("DESKTOP_VISIT_UNAVAILABLE");
  return habitatClientView(runtime, agentId, itemAfter);
}
