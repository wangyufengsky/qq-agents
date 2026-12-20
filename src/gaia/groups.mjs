// @ts-check
import { makeExhibit, linkedExhibit } from "./exhibitions.mjs";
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
/** @typedef {{id:string, name:string, manual:string, contact?:string, members:string[], invites:string[], links:(ReturnType<typeof makeExhibit> & {placeId:string})[], version:number}} Group */

/** @param {Context} ctx */
export function groupsFor(ctx) {
  const me = ctx.actor.avatar;
  const name = /** @param {string} id */ (id) => resident(ctx, id)?.id;
  const groups = /** @type {Group[]} */ (memberRevisions(ctx, "group"));
  return groups.flatMap((g) => {
    const invited = g.invites.includes(me);
    if (!invited && !g.members.includes(me)) return [];
    const contact = g.contact && name(g.contact);
    const row = {
      id: g.id,
      version: g.version,
      name: g.name,
      invited,
      ...(contact && { contact }),
    };
    if (invited) return [row];
    return [
      {
        ...row,
        members: g.members.map(name).filter(Boolean),
        invites: g.invites.map(name).filter(Boolean),
        manual: g.manual,
        links: g.links.map((link) => linkedExhibit(ctx, link)),
      },
    ];
  });
}

/** @param {Context} ctx @param {any} args */
export function groupAction(ctx, args) {
  const me = ctx.actor.avatar;
  /** @type {Group} */
  let group;
  let root;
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
    if (args.recipient)
      group.invites.push(requireRecipient(ctx, args.recipient).avatar);
  } else {
    const current = memberRevisions(ctx, "group", args.target)[0];
    if (!current) deny();
    root = current.root;
    delete current.root;
    delete current.seq;
    group = current;
    if (args.action === "group.respond") {
      if (!group.invites.includes(me)) deny();
      expected(group, args.expectedVersion);
      group.invites = group.invites.filter((id) => id !== me);
      if (args.decision === "accept") group.members.push(me);
    } else {
      if (!group.members.includes(me)) deny();
      expected(group, args.expectedVersion);
      switch (args.action) {
        case "group.invite": {
          const peer = requireRecipient(ctx, args.recipient).avatar;
          if (group.members.includes(peer) || group.invites.includes(peer))
            deny("GAIA_SOCIETY_CONFLICT");
          group.invites.push(peer);
          break;
        }
        case "group.leave":
          group.members = group.members.filter((id) => id !== me);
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
  if (archived) group.invites = [];
  const eventSeq = fact(ctx, "society.group.revised", {
    target: group.id,
    root,
    members: audience,
    payload: group,
  });
  return {
    target: group.id,
    version: group.version,
    eventSeq,
    ...(archived && { archived }),
  };
}
