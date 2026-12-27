// @ts-check
import { transferCoins, residentBalance } from "./resident-wallet.mjs";
import { displayShelf, shelfAction } from "./display-shelf.mjs";
import {
  commissionAction,
  commissionDrafts,
  commissions,
} from "./commissions.mjs";
import { visibleWebStep } from "./web-play.mjs";
import { webAction, websites } from "./websites.mjs";
import { hallAction, hallGames, projectPlay } from "./hall-games.mjs";
import { templateAction, templatesFor } from "./forge.mjs";
import {
  groupsFor,
  groupAction,
  pendingGroupDecision,
  withGroupRevision,
} from "./groups.mjs";
import { exhibitionAction, exhibitionView } from "./exhibitions.mjs";
import { standAction, standLoans } from "./stand-loans.mjs";
import { careAction, careRequests } from "./care-requests.mjs";
import { appointmentAction, appointments } from "./appointments.mjs";
import { createHash } from "node:crypto";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import {
  activityAction,
  activityPlaceOccupied,
  activityView,
  pendingInvitation,
} from "./society-activities.mjs";
import {
  ensureFacilities,
  itemAction,
  itemsView,
  proposalAction,
  proposalsView,
} from "./society-items.mjs";
import { societyCommandSchema } from "./society-protocol.mjs";
import {
  deferDraft,
  deferredVersions,
  deny,
  expected,
  fact,
  isRejection,
  requireActor,
  state,
} from "./society-state.mjs";
import { gameObserved } from "./subworld-game.mjs";

export { societyCommandSchema };

/** @template T @param {import("node:sqlite").DatabaseSync} db @param {()=>T} query @returns {T} */
function read(db, query) {
  if (db.isTransaction) return query();
  db.exec("BEGIN");
  try {
    const result = query();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

/** @param {import("./society-state.mjs").Context} ctx @param {any} args */
function deferDecision(ctx, { kind, target, expectedVersion }) {
  let row;
  if (kind === "group") row = pendingGroupDecision(ctx, target);
  else if (kind === "invitation") row = pendingInvitation(ctx, target).invite;
  else if (kind === "appointment") {
    row = appointments(ctx, { id: target })[0];
    if (!row?.canRespond) deny();
  } else {
    row = commissions(ctx, target)[0];
    if (!row?.pending) deny();
  }
  expected(row, expectedVersion);
  const version = row.issued ?? row.version;
  const me = ctx.actor.avatar;
  if (deferredVersions(ctx.db, me).get(target) === version)
    deny("GAIA_SOCIETY_CONFLICT");
  const eventSeq = fact(ctx, "society.decision.deferred", {
    target,
    members: [me],
    payload: { kind, version },
  });
  return { target, version: row.version, deferred: true, eventSeq };
}

/** @param {import("./society-state.mjs").Context} ctx @param {any} args */
function apply(ctx, args) {
  if (args.action === "wallet.transfer") return transferCoins(ctx, args);
  if (args.action === "decision.defer") return deferDecision(ctx, args);
  if (args.action.startsWith("web.")) return webAction(ctx, args);
  if (args.action.startsWith("shelf.")) return shelfAction(ctx, args);
  if (args.action.startsWith("group.")) return groupAction(ctx, args);
  if (args.action.startsWith("commission.")) return commissionAction(ctx, args);
  if (args.action.startsWith("game.")) return hallAction(ctx, args);
  if (args.action.startsWith("template.")) return templateAction(ctx, args);
  if (args.action.startsWith("exhibition.")) return exhibitionAction(ctx, args);
  if (args.action.startsWith("stand.")) return standAction(ctx, args);
  if (args.action.startsWith("care.")) return careAction(ctx, args);
  if (args.action.startsWith("appointment."))
    return appointmentAction(ctx, args);
  if (args.action.startsWith("activity.")) return activityAction(ctx, args);
  if (args.action.startsWith("item.")) return itemAction(ctx, args);
  return proposalAction(ctx, args);
}

/** @param {import("node:sqlite").DatabaseSync} db @param {string} avatar @param {string} requestId */
function priorReceipt(db, avatar, requestId) {
  return db
    .prepare(
      "SELECT digest,result FROM avatar_receipts WHERE avatar_id=? AND request_id=?",
    )
    .get(avatar, requestId);
}

/** @param {import("node:sqlite").DatabaseSync} db @param {string} avatar @param {any} result */
function visibleReceipt(db, avatar, result) {
  if (
    result.eventSeq &&
    !db
      .prepare("SELECT 1 FROM society_event_members WHERE seq=? AND avatar=?")
      .get(result.eventSeq, avatar)
  )
    throw Error("GAIA_ACTION_NOT_FOUND");
  // A preview is a live read, not an independent copy of the recipe.
  if (
    result.preview &&
    !templatesFor(db, avatar).some(
      (t) => t.id === result.target && t.version === result.version,
    )
  )
    throw Error("GAIA_ACTION_NOT_FOUND");
  if (result.action === "web.act") return visibleWebStep(db, result);
  return withGroupRevision(db, avatar, projectPlay(db, avatar, result));
}

/** @param {{db:import("node:sqlite").DatabaseSync}} world @param {string} agentId @param {string} requestId */
export function societyActionStatus(world, agentId, requestId) {
  return read(world.db, () =>
    societyReceipt(world.db, requireActor(world.db, agentId).avatar, requestId),
  );
}

/** @param {import("node:sqlite").DatabaseSync} db @param {string} avatar @param {string} requestId */
export function societyReceipt(db, avatar, requestId) {
  const prior = priorReceipt(db, avatar, requestId);
  if (!prior) return undefined;
  const result = JSON.parse(String(prior.result));
  return result.domain === "society"
    ? visibleReceipt(db, avatar, result)
    : undefined;
}

/** @param {import("./kernel.mjs").WorldKernel} world @param {string} agentId @param {unknown} input @param {{eligibleAgentIds?:string[],authorize?:()=>void,readAssets?:import("./websites.mjs").ReadAssets,webStep?:import("./web-play.mjs").Prepared,exhibit?:import("./exhibitions.mjs").Access}} [options] */
export function societyAct(
  world,
  agentId,
  input,
  { eligibleAgentIds, authorize, exhibit, readAssets, webStep } = {},
) {
  const parsed = societyCommandSchema.safeParse(input);
  if (!parsed.success) throw Error("GAIA_ACTION_INVALID");
  const args = parsed.data;
  const digest = createHash("sha256")
    .update(JSON.stringify(args))
    .digest("hex");
  const outcome = withImmediateTransaction(world.db, () => {
    authorize?.();
    const { db } = world;
    const actor = requireActor(db, agentId);
    const eligible = eligibleAgentIds ? new Set(eligibleAgentIds) : null;
    if (eligible && !eligible.has(agentId))
      throw Error("GAIA_TARGET_UNAVAILABLE");
    const prior = priorReceipt(db, actor.avatar, args.requestId);
    if (prior) {
      if (prior.digest !== digest) throw Error("GAIA_REQUEST_CONFLICT");
      return visibleReceipt(db, actor.avatar, JSON.parse(String(prior.result)));
    }
    if (
      db
        .prepare(
          "SELECT 1 FROM habitat_requests WHERE avatar_id=? AND request_id=?",
        )
        .get(actor.avatar, args.requestId)
    )
      throw Error("GAIA_REQUEST_CONFLICT");
    if (state(world).paused) throw Error("PAUSED");
    if (!world.settleActionTime()) return null;
    const current = state(world);
    const { now, worldId } = current;
    const ctx = {
      ...current,
      // Settling a voyage can move the actor before this command runs.
      actor: requireActor(db, agentId),
      eligible,
      requestId: args.requestId,
      readAssets,
      webStep,
      exhibit,
    };
    ensureFacilities(ctx);
    const receipt = {
      worldId,
      requestId: args.requestId,
      action: args.action,
      domain: "society",
      logicalMs: now,
    };
    db.exec("SAVEPOINT society_command");
    let result;
    try {
      result = { ...receipt, status: "succeeded", ...apply(ctx, args) };
    } catch (error) {
      if (!isRejection(error)) throw error;
      db.exec("ROLLBACK TO society_command");
      result = {
        ...receipt,
        status: "rejected",
        reason: error.message,
        ...(error.feedback && { feedback: error.feedback }),
      };
    }
    db.exec("RELEASE society_command");
    db.prepare(
      "INSERT INTO avatar_receipts(avatar_id,request_id,digest,result) VALUES(?,?,?,?)",
    ).run(actor.avatar, args.requestId, digest, JSON.stringify(result));
    return withGroupRevision(
      db,
      actor.avatar,
      projectPlay(db, actor.avatar, result),
    );
  });
  if (!outcome) throw Error("GAIA_BACKLOG_PENDING");
  return outcome;
}

const facts = `
  SELECT e.seq,e.at_ms AS atMs,e.type,a.target AS entityId,a.public_place AS placeId,e.cause_seq AS causeSeq,
    a.root_seq AS rootSeq, m.avatar IS NOT NULL AS participant
  FROM page e
  LEFT JOIN society_event_audiences a ON a.seq=e.seq
  LEFT JOIN society_event_members m ON m.seq=a.seq AND m.avatar=:avatar
`;

/** @param {any[]} rows @param {import("./society-state.mjs").Actor} actor */
function projectFacts(rows, actor) {
  return rows
    .filter(
      ({ rootSeq, participant, placeId }) =>
        rootSeq !== null &&
        (participant || (actor.publicPlace && placeId === actor.place)),
    )
    .map(({ participant, ...event }) => ({
      ...event,
      relation: participant ? "participant" : "public",
    }));
}

/** @param {{db:import("node:sqlite").DatabaseSync}} world @param {string} agentId @param {number} [after] @param {number} [limit] */
export function societyEventsFor(world, agentId, after = 0, limit = 100) {
  if (
    !Number.isSafeInteger(after) ||
    after < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 1000
  )
    throw Error("GAIA_EVENT_PAGE_INVALID");
  const { db } = world;
  return read(db, () => {
    const actor = requireActor(db, agentId);
    const page = db
      .prepare(
        `WITH page AS (
      SELECT seq,at_ms,type,cause_seq FROM events WHERE seq>:after ORDER BY seq LIMIT :limit
    ) ${facts} ORDER BY e.seq`,
      )
      .all({ ":after": after, ":limit": limit, ":avatar": actor.avatar });
    return {
      events: projectFacts(page, actor),
      nextAfter: page.at(-1)?.seq ?? after,
    };
  });
}

/**
 * A displayed work needs its own visible fact even after that fact leaves the
 * recent history page. Public works use public lineage, never a private craft.
 * @param {import("./kernel.mjs").WorldKernel} world @param {string} agentId
 * @param {{id:string,state:{displayed:boolean}}[]} objects
 */
export function societyObjectSources(world, agentId, objects) {
  const actor = requireActor(world.db, agentId);
  const candidates = world.db.prepare(
    `WITH page AS (
      SELECT seq,at_ms,type,cause_seq FROM (
      SELECT e.seq,e.at_ms,e.type,e.cause_seq FROM events e
      JOIN society_event_audiences a ON a.seq=e.seq AND a.target=e.entity_id
      WHERE e.entity_id=:id AND (
        (:displayed AND e.type='creation.item.displayed' AND EXISTS (
          SELECT 1 FROM society_event_members m WHERE m.seq=e.seq AND m.avatar=:avatar
        )) OR (
          NOT :displayed AND e.type='creation.item.planted' AND a.public_place=:place
        )
      )
      UNION ALL
      SELECT e.seq,e.at_ms,e.type,e.cause_seq FROM events e
      JOIN society_event_audiences a ON a.seq=e.seq AND a.target=:id
      WHERE NOT :displayed AND e.place_id=:place AND a.public_place=:place
      AND e.type='society.item.placed' AND e.entity_id IS NULL
      )
      ORDER BY seq DESC LIMIT 1
    ) ${facts}`,
  );
  return new Map(
    objects.map(({ id, state }) => [
      id,
      projectFacts(
        candidates.all({
          id,
          displayed: Number(state.displayed),
          avatar: actor.avatar,
          place: actor.publicPlace ? actor.place : null,
        }),
        actor,
      )[0],
    ]),
  );
}

/** @typedef {import("zod").infer<typeof import("../tools/gaia-definitions.mjs").gaiaHistoryQuery>} HistoryQuery */
// Query only the audience index. A gift can be traced back to the same
// physical item without returning the giver's private message or draft.
/** @param {import("./kernel.mjs").WorldKernel} world @param {string} agentId @param {HistoryQuery} query */
export function personalHistory(world, agentId, query) {
  const { db, worldId, now } = state(world);
  const actor = requireActor(db, agentId);
  const rows = db
    .prepare(
      `WITH page AS (
   SELECT e.seq,e.at_ms,e.type,e.cause_seq FROM society_event_audiences a
   JOIN events e USING(seq)
   LEFT JOIN society_event_members m ON m.seq=a.seq AND m.avatar=:avatar
   WHERE e.seq<:before AND e.type<>:gameType
     AND (m.avatar IS NOT NULL OR a.public_place=:place)
     -- Legacy revisions indexed all recipients. Their relationship is private.
     AND (:peer IS NULL OR (e.type<>'society.template.revised' AND m.avatar IS NOT NULL AND EXISTS(
       SELECT 1 FROM society_event_members other JOIN avatars v ON v.entity_id=other.avatar
       WHERE other.seq=a.seq AND v.agent_id=:peer AND v.resident_active=1 AND other.avatar<>:avatar
     )))
     AND (:item IS NULL OR (m.avatar IS NOT NULL AND e.type='society.commission.revised' AND json_extract(e.payload,'$.status')='fulfilled' AND :item IN (json_extract(e.payload,'$.delivery.itemId'),json_extract(e.payload,'$.exchange.itemId'))) OR (e.type<>'society.commission.revised' AND a.target=:item) OR (e.type GLOB 'society.stand.*' AND json_extract(e.payload,'$.itemId')=:item) OR EXISTS(
       SELECT 1 FROM society_gifts g WHERE g.id=a.target AND g.item=:item
     ))
   ORDER BY e.seq DESC LIMIT 21
 ) ${facts} ORDER BY e.seq DESC`,
    )
    .all({
      avatar: actor.avatar,
      place: actor.publicPlace ? actor.place : null,
      peer: query.withResident ?? null,
      item: query.itemId ?? null,
      before: query.beforeSeq ?? Number.MAX_SAFE_INTEGER,
      gameType: gameObserved,
    });
  const events = projectFacts(rows, actor);
  return {
    worldId,
    logicalMs: now,
    events: events.slice(0, 20),
    nextBefore: events.length > 20 ? events[19].seq : null,
  };
}

/** @param {import("./society-state.mjs").Context} ctx @param {string[]} gameRoomIds */
function recentFacts(ctx, gameRoomIds) {
  const { db, actor } = ctx;
  const page = db
    .prepare(
      `WITH page AS (
    SELECT e.seq,e.at_ms,e.type,e.cause_seq FROM society_event_audiences a JOIN events e ON e.seq=a.seq
    LEFT JOIN society_event_members m ON m.seq=a.seq AND m.avatar=:avatar
    WHERE (m.avatar IS NOT NULL OR a.public_place=:place)
      AND (e.type<>:gameType OR (:gameRooms<>'[]' AND EXISTS (
        SELECT 1 FROM creation_external_facts source
        WHERE source.event_seq=e.seq
          AND source.room_id IN (SELECT value FROM json_each(:gameRooms))
      )))
    ORDER BY e.seq DESC LIMIT 24
  ) ${facts} ORDER BY e.seq DESC`,
    )
    .all({
      ":avatar": actor.avatar,
      ":place": actor.publicPlace ? actor.place : null,
      ":gameType": gameObserved,
      ":gameRooms": JSON.stringify(gameRoomIds),
    });
  return projectFacts(page, actor);
}

/** @param {import("./society-state.mjs").Context & {exhibit?:import("./exhibitions.mjs").Access}} ctx @param {ReturnType<typeof activityView> & ReturnType<typeof itemsView> & {shelf?:ReturnType<typeof displayShelf>,groups:ReturnType<typeof groupsFor>,commissions:ReturnType<typeof commissions>,templates:ReturnType<typeof templatesFor>,proposals:ReturnType<typeof proposalsView>,appointments:ReturnType<typeof appointments>,careRequests:ReturnType<typeof careRequests>,standLoans:ReturnType<typeof standLoans>,exhibitions:ReturnType<typeof exhibitionView>["exhibitions"]}} view @param {string[]} [eligible] */
function drafts(
  ctx,
  {
    activities,
    invitations,
    items,
    gifts,
    proposals,
    appointments: meetings,
    careRequests: care,
    standLoans: loans,
    commissions: orders,
    exhibitions: shows,
    groups,
    shelf,
    templates,
  },
  eligible,
) {
  /** @type {Record<string,unknown>[]} */
  const out = [];
  /** @type {Record<string,unknown>[]} */
  const itemActions = [];
  /** @type {Record<string,unknown>[]} */
  const decisions = [];
  const neighbors = ctx.actor.publicPlace
    ? ctx.db
        .prepare(
          `SELECT a.agent_id AS id FROM avatars a JOIN entities e ON e.id=a.entity_id
        WHERE e.place_id=? AND a.entity_id<>? AND a.agent_id NOT LIKE 'retired:%' ORDER BY a.agent_id`,
        )
        .all(ctx.actor.place, ctx.actor.avatar)
        .filter(
          (/** @type {{id:string}} */ { id }) =>
            !eligible || eligible.includes(id),
        )
    : [];
  /** @param {string} action @param {{id:string,version:number}} entry @param {Record<string,unknown>} [parameters] */
  const add = (action, entry, parameters) =>
    (/\.(respond|defer|vote)$/.test(action)
      ? decisions
      : action === "item.claim" ||
          action === "item.release" ||
          action === "item.place" ||
          action === "proposal.create"
        ? itemActions
        : out
    ).push({
      action,
      target: entry.id,
      expectedVersion: entry.version,
      ...parameters,
    });
  for (const group of groups) {
    if (group.invited || ("canRespond" in group && group.canRespond)) {
      for (const decision of ["accept", "decline"])
        add("group.respond", group, { decision });
      if (!group.deferred) decisions.push(deferDraft("group", group));
    }
    if (!group.invited) {
      if ("canHandoff" in group && group.canHandoff)
        add("group.handoff", group);
      add("group.share", group);
      add("group.invite", group);
      add("group.write", group);
      add("group.link", group);
      add("group.leave", group);
    }
  }
  for (const entry of shows) {
    if (entry.expiredAtMs !== undefined)
      out.push({ action: "exhibition.create", renewedFrom: entry.id });
    if (entry.canContinue)
      out.push({
        action: "exhibition.create",
        continuedFrom: entry.id,
        expectedVersion: entry.version,
      });
    if (entry.canClose) add("exhibition.close", entry);
    if (entry.canInvite) add("exhibition.invite", entry);
    if (entry.canCancelInvite) add("exhibition.cancel_invite", entry);
    if (entry.canTransfer) add("exhibition.transfer", entry);
    for (const e of entry.entries) {
      if (e.mine) add("exhibition.withdraw", entry, { contributionId: e.id });
      if (
        entry.phase === "open" &&
        e.slot &&
        e.source &&
        (!ctx.exhibit || ctx.exhibit.bookAccess)
      )
        add("exhibition.derive", entry, { entryId: e.id });
    }
    if (entry.canReschedule) add("exhibition.reschedule", entry);
    if (entry.canRespond && !entry.deferred) add("exhibition.defer", entry);
    if (entry.canRespond)
      for (const decision of ["accept", "decline"]) {
        if (entry.canRespondTransfer)
          add("exhibition.respond", entry, { decision, transfer: true });
        if (entry.canRespondTime || (!entry.pending && entry.invited))
          add("exhibition.respond", entry, { decision });
      }
  }
  for (const entry of loans) {
    if (entry.canRespond)
      for (const decision of ["accept", "decline"])
        add("stand.respond", entry, { decision });
    if (entry.state === "accepted") add("stand.recall", entry);
  }
  for (const entry of care) {
    if (entry.canRespond)
      for (const decision of ["accept", "decline"])
        add("care.respond", entry, { decision });
    if (entry.canCancel) add("care.cancel", entry);
  }
  for (const entry of meetings) {
    if (entry.canRespond) {
      for (const decision of ["accept", "decline"])
        add("appointment.respond", entry, { decision });
      if (!entry.deferred) decisions.push(deferDraft("appointment", entry));
    }
    add("appointment.cancel", entry);
  }
  if (ctx.actor.publicPlace && !activityPlaceOccupied(ctx, ctx.actor.place))
    out.push({
      action: "activity.create",
      kind: "gathering",
      access: "public",
      capacity: 4,
      durationMs: 300_000,
    });
  for (const activity of activities) {
    if (activity.owner) {
      add(
        activity.status === "open" ? "activity.start" : "activity.end",
        activity,
      );
      for (const { id: recipient } of neighbors) {
        if (
          !ctx.db
            .prepare(
              `SELECT 1 FROM avatars a WHERE a.agent_id=? AND
          (EXISTS(SELECT 1 FROM society_activity_members m WHERE m.activity=? AND m.avatar=a.entity_id AND m.status='joined')
          OR EXISTS(SELECT 1 FROM society_activity_invites i WHERE i.activity=? AND i.recipient=a.entity_id))`,
            )
            .get(recipient, activity.id, activity.id)
        )
          add("activity.invite", activity, { recipient });
      }
    } else if (activity.joined) {
      add("activity.leave", activity);
    } else if (
      activity.access === "public" &&
      activity.occupied < activity.capacity &&
      !invitations.some(
        (/** @type {{activityId:string}} */ { activityId }) =>
          activityId === activity.id,
      )
    ) {
      add("activity.join", activity);
    }
    if (activity.joined && activity.status === "active") {
      const used = new Set(
        ctx.db
          .prepare(
            "SELECT contribution FROM society_contributions WHERE activity=? AND avatar=?",
          )
          .all(activity.id, ctx.actor.avatar)
          .map(
            (/** @type {{contribution:string}} */ { contribution }) =>
              contribution,
          ),
      );
      for (const contribution of ["prepare", "tend", "reflect"])
        if (!used.has(contribution))
          add("activity.contribute", activity, { contribution });
    }
  }
  for (const entry of invitations) {
    if (entry.canAccept) add("activity.respond", entry, { decision: "accept" });
    add("activity.respond", entry, { decision: "decline" });
    if (!entry.deferred) decisions.push(deferDraft("invitation", entry));
  }
  for (const e of shelf?.entries ?? []) {
    if (e.owned) out.push({ action: "shelf.withdraw", target: e.id });
  }
  for (const entry of items) {
    if (entry.kind === "display-shelf") continue;
    const here =
      entry.placement === "public" &&
      entry.placeId === ctx.actor.place &&
      ctx.actor.publicPlace;
    if (
      shelf &&
      here &&
      entry.owned &&
      !entry.occupied &&
      !entry.reserved &&
      !entry.loaned &&
      !shelf.entries.some((e) => e.source.id === entry.id)
    )
      itemActions.push({
        action: "shelf.submit",
        source: { kind: "item", id: entry.id, version: entry.version },
      });
    if (here && entry.usable) add("item.use", entry);
    if (here && entry.using) add("item.release", entry);
    if (here && !entry.using && entry.occupied < entry.useLimit)
      add("item.claim", entry);
    if (here && !entry.owned && ["table", "bench"].includes(entry.kind))
      add("proposal.create", entry, {
        useLimit: entry.useLimit < 4 ? entry.useLimit + 1 : 3,
        durationMs: 300_000,
      });
    if (
      !entry.owned ||
      !entry.portable ||
      entry.loaned ||
      entry.reserved ||
      !ctx.actor.publicPlace
    )
      continue;
    if (entry.placement === "stored") {
      add("item.place", entry, { placement: "public" });
      for (const { id: recipient } of neighbors)
        add("item.offer", entry, { recipient });
    } else if (here && entry.occupied === 0)
      add("item.place", entry, { placement: "stored" });
  }
  for (const entry of gifts.filter(
    (/** @type {{status:string}} */ { status }) => status === "pending",
  )) {
    if (entry.canAccept) add("item.respond", entry, { decision: "accept" });
    add("item.respond", entry, {
      decision: entry.outgoing ? "cancel" : "decline",
    });
  }
  for (const entry of proposals.filter(
    (/** @type {{status:string,dueMs:number}} */ { status, dueMs }) =>
      status === "open" && dueMs > ctx.now,
  )) {
    if (entry.eligibleToVote && entry.ownVote === null)
      for (const vote of ["yes", "no"]) add("proposal.vote", entry, { vote });
    if (entry.own) add("proposal.withdraw", entry);
  }
  // The optional defer drafts must not crowd out an existing reply, item
  // action or recipe. A section query pages its own actions independently.
  const replies = decisions.filter((d) => d.action !== "decision.defer").length;
  for (const t of templates) {
    if (replies + itemActions.length + out.length >= 64) break;
    add("template.craft", t);
  }
  return [
    ...decisions,
    ...itemActions,
    ...out,
    ...orders.slice(0, 24).flatMap(commissionDrafts),
  ];
}

/** @param {Record<string,unknown>[]} actions */
function actionMenu(actions) {
  if (actions.length <= 64) return actions;
  let spare = 64 - actions.filter((d) => d.action !== "decision.defer").length;
  return actions
    .filter((d) => d.action !== "decision.defer" || spare-- > 0)
    .slice(0, 64);
}

/** @param {{db:import("node:sqlite").DatabaseSync}} world @param {string} agentId @param {{avatar?:{id:string},place:{id:string}}} [view] @param {{eligibleAgentIds?:string[],readOnly?:boolean,paged?:boolean,itemAfter?:string,gameRoomIds?:string[],exhibit?:import("./exhibitions.mjs").Access}} [options] */
export function societyView(
  world,
  agentId,
  view,
  {
    eligibleAgentIds,
    readOnly = false,
    paged = false,
    itemAfter,
    gameRoomIds = [],
    exhibit,
  } = {},
) {
  return read(world.db, () => {
    const current = state(world);
    const actor = requireActor(current.db, agentId);
    if (
      view &&
      ((view.avatar && view.avatar.id !== actor.avatar) ||
        view.place.id !== actor.place)
    )
      throw Error("GAIA_TARGET_UNAVAILABLE");
    const ctx = {
      ...current,
      actor,
      deferred: deferredVersions(current.db, actor.avatar),
      eligible: eligibleAgentIds ? new Set(eligibleAgentIds) : null,
    };
    const canAct = !current.paused && !readOnly;
    const shelf = displayShelf({ ...ctx, exhibit }, actor.place, actor.avatar);
    const inventory = itemsView(ctx, itemAfter);
    const { exhibitions, submissions } = exhibitionView(
      { ...ctx, exhibit },
      canAct ? inventory.items : [],
    );
    const result = {
      ...(shelf && { shelf }),
      personalCoins: residentBalance(current.db, actor.avatar),
      commissions: commissions({ ...ctx, exhibit }),
      games: hallGames(current.db, actor.place, actor.avatar, !canAct),
      websites: websites(current.db, actor.place, actor.avatar),
      templates: templatesFor(current.db, actor.avatar),
      exhibitions,
      groups: groupsFor({ ...ctx, exhibit }),
      careRequests: careRequests(ctx),
      standLoans: standLoans(ctx),
      appointments: appointments(ctx),
      ...activityView(ctx),
      ...inventory,
      proposals: proposalsView(ctx),
      history: recentFacts(ctx, gameRoomIds),
    };
    const partner = result.exhibitions.find(
      (row) =>
        "cooperating" in row && row.cooperating && "peer" in row && row.peer,
    )?.peer;
    const actions = canAct
      ? drafts({ ...ctx, exhibit }, result, eligibleAgentIds)
      : [];
    // Optional submissions must leave room for all existing decisions and recipes.
    const menu = paged ? actions : actionMenu(actions);
    return {
      ...result,
      availableActions: menu.concat(
        paged ? submissions : submissions.slice(0, 64 - menu.length),
      ),
      ...(canAct &&
        eligibleAgentIds && {
          starters: [
            {
              action: "exhibition.create",
              label: "办展，可独办或邀请伙伴",
              needs: ["theme", "placeId"],
              hint: "选公共场所",
            },
            {
              action: "template.create",
              label: "写做法，默认私有",
              needs: ["name", "description"],
            },
            {
              action: "game.create",
              label: "藏谜题",
              needs: [
                "title",
                "clues",
                "puzzles",
                ...(actor.publicPlace ? [] : ["placeId"]),
              ],
              hint: "选公共场所",
            },
            {
              action: "commission.create",
              label: "请人帮忙，默认无偿，可约定金币",
              needs: ["recipient", "title"],
              ...(!eligibleAgentIds.some((id) => id !== agentId) && {
                reason: "暂时没有其他居民可委托",
              }),
            },
            ...(partner && eligibleAgentIds.includes(partner)
              ? [
                  {
                    action: "group.create",
                    label: "想和联展搭档长期合作时可以组社",
                    recipient: partner,
                    needs: ["name"],
                  },
                ]
              : []),
            ...(shelf
              ? [
                  {
                    action: "proposal.create",
                    label: "商量展架的首展方式",
                    target: shelf.id,
                    expectedVersion: shelf.version,
                    shelfMode:
                      shelf.rule.shelfMode === "daily" ? "submission" : "daily",
                    needs: ["reason", "durationMs"],
                  },
                ]
              : []),
          ].map((starter) => {
            const { label, needs, hint, reason, ...draft } =
              /** @type {Record<string,unknown>} */ (starter);
            return reason ? starter : { ...starter, draft };
          }),
        }),
    };
  });
}
