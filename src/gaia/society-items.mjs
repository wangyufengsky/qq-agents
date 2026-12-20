// @ts-check
import { DAY } from "./ecology-cultivated.mjs";
import { findArea } from "../../public/home-space/area-kinds.mjs";
import { interactionSchema } from "./society-protocol.mjs";
import { noticeStand } from "./stand-loans.mjs";
import {
  ownerForBoundAvatar,
  propertyPrincipalForAvatar,
} from "./property-ownership.mjs";
import {
  recordPropertyTransfer,
  transferPropertyOwnership,
} from "./property-items.mjs";
import {
  clearPropertyDisplays,
  itemRestrictions,
  propertyUnavailable,
} from "./property-state.mjs";
import {
  deny,
  expected,
  fact,
  local,
  outputId,
  requireRecipient,
} from "./society-state.mjs";

/** @param {any} db @param {string} id */
function itemRow(db, id) {
  return db
    .prepare(
      `SELECT i.*,p.avatar_id AS owner_avatar,e.version,e.place_id,json_extract(e.state,'$.work') AS work, ${itemRestrictions} FROM society_items i JOIN entities e ON e.id=i.id LEFT JOIN property_principals p ON p.id=i.owner WHERE i.id=?`,
    )
    .get(id);
}

/** @param {import("./society-state.mjs").State} ctx @param {any} item @returns {string[]} */
function uses(ctx, item) {
  return ctx.db
    .prepare(
      `
    SELECT u.avatar FROM society_item_uses u JOIN entities a ON a.id=u.avatar
    JOIN avatars v ON v.entity_id=u.avatar
    WHERE item=? AND u.due_ms>? AND a.place_id=? AND v.agent_id NOT LIKE 'retired:%'
  `,
    )
    .all(item.id, ctx.now, item.place_id)
    .map(({ avatar }) => String(avatar));
}

/** @param {any} db @param {any} item @returns {number} */
function revision(db, item) {
  db.prepare("UPDATE entities SET version=version+1 WHERE id=?").run(item.id);
  return item.version + 1;
}

// Creation can reuse this insertion contract after validating its own recipe,
// budget, owner and event inside the same world transaction.
/** @param {import("./society-state.mjs").State} ctx @param {{id?:string,itemType:string,work?:Record<string,unknown>,owner?:{avatar:string,agentId:string,room:string}|null,place?:string,portable?:boolean,useLimit?:number,originSeq?:number|null}} options */
export function createSocietyItem(
  ctx,
  {
    id = outputId("item"),
    itemType,
    work,
    owner = null,
    place = owner?.room,
    portable = true,
    useLimit = 2,
    originSeq = null,
  },
) {
  const { db } = ctx;
  if (
    !place ||
    (!owner &&
      !db
        .prepare("SELECT 1 FROM places WHERE id=? AND access='public'")
        .get(place))
  )
    deny();
  db.prepare(
    `INSERT INTO entities(id,place_id,kind,version,state,owner)
    VALUES(?,?,'society-item',1,?,?)`,
  ).run(id, place, JSON.stringify({ itemType, work }), owner?.agentId ?? null);
  db.prepare("INSERT INTO society_items VALUES(?,?,?,?,?,?,?)").run(
    id,
    owner ? ownerForBoundAvatar(db, owner.avatar) : null,
    owner ? "stored" : "public",
    itemType,
    useLimit,
    Number(portable),
    originSeq,
  );
  return id;
}

/** @param {import("./society-state.mjs").State} ctx */
export function ensureFacilities(ctx) {
  for (const [place, type] of [
    ["garden", "bench"],
    ["living", "table"],
  ]) {
    const id = "society:" + type + ":" + place;
    if (
      ctx.db.prepare("SELECT 1 FROM places WHERE id=?").get(place) &&
      !itemRow(ctx.db, id)
    )
      createSocietyItem(ctx, { id, itemType: type, place, portable: false });
  }
}

/** @param {import("./society-state.mjs").Context} ctx @param {any} item @param {string} type @param {Record<string,unknown>} [payload] */
function itemFact(ctx, item, type, payload = {}) {
  return fact(ctx, "society.item." + type, {
    target: item.id,
    members: [ctx.actor.avatar],
    payload,
    publicPlace: item.placement === "public" ? item.place_id : null,
    root: item.origin_seq,
  });
}

/** @param {import("./society-state.mjs").Context} ctx @param {any} item @param {string} recipientId */
function sendGift(ctx, item, recipientId) {
  const { db, actor } = ctx;
  if (
    item.owner_avatar !== actor.avatar ||
    item.placement !== "stored" ||
    !item.portable ||
    !actor.publicPlace ||
    propertyUnavailable(item)
  )
    deny();
  const recipient = requireRecipient(ctx, recipientId);
  if (recipient.place !== actor.place) deny();
  const target = outputId("gift");
  const eventSeq = fact(ctx, "society.item.delivered", {
    target,
    members: [actor.avatar, recipient.avatar],
  });
  const from = ownerForBoundAvatar(db, actor.avatar);
  const to = ownerForBoundAvatar(db, recipient.avatar);
  const itemVersion = transferPropertyOwnership(db, {
    item: item.id,
    giver: from,
    recipient: to,
    expectedVersion: item.version,
  });
  recordPropertyTransfer(db, {
    id: target,
    item: item.id,
    giver: from,
    recipient: to,
    source: "gaia",
    result: { eventSeq },
    at: ctx.now,
  });
  // Keep the existing terminal storage state. The root distinguishes direct delivery from legacy acceptance.
  db.prepare(
    `INSERT INTO society_gifts(id,item,sender,recipient,item_version,status,due_ms,root_seq)
    VALUES(?,?,?,?,?,'accepted',?,?)`,
  ).run(target, item.id, from, to, itemVersion, ctx.now, eventSeq);
  return { target, eventSeq, version: 1 };
}

/** @param {import("./society-state.mjs").State} ctx @param {any} gift @param {string} status @param {import("./society-state.mjs").Actor|null} [recipient] */
function settleGift(ctx, gift, status, recipient) {
  const { db } = ctx;
  const item = itemRow(db, gift.item);
  if (!item || item.owner !== gift.sender || item.version !== gift.item_version)
    deny("GAIA_SOCIETY_CONFLICT");
  if (recipient) {
    if (propertyUnavailable({ ...item, reserved: false }))
      deny("GAIA_SOCIETY_CONFLICT");
    transferPropertyOwnership(db, {
      item: item.id,
      giver: gift.sender,
      recipient: gift.recipient,
      expectedVersion: item.version,
      acceptPending: true,
    });
  } else revision(db, item);
  db.prepare(
    "UPDATE society_gifts SET status=?,version=version+1 WHERE id=?",
  ).run(status, gift.id);
  const eventSeq = fact(ctx, "society.item." + status, {
    target: gift.id,
    root: gift.root_seq,
    members: [gift.sender_avatar, gift.recipient_avatar],
  });
  if (recipient)
    recordPropertyTransfer(db, {
      id: gift.id,
      item: item.id,
      giver: gift.sender,
      recipient: gift.recipient,
      source: "gaia",
      result: { eventSeq },
      at: ctx.now,
      live: false,
    });
  return { target: gift.id, eventSeq, version: gift.version + 1 };
}

/** @param {import("./society-state.mjs").Context} ctx @param {string} avatar */
function giftSenderEligible(ctx, avatar) {
  const sender = ctx.db
    .prepare(
      "SELECT agent_id AS id FROM avatars WHERE entity_id=? AND agent_id NOT LIKE 'retired:%'",
    )
    .get(avatar);
  return (
    typeof sender?.id === "string" &&
    (!ctx.eligible || ctx.eligible.has(sender.id))
  );
}

const giftById = `SELECT g.*,s.avatar_id AS sender_avatar,r.avatar_id AS recipient_avatar
  FROM society_gifts g JOIN property_principals s ON s.id=g.sender
  JOIN property_principals r ON r.id=g.recipient WHERE g.id=?`;

/** @param {import("./society-state.mjs").Context} ctx @param {any} args */
function respond(ctx, args) {
  const avatar = ctx.actor.avatar;
  const gift = ctx.db.prepare(giftById).get(args.target);
  if (
    !gift ||
    gift.status !== "pending" ||
    gift.due_ms <= ctx.now ||
    (args.decision === "cancel"
      ? gift.sender_avatar !== avatar
      : gift.recipient_avatar !== avatar)
  )
    deny();
  expected(gift, args.expectedVersion);
  const accepted = args.decision === "accept";
  if (accepted && !giftSenderEligible(ctx, gift.sender_avatar)) deny();
  const status = accepted
    ? "accepted"
    : args.decision === "decline"
      ? "declined"
      : "canceled";
  return settleGift(ctx, gift, status, accepted ? ctx.actor : null);
}

/** @param {import("./society-state.mjs").State} ctx @param {string} id */
export function expireGift(ctx, id) {
  const row = ctx.db.prepare(giftById).get(id);
  settleGift(ctx, row, "expired");
}

/** @param {import("./society-state.mjs").State} ctx @param {string} id */
export function expireItemUse(ctx, id) {
  const { db } = ctx;
  const release = /** @type {{item:string,avatar:string}|undefined} */ (
    db
      .prepare(
        "DELETE FROM society_item_uses WHERE rowid=? RETURNING item,avatar",
      )
      .get(id)
  );
  if (!release) throw Error("GAIA_RULE_STATE_INVALID");
  const item = itemRow(db, release.item);
  revision(db, item);
  fact(ctx, "society.item.use-ended", {
    target: item.id,
    members: [release.avatar],
    root: item.origin_seq,
    publicPlace: item.placement === "public" ? item.place_id : null,
  });
}

/** @param {import("./society-state.mjs").State & {requestId?:string}} ctx @param {any} item @param {string} visitor @param {string} [avatar] */
function usePiece(ctx, item, visitor, avatar) {
  const { db } = ctx;
  const work = JSON.parse(item.work);
  if (
    propertyUnavailable(item) ||
    !interactionSchema.safeParse(work?.interaction).success
  )
    deny();
  const place =
    db
      .prepare(
        "SELECT label FROM habitat_world_islands WHERE place_id=? UNION ALL SELECT label FROM creation_spaces WHERE place_id=?",
      )
      .get(item.place_id, item.place_id)?.label ??
    findArea(item.place_id)?.label ??
    item.place_id;

  const pages = work.interaction.pages;
  const page = pages && (work.page % pages.length) + 1;
  if (page) {
    // Turning a page changes the display, not the placement version used by exhibits.
    db.prepare(
      "UPDATE entities SET state=json_set(state,'$.work.page',?) WHERE id=?",
    ).run(page, item.id);
  }
  const action = `在${place}用了一下「${work.name}」`;
  const eventSeq = fact(ctx, "society.item.used", {
    target: item.id,
    members: avatar ? [avatar] : [],
    publicPlace: item.place_id,
    root: item.origin_seq,
    payload: { title: visitor + action, ...(page && { page }) },
  });
  return {
    target: item.id,
    version: item.version,
    eventSeq,
    ...(page && { page }),
    feedback:
      "你" +
      action +
      "：" +
      work.interaction.effect +
      (page ? " " + pages[page - 1] : ""),
  };
}

/** @param {import("./society-state.mjs").State & {requestId:string}} ctx @param {{target:string,expectedVersion:number,placeId:string}} args */
export function usePublicPiece(ctx, args) {
  const item = itemRow(ctx.db, args.target);
  if (
    !item ||
    item.placement !== "public" ||
    item.place_id !== args.placeId ||
    !ctx.db
      .prepare("SELECT 1 FROM places WHERE id=? AND access='public'")
      .get(args.placeId)
  )
    deny();
  expected(item, args.expectedVersion);
  return usePiece(ctx, item, "主人");
}

/** @param {import("./society-state.mjs").Context & {exhibit?:import("./exhibitions.mjs").Access}} ctx @param {any} args */
export function itemAction(ctx, args) {
  if (args.action === "item.respond") return respond(ctx, args);
  const { db, actor } = ctx,
    item = itemRow(db, args.target);
  if (
    !item ||
    (item.owner_avatar !== actor.avatar &&
      (item.placement !== "public" || item.place_id !== actor.place))
  )
    deny();
  expected(item, args.expectedVersion);
  if (args.action === "item.offer" || args.action === "item.give")
    return sendGift(ctx, item, args.recipient);
  if (
    args.action !== "item.release" &&
    (item.consumed || item.loaned || item.reserved)
  )
    deny("GAIA_SOCIETY_CONFLICT");
  if (args.action === "item.place") {
    if (
      item.owner_avatar !== actor.avatar ||
      !item.portable ||
      actor.place === undefined
    )
      deny();
    if (args.placement === item.placement) deny("GAIA_SOCIETY_CONFLICT");
    if (args.placement === "public") local(ctx, actor.place);
    else local(ctx, item.place_id);
    if (item.held) deny("GAIA_SOCIETY_CAPACITY");
    clearPropertyDisplays(db, item.id);
    const nextPlace = args.placement === "public" ? actor.place : actor.room;
    db.prepare("UPDATE society_items SET placement=? WHERE id=?").run(
      args.placement,
      item.id,
    );
    db.prepare("UPDATE entities SET place_id=? WHERE id=?").run(
      nextPlace,
      item.id,
    );
    const eventSeq = itemFact(
      ctx,
      { ...item, placement: "public", place_id: actor.place },
      args.placement === "public" ? "placed" : "stored",
    );
    if (args.placement === "public" && item.item_type === "flower-stand")
      noticeStand(ctx, eventSeq);
    return { target: item.id, eventSeq, version: revision(db, item) };
  }
  if (item.placement !== "public") deny();
  if (args.action === "item.use") {
    local(ctx, item.place_id);
    const visitor =
      ctx.exhibit?.runtime.agent(actor.agentId)?.name ?? actor.agentId;
    return usePiece(ctx, item, visitor, actor.avatar);
  }
  if (args.action === "item.claim") {
    local(ctx, item.place_id);
    const holders = uses(ctx, item);
    if (holders.includes(actor.avatar)) deny("GAIA_SOCIETY_CONFLICT");
    if (holders.length >= item.use_limit) deny("GAIA_SOCIETY_CAPACITY");
    db.prepare(
      `INSERT INTO society_item_uses VALUES(?,?,?)
      ON CONFLICT(item,avatar) DO UPDATE SET due_ms=excluded.due_ms`,
    ).run(item.id, actor.avatar, ctx.now + 60_000);
  } else if (
    !db
      .prepare("DELETE FROM society_item_uses WHERE item=? AND avatar=?")
      .run(item.id, actor.avatar).changes
  ) {
    deny();
  }
  const eventSeq = itemFact(
    ctx,
    item,
    args.action === "item.claim" ? "claimed" : "released",
  );
  return { target: item.id, eventSeq, version: revision(db, item) };
}

const itemPageSize = 12;
const pinnedItemLimit = 8;

/** @param {import("./society-state.mjs").Context} ctx @param {string} [itemAfter] */
export function itemsView(ctx, itemAfter) {
  const { db, actor, now } = ctx;
  const readableOrigin = db.prepare(
    `SELECT 1 FROM society_event_audiences AS fact WHERE fact.seq=?
    AND ((? AND fact.public_place=?) OR EXISTS (
      SELECT 1 FROM society_event_members AS member WHERE member.seq=fact.seq AND member.avatar=?
    ))`,
  );
  const owner = propertyPrincipalForAvatar(db, actor.avatar);
  const itemRows = db
    .prepare(
      `WITH pinned AS (
        SELECT i.id FROM society_items i JOIN entities e ON e.id=i.id
        WHERE :public AND i.placement='public' AND e.place_id=:place
        AND NOT EXISTS (SELECT 1 FROM property_garden_items d WHERE d.entity_id=i.id AND d.consumed=1)
        AND NOT EXISTS (SELECT 1 FROM property_garden_loans WHERE item=i.id) AND (
          (i.owner IS NULL AND i.portable=0 AND i.item_type IN ('bench','table')) OR EXISTS (
            SELECT 1 FROM society_item_uses u WHERE u.item=i.id AND u.avatar=:avatar AND u.due_ms>:now
          )
        )
        ORDER BY (i.owner IS NULL AND i.portable=0) DESC, i.id LIMIT :pinnedLimit
      ), visible_page AS (
        SELECT i.id FROM society_items i JOIN entities e ON e.id=i.id
        WHERE i.id>:after AND ((:public AND i.placement='public' AND e.place_id=:place
          AND NOT EXISTS (SELECT 1 FROM property_garden_loans WHERE item=i.id)) OR i.owner=:owner)
          AND NOT EXISTS (SELECT 1 FROM pinned WHERE pinned.id=i.id)
          AND NOT EXISTS (SELECT 1 FROM property_garden_items d WHERE d.entity_id=i.id AND d.consumed=1)
        ORDER BY i.id LIMIT :pageLimit
      ), selected AS (
        SELECT id,1 AS pinned FROM pinned
        UNION ALL SELECT id,0 FROM visible_page
      )
      SELECT i.*,e.version,e.place_id,json_extract(e.state,'$.work') AS work,s.pinned, ${itemRestrictions} FROM selected s
      JOIN society_items i ON i.id=s.id JOIN entities e ON e.id=s.id
      ORDER BY s.pinned DESC,i.id`,
    )
    .all({
      place: actor.place,
      public: Number(actor.publicPlace),
      avatar: actor.avatar,
      owner: owner ?? null,
      now,
      after: itemAfter ?? "",
      pinnedLimit: pinnedItemLimit,
      pageLimit: itemPageSize + 1,
    });
  const unpinned = itemRows.filter(
    (/** @type {{pinned:number}} */ row) => !row.pinned,
  );
  const extra = unpinned.length > itemPageSize;
  const itemPage = {
    after: itemAfter ?? null,
    nextAfter: extra ? String(unpinned[itemPageSize - 1].id) : null,
  };
  const items = (extra ? itemRows.slice(0, -1) : itemRows).map(
    (/** @type {any} */ i) => {
      const holders = i.loaned ? [] : uses(ctx, i);
      const work = JSON.parse(i.work);
      const usable =
        i.placement === "public" &&
        i.place_id === actor.place &&
        !propertyUnavailable(i) &&
        interactionSchema.safeParse(work?.interaction).success;
      const offsite = i.loaned && i.item_type !== "flower-stand";
      return {
        id: i.id,
        kind: i.item_type,
        ...(work && { work }),
        ...(usable && { usable }),
        version: i.version,
        placement: offsite ? "stored" : i.placement,
        owned: i.owner === owner,
        placeId: !offsite && i.placement === "public" ? i.place_id : null,
        useLimit: i.use_limit,
        occupied: holders.length,
        using: holders.includes(actor.avatar),
        portable: Boolean(i.portable),
        ...(i.loaned && { loaned: true }),
        originSeq:
          i.origin_seq !== null &&
          readableOrigin.get(
            i.origin_seq,
            actor.publicPlace,
            actor.place,
            actor.avatar,
          )
            ? i.origin_seq
            : null,
        reserved: i.owner === owner && Boolean(i.reserved),
      };
    },
  );
  const gifts = db
    .prepare(
      `SELECT g.id,g.version,
      CASE WHEN root.type='society.item.delivered' THEN 'delivered' ELSE g.status END AS status,
      g.due_ms AS dueMs,p_from.avatar_id AS sender,s.item_type AS kind,
      CASE WHEN p.entity_id IS NOT NULL THEN json_extract(e.state,'$.work.name') END AS label
    FROM society_gifts g JOIN society_items s ON s.id=g.item
    JOIN events root ON root.seq=g.root_seq
    JOIN property_principals p_from ON p_from.id=g.sender
    JOIN entities e ON e.id=g.item
    LEFT JOIN pack_objects p ON p.entity_id=g.item
    WHERE (sender=? OR recipient=?) AND (g.status<>'pending' OR g.due_ms>?)
    ORDER BY g.rowid DESC LIMIT 24`,
    )
    .all(owner ?? null, owner ?? null, now)
    .map(
      (
        /** @type {{id:string,version:number,status:string,dueMs:number,sender:string,kind:string,label:string|null}} */ {
          sender,
          label,
          ...gift
        },
      ) => ({
        ...gift,
        ...(label && { label }),
        outgoing: sender === actor.avatar,
        canAccept:
          gift.status === "pending" &&
          sender !== actor.avatar &&
          giftSenderEligible(ctx, sender),
      }),
    );
  return { items, gifts, itemPage };
}

/** @param {import("node:sqlite").DatabaseSync} db @param {string} id */
export function shelfRules(db, id) {
  const [rule, previous] = db
    .prepare(
      `
   SELECT a.target AS proposalId,e.seq,e.at_ms,e.payload
   FROM society_proposals p JOIN society_event_audiences a ON a.root_seq=p.root_seq
   JOIN events e ON e.seq=a.seq
   WHERE p.item=? AND e.type='society.proposal.adopted' AND json_extract(e.payload,'$.shelfMode') IS NOT NULL
   ORDER BY e.seq DESC LIMIT 2`,
    )
    .all(id)
    .map((r) => {
      const { shelfMode, reason, proposerName } = JSON.parse(String(r.payload));
      return {
        shelfMode,
        reason,
        proposerName,
        proposalId: r.proposalId,
        seq: r.seq,
        effectiveDay: Math.floor(Number(r.at_ms) / DAY) + 1,
      };
    });
  return {
    rule: rule ?? { shelfMode: "submission" },
    ...(previous && { previous }),
  };
}

/** @param {import("node:sqlite").DatabaseSync} db @param {number} root */
function proposedRule(db, root) {
  const data = db.prepare("SELECT payload FROM events WHERE seq=?").get(root);
  const { shelfMode, reason, proposerName } = JSON.parse(String(data?.payload));
  if (shelfMode) return { shelfMode, reason, proposerName };
}

/** @param {import("./society-state.mjs").State} ctx @param {any} row @param {string} status */
function proposalFact(ctx, row, status) {
  return fact(ctx, "society.proposal." + status, {
    target: row.id,
    root: row.root_seq,
    members: [
      row.proposer,
      ...ctx.db
        .prepare(
          "SELECT avatar FROM society_electors WHERE proposal=? AND vote IS NOT NULL",
        )
        .all(row.id)
        .map(({ avatar }) => avatar),
    ],
    publicPlace: row.place_id,
    payload: proposedRule(ctx.db, row.root_seq) ?? { useLimit: row.use_limit },
  });
}

/** @param {import("./society-state.mjs").Context} ctx @param {string} place @returns {{avatar:string,id:string}[]} */
function electorate(ctx, place) {
  return ctx.db
    .prepare(
      `SELECT avatars.entity_id AS avatar,avatars.agent_id AS id
    FROM avatars JOIN entities ON entities.id=avatars.entity_id
    WHERE place_id=? AND avatars.agent_id NOT LIKE 'retired:%' ORDER BY avatars.entity_id`,
    )
    .all(place)
    .filter(
      (/** @type {{avatar:string,id:string}} */ { id }) =>
        !ctx.eligible || ctx.eligible.has(id),
    );
}

/** @param {import("./society-state.mjs").Context & {exhibit?:import("./exhibitions.mjs").Access}} ctx @param {any} args */
function createProposal(ctx, args) {
  const { db, actor } = ctx,
    item = itemRow(db, args.target);
  if (
    !item ||
    item.owner ||
    item.portable ||
    item.placement !== "public" ||
    item.item_type === "memorial"
  )
    deny();
  local(ctx, item.place_id);
  expected(item, args.expectedVersion);
  const shelf = item.item_type === "display-shelf";
  if (shelf !== !!args.shelfMode) deny();
  if (
    shelf
      ? shelfRules(db, item.id).rule.shelfMode === args.shelfMode
      : item.use_limit === args.useLimit
  )
    deny("GAIA_SOCIETY_CONFLICT");
  const target = outputId("proposal");
  const voters = electorate(ctx, item.place_id);
  if (!voters.some(({ avatar }) => avatar === actor.avatar)) deny();
  const eventSeq = fact(ctx, "society.proposal.created", {
    target,
    members: [actor.avatar],
    publicPlace: item.place_id,
    payload: shelf
      ? {
          shelfMode: args.shelfMode,
          reason: args.reason,
          proposerName:
            ctx.exhibit?.runtime.agent(actor.agentId)?.name ?? "花园居民",
        }
      : { useLimit: args.useLimit },
  });
  db.prepare(
    `INSERT INTO society_proposals(id,item,proposer,place_id,expected_item_version,use_limit,due_ms,status,root_seq)
    VALUES(?,?,?,?,?,?,?,'open',?)`,
  ).run(
    target,
    item.id,
    actor.avatar,
    item.place_id,
    item.version,
    args.useLimit ?? item.use_limit,
    ctx.now + args.durationMs,
    eventSeq,
  );
  const register = db.prepare(
    "INSERT INTO society_electors(proposal,avatar) VALUES(?,?)",
  );
  for (const { avatar } of voters) register.run(target, avatar);
  return { target, eventSeq, version: 1 };
}

/** @param {any} db @param {string} id */
function tally(db, id) {
  return db
    .prepare(
      `SELECT count(*) AS eligible,
  count(CASE WHEN vote='yes' THEN 1 END) AS yes,
  count(CASE WHEN vote='no' THEN 1 END) AS no
  FROM society_electors WHERE proposal=?`,
    )
    .get(id);
}

/** @param {import("./society-state.mjs").Context} ctx @param {any} row @param {any} args */
function vote(ctx, row, args) {
  const { db, actor } = ctx;
  if (
    !db
      .prepare(
        "UPDATE society_electors SET vote=? WHERE proposal=? AND avatar=? AND vote IS NULL",
      )
      .run(args.vote, row.id, actor.avatar).changes
  )
    deny("GAIA_SOCIETY_CONFLICT");
  const { eligible, yes, no } = tally(db, row.id),
    threshold = Math.floor(eligible / 2) + 1;
  if (yes >= threshold) {
    const item = itemRow(db, row.item);
    if (
      !item ||
      item.version !== row.expected_item_version ||
      uses(ctx, item).length > row.use_limit
    )
      return "conflicted";
    if (item.item_type !== "display-shelf")
      db.prepare("UPDATE society_items SET use_limit=? WHERE id=?").run(
        row.use_limit,
        item.id,
      );
    revision(db, item);
    return "adopted";
  }
  return eligible - no < threshold ? "rejected" : "open";
}

/** @param {import("./society-state.mjs").Context} ctx @param {any} args */
export function proposalAction(ctx, args) {
  if (args.action === "proposal.create") return createProposal(ctx, args);
  const { db, actor } = ctx,
    row = db
      .prepare("SELECT * FROM society_proposals WHERE id=?")
      .get(args.target);
  if (!row || row.status !== "open" || row.due_ms <= ctx.now) deny();
  local(ctx, row.place_id);
  expected(row, args.expectedVersion);
  if (args.action === "proposal.withdraw" && row.proposer !== actor.avatar)
    deny();
  const status =
    args.action === "proposal.withdraw" ? "withdrawn" : vote(ctx, row, args);
  db.prepare(
    "UPDATE society_proposals SET status=?,version=version+1 WHERE id=?",
  ).run(status, row.id);
  const eventSeq = proposalFact(ctx, row, status === "open" ? "voted" : status);
  return { target: row.id, eventSeq, version: row.version + 1, result: status };
}

/** @param {import("./society-state.mjs").State} ctx @param {string} id */
export function expireProposal(ctx, id) {
  const row = ctx.db
    .prepare("SELECT * FROM society_proposals WHERE id=?")
    .get(id);
  ctx.db
    .prepare(
      "UPDATE society_proposals SET status='expired',version=version+1 WHERE id=?",
    )
    .run(id);
  proposalFact(ctx, row, "expired");
}

/** @param {import("./society-state.mjs").Context} ctx */
export function proposalsView(ctx) {
  const { db, actor } = ctx;
  if (!actor.publicPlace) return [];
  return db
    .prepare(
      `SELECT p.id,p.item AS itemId,p.proposer,p.version,p.status,p.due_ms AS dueMs,p.use_limit AS useLimit,
    json_extract(e.payload,'$.shelfMode') AS shelfMode,json_extract(e.payload,'$.proposerName') AS proposerName,json_extract(e.payload,'$.reason') AS reason
    FROM society_proposals p JOIN events e ON p.root_seq=e.seq WHERE p.place_id=? ORDER BY p.rowid DESC LIMIT 24`,
    )
    .all(actor.place)
    .map(
      (
        /** @type {{id:string,itemId:string,proposer:string,version:number,status:string,dueMs:number,useLimit:number,shelfMode:string|null,reason:string|null,proposerName:string|null}} */ {
          proposer,
          shelfMode,
          reason,
          proposerName,
          useLimit,
          ...entry
        },
      ) => {
        const ballot = db
          .prepare(
            "SELECT vote FROM society_electors WHERE proposal=? AND avatar=?",
          )
          .get(entry.id, actor.avatar);
        return {
          ...entry,
          ...(shelfMode ? { shelfMode, reason, proposerName } : { useLimit }),
          ...tally(db, entry.id),
          own: proposer === actor.avatar,
          eligibleToVote: !!ballot,
          ownVote: ballot?.vote ?? null,
        };
      },
    );
}
