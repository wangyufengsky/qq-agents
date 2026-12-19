// @ts-check
import { createHash } from "node:crypto";
import { gameHistoryRoomIds, scopeGameFacts } from "./subworld-game.mjs";
import { societyView } from "./society.mjs";

/** @typedef {import("./kernel.mjs").WorldKernel} WorldKernel */

/** @param {any} runtime @param {WorldKernel} world @param {string} agentId @param {string} placeId */
function residentsHere(runtime, world, agentId, placeId) {
  const rows = /** @type {{agentId:string,generation:string,id:string}[]} */ (
    world.db
      .prepare(
        `
      SELECT a.agent_id AS agentId,a.generation,a.entity_id AS id
      FROM avatars a JOIN entities e ON e.id=a.entity_id
      WHERE e.place_id=? AND a.resident_active=1 AND a.generation IS NOT NULL
      ORDER BY a.agent_id
    `,
      )
      .all(placeId)
  );
  return rows.flatMap(({ agentId: peer, generation, id }) => {
    if (
      peer === agentId ||
      runtime.gaia.boundWorld(peer) !== world ||
      runtime.home.generation(peer) !== generation
    )
      return [];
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
  const residents = residentsHere(runtime, world, agentId, base.place.id);
  const eligibleAgentIds = runtime.config.gaia.avatarRoles.filter(
    (/** @type {string} */ id) => runtime.gaia.boundWorld(id) === world,
  );
  const projected = societyView(world, agentId, base, {
    eligibleAgentIds,
    itemAfter,
    gameRoomIds: gameHistoryRoomIds(runtime, agentId, ctx),
    exhibit: {
      runtime,
      bookAccess:
        ctx?.conversation === "@subject" || ctx?.conversation === "@world",
    },
  });
  const society = {
    ...projected,
    history: scopeGameFacts(runtime, world, agentId, projected.history, ctx),
  };
  const availableActions = [
    ...base.availableActions,
    ...(society.availableActions ?? []),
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
    "careRequests",
    "standLoans",
    "appointments",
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
  if (
    prior.society.templates.some(
      (t) =>
        !current.society.templates.some(
          (now) => now.id === t.id && now.version === t.version,
        ),
    )
  )
    return false;
  // A source may disappear without changing the exhibition's own version.
  for (const priorShow of prior.society.exhibitions) {
    const now = current.society.exhibitions.find(
      (show) => show.id === priorShow.id,
    );
    if (!now || JSON.stringify(now) !== JSON.stringify(priorShow)) return false;
  }
  const visibleFacts = new Set(
    current.society.history.map((/** @type {{seq:number}} */ { seq }) => seq),
  );
  return prior.society.history.every((/** @type {{seq:number}} */ { seq }) =>
    visibleFacts.has(seq),
  );
}
