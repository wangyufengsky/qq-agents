// @ts-check
import { createHash } from "node:crypto";
import { gameHistoryRoomIds, scopeGameFacts } from "./subworld-game.mjs";
import { hallGames, gameSummary, gameSection } from "./hall-games.mjs";
import { requireActor, state } from "./society-state.mjs";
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
  if (
    !prior.society.commissions.every((c) =>
      current.society.commissions.some((now) => sameCommission(c, now)),
    )
  )
    return false;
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
  // stageExperiences checks each delivered fact by sequence, including those
  // pushed off the recent page by new activity during encoding.
  return true;
}

/** @param {any} entry @param {any} latest */
function sameCommission(entry, latest) {
  return Object.keys(entry).every(
    (k) =>
      k === "observe" || JSON.stringify(entry[k]) === JSON.stringify(latest[k]),
  );
}

// Revalidate only the offered fields, including readiness changes without a revision.
/** @param {any} runtime @param {any} ctx @param {any[]} variants */
export function commissionDelivery(runtime, ctx, variants) {
  if (!variants[0].expected.society?.commissions?.length) return variants;
  const wrap = (
    /** @type {any} */ variant,
    summary = false,
    isolated = false,
  ) => {
    let sent = "";
    function render() {
      const value = structuredClone(variant.render?.() ?? variant.expected);
      if (!value.society?.commissions) return value;
      const current = new Map(
        runtime.gaia
          .observeFor(ctx.agentId, ctx)
          .society.commissions.map((/** @type {any} */ c) => [c.id, c]),
      );
      const rows = summary
        ? value.society.commissions
            .slice(0, 24)
            .map((/** @type {any} */ c) => ({
              id: c.id,
              version: c.version,
              title: c.title,
              role: c.role,
              peer: c.peer,
              status: c.status,
              ready: c.ready,
              observe: { commissionId: c.id },
            }))
        : value.society.commissions;
      const commissions = rows.filter(
        (/** @type {any} */ row) =>
          current.has(row.id) && sameCommission(row, current.get(row.id)),
      );
      if (isolated) return { worldId: value.worldId, society: { commissions } };
      value.society.commissions = commissions;
      for (const section of [value, value.society])
        if (section.availableActions)
          section.availableActions = section.availableActions.filter(
            (/** @type {any} */ d) =>
              !d.action.startsWith("commission.") ||
              commissions.some((/** @type {any} */ c) => c.id === d.target),
          );
      return value;
    }
    return {
      ...variant,
      render() {
        const value = render();
        sent = JSON.stringify(value);
        return value;
      },
      current: () =>
        variant.current() && (!sent || sent === JSON.stringify(render())),
      commit: isolated ? undefined : variant.commit,
    };
  };
  return [
    wrap(variants[0]),
    ...variants.map((v) => wrap(v)),
    wrap(variants.at(-1), true),
    wrap(variants[0], true, true),
  ];
}

// Only compare the fields actually offered. Game actions live under each game,
// so removing a stale game removes its drafts without affecting the rest.
/** @param {any} runtime @param {any} ctx @param {any} variant @param {{current:()=>boolean,part?:number}} [query] */
export function gameDelivery(runtime, ctx, variant, query) {
  const output = variant.expected;
  if (
    !(output.action === "game.play" && output.game) &&
    !output.seen?.games?.length &&
    !output.society?.games?.length
  )
    return [variant];
  const render = (mode = "full") => {
    const world = runtime.gaia.worldFor(ctx.agentId);
    const actor = requireActor(world.db, ctx.agentId);
    const current = new Map(
      hallGames(world.db, actor.place, actor.avatar, state(world).paused).map(
        (game) => [game.id, game],
      ),
    );
    const value = structuredClone(output);
    /** @param {any} entry */
    const visible = (entry) => {
      const latest = current.get(entry.id);
      return (
        latest &&
        Object.keys(entry).every(
          (k) => JSON.stringify(entry[k]) === JSON.stringify(latest[k]),
        )
      );
    };
    if (value.game && !visible(value.game)) delete value.game;
    if (value.society?.games)
      value.society.games = value.society.games.filter(visible);
    if (value.seen?.games) value.seen.games = value.seen.games.filter(visible);
    if (mode === "single" || mode === "section") {
      if (value.society) {
        const games = value.society.games;
        return {
          worldId: value.worldId,
          society: {
            games:
              mode === "single"
                ? games
                : games.map((/** @type {any} */ g) =>
                    gameSection(g, query?.part),
                  ),
          },
        };
      }
      if (value.game) value.game = gameSection(value.game);
    }
    if (mode === "nearby") delete value.society.templates;
    if (mode === "summary" && value.society?.games) {
      value.society.games = value.society.games.map(
        (/** @type {any} */ game) => ({
          ...gameSummary(game),
          observe: { gameId: game.id },
        }),
      );
    }
    return value;
  };
  // Re-render once if visibility changed while the first wire was encoding.
  const attempt = (mode = "full") => {
    // A game-only read conveys no surroundings, so it grants no observation
    // experience and depends only on the active player's local game access.
    const isolated = query && (mode === "single" || mode === "section");
    const current = isolated ? query.current : variant.current;
    let delivered = false;
    let sent = "";
    return {
      ...variant,
      render() {
        const value = render(mode);
        delivered = Boolean(value.game);
        sent = JSON.stringify(value);
        return value;
      },
      current: () =>
        current() && (!sent || sent === JSON.stringify(render(mode))),
      commit: isolated
        ? undefined
        : () => variant.commit(delivered && Boolean(render(mode).game)),
    };
  };
  if (query) {
    if (query.part) return [attempt("section"), attempt("section")];
    return [
      attempt(),
      attempt("nearby"),
      attempt("single"),
      attempt("section"),
    ];
  }
  // A busy hall must not take unrelated observations over the wire budget.
  const stable = structuredClone(output);
  delete stable.game;
  if (stable.society) stable.society.games = [];
  if (stable.seen) delete stable.seen.games;
  return [
    attempt(),
    attempt(),
    attempt(output.game ? "section" : "summary"),
    { ...variant, value: stable, expected: stable },
  ];
}
