// @ts-check
import { templatesFor } from "./forge.mjs";
import { creatorName, makeExhibit, linkedExhibit } from "./exhibitions.mjs";
import {
  deny,
  expected,
  fact,
  memberRevisions,
  outputId,
  requireRecipient,
  resident,
} from "./society-state.mjs";

/** @typedef {import("./society-state.mjs").Context & {exhibit?:import("./exhibitions.mjs").Access}} Context */
/** @typedef {{id:string,version:number,source:any,authorName:string,contributors:string[],content:any}} Work */
/** @typedef {{id:string, name:string, manual:string, works?:Work[],handoff?:string, contact?:string, members:string[], invites:string[], pendingVersions?:Record<string,number>, links:(ReturnType<typeof makeExhibit> & {placeId:string})[], version:number}} Group */

// Invitees and members awaiting a handoff are disjoint. Old requests keep
// version zero until answered, even if someone edits the group in between.
/** @param {Group} group @param {string} me */
function issuedVersion(group, me) {
  if (
    group.invites.includes(me) ||
    (group.handoff === me && group.members.includes(me))
  )
    return group.pendingVersions?.[me] ?? 0;
}

/** @param {Context} ctx @param {string} target */
export function pendingGroupDecision(ctx, target) {
  const group = memberRevisions(ctx, "group", target)[0];
  const issued = group && issuedVersion(group, ctx.actor.avatar);
  if (issued === undefined) deny();
  return { version: group.version, issued };
}

/** @param {Context} ctx */
export function groupsFor(ctx) {
  const me = ctx.actor.avatar;
  const name = /** @param {string} id */ (id) => resident(ctx, id)?.id;
  const groups = /** @type {Group[]} */ (memberRevisions(ctx, "group"));
  return groups.flatMap((g) => {
    const invited = g.invites.includes(me);
    if (!invited && !g.members.includes(me)) return [];
    const contact = g.contact && name(g.contact);
    const issued = issuedVersion(g, me);
    const row = {
      id: g.id,
      version: g.version,
      name: g.name,
      invited,
      ...(contact && { contact }),
      ...(issued !== undefined &&
        ctx.deferred?.get(g.id) === issued && { deferred: true }),
    };
    if (invited) return [row];
    const members = g.members.map(name).filter(Boolean);
    return [
      {
        ...row,
        members,
        invites: g.invites.map(name).filter(Boolean),
        manual: g.manual,
        ...(g.handoff && {
          handoff: name(g.handoff),
          canRespond: g.handoff === me,
        }),
        ...(members.length > 1 &&
          (!contact || g.contact === me) && { canHandoff: true }),
        works: (g.works ?? []).map(({ id, version, content }) => ({
          id,
          version,
          name: content.name,
          kind: content.kind,
          observe: { groupWorkId: id },
        })),
        links: g.links.map((link) => linkedExhibit(ctx, link)),
      },
    ];
  });
}

/** @param {Context} ctx @param {Group} group @param {any} source @returns {Work} */
function share(ctx, group, source) {
  const me = ctx.actor.avatar;
  const authorName = creatorName(ctx, me);
  if (!authorName) deny();
  let content;
  let origin;
  if (source.kind === "link") {
    const link = group.links.find((l) => l.id === source.linkId);
    if (!link || link.by !== me || link.source.kind !== "item") deny();
    const live = linkedExhibit(ctx, link);
    if (!("creatorAvatarId" in live) || live.creatorAvatarId !== me) deny();
    const row = ctx.db
      .prepare(
        "SELECT json_extract(state,'$.work.description') AS body FROM entities WHERE id=?",
      )
      .get(link.source.id);
    if (!row?.body || !live.title) deny();
    origin = link.source;
    content = { kind: "text", name: live.title, body: row.body };
  } else if (source.kind === "template") {
    const recipe = templatesFor(ctx.db, me).find((t) => t.id === source.id);
    if (
      !recipe ||
      recipe.authorAvatarId !== me ||
      recipe.visibility !== "public"
    )
      deny();
    expected(recipe, source.version);
    const { name, description, materials, interaction } = recipe;
    origin = source;
    content = { kind: "template", name, description, materials, interaction };
  } else {
    origin = { kind: "text" };
    content = source;
  }
  return {
    id: outputId("manuscript"),
    version: 1,
    source: origin,
    authorName,
    contributors: [authorName],
    content,
  };
}

/** @param {import("node:sqlite").DatabaseSync} db @param {string} avatar @param {string} workId */
function findGroup(db, avatar, workId) {
  const groups = memberRevisions({ db, actor: { avatar } }, "group");
  return groups.find(
    /** @param {Group} g */ (g) =>
      g.members.includes(avatar) && g.works?.some((w) => w.id === workId),
  );
}

/** @param {import("node:sqlite").DatabaseSync} db @param {string} avatar @param {string} workId @returns {Work|undefined} */
export function groupWork(db, avatar, workId) {
  return findGroup(db, avatar, workId)?.works.find(
    /** @param {Work} w */ (w) => w.id === workId,
  );
}

// The durable receipt contains only the editor's own draft. Resolve the current
// revision at delivery so leaving a group also closes access through old receipts.
/** @param {import("node:sqlite").DatabaseSync} db @param {string} avatar @param {any} result */
export function withGroupRevision(db, avatar, result) {
  if (!result.draft || result.reason !== "GAIA_VERSION_CONFLICT") return result;
  if (result.action === "group.edit") {
    const latest = groupWork(db, avatar, result.target);
    if (latest) return { ...result, latest };
  }
  if (result.action === "group.write") {
    const g = memberRevisions(
      { db, actor: { avatar } },
      "group",
      result.target,
    )[0];
    if (g?.members.includes(avatar))
      return { ...result, latest: { manual: g.manual, version: g.version } };
  }
  return result;
}

/** @param {Context} ctx @param {any} args */
export function groupAction(ctx, args) {
  const me = ctx.actor.avatar;
  /** @type {Group} */
  let group;
  let root;
  /** @type {Work|undefined} */
  let work;
  if (args.action === "group.create") {
    group = {
      id: outputId("group"),
      name: args.name,
      manual: args.manual ?? "",
      members: [me],
      invites: [],
      links: [],
      contact: me,
      version: 0,
    };
    if (args.recipient) {
      const peer = requireRecipient(ctx, args.recipient).avatar;
      group.invites.push(peer);
      group.pendingVersions = { [peer]: group.version + 1 };
    }
  } else {
    const current =
      args.action === "group.edit"
        ? findGroup(ctx.db, me, args.target)
        : memberRevisions(ctx, "group", args.target)[0];
    if (!current) deny();
    root = current.root;
    delete current.root;
    delete current.seq;
    group = current;
    if (args.action === "group.respond") {
      if (group.handoff === me && group.members.includes(me)) {
        expected(group, args.expectedVersion);
        if (args.decision === "accept") group.contact = me;
        delete group.handoff;
      } else {
        if (!group.invites.includes(me)) deny();
        expected(group, args.expectedVersion);
        group.invites = group.invites.filter((id) => id !== me);
        if (args.decision === "accept") group.members.push(me);
      }
      delete group.pendingVersions?.[me];
    } else if (args.action === "group.edit") {
      work = group.works?.find((w) => w.id === args.target);
      if (!work || work.content.kind !== args.content.kind) deny();
      if (work.version !== args.expectedVersion)
        return {
          status: "rejected",
          target: work.id,
          reason: "GAIA_VERSION_CONFLICT",
          draft: args.content,
        };
      const name = creatorName(ctx, me);
      if (!name) deny();
      work.content = args.content;
      work.version++;
      if (!work.contributors.includes(name)) work.contributors.push(name);
    } else {
      if (!group.members.includes(me)) deny();
      if (
        args.action === "group.write" &&
        group.version !== args.expectedVersion
      )
        return {
          status: "rejected",
          target: group.id,
          reason: "GAIA_VERSION_CONFLICT",
          draft: { manual: args.manual },
        };
      expected(group, args.expectedVersion);
      switch (args.action) {
        case "group.handoff": {
          if (
            group.contact &&
            group.contact !== me &&
            resident(ctx, group.contact)
          )
            deny();
          const peer = requireRecipient(ctx, args.recipient).avatar;
          if (peer === group.contact || !group.members.includes(peer)) deny();
          if (group.handoff) delete group.pendingVersions?.[group.handoff];
          group.handoff = peer;
          (group.pendingVersions ??= {})[peer] = group.version + 1;
          break;
        }
        case "group.share":
          work = share(ctx, group, args.source);
          (group.works ??= []).push(work);
          break;
        case "group.invite": {
          const peer = requireRecipient(ctx, args.recipient).avatar;
          if (group.members.includes(peer) || group.invites.includes(peer))
            deny("GAIA_SOCIETY_CONFLICT");
          group.invites.push(peer);
          (group.pendingVersions ??= {})[peer] = group.version + 1;
          break;
        }
        case "group.leave":
          group.members = group.members.filter((id) => id !== me);
          if (group.handoff && (group.handoff === me || group.contact === me)) {
            delete group.pendingVersions?.[group.handoff];
            delete group.handoff;
          }
          if (group.contact === me) delete group.contact;
          break;
        case "group.write":
          group.manual = args.manual;
          break;
        case "group.link": {
          const link = {
            ...makeExhibit(ctx, args.source, ctx.actor.place),
            placeId: ctx.actor.place,
          };
          if (
            group.links.some(
              (l) =>
                l.source.kind === link.source.kind &&
                l.source.id === link.source.id,
            )
          )
            deny("GAIA_SOCIETY_CONFLICT");
          group.links.push(link);
          break;
        }
        case "group.unlink": {
          const i = group.links.findIndex((l) => l.id === args.linkId);
          if (i < 0) deny();
          group.links.splice(i, 1);
          break;
        }
        default:
          deny();
      }
    }
  }
  group.version++;
  // Include the departing actor and any canceled invitees in this last fact
  // so an old membership or pending invitation can never resurface.
  const audience = [me, ...group.members, ...group.invites];
  const archived = group.members.length === 0;
  if (archived) {
    group.invites = [];
    delete group.pendingVersions;
  }
  const eventSeq = fact(ctx, "society.group.revised", {
    target: group.id,
    root,
    members: audience,
    payload: group,
  });
  return {
    target: args.action === "group.edit" ? args.target : group.id,
    version: args.action === "group.edit" ? work?.version : group.version,
    ...(work && { workId: work.id }),
    eventSeq,
    ...(archived && { archived }),
  };
}
