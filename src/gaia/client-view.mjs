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
    ...(c.exchange.kind === "coins" && { price: c.exchange.amount }),
  }));
  // This view may include actions in nested menus. Drop only private drafts
  // and keep unrelated structured parameters intact.
  /** @param {any} value @returns {any} */
  function withoutDrafts(value) {
    if (Array.isArray(value))
      return value.map(withoutDrafts).filter((v) => v !== undefined);
    if (!value || typeof value !== "object") return value;
    if (
      typeof value.action === "string" &&
      /^(commission\.|exhibition\.(series_|contribute$))/.test(value.action)
    )
      return undefined;
    return Object.fromEntries(
      Object.entries(value)
        .map(([key, v]) => [key, withoutDrafts(v)])
        .filter(([, v]) => v !== undefined),
    );
  }
  const exhibitions = view.society.exhibitions.map((/** @type {any} */ s) => {
    const {
      id,
      theme,
      version,
      placeId,
      phase,
      edition,
      statusLabel,
      expiredAtMs,
      renewedFrom,
      canRespondTransfer,
      invited,
      owner,
      vacantSlots,
      series,
    } = s;
    return {
      id,
      theme,
      version,
      placeId,
      phase,
      edition,
      statusLabel,
      expiredAtMs,
      renewedFrom,
      canRespondTransfer,
      invited,
      owner,
      vacantSlots,
      pending: s.pending && { mine: s.pending.mine, fromMs: s.pending.fromMs },
      confirmed: s.confirmed && { fromMs: s.confirmed.fromMs },
      opening: s.opening && {
        joined: s.opening.joined,
        capacity: s.opening.capacity,
      },
      series: series && {
        id: series.id,
        name: series.name,
        status: series.status,
        editionCount: series.editionCount,
        hasCharter: series.hasCharter,
        conventionCount: series.conventionCount,
      },
      entries: s.entries.map((/** @type {any} */ e) => ({
        mine: e.mine,
        available: e.available,
        slot: e.slot,
        legacyVisible: e.legacyVisible,
        restricted: e.restricted,
        atVenue: e.atVenue,
        title: e.title,
        authorName: e.authorName,
        kind: e.kind,
        derivedFrom: e.derivedFrom && {
          originalAuthorName: e.derivedFrom.originalAuthorName,
        },
      })),
    };
  });
  const games = view.society.games.map(gameSummary);
  const wallet = runtime.gaia.walletFor(agentId);
  const recentCoins = wallet.entries
    .slice(0, 5)
    .map((/** @type {any} */ entry) => ({
      kind: entry.kind,
      delta: entry.delta,
      balance: entry.balance,
      ...(entry.peer && {
        peerName:
          runtime.config.agents.find(
            (/** @type {any} */ a) => a.id === entry.peer,
          )?.name ?? entry.peer,
      }),
    }));
  return {
    available: true,
    view: withoutDrafts({
      ...view,
      society: {
        ...view.society,
        personalCoins: wallet.balance,
        recentCoins,
        exhibitions,
        games,
        commissions,
      },
    }),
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
