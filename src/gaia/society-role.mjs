// @ts-check
import { createHash } from "node:crypto";
import { habitatVisitGrants } from "./habitat-visit.mjs";
import { gameHistoryRoomIds, scopeGameFacts } from "./subworld-game.mjs";
import { societyView } from "./society.mjs";
import { societyVisitAffordances } from "./society-visits.mjs";

/** @typedef {import("./kernel.mjs").WorldKernel} WorldKernel */

/**
 * A public location can expose the presence of other current residents. A
 * private location must recheck the peer's own seating grant independently.
 * @param {any} runtime @param {WorldKernel} world @param {string} agentId
 * @param {{id:string,ownerAgentId?:string}} place
 */
function residentsHere(runtime, world, agentId, place) {
  const rows = /** @type {{agentId:string,id:string,visitId:string|null}[]} */ (
    world.db
      .prepare(
        `
      SELECT a.agent_id AS agentId,a.entity_id AS id,a.visit_id AS visitId
      FROM avatars AS a JOIN entities AS e ON e.id=a.entity_id
      WHERE e.place_id=? AND a.agent_id<>? ORDER BY a.agent_id
    `,
      )
      .all(place.id, agentId)
  );
  return rows.flatMap(({ agentId: peer, id, visitId }) => {
    if (runtime.gaia.boundWorld(peer) !== world) return [];
    if (place.ownerAgentId && peer !== place.ownerAgentId) {
      if (
        !visitId ||
        !habitatVisitGrants(runtime, peer).some(
          (/** @type {{visitId:string,ownerAgentId:string}} */ grant) =>
            grant.visitId === visitId &&
            grant.ownerAgentId === place.ownerAgentId,
        )
      )
        return [];
    }
    return [{ id, agentId: peer, name: runtime.agent(peer).name }];
  });
}

/** @param {any} runtime @param {WorldKernel} world @param {string} agentId
 * @template T
 * @param {T & {place:{id:string,ownerAgentId?:string},observationId:string,availableActions:unknown[]}} base @param {any} [ctx]
 * @param {string} [itemAfter]
 */
export function projectSocietyRole(
  runtime,
  world,
  agentId,
  base,
  ctx,
  itemAfter,
) {
  const residents = residentsHere(runtime, world, agentId, base.place);
  const eligibleAgentIds = runtime.config.gaia.avatarRoles.filter(
    (/** @type {string} */ id) => runtime.gaia.boundWorld(id) === world,
  );
  const projected = societyView(world, agentId, base, {
    eligibleAgentIds,
    itemAfter,
    gameRoomIds: gameHistoryRoomIds(runtime, agentId, ctx),
  });
  const society = {
    ...projected,
    history: scopeGameFacts(runtime, world, agentId, projected.history, ctx),
  };
  const visits = ctx ? societyVisitAffordances(runtime, ctx) : [];
  const availableActions = [
    ...base.availableActions,
    ...(society.availableActions ?? []),
    ...visits,
  ];
  return {
    ...base,
    residents,
    society,
    availableActions,
    observationId: createHash("sha256")
      .update(
        JSON.stringify([
          base.observationId,
          residents,
          society,
          availableActions,
        ]),
      )
      .digest("hex"),
  };
}

/**
 * A result that has yet to cross the model boundary must still show only
 * objects and facts available to this resident.
 * @param {ReturnType<typeof projectSocietyRole>} current
 * @param {ReturnType<typeof projectSocietyRole>} prior
 */
export function societySnapshotStillVisible(current, prior) {
  const residents = new Set(current.residents.map(({ id }) => id));
  if (prior.residents.some(({ id }) => !residents.has(id))) return false;
  for (const key of /** @type {const} */ ([
    "activities",
    "invitations",
    "items",
    "gifts",
    "proposals",
  ])) {
    const visible = new Set(
      current.society[key].map((/** @type {{id:string}} */ { id }) => id),
    );
    if (
      prior.society[key].some(
        (/** @type {{id:string}} */ { id }) => !visible.has(id),
      )
    )
      return false;
  }
  const visibleFacts = new Set(
    current.society.history.map((/** @type {{seq:number}} */ { seq }) => seq),
  );
  return prior.society.history.every((/** @type {{seq:number}} */ { seq }) =>
    visibleFacts.has(seq),
  );
}
