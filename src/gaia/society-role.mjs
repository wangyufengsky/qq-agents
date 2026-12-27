// @ts-check
import { createHash } from "node:crypto";
import { gameHistoryRoomIds, scopeGameFacts } from "./subworld-game.mjs";
import { hallGames, gameSummary, gameSection } from "./hall-games.mjs";
import { requireActor, state } from "./society-state.mjs";
import {
  isCommissionDraft,
  jsonPart,
  societyGuide,
} from "./observation-page.mjs";
import { societyView } from "./society.mjs";
import { receiptChoice } from "./follows.mjs";

/** @typedef {import("./kernel.mjs").WorldKernel} WorldKernel */

/** @param {any} runtime @param {any} ctx */
export function canActInWorld(runtime, ctx, agentId = ctx.agentId) {
  const agent = runtime.agent(agentId);
  return (
    agent.tools.includes("gaia_act") &&
    (!ctx.allowedTools || ctx.allowedTools.includes("gaia_act")) &&
    runtime.toolsForContext(agent, ctx).includes("gaia_act")
  );
}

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
  paged = false,
) {
  const residents = residentsHere(runtime, world, agentId, base.place.id);
  const eligibleAgentIds = runtime.config.gaia.avatarRoles.filter(
    (/** @type {string} */ id) => runtime.gaia.boundWorld(id) === world,
  );
  const projected = societyView(world, agentId, base, {
    eligibleAgentIds,
    readOnly: !!ctx?.conversation && !canActInWorld(runtime, ctx, agentId),
    itemAfter,
    paged,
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
  if (current.society.personalCoins !== prior.society.personalCoins)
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
  if (
    prior.society.shelf &&
    JSON.stringify(prior.society.shelf) !==
      JSON.stringify(current.society.shelf)
  )
    return false;
  // A group can lose a linked source even without an edit to its manual.
  if (
    prior.society.groups.some(
      (g) =>
        !current.society.groups.some(
          (now) => g.id === now.id && sameDecision(g, now),
        ),
    )
  )
    return false;
  if (
    prior.society.websites.some(
      (site) =>
        !current.society.websites.some(
          (now) => now.id === site.id && now.version === site.version,
        ),
    )
  )
    return false;
  // A source may disappear without changing the exhibition's own version.
  for (const priorShow of prior.society.exhibitions) {
    const now = current.society.exhibitions.find(
      (show) => show.id === priorShow.id,
    );
    if (!now) return false;
    const comparable = priorShow.series?.observe ? now : compactExhibition(now);
    if (!sameDecision(priorShow, comparable)) return false;
  }
  // stageExperiences checks each delivered fact by sequence, including those
  // pushed off the recent page by new activity during encoding.
  return true;
}

// A personal choice may arrive during encoding without changing any source.
/** @param {any} prior @param {any} current */
function sameDecision(prior, current) {
  return (
    JSON.stringify(prior) ===
    JSON.stringify(
      !prior.deferred && current.deferred
        ? { ...current, deferred: undefined }
        : current,
    )
  );
}

/** @param {any} entry @param {any} latest */
function sameCommission(entry, latest) {
  return Object.keys(entry).every(
    (k) =>
      k === "observe" || JSON.stringify(entry[k]) === JSON.stringify(latest[k]),
  );
}

/** @param {any[]} rows @param {number} limit @param {boolean} [compact] */
export function commissionPage(rows, limit, compact = false) {
  const commissions = rows.slice(0, limit).map((c) => {
    const observe = { commissionId: c.id };
    if (!compact) return { ...c, observe };
    const { id, version, title, role, peer, status, ready } = c;
    return {
      id,
      version,
      title,
      role,
      peer,
      status,
      ready,
      ...(c.exchange?.kind === "coins" && { price: c.exchange.amount }),
      observe,
      ...(c.deferred && { deferred: true }),
    };
  });
  return {
    commissions,
    ...(rows.length > limit && {
      commissionPage: { nextAfter: commissions.at(-1).id },
    }),
  };
}

/** @param {any[]} latest @param {any} value @param {number} limit @param {boolean} compact @param {boolean} trimCraft */
function projectCommissions(latest, value, limit, compact, trimCraft) {
  const rows = value.society?.commissions;
  if (!rows?.length) return;
  const current = new Map(latest.map((c) => [c.id, c]));
  const visible = rows.filter(
    (/** @type {any} */ row) =>
      current.has(row.id) && sameCommission(row, current.get(row.id)),
  );
  const page = commissionPage(visible, limit, compact);
  Object.assign(value.society, page);
  for (const section of [value, value.society]) {
    if (!section.availableActions) continue;
    let craftCount = 0;
    section.availableActions = section.availableActions.filter(
      (/** @type {any} */ d) => {
        // Every other craft draft can be rebuilt from the visible template ID and version.
        if (trimCraft && d.action === "template.craft")
          return ++craftCount === 1;
        if (!isCommissionDraft(d)) return true;
        const row = page.commissions.find((c) => c.id === d.target);
        return (
          row &&
          (d.decision !== "confirm" ||
            !!(row.ready && row.delivery && row.exchange))
        );
      },
    );
  }
}

// A gathering's last seat can go away without revising the invitation.
/** @param {any} value @param {any} latest */
function refreshDecisions(value, latest) {
  const deferred = new Map();
  const full = new Set();
  for (const key of [
    "groups",
    "invitations",
    "appointments",
    "commissions",
    "exhibitions",
  ]) {
    for (const row of latest[key]) {
      if (row.deferred) deferred.set(row.id, row.version);
      if (key === "invitations" && row.full) full.add(row.id);
    }
    for (const row of value.society?.[key] ?? []) {
      if (deferred.get(row.id) === row.version) row.deferred = true;
      if (full.has(row.id)) {
        row.full = true;
        row.canAccept = false;
        const gathering = value.society.activities?.find(
          (/** @type {any} */ a) => a.id === row.activityId,
        );
        if (gathering) gathering.occupied = gathering.capacity;
      }
    }
  }
  if (!deferred.size && !full.size) return;
  for (const section of [value, value.society]) {
    if (section?.availableActions)
      section.availableActions = section.availableActions.filter(
        (/** @type {any} */ d) =>
          !(
            d.action === "activity.respond" &&
            d.decision === "accept" &&
            full.has(d.target)
          ) &&
          (!d.action.endsWith(".defer") ||
            deferred.get(d.target) !== d.expectedVersion),
      );
  }
  if (value.my?.groupDecisions) {
    const groups = value.my.groupDecisions.filter(
      (/** @type {any} */ g) => deferred.get(g.id) !== g.version,
    );
    if (groups.length) {
      value.my.groupDecisions = groups;
      value.my.groupInvites = groups.map((/** @type {any} */ g) => g.name);
    } else {
      delete value.my.groupDecisions;
      delete value.my.groupInvites;
    }
  }
}

// Keep established series names and edition links when the optional archive
// pointer would otherwise displace the local inventory or action menus.
/** @param {any} show */
function compactExhibition(show) {
  if (!show.series?.observe) return show;
  const { id, name } = show.series;
  const row = { ...show };
  // Slots are assigned at opening. Don't let dozens of empty lists for
  // upcoming shows push usable action drafts off the wire.
  if (
    !show.vacantSlots?.length &&
    ["preparing", "arranged"].includes(show.phase)
  )
    delete row.vacantSlots;
  if (!show.series.named) {
    delete row.series;
    if (!show.continuedFrom) delete row.edition;
  } else row.series = { id, name };
  return row;
}

// Only compare the fields actually offered. Game actions live under each game,
// so removing a stale game removes its drafts without affecting the rest.
/** @param {any} runtime @param {any} ctx @param {any} variant @param {{current:()=>boolean,part?:number,chunk?:number}} [query] */
export function societyDelivery(runtime, ctx, variant, query) {
  const output = variant.expected;
  if (
    output.status === "succeeded" &&
    (output.action === "commission.create" ||
      output.action === "exhibition.contribute")
  ) {
    // A stale suggestion may fall away without withholding the successful action.
    const project = () => ({
      ...output,
      ...receiptChoice(runtime, ctx, output),
    });
    let sent = "";
    let presented = output;
    return [
      {
        ...variant,
        render() {
          presented = project();
          sent = JSON.stringify(presented);
          return presented;
        },
        commit: () => variant.commit(false, undefined, presented),
        current: () =>
          variant.current() && (!sent || sent === JSON.stringify(project())),
      },
      variant,
    ];
  }
  const orders = output.society?.commissions?.length;
  const games =
    output.game || output.seen?.games?.length || output.society?.games?.length;
  const pointers = output.society?.exhibitions?.some(
    (/** @type {any} */ s) => s.series?.observe,
  );
  const trim = pointers && output.society.templates?.length > 1;
  const starters = output.society?.starters;
  const decisions =
    output.my?.groupDecisions?.length ||
    output.society?.invitations?.length ||
    output.society?.groups?.some(
      (/** @type {any} */ g) => g.invited || g.canRespond,
    ) ||
    output.society?.appointments?.some(
      (/** @type {any} */ a) => a.canRespond,
    ) ||
    output.society?.exhibitions?.some((/** @type {any} */ e) => e.canRespond);
  const guide =
    !query &&
    !output.requestId &&
    (output.here || (output.place && output.society));
  if (!orders && !games && !pointers && !starters && !guide) return [variant];
  const render = (mode = "full", limit = 24, compact = false) => {
    const value = structuredClone(output);
    const inbox = orders && mode !== "single" && mode !== "section";
    if (inbox || decisions) {
      const latest = runtime.gaia.observeFor(ctx.agentId, ctx).society;
      refreshDecisions(value, latest);
      if (inbox)
        projectCommissions(
          latest.commissions,
          value,
          limit,
          compact,
          mode === "lean" || compact,
        );
    }
    if (mode === "stable") {
      delete value.game;
      if (value.society) value.society.games = [];
      if (value.seen) delete value.seen.games;
      return value;
    }
    if (!orders && trim && ["lean", "summary"].includes(mode)) {
      for (const section of [value, value.society]) {
        let craft = false;
        if (section.availableActions)
          section.availableActions = section.availableActions.filter(
            (/** @type {any} */ d) => {
              if (d.action !== "template.craft") return true;
              if (craft) return false;
              craft = true;
              return true;
            },
          );
      }
    }
    if (mode === "inbox")
      return {
        worldId: value.worldId,
        society: {
          commissions: value.society.commissions,
          commissionPage: value.society.commissionPage,
        },
      };
    if (!games && !query) return value;
    const world = runtime.gaia.worldFor(ctx.agentId);
    const actor = requireActor(world.db, ctx.agentId);
    const current = new Map(
      hallGames(
        world.db,
        actor.place,
        actor.avatar,
        state(world).paused || !canActInWorld(runtime, ctx),
      ).map((game) => [game.id, game]),
    );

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
    if (mode === "omitGames") {
      if (value.society) value.society.games = [];
      if (value.seen) delete value.seen.games;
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
  const stripped = pointers
    ? output.society.exhibitions.map(compactExhibition)
    : undefined;
  const attempt = (
    mode = "full",
    limit = 24,
    compact = false,
    strip = false,
    includeStarters = false,
  ) => {
    const exhibits = strip ? stripped : undefined;
    const project = () => {
      const value = render(mode, limit, compact);
      if (mode === "guide") return societyGuide(value);
      if (exhibits)
        value.society.exhibitions =
          value.society.exhibitions.map(compactExhibition);
      if (starters && !includeStarters && value.society)
        delete value.society.starters;
      return value;
    };
    // Isolated reads convey no surroundings. A sectioned action receipt
    // still carries the player's own experience and must keep its commit.
    const isolated =
      mode === "guide" ||
      mode === "inbox" ||
      (query && (mode === "single" || mode === "section"));
    const current = isolated && query ? query.current : variant.current;
    let delivered = output;
    let sent = "";
    return {
      ...variant,
      overflowOnly: mode === "guide",
      render() {
        const value = project();
        delivered = value;
        sent = JSON.stringify(value);
        return value;
      },
      current: () =>
        current(exhibits) && (!sent || sent === JSON.stringify(project())),
      commit: isolated
        ? variant.recordResults && (() => variant.recordResults(delivered))
        : () =>
            variant.commit(
              Boolean(delivered.game && project().game),
              exhibits,
              delivered,
            ),
    };
  };
  if (query) {
    const section = attempt("section");
    const chunk = {
      ...section,
      overflowOnly: !query.chunk,
      render() {
        const page = section.render();
        const game = page.society.games[0];
        return game
          ? jsonPart(
              page,
              { gameId: game.id, gamePart: query.part },
              query.chunk,
            )
          : page;
      },
    };
    if (query.chunk) return [chunk];
    if (query.part) return [attempt("section"), attempt("section"), chunk];
    return [
      attempt(),
      attempt("nearby"),
      attempt("single"),
      attempt("section"),
      chunk,
    ];
  }
  const local = (mode = "full", limit = 24, compact = false) => [
    // Optional ideas should never displace an invitation or work already in progress.
    ...(starters && mode === "full" && limit === 24
      ? [attempt(mode, limit, compact, false, true)]
      : []),
    attempt(mode, limit, compact),
    ...(pointers ? [attempt(mode, limit, compact, true)] : []),
  ];
  // On narrow transports, offer a directory before dropping actions or starters.
  const index = guide ? [attempt("guide", 4, true)] : [];
  if (guide && decisions) index.push(attempt("guide", 4, true));
  const first = local();
  // A short brief has no smaller local variant to retry during encoding.
  if (decisions && first.length === 1) first.push(attempt());
  if (guide && !orders && starters)
    first.splice(1, 0, { ...attempt("guide", 4, true), inlineOnly: true });
  if (!orders && !games && !pointers) return [...first, ...index];
  if (orders)
    return [
      // Shrink the inbox before sacrificing any nearby game or local action.
      ...first,
      ...local("full", 4),
      ...local("full", 1),
      ...(output.society.templates?.length > 1 ? local("lean", 1) : []),
      ...local("full", 1, true),
      ...(games
        ? [...local("summary", 1, true), ...local("omitGames", 1, true)]
        : []),
      ...index,
      attempt("inbox", 24, true),
    ];
  // A busy hall must not take unrelated observations over the wire budget.
  return [
    ...first,
    ...(trim ? local("lean") : [attempt()]),
    ...local(output.game ? "section" : "summary"),
    attempt("stable"),
    ...index,
  ];
}
