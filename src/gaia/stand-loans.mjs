// @ts-check
import { DAY } from "./ecology-cultivated.mjs";
import { astralGrowthView, astralSeasonLength } from "./astral-town.mjs";
import {
  astralBlueprintAt,
  astralNpcWitnesses,
  canReplyToNpc,
  marketPlace,
} from "./astral-npcs.mjs";
import {
  activeAstralJourney,
  astralAvatarPosition,
} from "./astral-navigation.mjs";
import { recordNpcNews } from "./astral-npc-life.mjs";
import {
  deny,
  expected,
  fact,
  memberRevisions,
  outputId,
} from "./society-state.mjs";
import { itemRestrictions, propertyUnavailable } from "./property-state.mjs";

/** @typedef {import("./society-state.mjs").Context} Context */
/** @typedef {import("./society-state.mjs").State} State */
/** @typedef {State["db"]} Db */
/** @typedef {{id:string,version:number,state:string,owner:string,itemId:string,itemVersion:number,placeId:string,sourceSeq:number,untilMs:number}} Loan */
const keeper = "seed-keeper";

// Placement is the witnessable fact. A title, a gift or a later visit says
// nothing about who was standing nearby when the work went on display.
/** @param {Context} ctx @param {number} seq */
export function noticeStand({ db, actor }, seq) {
  const board = astralBlueprintAt(db, actor.place);
  if (!board || activeAstralJourney(db, actor.avatar)) return;
  const at =
    astralAvatarPosition(db, actor.avatar, actor.place)?.at ??
    board.anchors.find((a) => a.id === board.access.entry)?.at;
  const witnesses = astralNpcWitnesses(db, actor.place, at);
  if (witnesses.length)
    recordNpcNews(
      db,
      seq,
      actor.place,
      "花架摆放",
      "有人在这里摆出了一座木花架。",
      witnesses,
    );
}

/** @param {Db} db @param {string} place */
function venue(db, place) {
  return (
    place === marketPlace(db) &&
    astralGrowthView(db, place, astralBlueprintAt(db, place)).some(
      (x) => x.kind === "flowers",
    )
  );
}

/** @param {Db} db @param {string} owner @param {string} place @param {number} [seq] */
function witnessed(db, owner, place, seq) {
  return /** @type {{itemId:string,principal:string,itemVersion:number,sourceSeq:number,loaned:number,held:number,reserved:number,consumed:number}|undefined} */ (
    db
      .prepare(
        `SELECT i.id AS itemId,i.owner AS principal,e.version AS itemVersion,a.seq AS sourceSeq,${itemRestrictions}
    FROM astral_npc_news_heard h JOIN society_event_audiences a ON a.seq=h.news_seq
    JOIN society_event_members m ON m.seq=a.seq AND m.avatar=?
    JOIN property_principals p ON p.avatar_id=m.avatar JOIN society_items i ON i.id=a.target AND i.owner=p.id
    JOIN entities e ON e.id=i.id AND e.place_id=a.public_place
    JOIN places place ON place.id=e.place_id AND place.access='public'
    WHERE h.npc_id='seed-keeper' AND h.via IS NULL AND a.public_place=? AND i.placement='public'
    AND i.item_type='flower-stand' AND (? IS NULL OR a.seq=?)
    AND NOT EXISTS(SELECT 1 FROM society_event_audiences later JOIN events ev USING(seq)
      WHERE later.target=i.id AND later.seq>a.seq AND ev.type IN ('society.item.stored','society.item.placed'))
    ORDER BY a.seq DESC LIMIT 1`,
      )
      .get(owner, place, seq ?? null, seq ?? null)
  );
}

/** @param {Pick<State,"db"|"now">} ctx @param {Loan} entry @param {number} [root] */
function save(ctx, entry, root) {
  return fact(ctx, "society.stand." + entry.state, {
    members: [entry.owner],
    target: entry.id,
    root,
    payload: { ...entry },
  });
}

/** @param {Db} db @param {string} owner @param {string} place @param {number} now */
export function askForStand(db, owner, place, now) {
  const start = now - (now % astralSeasonLength);
  if (
    db
      .prepare(
        "SELECT 1 FROM events WHERE type='society.stand.requested' AND at_ms>=? LIMIT 1",
      )
      .get(start)
  )
    return;
  const item = witnessed(db, owner, place);
  if (!item || propertyUnavailable(item) || !venue(db, place)) return;
  // Another season alone is no reason to ask again about an unchanged display.
  if (
    db
      .prepare(
        "SELECT 1 FROM events WHERE type='society.stand.requested' AND json_extract(payload,'$.sourceSeq')=?",
      )
      .get(item.sourceSeq)
  )
    return;
  const entry = {
    id: outputId("stand"),
    version: 1,
    state: "requested",
    owner,
    placeId: place,
    itemId: item.itemId,
    itemVersion: item.itemVersion,
    sourceSeq: item.sourceSeq,
    untilMs: Math.min(start + astralSeasonLength, now + DAY),
  };
  save({ db, now }, entry);
  return {
    id: entry.id,
    version: entry.version,
    itemId: entry.itemId,
    placeId: place,
    untilMs: entry.untilMs,
    sourceSeq: entry.sourceSeq,
  };
}

/** @param {Context} ctx @param {Loan} loan */
function available(ctx, loan) {
  const { db, now } = ctx;
  if (
    now >= loan.untilMs ||
    !db
      .prepare("SELECT 1 FROM astral_npcs WHERE id=? AND activity<>'away'")
      .get(keeper) ||
    !venue(db, loan.placeId)
  )
    return;
  const item = witnessed(db, loan.owner, loan.placeId, loan.sourceSeq);
  if (
    item &&
    item.itemId === loan.itemId &&
    item.itemVersion === loan.itemVersion &&
    !propertyUnavailable(item)
  )
    return item;
}

// A change of shift delays a reply without canceling the invitation.
/** @param {Context} ctx @param {Loan} loan */
function canRespond(ctx, loan) {
  return (
    ctx.actor.publicPlace &&
    ctx.actor.place === loan.placeId &&
    canReplyToNpc(ctx.db, ctx.actor.avatar, loan.placeId, keeper)
  );
}

/** @param {Context} ctx */
export function standLoans(ctx) {
  return memberRevisions(ctx, "stand").map((/** @type {Loan} */ row) => {
    const { id, version, itemId, placeId, untilMs, sourceSeq } = row;
    const pending = row.state === "requested";
    const current = pending && available(ctx, row);
    return {
      id,
      version,
      itemId,
      placeId,
      untilMs,
      sourceSeq,
      state: pending && !current ? "canceled" : row.state,
      canRespond: Boolean(current && canRespond(ctx, row)),
    };
  });
}

/** @param {State} ctx @param {string} id */
export function returnStand(ctx, id) {
  const { db } = ctx;
  const row = db
    .prepare(
      `DELETE FROM property_garden_loans WHERE event_id=? RETURNING item`,
    )
    .get(id);
  if (!row) deny();
  const accepted = db
    .prepare(
      "SELECT payload,cause_seq AS root_seq FROM events WHERE seq=? AND type='society.stand.accepted'",
    )
    .get(Number(id.slice(6)));
  if (!accepted) throw Error("GAIA_RULE_STATE_INVALID");
  const entry = JSON.parse(String(accepted.payload));
  db.prepare("UPDATE entities SET version=version+1 WHERE id=?").run(row.item);
  const eventSeq = save(
    ctx,
    { ...entry, state: "returned", version: entry.version + 1 },
    Number(accepted.root_seq),
  );
  // A return is a memory, not another greeting or a relationship reward.
  db.prepare("INSERT INTO astral_npc_memories VALUES(?,?,?,?)").run(
    keeper,
    entry.owner,
    eventSeq,
    "借来布置野花展的花架已经在原处归还。",
  );
  return {
    eventSeq,
    target: entry.id,
    change: "returned",
    version: entry.version + 1,
  };
}

/** @param {Context} ctx @param {any} args */
export function standAction(ctx, args) {
  const prior = memberRevisions(ctx, "stand", args.target)[0];
  if (!prior || prior.owner !== ctx.actor.avatar) deny();
  expected(prior, args.expectedVersion);
  const { root, seq, ...entry } = prior;
  if (args.action === "stand.recall") {
    if (entry.state !== "accepted") deny();
    return returnStand(ctx, "stand:" + seq);
  }
  if (entry.state !== "requested") deny();
  const item = available(ctx, entry);
  if (!item) deny("GAIA_VERSION_CONFLICT");
  if (!canRespond(ctx, entry)) deny();
  entry.state = args.decision === "accept" ? "accepted" : "declined";
  entry.version++;
  const eventSeq = save(ctx, entry, root);
  if (entry.state === "accepted") {
    // On-site use leaves the physical location and title unchanged.
    ctx.db
      .prepare(
        "INSERT INTO property_garden_loans(item,event_id,owner) VALUES(?,?,?)",
      )
      .run(entry.itemId, "stand:" + eventSeq, item.principal);
    ctx.db
      .prepare("UPDATE entities SET version=version+1 WHERE id=?")
      .run(entry.itemId);
  }
  return {
    eventSeq,
    target: entry.id,
    change: entry.state,
    version: entry.version,
  };
}

/** @param {Db} db @param {string} place */
export function flowerShow(db, place) {
  const row = db
    .prepare(
      `SELECT json_extract(e.payload,'$.untilMs') AS untilMs FROM property_garden_loans l
  JOIN events e ON e.seq=CAST(substr(l.event_id,7) AS INTEGER)
  JOIN entities i ON i.id=l.item JOIN society_event_audiences a ON a.seq=json_extract(e.payload,'$.sourceSeq') AND a.public_place=i.place_id
  WHERE l.event_id GLOB 'stand:*' AND i.place_id=?`,
    )
    .get(place);
  if (row && venue(db, place))
    return { label: "榆树旁的野花展", untilMs: Number(row.untilMs) };
}
