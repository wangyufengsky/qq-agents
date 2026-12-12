// @ts-check
import { publishedGatheringPhoto } from "../home/astral-gazette.mjs";
import { createActivity, openingView } from "./society-activities.mjs";
import { itemRestrictions, propertyUnavailable } from "./property-state.mjs";
import {
  deny,
  expected,
  fact,
  local,
  outputId,
  requireRecipient,
  resident,
} from "./society-state.mjs";

/** @typedef {{runtime:any,subject:boolean}} Access */
/** @typedef {import("./society-state.mjs").Context & {exhibit?:Access}} Context */
/** @typedef {{kind:"item",id:string,version:number}|{kind:"book",id:string,publishedAt:number}|{kind:"photo",id:string}} Source */
/** @typedef {{id:string,by:string,source:Source,placementSeq?:number,atMs:number,required?:boolean}} Entry */
/** @typedef {{id:string,theme:string,placeId:string,version:number,owner:string,partner?:string,invite?:string,transfer?:boolean,entries:Entry[],phase:"preparing"|"arranged"|"open"|"ended"|"canceled",activityId?:string,openedSeq?:number,openedAt?:number,endedAt?:number}} Show */

// Resolve the current revision before checking membership. Someone who has
// left must not get an earlier private copy through their old invitation.
/** @param {{db:any}} ctx @param {string} [id] @returns {(Show & {root:number})[]} */
function shows({ db }, id) {
  return db
    .prepare(
      `SELECT a.root_seq AS root,e.payload,max(e.seq) FROM events e JOIN society_event_audiences a USING(seq)
 WHERE e.type='society.exhibition.revised' AND (? IS NULL OR a.target=?)
 GROUP BY a.root_seq ORDER BY max(e.seq) DESC`,
    )
    .all(id ?? null, id ?? null)
    .map((/** @type {any} */ r) => ({
      ...JSON.parse(r.payload),
      root: r.root,
    }));
}

/** @param {import("node:sqlite").DatabaseSync} db */
export function publicExhibitions(db) {
  const live = db.prepare(
    "SELECT 1 FROM society_event_audiences a JOIN places p ON p.id=a.public_place WHERE a.seq=? AND a.public_place=? AND p.access='public'",
  );
  return shows({ db })
    .filter((show) => show.openedSeq && live.get(show.openedSeq, show.placeId))
    .map(({ id, placeId, theme, phase, activityId }) => ({
      id,
      placeId,
      theme,
      phase,
      activityId,
    }));
}

/** @param {Context} ctx @param {string} avatar */
function current(ctx, avatar) {
  const person = resident(ctx, avatar);
  if (person && (!ctx.eligible || ctx.eligible.has(person.id))) return person;
}

/** @param {Context} ctx @param {Show} show @param {Entry} entry */
function resolve(ctx, show, { source, by, placementSeq }) {
  const author = current(ctx, by);
  if (!author) return;
  const { db, exhibit } = ctx;
  if (source.kind === "item") {
    const item = db
      .prepare(
        `SELECT i.item_type AS kind,json_extract(e.state,'$.work.name') AS title,
   json_extract(e.state,'$.work.creatorAvatarId') AS creatorAvatarId, ${itemRestrictions}
   FROM society_items i JOIN entities e ON e.id=i.id JOIN property_principals p ON p.id=i.owner
   JOIN society_event_audiences a ON a.target=i.id AND a.public_place=e.place_id AND a.seq=?
   WHERE i.id=? AND e.version=? AND i.placement='public' AND e.place_id=? AND p.avatar_id=?`,
      )
      .get(placementSeq, source.id, source.version, show.placeId, by);
    if (item && !propertyUnavailable(item))
      return {
        title: item.title,
        kind: item.kind,
        creatorAvatarId: item.creatorAvatarId,
      };
    return;
  }
  if (!exhibit || !author.generation) return;
  const { runtime } = exhibit;
  if (source.kind === "photo") {
    const photo = publishedGatheringPhoto(runtime, db, source.id);
    if (photo?.generation === author.generation && photo?.owner === author.id)
      return { title: "星屿合影" };
    return;
  }
  if (!runtime.agent(author.id).tools.includes("story_circle")) return;
  const book = db
    .prepare(
      `SELECT json_extract(document,'$.title') AS title
 FROM habitat_story_books WHERE id=? AND shelf='library' AND json_extract(document,'$.publishedAt')=?
 AND EXISTS(SELECT 1 FROM json_each(document,'$.paragraphs') WHERE json_extract(value,'$.author.key')=?)`,
    )
    .get(source.id, source.publishedAt, author.generation);
  if (book) return { title: book.title };
}
/** @param {Context} ctx */
function readsBooks(ctx) {
  return (
    ctx.exhibit?.subject &&
    ctx.exhibit.runtime.agent(ctx.actor.agentId).tools.includes("story_circle")
  );
}

/** @param {Show} show @param {string} by @param {string} [id] */
function withdraw(show, by, id) {
  const removed = show.entries.filter(
    (e) => e.by === by && (!id || e.id === id),
  );
  if (id && !removed.length) deny();
  show.entries = show.entries.filter((e) => !removed.includes(e));
  if (
    show.phase === "arranged" &&
    (removed.some((e) => e.required) ||
      !show.entries.some((e) => e.required !== undefined))
  )
    show.phase = "preparing";
}

/** @param {Context} ctx @param {any} args */
export function exhibitionAction(ctx, args) {
  const me = ctx.actor.avatar;
  /** @type {Show} */
  let show;
  let root;
  let change = args.action.slice("exhibition.".length);
  if (args.action === "exhibition.create") {
    const invite = requireRecipient(ctx, args.recipient).avatar;
    if (
      !current(ctx, invite) ||
      !ctx.db
        .prepare("SELECT 1 FROM places WHERE id=? AND access='public'")
        .get(args.placeId)
    )
      deny();
    show = {
      id: outputId("exhibition"),
      theme: args.theme,
      placeId: args.placeId,
      version: 1,
      owner: me,
      invite,
      entries: [],
      phase: "preparing",
    };
  } else {
    const prior = shows(ctx, args.target)[0];
    if (!prior || ![prior.owner, prior.partner, prior.invite].includes(me))
      deny();
    expected(prior, args.expectedVersion);
    ({ root, ...show } = prior);
    const owner = show.owner === me;
    const preparing = show.phase === "preparing" || show.phase === "arranged";
    const active = preparing || show.phase === "open";
    if (show.invite === me && args.action !== "exhibition.respond") deny();
    switch (args.action) {
      case "exhibition.respond": {
        if (!active || !current(ctx, show.owner)) deny();
        const yes = args.decision === "accept";
        if (show.invite === me) {
          if (yes) show.partner = me;
          delete show.invite;
        } else if (show.transfer && show.partner === me) {
          if (yes) {
            show.partner = show.owner;
            show.owner = me;
          }
          delete show.transfer;
        } else deny();
        change = args.decision;
        break;
      }
      case "exhibition.transfer":
        if (
          !owner ||
          !active ||
          !show.partner ||
          !current(ctx, show.partner) ||
          show.transfer
        )
          deny();
        show.transfer = true;
        break;
      case "exhibition.leave":
        if (!active || show.partner !== me) deny();
        withdraw(show, me);
        delete show.partner;
        delete show.transfer;
        break;
      case "exhibition.contribute": {
        if (!preparing) deny();
        const source = args.source;
        if (source.kind === "book" && !readsBooks(ctx)) deny();
        const entry = {
          id: outputId("exhibit"),
          by: me,
          source,
          atMs: ctx.now,
          // Bind the placement fact once. A withdrawn audience cannot fall
          // back to an earlier public placement of the same object.
          ...(source.kind === "item" && {
            placementSeq:
              ctx.db
                .prepare(
                  `SELECT a.seq FROM society_event_audiences a JOIN events e USING(seq)
            WHERE a.target=? AND e.type IN ('creation.item.planted','society.item.placed')
            ORDER BY a.seq DESC LIMIT 1`,
                )
                .get(source.id)?.seq ?? null,
          }),
        };
        if (!resolve(ctx, show, entry)) deny();
        if (
          show.entries.some(
            (e) => e.source.kind === source.kind && e.source.id === source.id,
          )
        )
          deny("GAIA_SOCIETY_CONFLICT");
        show.entries.push(entry);
        break;
      }
      case "exhibition.withdraw":
        withdraw(show, me, args.contributionId);
        break;
      case "exhibition.arrange": {
        if (!preparing || !owner) deny();
        const picks = new Map(
          args.selection.map(
            (/** @type {{id:string,required:boolean}} */ e) => [
              e.id,
              e.required,
            ],
          ),
        );
        if (picks.size !== args.selection.length) deny();
        for (const entry of show.entries) {
          if (picks.has(entry.id)) {
            if (!resolve(ctx, show, entry)) deny();
            entry.required = picks.get(entry.id);
            picks.delete(entry.id);
          } else delete entry.required;
        }
        if (picks.size) deny();
        show.phase = "arranged";
        break;
      }
      case "exhibition.open": {
        if (!owner || show.phase !== "arranged") deny();
        local(ctx, show.placeId);
        const lost = show.entries.filter(
          (e) => e.required !== undefined && !resolve(ctx, show, e),
        );
        show.entries = show.entries.filter((e) => !lost.includes(e));
        if (
          lost.some((e) => e.required) ||
          !show.entries.some((e) => e.required !== undefined)
        ) {
          show.phase = "preparing";
          change = "materials-changed";
          break;
        }
        if (args.opening)
          show.activityId = createActivity(ctx, {
            kind: "gathering",
            access: "public",
            ...args.opening,
          }).target;
        show.phase = "open";
        show.openedAt = ctx.now;
        delete show.invite;
        show.openedSeq = fact(ctx, "society.exhibition.opened", {
          target: show.id,
          publicPlace: show.placeId,
        });
        break;
      }
      case "exhibition.close":
        if (!owner || !active) deny();
        show.phase = preparing ? "canceled" : "ended";
        show.endedAt = ctx.now;
        delete show.transfer;
        delete show.invite;
        if (!preparing)
          fact(ctx, "society.exhibition.ended", {
            target: show.id,
            publicPlace: show.placeId,
          });
        break;
      default:
        deny();
    }
    show.version++;
  }
  const members = [
    show.owner,
    ...(show.partner ? [show.partner] : []),
    ...(show.invite ? [show.invite] : []),
    me,
  ];
  const eventSeq = fact(ctx, "society.exhibition.revised", {
    target: show.id,
    root,
    members,
    payload: { ...show },
  });
  return {
    target: show.id,
    version: show.version,
    eventSeq,
    change,
    phase: show.phase,
    ...(show.activityId && { activityId: show.activityId }),
  };
}

/** @param {Context} ctx */
export function exhibitions(ctx) {
  return shows(ctx).flatMap((show) => {
    const me = ctx.actor.avatar;
    const member = me === show.owner || me === show.partner;
    const invited = me === show.invite;
    const localPublic =
      ctx.actor.publicPlace &&
      ctx.actor.place === show.placeId &&
      show.openedSeq &&
      ctx.db
        .prepare(
          "SELECT 1 FROM society_event_audiences WHERE seq=? AND public_place=?",
        )
        .get(show.openedSeq, show.placeId);
    if (!member && !invited && !localPublic) return [];
    const entries = show.entries.flatMap((entry) => {
      if (!member && (!localPublic || entry.required === undefined)) return [];
      const live = resolve(ctx, show, entry);
      const info = {
        id: entry.id,
        atMs: entry.atMs,
        ...(entry.required !== undefined && { required: entry.required }),
        mine: me === entry.by,
      };
      // Never copy an old title, a private draft, or a media access handle.
      if (!live) return member ? [{ ...info, available: false }] : [];
      if (entry.source.kind === "book" && !readsBooks(ctx))
        return member ? [{ ...info, available: true, restricted: true }] : [];
      if (
        entry.source.kind === "item" &&
        ctx.actor.place !== show.placeId &&
        me !== entry.by
      )
        return member ? [{ ...info, available: true, atVenue: true }] : [];
      return [
        {
          ...info,
          available: true,
          source: entry.source,
          ...live,
          contributor: resident(ctx, entry.by)?.id ?? null,
        },
      ];
    });
    const activity =
      localPublic && show.activityId && openingView(ctx, show.activityId);
    return [
      {
        id: show.id,
        theme: show.theme,
        version: show.version,
        placeId: show.placeId,
        phase: show.phase,
        ...(show.openedAt !== undefined && { openedAt: show.openedAt }),
        ...(show.endedAt !== undefined && { endedAt: show.endedAt }),
        entries,
        ...(activity && { opening: activity }),
        ...(member || invited
          ? {
              owner: me === show.owner,
              invited,
              peer:
                current(
                  ctx,
                  me === show.owner
                    ? (show.partner ?? show.invite ?? "")
                    : show.owner,
                )?.id ?? null,
              transferPending: !!show.transfer,
              canRespond: invited || (!!show.transfer && show.partner === me),
            }
          : {}),
      },
    ];
  });
}
