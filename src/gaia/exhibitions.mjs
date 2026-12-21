// @ts-check
import { createHash } from "node:crypto";
import { createSocietyItem } from "./society-items.mjs";
import { createActivity, openingView } from "./society-activities.mjs";
import { itemRestrictions, propertyUnavailable } from "./property-state.mjs";
import {
  deferredVersions,
  deny,
  expected,
  fact,
  local,
  outputId,
  requireRecipient,
  resident,
} from "./society-state.mjs";

/** @typedef {{runtime:any,bookAccess:boolean}} Access */
/** @typedef {import("./society-state.mjs").Context & {exhibit?:Access}} Context */
/** @typedef {Pick<Context,"db"|"exhibit"|"eligible">} Sources */
/** @typedef {Sources & Pick<Context,"now"|"requestId"> & Partial<Pick<Context,"actor">>} Revision */
/** @typedef {{kind:"item",id:string,version:number}|{kind:"book",id:string,publishedAt:number}|{kind:"photo",id:string}} Source */
/** @typedef {{id:string,by:string,source:Source,authorName?:string,legacyOptional?:boolean,slot?:number,placementSeq?:number,atMs:number,required?:boolean}} Entry */
/** @typedef {{id:string,series?:{id:string,name:string},edition?:number,continuedFrom?:string,continuationOwner?:string,additionalInvite?:boolean,vacantSlots?:number[],theme:string,placeId:string,version:number,owner:string,partner?:string,invite?:string,transfer?:boolean,entries:Entry[],phase:"preparing"|"arranged"|"open"|"ended"|"canceled",activityId?:string,openedSeq?:number,openedAt?:number,endedAt?:number,confirmed?:{fromMs:number},pending?:{fromMs:number,by:string,expiresAtMs?:number},renewedFrom?:string,expired?:{at:number,fromMs:number,peer:string},openBlockedReason?:string,missingRequired?:boolean,needsSelection?:boolean}} Show */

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
      ...normalize(db, r.root, JSON.parse(r.payload)),
      root: r.root,
    }));
}

// Use the opening list, not today's survivors: a later withdrawal must
// neither shift the remaining slots nor prove a formerly ambiguous pick.
/** @param {any} db @param {number} root @param {Show} show */
function normalize(db, root, show) {
  if (!show.openedSeq || show.vacantSlots) return show;
  const first = db
    .prepare(
      `SELECT e.payload FROM events e JOIN society_event_audiences a USING(seq)
WHERE a.root_seq=? AND e.type='society.exhibition.revised' AND e.seq>? ORDER BY e.seq LIMIT 1`,
    )
    .get(root, show.openedSeq);
  const before = db
    .prepare(
      `SELECT e.payload FROM events e JOIN society_event_audiences a USING(seq)
WHERE a.root_seq=? AND e.type='society.exhibition.revised' AND e.seq<? ORDER BY e.seq DESC LIMIT 1`,
    )
    .get(root, show.openedSeq);
  /** @type {Show & {change:string}} */
  const opening = JSON.parse(first.payload);
  /** @type {Show|undefined} */
  const previous = before && JSON.parse(before.payload);
  const picks = opening.entries.filter((e) => e.required !== undefined);
  const alreadySelected = new Set(
    previous?.entries.filter((e) => e.required !== undefined).map((e) => e.id),
  );
  const currentById = new Map(show.entries.map((e) => [e.id, e]));
  show.vacantSlots = [];
  let slot = 0;
  // Manual opening drops invalid picks. A same-command rearrangement
  // validates every pick. Automatic opening needs at least one valid pick.
  const allProven =
    picks.length === 1 ||
    opening.change === "open" ||
    opening.change === "arrange";
  for (const pick of picks) {
    const entry = currentById.get(pick.id);
    const implicit =
      previous?.phase === "preparing" && !alreadySelected.has(pick.id);
    if (allProven || pick.required || implicit) {
      slot++;
      if (entry) entry.slot = slot;
      else show.vacantSlots.push(slot);
    } else if (entry) entry.legacyOptional = true;
  }
  return show;
}
/** @param {Show} s */
function seriesView(s) {
  return {
    ...(s.series && { series: s.series }),
    ...(s.edition && { edition: s.edition }),
    ...(s.continuedFrom && { continuedFrom: s.continuedFrom }),
  };
}
/** @param {Show[]} all @param {Show} s */
function latestEdition(all, s) {
  return (
    ["open", "ended"].includes(s.phase) &&
    !all.some((x) => x.continuedFrom === s.id && x.phase !== "canceled")
  );
}
/** @param {number} ms */
function when(ms) {
  return (
    "第 " +
    (Math.floor(ms / 86400000) + 1) +
    " 日 " +
    new Date(ms % 86400000).toISOString().slice(11, 16)
  );
}
/** @param {import("node:sqlite").DatabaseSync} db @param {any} [runtime] @param {Sources["eligible"]} [eligible] */
export function publicExhibitions(db, runtime, eligible) {
  const ctx = /** @type {Sources} */ ({
    db,
    eligible,
    exhibit: runtime && { runtime, bookAccess: true },
  });
  const all = shows({ db }),
    groups = seriesIndex(ctx, all);
  return all.flatMap((show) => {
    if (
      !db
        .prepare("SELECT 1 FROM places WHERE id=? AND access='public'")
        .get(show.placeId)
    )
      return [];
    // An invitation may show a quiet notice. A partner proposing the first
    // slot cannot publish the exhibition on behalf of both curators.
    const quiet = !!(show.invite && show.pending && !show.confirmed);
    if (show.openedSeq) {
      if (
        !db
          .prepare(
            "SELECT 1 FROM society_event_audiences WHERE seq=? AND public_place=?",
          )
          .get(show.openedSeq, show.placeId)
      )
        return [];
    } else if (!show.confirmed && !quiet) return [];
    if (show.phase === "canceled") return [];
    const vacantSlots = [...(show.vacantSlots ?? [])];
    const entries = quiet
      ? []
      : show.entries.flatMap((e) => {
          if (!selected(show, e)) return [];
          const live = resolve(ctx, show, e);
          if (!live) {
            if (e.slot) vacantSlots.push(e.slot);
            return [];
          }
          return [
            {
              kind: e.source.kind,
              title:
                live.title ??
                (live.kind === "memento"
                  ? "纪念物"
                  : e.source.kind === "item"
                    ? "物品"
                    : undefined),
              authorName: live.authorName,
              ...(e.slot && { slot: e.slot }),
              ...("derivedFrom" in live &&
                live.derivedFrom && {
                  credit: live.derivedFrom.originalAuthorName,
                }),
            },
          ];
        });

    const statusLabel = quiet
      ? "筹备中 · 等待伙伴回应"
      : show.phase === "open"
        ? "展出中"
        : show.phase === "ended"
          ? "已结束"
          : show.pending
            ? "改期协商中（双方在重新挑时间）"
            : show.openBlockedReason
              ? show.openBlockedReason === "empty"
                ? "筹备中 · 等待补展品"
                : "筹备中 · 等待重新选展品"
              : (show.confirmed
                  ? "已定档 · " + when(show.confirmed.fromMs)
                  : "筹备中") +
                (entries.length ? " · 已摆 " + entries.length + " 件" : "");
    const { id, theme, placeId, phase, activityId } = show;
    return [
      {
        id,
        ...(!quiet && {
          ...seriesView(show),
          series: groups.get(show.id)?.pointer,
          edition: show.edition ?? 1,
        }),
        vacantSlots: vacantSlots.sort((a, b) => a - b),
        theme: quiet ? "" : theme,
        placeId,
        phase: quiet ? "preparing" : phase,
        activityId,
        quiet,
        statusLabel,
        scheduledFromMs: show.confirmed?.fromMs,
        entries,
      },
    ];
  });
}

/** @param {Sources} ctx @param {string} avatar */
function current(ctx, avatar) {
  const person = resident(ctx, avatar);
  if (person && (!ctx.eligible || ctx.eligible.has(person.id))) return person;
}

// Curatorial authority follows the same generation. A gifted exhibit can
// still be held by its recipient even if its original creator has retired.
/** @param {Sources} ctx @param {string} avatar */
function curator(ctx, avatar) {
  const person = current(ctx, avatar);
  const runtime = ctx.exhibit?.runtime;
  if (
    person &&
    runtime?.home?.generation &&
    person.generation &&
    runtime.home.generation(person.id) !== person.generation
  )
    return;
  return person;
}

// A creator may have left the active roster. Never attribute an old work
// to a replacement identity that merely shares the same role ID.
/** @param {Sources} ctx @param {string} avatar */
export function creatorName(ctx, avatar) {
  const bound = ctx.db
    .prepare(
      "SELECT agent_id AS id,generation FROM avatars WHERE entity_id=? AND agent_id NOT LIKE 'retired:%'",
    )
    .get(avatar);
  if (!bound) return;
  const runtime = ctx.exhibit?.runtime;
  if (!runtime) return bound.id;
  const agent = runtime.config.agents?.find(
    /** @param {{id:string}} a */ (a) => a.id === bound.id,
  );
  if (
    agent &&
    bound.generation &&
    runtime.home.generation(agent.id) === bound.generation
  )
    return agent.name;
}
/** @param {Sources} ctx @param {Pick<Show,"placeId">} show @param {Pick<Entry,"source"|"by"|"placementSeq"|"authorName">} entry */
function resolve(ctx, show, { source, by, placementSeq, authorName: signed }) {
  const author = current(ctx, by);
  if (
    !author ||
    (ctx.exhibit?.runtime.config.gaia.avatarRoles &&
      !ctx.exhibit.runtime.config.gaia.avatarRoles.includes(author.id))
  )
    return;
  const { db, exhibit } = ctx;
  const name = exhibit?.runtime.agent(author.id)?.name ?? author.id;
  if (source.kind === "item") {
    const item = db
      .prepare(
        `SELECT i.item_type AS kind,json_extract(e.state,'$.work') AS work,json_extract(e.state,'$.work.name') AS title,
   json_extract(e.state,'$.work.creatorAvatarId') AS creatorAvatarId, ${itemRestrictions}
   FROM society_items i JOIN entities e ON e.id=i.id JOIN property_principals p ON p.id=i.owner
   JOIN society_event_audiences a ON a.target=i.id AND a.public_place=e.place_id AND a.seq=?
   WHERE i.id=? AND e.version=? AND i.placement='public' AND e.place_id=? AND p.avatar_id=?`,
      )
      .get(placementSeq, source.id, source.version, show.placeId, by);
    if (item && !propertyUnavailable(item)) {
      const work = JSON.parse(item.work ?? "null");
      const creatorAvatarId = item.creatorAvatarId ?? by;
      const authorName =
        signed ??
        work?.creatorName ??
        (creatorAvatarId === by ? name : creatorName(ctx, creatorAvatarId));
      return {
        title: item.title,
        kind: item.kind,
        creatorAvatarId,
        authorName,
        ...(work?.derivedFrom && { derivedFrom: work.derivedFrom }),
      };
    }
    return;
  }
  if (!exhibit || !author.generation) return;
  const { runtime } = exhibit;
  if (source.kind === "photo") {
    const photo = runtime.gaia.exhibitionPhoto(db, source.id);
    if (photo?.generation === author.generation && photo?.owner === author.id)
      return { title: "星屿合影", authorName: name, creatorAvatarId: by };
    return;
  }
  if (
    !runtime.config.gaia.avatarRoles.includes(author.id) ||
    !runtime.agent(author.id).tools.includes("story_circle")
  )
    return;
  const book = db
    .prepare(
      `SELECT document,json_extract(document,'$.title') AS title
 FROM habitat_story_books WHERE id=? AND shelf='library' AND json_extract(document,'$.publishedAt')=?
 AND EXISTS(SELECT 1 FROM json_each(document,'$.paragraphs') WHERE json_extract(value,'$.author.key')=?)`,
    )
    .get(source.id, source.publishedAt, author.generation);
  if (book) {
    const authors = new Map();
    for (const { author: a } of JSON.parse(book.document).paragraphs)
      authors.set(
        a.key,
        a.name || (a.key === author.generation ? name : undefined),
      );
    const first = db
      .prepare("SELECT entity_id FROM avatars WHERE generation=?")
      .get(authors.keys().next().value);
    return {
      title: book.title,
      authorName: [...authors.values()].filter(Boolean).join("、"),
      creatorAvatarId: first?.entity_id ?? null,
    };
  }
}
/** @param {Pick<Context,"actor"|"exhibit">} ctx */
function readsBooks(ctx) {
  return (
    ctx.exhibit?.bookAccess &&
    ctx.exhibit.runtime.agent(ctx.actor.agentId).tools.includes("story_circle")
  );
}

/** @param {Sources["db"]} db @param {string} id */
function placementFact(db, id) {
  return (
    db
      .prepare(
        `SELECT a.seq FROM society_event_audiences a JOIN events e USING(seq)
            WHERE a.target=? AND e.type IN ('creation.item.planted','society.item.placed')
            ORDER BY a.seq DESC LIMIT 1`,
      )
      .get(id)?.seq ?? null
  );
}

// Claiming a seat revises the entity but does not replace its public placement.
/** @param {Sources} ctx @param {string} placeId @param {Entry} entry */
export function displayedItem(ctx, placeId, entry) {
  const { source } = entry;
  if (
    source.kind !== "item" ||
    placementFact(ctx.db, source.id) !== entry.placementSeq
  )
    return;
  const item = ctx.db
    .prepare(
      "SELECT version,json_extract(state,'$.work.description') AS description FROM entities WHERE id=?",
    )
    .get(source.id);
  if (!item) return;
  const current = { ...source, version: Number(item.version) };
  const live = resolve(ctx, { placeId }, { ...entry, source: current });
  if (live)
    return {
      title: live.title ?? (live.kind === "memento" ? "纪念品" : "公开物品"),
      authorName: live.authorName,
      description: item.description,
      source: current,
    };
}
/** @param {Context} ctx @param {Source} source @param {string} placeId */
export function makeExhibit(ctx, source, placeId) {
  const me = ctx.actor.avatar;
  if (source.kind === "book" && !readsBooks(ctx)) deny();
  const entry = {
    id: outputId("exhibit"),
    by: me,
    source,
    atMs: ctx.now,
    // Bind the placement fact once. A withdrawn audience cannot fall
    // back to an earlier public placement of the same object.
    ...(source.kind === "item" && {
      placementSeq: placementFact(ctx.db, source.id),
    }),
  };
  const live = resolve(ctx, { placeId }, entry);
  if (!live) deny();
  return {
    ...entry,
    ...(source.kind === "item" &&
      ctx.exhibit &&
      live.authorName && { authorName: live.authorName }),
  };
}

/** @param {Context} ctx @param {Entry & {placeId:string}} link */
export function linkedExhibit(ctx, link) {
  const live = resolve(ctx, link, link);
  const limited = restriction(ctx, link, link);
  const row = { id: link.id, placeId: link.placeId, available: !!live };
  if (!live) return row;
  return limited
    ? { ...row, ...limited }
    : { ...row, source: link.source, ...live };
}

// Preparing again after a withdrawal must not turn unselected drafts into exhibits.
/** @param {Show} show @param {Entry} entry */
function selected(show, entry) {
  return show.openedSeq
    ? !!entry.slot || !!entry.legacyOptional
    : entry.required !== undefined ||
        (show.phase === "preparing" &&
          !show.needsSelection &&
          !show.missingRequired);
}
/** @param {Show} show @param {string} by @param {string} [id] */
function withdraw(show, by, id) {
  const removed = show.entries.filter(
    (e) => e.by === by && (!id || e.id === id),
  );
  if (id && !removed.length) deny();
  for (const e of removed) if (e.slot) show.vacantSlots?.push(e.slot);
  show.entries = show.entries.filter((e) => !removed.includes(e));
  if (show.phase === "arranged" && removed.some((e) => e.required))
    show.missingRequired = true;
  if (
    show.phase === "arranged" &&
    (removed.some((e) => e.required) ||
      !show.entries.some((e) => e.required !== undefined))
  ) {
    show.needsSelection = true;
    show.phase = "preparing";
  }
}

/** @param {Show} show @param {Source} source */
function submitted(show, source) {
  return show.entries.some(
    (e) => e.source.kind === source.kind && e.source.id === source.id,
  );
}

/** @param {Context} ctx @param {any} args */
export function exhibitionAction(ctx, args) {
  const me = ctx.actor.avatar;
  let entryId;
  /** @type {Show} */
  let show;
  let root;
  let previous;
  if (args.action === "exhibition.defer") {
    const row = exhibitionView(ctx).exhibitions.find(
      (s) => s.id === args.target,
    );
    if (!row) deny();
    expected(row, args.expectedVersion);
    if (!row.canRespond) deny();
    // A private choice never revises the joint invitation or its schedule.
    const eventSeq = fact(ctx, "society.exhibition.deferred", {
      target: row.id,
      members: [me],
      payload: { version: row.version },
    });
    return { target: row.id, version: row.version, deferred: true, eventSeq };
  }
  if (args.action.startsWith("exhibition.series_"))
    return writeSeries(ctx, args);
  let change = args.action.slice("exhibition.".length);
  if (args.action === "exhibition.create") {
    const old = args.renewedFrom && shows(ctx, args.renewedFrom)[0];
    if (
      args.renewedFrom &&
      (!old?.expired ||
        ![old.owner, old.expired.peer].includes(me) ||
        !args.fromMs)
    )
      deny();
    const parent = args.continuedFrom && shows(ctx, args.continuedFrom)[0];
    if (args.continuedFrom) {
      const group = seriesIndex(ctx, shows(ctx)).get(args.continuedFrom);
      if (!parent) deny();
      if (
        !group ||
        group.broken ||
        group.revision.status === "concluded" ||
        group.tip.id !== parent.id
      )
        deny("GAIA_SOCIETY_CONFLICT");
      if (!rights(ctx, group, me).continue) deny();
      if (old) deny();
      expected(parent, args.expectedVersion);
      releaseOrphan(ctx, group);
      if (!latestEdition(shows(ctx), parent)) deny("GAIA_SOCIETY_CONFLICT");
      if (parent.transfer) {
        const { root, ...updated } = parent;
        delete updated.transfer;
        updated.version++;
        save(ctx, updated, root, "continued", parent);
      }
    } else if (args.expectedVersion !== undefined) deny();
    const invite = old
      ? me === old.owner
        ? old.expired.peer
        : old.owner
      : args.recipient && requireRecipient(ctx, args.recipient).avatar;
    const placeId = old?.placeId ?? args.placeId ?? parent?.placeId;
    const theme = old?.theme ?? args.theme ?? parent?.theme;
    if (!placeId || !theme || (!args.fromMs && args.expiresAtMs !== undefined))
      deny();
    if (
      (invite && !current(ctx, invite)) ||
      !ctx.db
        .prepare("SELECT 1 FROM places WHERE id=? AND access='public'")
        .get(placeId)
    )
      deny();
    const id = outputId("exhibition");
    let series = parent?.series;
    if (!series && args.seriesName) {
      let first = parent;
      while (first?.continuedFrom) first = shows(ctx, first.continuedFrom)[0];
      series = { id: first?.id ?? id, name: args.seriesName };
    }
    show = {
      id,
      theme,
      ...(series && { series, edition: 1 }),
      ...(parent && {
        continuedFrom: parent.id,
        edition: (parent.edition ?? 1) + 1,
      }),
      placeId,
      ...(old && { renewedFrom: old.id }),
      version: 1,
      owner: me,
      invite,
      entries: [],
      phase: "preparing",
    };
    if (args.fromMs !== undefined) propose(show, ctx, args);
  } else {
    const prior = shows(ctx, args.target)[0];
    if (!prior) deny();
    if (args.action === "exhibition.derive") return derive(ctx, prior, args);
    if (["exhibition.transfer", "exhibition.respond"].includes(args.action)) {
      const group = seriesIndex(ctx, shows(ctx)).get(prior.id);
      if (
        group?.broken ||
        group?.revision.status === "concluded" ||
        (!group && prior.phase !== "canceled")
      )
        deny("GAIA_SOCIETY_CONFLICT");
    }
    const rescue =
      args.action === "exhibition.close" &&
      !!curator(ctx, me) &&
      !curator(ctx, prior.owner) &&
      (prior.partner === me ||
        (!steward(ctx, prior) && publishedShow(ctx, prior)));
    const ownWithdrawal =
      args.action === "exhibition.withdraw" &&
      prior.entries.some((e) => e.by === me && e.id === args.contributionId);
    if (
      !rescue &&
      !ownWithdrawal &&
      ![prior.owner, prior.partner, prior.invite].includes(me)
    ) {
      if (
        args.action === "exhibition.respond" &&
        ctx.db
          .prepare(
            "SELECT 1 FROM society_event_members m JOIN society_event_audiences a USING(seq) JOIN events e USING(seq) WHERE a.target=? AND m.avatar=? AND json_extract(e.payload,'$.version')=? AND json_extract(e.payload,'$.pending') IS NOT NULL",
          )
          .get(prior.id, me, args.expectedVersion)
      )
        deny("GAIA_VERSION_CONFLICT");
      deny();
    }
    expected(prior, args.expectedVersion);
    previous = prior;
    if (prior.expired && !ownWithdrawal) deny();
    ({ root, ...show } = prior);
    const owner = show.owner === me;
    const preparing = show.phase === "preparing" || show.phase === "arranged";
    const active = preparing || show.phase === "open";
    if (
      !ownWithdrawal &&
      !rescue &&
      show.invite === me &&
      args.action !== "exhibition.respond" &&
      args.action !== "exhibition.reschedule"
    )
      deny();
    switch (args.action) {
      case "exhibition.invite":
        if (!preparing || !owner || show.partner || show.invite) deny();
        show.invite = requireRecipient(ctx, args.recipient).avatar;
        if (!current(ctx, show.invite)) deny();
        show.additionalInvite = true;
        break;
      case "exhibition.cancel_invite":
        if (!owner || !preparing || !show.invite) deny();
        delete show.invite;
        delete show.pending;
        delete show.additionalInvite;
        break;
      case "exhibition.reschedule":
        if (!preparing) deny();
        propose(show, ctx, args);
        break;
      case "exhibition.respond": {
        if (
          (!active &&
            !(
              show.phase === "ended" &&
              show.transfer &&
              latestEdition(shows(ctx), show)
            )) ||
          !current(ctx, show.owner)
        )
          deny();
        const yes = args.decision === "accept";
        if (show.pending && !args.transfer && show.pending.by !== me) {
          if (!current(ctx, show.pending.by)) deny();
          if (yes) {
            show.confirmed = { fromMs: show.pending.fromMs };
            delete show.openBlockedReason;
            if (show.invite) show.partner = show.invite;
          }
          delete show.invite;
          delete show.pending;
        } else if (!show.pending && !args.transfer && show.invite === me) {
          if (yes) show.partner = me;
          delete show.invite;
        } else if (
          show.transfer &&
          show.partner === me &&
          (args.transfer === true ||
            (args.transfer === undefined && !show.pending))
        ) {
          if (yes) {
            if (show.phase === "ended") show.continuationOwner = me;
            else {
              show.partner = show.owner;
              show.owner = me;
            }
          }
          delete show.transfer;
        } else deny();
        if (!show.invite) delete show.additionalInvite;
        change = args.decision;
        break;
      }
      case "exhibition.transfer":
        if (
          !owner ||
          (!active &&
            !(
              show.phase === "ended" &&
              !show.continuationOwner &&
              latestEdition(shows(ctx), show)
            )) ||
          !show.partner ||
          !current(ctx, show.partner) ||
          show.transfer
        )
          deny();
        show.transfer = true;
        break;
      case "exhibition.leave":
        if (!active || show.partner !== me) deny();
        if (!args.keepContributions) {
          withdraw(show, me);
          clearDates(show);
        } else delete show.pending;
        delete show.partner;
        delete show.transfer;
        break;
      case "exhibition.contribute": {
        if (!preparing) deny();
        const source = args.source;
        const entry = makeExhibit(ctx, source, show.placeId);
        if (submitted(show, source)) deny("GAIA_SOCIETY_CONFLICT");
        show.entries.push(entry);
        entryId = entry.id;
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
        delete show.missingRequired;
        delete show.needsSelection;
        show.phase = "arranged";
        break;
      }
      case "exhibition.open": {
        if (!owner || show.phase !== "arranged") deny();
        if (args.opening) local(ctx, show.placeId);
        const lost = show.entries.filter(
          (e) => e.required !== undefined && !resolve(ctx, show, e),
        );
        show.entries = show.entries.filter((e) => !lost.includes(e));
        if (
          lost.some((e) => e.required) ||
          !show.entries.some((e) => e.required !== undefined)
        ) {
          if (lost.some((e) => e.required)) show.missingRequired = true;
          show.needsSelection = true;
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
        openShow(
          ctx,
          show,
          show.entries.filter((e) => e.required !== undefined),
        );
        break;
      }
      case "exhibition.close":
        if ((!owner && !rescue) || !active) deny();
        show.phase = preparing ? "canceled" : "ended";
        show.endedAt = ctx.now;
        clearDates(show);
        delete show.transfer;
        delete show.invite;
        delete show.additionalInvite;
        if (!preparing)
          fact(ctx, "society.exhibition.ended", {
            target: show.id,
            publicPlace: show.placeId,
          });
        break;
      default:
        deny();
    }
    if (show.openBlockedReason && ["contribute", "arrange"].includes(change))
      autoOpen(ctx, show);
    show.version++;
  }
  const eventSeq = save(ctx, show, root, change, previous);
  if (change === "withdraw" && ![show.owner, show.partner].includes(me))
    return { target: show.id, version: show.version, eventSeq, change };
  return {
    target: show.id,
    version: show.version,
    eventSeq,
    change,
    phase: show.phase,
    ...(entryId && { entryId }),
    ...(show.activityId && { activityId: show.activityId }),
  };
}

/** @param {Context} ctx @param {Show} show */
function publicOpening(ctx, show) {
  return (
    ctx.actor.publicPlace &&
    ctx.actor.place === show.placeId &&
    show.openedSeq &&
    ctx.db
      .prepare(
        "SELECT 1 FROM society_event_audiences WHERE seq=? AND public_place=?",
      )
      .get(show.openedSeq, show.placeId)
  );
}
/** @param {Context} ctx @param {Pick<Show,"placeId">} show @param {Entry} entry */
function restriction(ctx, show, entry) {
  if (entry.source.kind === "book" && !readsBooks(ctx))
    return { restricted: true };
  if (
    entry.source.kind === "item" &&
    ctx.actor.place !== show.placeId &&
    ctx.actor.avatar !== entry.by
  )
    return { atVenue: true };
}

// A selection can still change. Only the opening assigns a permanent slot.
/** @param {Context} ctx @param {string} id @param {string} entryId */
export function submissionOutcome(ctx, id, entryId) {
  const show = shows(ctx, id)[0];
  const me = ctx.actor.avatar;
  const entry = show?.entries.find((e) => e.id === entryId && e.by === me);
  if (!entry || entry.legacyOptional || restriction(ctx, show, entry)) return;
  const member = show.owner === me || show.partner === me;
  if (!member && !(entry.slot && publicOpening(ctx, show))) return;
  const live = resolve(ctx, show, entry);
  // Organizers still see their slot or cancellation when a piece is put
  // away. Absence alone is never evidence that it missed the opening.
  if (
    !live &&
    !(member && (show.phase === "canceled" || (show.openedSeq && entry.slot)))
  )
    return;
  const name =
    "「" +
    show.theme +
    "」展的投稿" +
    (live?.title ? "《" + live.title + "》" : "");
  const info = {
    name,
    entryId,
    currentStatus: show.phase,
    ...(entry.slot && { slot: entry.slot }),
  };
  if (show.phase === "canceled")
    return { ...info, result: name + "所在的展览已取消。" };
  if (!show.openedSeq) return info;
  return {
    ...info,
    result: name + (entry.slot ? "开场时展出了。" : "开场时没有展出。"),
  };
}

/** @param {Context} ctx @param {ReturnType<typeof import("./society-items.mjs").itemsView>["items"]} [items] */
export function exhibitionView(ctx, items = []) {
  const deferred = ctx.deferred ?? deferredVersions(ctx.db, ctx.actor.avatar);
  const visible = new Map(
    publicExhibitions(ctx.db, ctx.exhibit?.runtime, ctx.eligible).map((s) => [
      s.id,
      s,
    ]),
  );
  const all = shows(ctx);
  const groups = seriesIndex(ctx, all);
  /** @type {Record<string,unknown>[]} */
  const submissions = [];
  const exhibitions = all.flatMap((show) => {
    const me = ctx.actor.avatar;
    const member = me === show.owner || me === show.partner;
    const invited = me === show.invite;
    const expired = me === show.expired?.peer || (member && !!show.expired);
    // Use the same placement and ownership facts as submission, including
    // original sources whose contents are no longer shown in the entry list.
    if (
      member &&
      !expired &&
      (show.phase === "preparing" || show.phase === "arranged")
    ) {
      for (const item of items) {
        if (!item.owned || item.placeId !== show.placeId) continue;
        /** @type {Source} */
        const source = {
          kind: "item",
          id: item.id,
          version: item.version,
        };
        if (
          submitted(show, source) ||
          !resolve(ctx, show, {
            by: me,
            source,
            placementSeq: placementFact(ctx.db, item.id),
          })
        )
          continue;
        submissions.push({
          action: "exhibition.contribute",
          target: show.id,
          expectedVersion: show.version,
          source,
        });
      }
    }
    const summary = visible.get(show.id);
    const response = !!show.pending && show.pending.by !== me;
    const group = groups.get(show.id);
    const writable =
      group && !group.broken && group.revision.status !== "concluded";
    const transfer = !!writable && !!show.transfer && show.partner === me;
    const localPublic = publicOpening(ctx, show);
    if (
      !member &&
      !invited &&
      !expired &&
      !localPublic &&
      !(
        ctx.actor.publicPlace &&
        ctx.actor.place === show.placeId &&
        summary &&
        !summary.quiet
      )
    ) {
      const own = show.entries
        .filter((e) => e.by === me)
        .map((e) => ({ id: e.id, mine: true }));
      if (!own.length) return [];
      return [{ id: show.id, version: show.version, entries: own }];
    }
    const entries = show.entries.flatMap((entry) => {
      if (!member && (invited || expired || !summary || !selected(show, entry)))
        return [];
      const live = resolve(ctx, show, entry);
      const info = {
        id: entry.id,
        ...(entry.slot && { slot: entry.slot }),
        ...(entry.legacyOptional && live && { legacyVisible: true }),
        atMs: entry.atMs,
        ...(entry.required !== undefined && { required: entry.required }),
        mine: me === entry.by,
      };
      // Never copy an old title, a private draft, or a media access handle.
      if (!live) return member ? [{ ...info, available: false }] : [];
      const limited = restriction(ctx, show, entry);
      if (limited)
        return member ? [{ ...info, available: true, ...limited }] : [];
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
    if (!member)
      for (const own of show.entries) {
        if (own.by === me && !entries.some((e) => e.id === own.id))
          entries.push({ id: own.id, mine: true });
      }
    const activity =
      localPublic && show.activityId && openingView(ctx, show.activityId);
    return [
      {
        id: show.id,
        ...seriesView(show),
        ...(summary?.series && {
          // The archive name may be derived from a different edition's theme.
          series: show.series
            ? { ...summary.series, named: true }
            : summary.series,
          edition: show.edition ?? 1,
        }),
        vacantSlots: summary?.vacantSlots ?? [],
        theme: show.theme,
        version: show.version,
        placeId: show.placeId,
        phase: show.phase,
        ...(show.openedAt !== undefined && { openedAt: show.openedAt }),
        ...(show.endedAt !== undefined && { endedAt: show.endedAt }),
        entries,
        ...(activity && { opening: activity }),
        ...(summary && {
          statusLabel: summary.statusLabel,
          ...(summary.scheduledFromMs !== undefined && {
            scheduledFromMs: summary.scheduledFromMs,
          }),
        }),
        ...(member || invited || expired
          ? {
              owner: me === show.owner,
              invited,
              ...(member &&
                show.partner &&
                ["preparing", "arranged", "open"].includes(show.phase) && {
                  cooperating: true,
                }),
              ...(deferred.get(show.id) === show.version && { deferred: true }),
              ...(show.confirmed && { confirmed: show.confirmed }),
              ...(show.pending && {
                pending: {
                  fromMs: show.pending.fromMs,
                  expiresAtMs: show.pending.expiresAtMs ?? show.pending.fromMs,
                  mine: !response,
                },
              }),
              ...(show.renewedFrom && { renewedFrom: show.renewedFrom }),
              ...(show.expired && {
                expiredAtMs: show.expired.at,
                expiredFromMs: show.expired.fromMs,
              }),
              ...(show.openBlockedReason && {
                openBlockedReason: show.openBlockedReason,
              }),
              ...(show.partner === me &&
                ["preparing", "arranged", "open"].includes(show.phase) &&
                curator(ctx, me) &&
                !curator(ctx, show.owner) && { canClose: true }),
              canReschedule:
                (member || invited) &&
                !show.openedSeq &&
                show.endedAt === undefined,
              canInvite:
                me === show.owner &&
                !show.partner &&
                !show.invite &&
                !show.openedSeq &&
                show.endedAt === undefined,
              canCancelInvite: me === show.owner && !!show.invite,
              ...(me === show.owner &&
                show.invite &&
                show.pending?.by !== show.invite &&
                !show.openedSeq &&
                show.endedAt === undefined && {
                  invitationHint:
                    "正在等一位搭档答复。联展最多两人，等待期间仍可投稿。",
                }),
              canContinue:
                group?.tip.id === show.id && !!rights(ctx, group, me).continue,
              canTransfer:
                !!writable &&
                me === show.owner &&
                !!show.partner &&
                !show.transfer &&
                !show.continuationOwner &&
                (show.phase !== "ended"
                  ? show.phase !== "canceled"
                  : latestEdition(all, show)),
              canRespondTime: response,
              canRespondTransfer: transfer,
              peer:
                current(
                  ctx,
                  me === show.owner
                    ? (show.partner ?? show.invite ?? show.expired?.peer ?? "")
                    : show.owner,
                )?.id ?? null,
              transferPending: !!writable && !!show.transfer,
              canRespond: response || (!show.pending && invited) || transfer,
            }
          : {}),
      },
    ];
  });
  return { exhibitions, submissions };
}

/** @param {Context} ctx @param {Show} show @param {any} args */
function derive(ctx, show, args) {
  const entry = show.entries.find((e) => e.id === args.entryId);
  if (show.phase !== "open" || !entry?.slot) deny();
  // Use the same venue and reading rules as the resident projection. A curator
  // can still read a book remotely, but a visitor needs the public opening.
  if (ctx.exhibit && !ctx.exhibit.bookAccess) deny();
  if (
    ![show.owner, show.partner].includes(ctx.actor.avatar) &&
    !publicOpening(ctx, show)
  )
    deny();
  if (restriction(ctx, show, entry)) deny();
  expected(show, args.expectedVersion);
  const live = resolve(ctx, show, entry);
  if (!live) deny();
  const work = {
    name: args.title,
    description: args.description,
    creatorAvatarId: ctx.actor.avatar,
    creatorName:
      ctx.exhibit?.runtime.agent(ctx.actor.agentId)?.name ?? ctx.actor.agentId,
    derivedFrom: {
      exhibitionId: show.id,
      entryId: entry.id,
      sourceKind: entry.source.kind,
      originalAuthorAvatarId: live.creatorAvatarId,
      originalAuthorName: live.authorName ?? null,
    },
  };
  const target = createSocietyItem(ctx, {
    itemType: "derivative",
    owner: ctx.actor,
    work,
  });
  const eventSeq = fact(ctx, "society.item.derived", {
    target,
    members: [ctx.actor.avatar],
  });
  return { target, version: 1, eventSeq };
}
/** @param {Show} show @param {Context} ctx @param {any} args */
function propose(show, ctx, { fromMs, expiresAtMs }) {
  if (
    fromMs <= ctx.now ||
    (expiresAtMs !== undefined &&
      (expiresAtMs <= ctx.now || expiresAtMs > fromMs))
  )
    deny("GAIA_CLOCK_INVALID");
  if (!show.partner && !show.invite) {
    if (expiresAtMs !== undefined) deny("GAIA_CLOCK_INVALID");
    show.confirmed = { fromMs };
    delete show.openBlockedReason;
  } else show.pending = { fromMs, by: ctx.actor.avatar, expiresAtMs };
}
/** @param {Show} show */
function clearDates(show) {
  delete show.pending;
  delete show.confirmed;
  delete show.openBlockedReason;
}
/** @param {Revision} ctx @param {Show} show @param {Entry[]} valid */
function openShow(ctx, show, valid) {
  clearDates(show);
  delete show.invite;
  delete show.additionalInvite;
  show.vacantSlots = [];
  for (const [index, entry] of valid.entries()) entry.slot = index + 1;
  show.phase = "open";
  show.openedAt = ctx.now;
  show.openedSeq = fact(ctx, "society.exhibition.opened", {
    target: show.id,
    publicPlace: show.placeId,
  });
}
/** @param {Sources} ctx @param {Show} show */
function assessSelection(ctx, show) {
  const picks = show.entries.filter((e) => selected(show, e));
  const valid = picks.filter((e) => resolve(ctx, show, e));
  if (
    show.missingRequired ||
    picks.some((e) => e.required && !valid.includes(e))
  )
    return { valid, reason: "missing-required" };
  if (show.needsSelection || (show.phase === "arranged" && !valid.length))
    return { valid, reason: "selection-empty" };
  return { valid, reason: valid.length ? undefined : "empty" };
}
/** @param {Revision} ctx @param {Show} show */
function autoOpen(ctx, show) {
  const { valid, reason } = assessSelection(ctx, show);
  if (reason) show.openBlockedReason = reason;
  else {
    for (const e of valid) e.required ??= false;
    openShow(ctx, show, valid);
  }
}
/** @param {any} db @param {Show} show */
function indexSchedule(db, show, deferOpen = false) {
  // Keep only the earlier deadline. Settling it reindexes the remaining slot.
  db.prepare("DELETE FROM society_exhibition_schedules WHERE id=?").run(
    show.id,
  );
  const expiry = show.pending?.expiresAtMs ?? show.pending?.fromMs ?? Infinity;
  const open =
    deferOpen || show.openBlockedReason
      ? Infinity
      : (show.confirmed?.fromMs ?? Infinity);
  const due = Math.min(expiry, open);
  if (Number.isFinite(due))
    db.prepare("INSERT INTO society_exhibition_schedules VALUES(?,?,?)").run(
      show.id,
      due,
      expiry <= open ? "exhibition-invite-expire" : "exhibition-open",
    );
}
/** @param {import("node:sqlite").DatabaseSync} db */
export function rebuildExhibitionSchedules(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS society_exhibition_schedules(id TEXT PRIMARY KEY,due_ms INTEGER NOT NULL,kind TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS exhibition_due ON society_exhibition_schedules(due_ms,kind,id);
 DELETE FROM society_exhibition_schedules`);
  for (const show of shows({ db }))
    if (show.pending || show.confirmed) indexSchedule(db, show);
}
/** @param {Revision} ctx @param {Show} show @param {number|undefined} root @param {string} change @param {Show} [previous] */
function save(ctx, show, root, change, previous) {
  const members = [
    show.owner,
    show.partner,
    show.invite,
    previous?.invite,
    previous?.partner,
    // The former contributor must be able to replay this receipt.
    ctx.actor?.avatar,
  ].filter(/** @returns {v is string} */ (v) => !!v);
  const seq = fact(ctx, "society.exhibition.revised", {
    target: show.id,
    root,
    members,
    payload: {
      ...show,
      change,
      previousPending: previous?.pending?.fromMs,
      previousConfirmed: previous?.confirmed?.fromMs,
    },
  });
  indexSchedule(ctx.db, show);
  return seq;
}
/** @param {import("./society-state.mjs").State & {exhibitionRuntime?:any}} state @param {string} id */
export function settleExhibition(state, id) {
  const prior = shows(state, id)[0];
  const { root, ...show } = prior;
  const ctx = {
    ...state,
    exhibit: state.exhibitionRuntime && {
      runtime: state.exhibitionRuntime,
      bookAccess: true,
    },
  };
  const pending = show.pending;
  let change;
  if (pending && (pending.expiresAtMs ?? pending.fromMs) <= ctx.now) {
    if (show.invite && (show.confirmed || show.additionalInvite)) {
      delete show.invite;
      delete show.additionalInvite;
    } else if (show.invite) {
      show.expired = {
        peer: show.invite,
        at: pending.expiresAtMs ?? pending.fromMs,
        fromMs: pending.fromMs,
      };
      delete show.invite;
      show.phase = "canceled";
      show.endedAt = ctx.now;
    }
    delete show.pending;
    change = "expired";
  } else {
    // Offline advancement has no authority to verify a library role or a
    // photo release. Keep the revision intact and still process later expiry.
    // Writable reopen rebuilds this derived index from the same revision.
    if (
      !ctx.exhibit &&
      show.entries.some((e) => selected(show, e) && e.source.kind !== "item")
    ) {
      indexSchedule(ctx.db, show, true);
      return;
    }
    autoOpen(ctx, show);
    change = show.openBlockedReason ?? "opened";
  }
  show.version++;
  save(ctx, show, root, change, prior);
}
/** @param {import("node:sqlite").DatabaseSync} db @param {string} exhibitionId */
export function exhibitionTrace(db, exhibitionId) {
  return db
    .prepare(
      `SELECT seq,at_ms AS atMs,type,json_extract(payload,'$.change') AS reason,json_extract(payload,'$.previousConfirmed') AS previousConfirmed,json_extract(payload,'$.previousPending') AS previousPending,json_extract(payload,'$.version') AS version,json_extract(payload,'$.confirmed.fromMs') AS confirmed,json_extract(payload,'$.pending.fromMs') AS pending FROM events JOIN society_event_audiences USING(seq) WHERE target=? AND type GLOB 'society.exhibition.*' ORDER BY seq`,
    )
    .all(exhibitionId);
}

/** @param {import("node:sqlite").DatabaseSync} db @param {string} avatarId @param {number} nowMs @param {any} [runtime] */
export function residentExhibitionTodos(
  db,
  avatarId,
  nowMs,
  runtime,
  deferred = deferredVersions(db, avatarId),
) {
  const ctx = /** @type {Sources} */ ({
    db,
    exhibit: runtime && { runtime, bookAccess: true },
  });
  const latest = shows({ db });
  const groups = seriesIndex(ctx, latest);
  const renewed = new Set(latest.map((s) => s.renewedFrom));
  return latest.flatMap((s) => {
    if (deferred.get(s.id) === s.version) return [];
    if (![s.owner, s.invite, s.partner, s.expired?.peer].includes(avatarId))
      return [];
    const peer =
      avatarId === s.owner
        ? (s.partner ?? s.invite ?? s.expired?.peer)
        : s.owner;
    const id = peer && current(ctx, peer)?.id;
    const unavailable =
      peer &&
      (!id || (runtime && !runtime.config.gaia.avatarRoles.includes(id)));
    if (
      unavailable &&
      !(
        s.owner === avatarId &&
        (s.additionalInvite || (s.transfer && s.phase === "ended"))
      )
    )
      return [];
    const who = !unavailable && id && (runtime?.agent(id)?.name ?? id);
    const place =
      s.placeId === "garden"
        ? "花园"
        : s.placeId === "hall"
          ? "大厅"
          : s.placeId === "living"
            ? "客厅"
            : String(
                db
                  .prepare(
                    "SELECT label FROM habitat_world_islands WHERE place_id=?",
                  )
                  .get(s.placeId)?.label ?? s.placeId,
              );
    const theme =
      (s.series ? s.series.name + " · 第 " + s.edition + " 届 " : "") +
      "「" +
      s.theme +
      "」展";
    let text, actions;
    if (s.transfer && s.phase === "ended" && avatarId === s.owner) {
      text =
        theme + "的续办权还未交接。你也可以直接续办，原交接请求会随之撤回。";
      actions = [
        "exhibition.create continuedFrom=" +
          s.id +
          " expectedVersion=" +
          s.version,
      ];
    } else if (unavailable && s.additionalInvite) {
      text =
        theme +
        "的受邀伙伴暂时不在。" +
        (s.confirmed ? "原定" + when(s.confirmed.fromMs) + "仍有效。" : "") +
        "可以撤邀或继续布展。";
      actions = ["exhibition.cancel_invite", "exhibition.contribute"];
    } else if (s.invite === avatarId && s.pending?.by === avatarId) {
      text =
        theme +
        "的新时间正在等对方回应。" +
        (s.confirmed ? "原定" + when(s.confirmed.fromMs) + "仍有效。" : "");
      actions = ["exhibition.reschedule fromMs"];
    } else if (s.transfer && avatarId === s.partner) {
      text =
        who +
        "想把" +
        theme +
        "（" +
        place +
        "）的" +
        (s.phase === "ended" ? "续办权" : "策展") +
        "交给你。可以接手、婉拒或先放着。";
      actions = [
        "exhibition.respond transfer=true accept/decline",
        "exhibition.defer",
      ];
    } else if (s.invite === avatarId && !s.pending) {
      text =
        who +
        "邀请你一起在" +
        place +
        "办" +
        theme +
        (s.confirmed ? "，原定" + when(s.confirmed.fromMs) : "") +
        "。可以答应、提个新时间、婉拒或先放着。";
      actions = [
        "exhibition.respond accept/decline",
        "exhibition.reschedule fromMs",
        "exhibition.defer",
      ];
    } else if (
      !peer &&
      !s.confirmed &&
      ["preparing", "arranged"].includes(s.phase)
    ) {
      text =
        "你正在" +
        place +
        "筹备" +
        theme +
        "，还没定档。可以自己布展，也可以邀请伙伴。";
      actions = [
        "exhibition.reschedule",
        "exhibition.invite",
        "exhibition.contribute",
      ];
    } else if (
      s.expired &&
      !renewed.has(s.id) &&
      nowMs - s.expired.at <= 48 * 3600000
    ) {
      text =
        (avatarId === s.owner ? "你" : who) +
        "之前约在" +
        place +
        "办" +
        theme +
        "的邀请（" +
        when(s.expired.fromMs) +
        "）已经过期，旧邀请留作记录。如果还想一起办，可以直接另约个新时间。";
      actions = ["exhibition.create renewedFrom=" + s.id + " fromMs"];
    } else if (s.pending && s.pending.by !== avatarId) {
      text = s.confirmed
        ? who +
          "想把" +
          theme +
          "（" +
          place +
          "）改到" +
          when(s.pending.fromMs) +
          "，原定的" +
          when(s.confirmed.fromMs) +
          "先保留着。你看新时间合适吗？可以同意、再挑个时间，或保持原样。"
        : who +
          "想在" +
          when(s.pending.fromMs) +
          "和你一起在" +
          place +
          "办" +
          theme +
          "。你愿意的话可以答应、商量换个时间，或者婉拒，暂时没想好也可以先放着。";
      actions = [
        "exhibition.respond accept/decline",
        "exhibition.reschedule fromMs",
        "exhibition.defer",
      ];
    } else if (s.confirmed) {
      const { valid, reason } = assessSelection(ctx, s);
      const count = valid.length;
      const reselect =
        reason === "missing-required" || reason === "selection-empty";
      text =
        theme +
        "已定在" +
        when(s.confirmed.fromMs) +
        "（" +
        place +
        "），目前摆好了 " +
        count +
        " 件展品。" +
        (reselect
          ? (reason === "missing-required"
              ? "有必选展品无法展出。"
              : "选中的展品已撤空或不可用。") + "请负责人重新选择展品后再开展。"
          : s.openBlockedReason === "empty"
            ? "到点时展台还是空的。补展品或改时间即可接着办。"
            : (s.partner ? "你和" + who : "你") +
              "随时可以先挑喜欢的展品放上去，到点就开场。");
      actions = [
        "exhibition.contribute",
        "exhibition.reschedule",
        ...(avatarId === s.owner
          ? [
              "exhibition.arrange",
              "exhibition.close",
              ...(!peer ? ["exhibition.invite"] : []),
            ]
          : ["exhibition.leave"]),
      ];
    } else return [];
    const group = groups.get(s.id);
    const seriesId = group?.pointer?.id;
    if (
      seriesId &&
      (s.transfer ||
        (s.continuedFrom && s.owner === avatarId && s.phase !== "canceled"))
    ) {
      if (group.revision.status === "concluded") return [];
      text +=
        avatarId === s.partner
          ? "若想先了解往届缘由和约定，可以顺手看看系列档案（" +
            seriesId +
            "）；不看直接决定也行。"
          : "前几届的缘由和约定都留着（" +
            seriesId +
            "），想沿用、改动或让它体面收尾，都可以由你决定。";
      return [
        { target: s.id, expectedVersion: s.version, text, actions, seriesId },
      ];
    }
    return [{ target: s.id, expectedVersion: s.version, text, actions }];
  });
}

// Follow edges, never revision order. A disconnected cycle has no root and
// therefore gets no write capability. Canceled siblings do not count as forks.
/** @param {Sources} ctx @param {ReturnType<typeof shows>} all */
function seriesIndex(ctx, all) {
  const children = new Map(),
    index = new Map();
  for (const s of all) {
    if (s.phase === "canceled") continue;
    if (!children.has(s.continuedFrom)) children.set(s.continuedFrom, []);
    children.get(s.continuedFrom).push(s);
  }
  const records = new Map();
  for (const row of ctx.db
    .prepare(
      "SELECT a.target,a.root_seq AS root,e.at_ms AS atMs,e.payload FROM events e JOIN society_event_audiences a USING(seq) WHERE e.type='society.series.revised' ORDER BY e.seq DESC",
    )
    .all()) {
    if (!records.has(row.target)) records.set(row.target, []);
    records
      .get(row.target)
      .push({ ...JSON.parse(row.payload), root: row.root, atMs: row.atMs });
  }
  for (const first of children.get(undefined) ?? []) {
    const chain = [],
      history = records.get(first.id) ?? [];
    let last = first;
    while (last) {
      chain.push(last);
      const next = children.get(last.id) ?? [];
      if (next.length !== 1) break;
      last = next[0];
    }
    const broken = children.has(last.id);
    const published = chain.filter((s) => publishedShow(ctx, s));
    const latest = published.at(-1);
    const revision = history[0] ?? {
      version: 1,
      status: "active",
      conventions: [],
    };
    const pointer = latest && {
      id: first.id,
      name: latest.series?.name ?? published[0].theme,
      status: revision.status,
      editionCount: published.length,
      conventionCount: revision.conventions.length,
      hasCharter: !!(revision.purpose || revision.conventions.length),
      observe: { seriesId: first.id },
    };
    const orphan =
      !published.includes(last) &&
      !steward(ctx, last) &&
      last.continuedFrom &&
      ["preparing", "arranged"].includes(last.phase)
        ? last
        : undefined;
    const tip = orphan ? chain.at(-2) : last;
    const active = chain.some((s) => s !== orphan && s.phase !== "ended");
    const value = {
      chain,
      history,
      revision,
      published,
      pointer,
      broken,
      orphan,
      tip,
      active,
      last,
    };
    for (const s of chain) index.set(s.id, value);
  }
  return index;
}
/** @param {Sources} ctx @param {Show} s */
function publishedShow(ctx, s) {
  if (
    s.phase === "canceled" ||
    !ctx.db
      .prepare("SELECT 1 FROM places WHERE id=? AND access='public'")
      .get(s.placeId)
  )
    return false;
  if (s.openedSeq)
    return !!ctx.db
      .prepare(
        "SELECT 1 FROM society_event_audiences WHERE seq=? AND public_place=?",
      )
      .get(s.openedSeq, s.placeId);
  return !!s.confirmed && ["preparing", "arranged"].includes(s.phase);
}
/** @param {Sources} ctx @param {Show} s */
function steward(ctx, s) {
  return [
    ...new Set([s.continuationOwner ?? s.owner, s.owner, s.partner]),
  ].find((id) => id && curator(ctx, id));
}
/** @param {Sources} ctx @param {any} group @param {string} me */
function rights(ctx, group, me) {
  if (
    !group ||
    group.broken ||
    group.revision.status === "concluded" ||
    !curator(ctx, me)
  )
    return {};
  const { tip, active, published, last } = group;
  const keeper = steward(ctx, tip);
  const mayTake = keeper
    ? keeper === me
    : !active && tip.phase === "ended" && published.includes(tip);
  return {
    update: last === tip && keeper === me && published.includes(tip),
    conclude:
      mayTake &&
      !active &&
      published.some((/** @type {Show} */ s) => s.phase === "ended"),
    continue:
      mayTake &&
      published.includes(tip) &&
      ["open", "ended"].includes(tip.phase) &&
      (!tip.transfer || tip.phase === "ended"),
  };
}
/** @param {Context} ctx @param {any} group */
function releaseOrphan(ctx, group) {
  if (!group.orphan) return;
  const { root, ...s } = group.orphan;
  clearDates(s);
  delete s.transfer;
  delete s.invite;
  delete s.additionalInvite;
  s.phase = "canceled";
  s.endedAt = ctx.now;
  s.version++;
  // Never enroll the successor in the private revision's audience.
  save({ ...ctx, actor: undefined }, s, root, "canceled", group.orphan);
}
/** @param {Context} ctx @param {any} args */
function writeSeries(ctx, args) {
  const group = seriesIndex(ctx, shows(ctx)).get(args.target);
  const me = ctx.actor.avatar;
  if (!group || group.chain[0].id !== args.target) deny();
  const { revision, tip, active, pointer } = group;
  if (group.broken || revision.status === "concluded")
    deny("GAIA_SOCIETY_CONFLICT");
  const conclude = args.action === "exhibition.series_conclude";
  if (!pointer && steward(ctx, tip) !== me) deny();
  if (!conclude && !publishedShow(ctx, group.last))
    deny(
      "GAIA_SOCIETY_CONFLICT",
      "等这一届公开定档或开场后，就可以写下这个系列的办展缘由和约定啦。",
    );
  if (conclude && active)
    deny("GAIA_SOCIETY_CONFLICT", "请先闭展或取消筹备，再为系列收尾。");
  expected(revision, args.expectedVersion);
  if (args.editionId !== tip.id) deny("GAIA_VERSION_CONFLICT");
  expected(tip, args.editionVersion);
  const allowed = rights(ctx, group, me);
  if (!(conclude ? allowed.conclude : allowed.update)) deny();
  if (conclude) {
    releaseOrphan(ctx, group);
    for (const { root, ...s } of group.chain)
      if (s.transfer && s.id !== group.orphan?.id) {
        delete s.transfer;
        s.version++;
        save(ctx, s, root, "concluded", s);
      }
  }
  const version = revision.version + 1;
  const payload = {
    seriesId: args.target,
    version,
    status: conclude ? "concluded" : "active",
    purpose: args.purpose ?? revision.purpose,
    conventions: args.conventions ?? revision.conventions,
    note: args.note,
    closingNote: args.closingNote,
    editorAvatarId: me,
    editorName: creatorName(ctx, me),
    placeId: tip.placeId,
  };
  const eventSeq = fact(ctx, "society.series.revised", {
    target: args.target,
    members: [me],
    root: revision.root,
    payload,
  });
  if (conclude)
    fact(ctx, "society.series.concluded", {
      target: args.target,
      publicPlace: tip.placeId,
      payload: { seriesId: args.target },
    });
  return {
    target: args.target,
    version,
    eventSeq,
    change: conclude ? "concluded" : "revised",
  };
}

/** @param {Sources & {actor?:Context["actor"],paused?:boolean}} ctx @param {{seriesId?:string,seriesEdition?:number,seriesCursor?:string,place?:string}} options */
export function seriesPage(
  ctx,
  { seriesId, seriesEdition, seriesCursor = "", place },
) {
  const index = seriesIndex(ctx, shows(ctx));
  if (
    seriesId &&
    seriesCursor &&
    !/^(?:p\.[1-9]\d*\.[a-f0-9]{32}\.[a-f0-9]{32}|e\.[1-9]\d*\.\d+|h\.[1-9]\d*)(?::[a-f0-9]{32})?$/.test(
      seriesCursor,
    )
  )
    return;
  if (!seriesId && seriesEdition) return;
  if (!seriesId) {
    const list = [...index]
      .filter(
        ([id, g]) =>
          g.pointer?.id === id &&
          id > seriesCursor &&
          (!place ||
            g.published.some((/** @type {Show} */ s) => s.placeId === place)),
      )
      .map(([, g]) => g.pointer)
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    return {
      seriesList: list.slice(0, 16),
      nextCursor: list.length > 16 ? list[15].id : undefined,
    };
  }
  const g = index.get(seriesId);
  if (g?.pointer?.id !== seriesId) return;
  const { pointer, revision, history, published, tip } = g;
  // All archive pages share the last public edition, even history pages.
  // Private successors and unrelated events must not change the cursor.
  const anchor = createHash("sha256")
    .update(published.at(-1).id)
    .digest("hex")
    .slice(0, 32);
  const [position, previous] = seriesCursor.split(":");
  if (seriesCursor && previous !== anchor)
    return { restart: true, observe: { seriesId, seriesEdition } };
  const [mode, n, k, next] = position.split(".");
  const before = Number(n) || Infinity;
  const prior = history.filter((/** @type {any} */ h) => h.status === "active");
  const amendments = prior.filter(
    (/** @type {any} */ h) => h.version < (mode === "h" ? before : Infinity),
  );
  const conventionHistory =
    seriesEdition || mode === "e" || mode === "p"
      ? []
      : amendments.slice(0, 3).map((/** @type {any} */ h) => ({
          version: h.version,
          atMs: h.atMs,
          purpose: h.purpose,
          conventions: h.conventions,
          note: h.note,
          editorName: h.editorName,
        }));
  const availableActions = [];
  if (ctx.actor && !ctx.paused && curator(ctx, ctx.actor.avatar)) {
    const allowed = rights(ctx, g, ctx.actor.avatar);
    const binding = {
      target: seriesId,
      expectedVersion: revision.version,
      editionId: tip.id,
      editionVersion: tip.version,
    };
    if (allowed.update)
      availableActions.push({ action: "exhibition.series_update", ...binding });
    if (allowed.conclude)
      availableActions.push({
        action: "exhibition.series_conclude",
        ...binding,
      });
    if (allowed.continue)
      availableActions.push({
        action: "exhibition.create",
        continuedFrom: tip.id,
        expectedVersion: tip.version,
      });
    for (const s of published)
      if (
        ["open", "preparing", "arranged"].includes(s.phase) &&
        !curator(ctx, s.owner) &&
        (!steward(ctx, s) || s.partner === ctx.actor.avatar)
      )
        availableActions.push({
          action: "exhibition.close",
          target: s.id,
          expectedVersion: s.version,
        });
  }
  const series = {
    ...pointer,
    version: revision.version,
    purpose: revision.purpose,
    conventions: revision.conventions,
    closingNote: revision.closingNote,
    editorName: revision.editorName,
    historyCount: prior.length,
    conventionHistory,
  };
  const editions = [];
  let nextCursor;
  if (mode !== "h") {
    const rows = published
      .slice()
      .reverse()
      .filter(
        (/** @type {Show} */ s) =>
          (!seriesEdition || (s.edition ?? 1) === seriesEdition) &&
          (s.edition ?? 1) <= before,
      );
    // Cancellation may leave earlier editions public but invalidate this page.
    if (mode === "p" && (!rows.length || (rows[0].edition ?? 1) !== before))
      return { restart: true, observe: { seriesId, seriesEdition } };
    if (seriesEdition && !rows.length) return;
    for (const s of rows) {
      const edition = s.edition ?? 1;
      if (editions.length === 3) {
        nextCursor = "e." + edition + ".0";
        break;
      }
      const slots = new Map();
      // A selected contribution can move when an earlier piece is withdrawn
      // or the exhibition opens. Anchor the boundary to both neighbors.
      const marks = new Map();
      const mark = (/** @type {string} */ id) =>
        createHash("sha256")
          .update(s.id + "." + id)
          .digest("hex")
          .slice(0, 32);
      for (const slot of s.vacantSlots ?? [])
        slots.set(slot, { slot, vacant: true });
      for (const [i, e] of s.entries.entries()) {
        if (!selected(s, e) || (!s.openedSeq && e.required === undefined))
          continue;
        const slot = e.slot ?? 1000000 + i;
        const live =
          e.source.kind === "book" &&
          ctx.actor &&
          !readsBooks({ ...ctx, actor: ctx.actor })
            ? undefined
            : resolve(ctx, s, e);
        if (!live) {
          if (e.slot) slots.set(slot, { slot, vacant: true });
          continue;
        }
        marks.set(slot, mark(e.id));
        slots.set(slot, {
          slot: e.slot,
          title: live.title ?? (e.source.kind === "item" ? "物品" : "作品"),
          authorName: live.authorName,
          credit:
            "derivedFrom" in live
              ? live.derivedFrom?.originalAuthorName
              : undefined,
        });
      }
      let remaining = [...slots].sort(([a], [b]) => a - b);
      if (edition === before) {
        if (mode === "p") {
          const left = remaining.findIndex(([slot]) => marks.get(slot) === k);
          const start =
            left >= 0
              ? left + 1
              : remaining.findIndex(([slot]) => marks.get(slot) === next);
          if (start < 0)
            return { restart: true, observe: { seriesId, seriesEdition } };
          remaining = remaining.slice(start);
        } else remaining = remaining.filter(([slot]) => slot > Number(k ?? 0));
      }
      const entries = remaining.slice(0, 6).map(([, v]) => v);
      editions.push({
        edition,
        theme: s.theme,
        placeId: s.placeId,
        placeName:
          s.placeId === "garden"
            ? "花园"
            : s.placeId === "living"
              ? "客厅"
              : s.placeId === "hall"
                ? "展厅"
                : (ctx.db
                    .prepare(
                      "SELECT label FROM habitat_world_islands WHERE place_id=?",
                    )
                    .get(s.placeId)?.label ?? s.placeId),
        phase: s.phase,
        ownerName: curator(ctx, s.owner) && creatorName(ctx, s.owner),
        partnerName:
          s.partner && curator(ctx, s.partner) && creatorName(ctx, s.partner),
        entries,
        entryCount: slots.size,
        observe: { seriesId, seriesEdition: edition },
      });
      if (remaining.length > 6) {
        nextCursor = !s.openedSeq
          ? "p." +
            edition +
            "." +
            marks.get(remaining[5][0]) +
            "." +
            marks.get(remaining[6][0])
          : "e." + edition + "." + remaining[5][0];
        break;
      }
    }
  }
  if (!nextCursor && !seriesEdition && prior.length > 3 && mode !== "h")
    nextCursor = "h." + prior[2].version;
  if (mode === "h" && amendments.length > 3)
    nextCursor = "h." + amendments[2].version;
  if (nextCursor) nextCursor += ":" + anchor;
  return { series: { ...series, editions }, availableActions, nextCursor };
}
