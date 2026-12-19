// @ts-check
import { createSocietyItem } from "./society-items.mjs";
import {
  deny,
  expected,
  fact,
  outputId,
  requireRecipient,
  resident,
} from "./society-state.mjs";
import { spendMaterial } from "./world-packs.mjs";

/** @typedef {{packId:string,packVersion:number,material:string,count:number}} Material */
/** @typedef {{id:string,authorAvatarId:string,authorName:string,version:number,name:string,description:string,visibility:string,sharedWith:string[],status:string,materials:Material[],interaction:{label:string,effect:string}}} Template */
/** @typedef {import("./society-state.mjs").Context & {exhibit?:import("./exhibitions.mjs").Access}} Context */

// Filtering membership before max(seq) would revive a revoked recipe.
/** @param {import("node:sqlite").DatabaseSync} db @param {string} avatar @param {string} [id] */
function latest(db, avatar, id) {
  return db
    .prepare(
      `SELECT a.root_seq AS root,e.payload,max(e.seq) AS seq FROM events e JOIN society_event_audiences a USING(seq)
 WHERE e.type='society.template.revised' AND (? IS NULL OR a.target=?) GROUP BY a.root_seq ORDER BY max(e.seq) DESC`,
    )
    .all(id ?? null, id ?? null)
    .flatMap((row) => {
      const t = /** @type {Template} */ (JSON.parse(String(row.payload)));
      return t.status === "active" &&
        (t.authorAvatarId === avatar ||
          t.visibility === "public" ||
          t.sharedWith.includes(avatar))
        ? [{ template: t, root: Number(row.root), seq: Number(row.seq) }]
        : [];
    });
}
/** @param {import("node:sqlite").DatabaseSync} db @param {string} avatar */
export function templatesFor(db, avatar) {
  return latest(db, avatar).map(
    ({ template: { sharedWith, ...template }, seq }) => {
      // Omit private fields before the snapshot crosses the JSON boundary.
      if (template.authorAvatarId !== avatar) return { ...template, seq };
      const recipients = sharedWith.flatMap((id) => {
        const peer = resident({ db }, id);
        return peer ? [peer.id] : [];
      });
      return { ...template, seq, sharedWith: recipients };
    },
  );
}
/** @param {Material[]} rows */
export function combineMaterials(rows) {
  const totals = new Map();
  for (const row of rows) {
    const key = [row.packId, row.packVersion, row.material].join(":");
    totals.set(key, {
      ...row,
      count: row.count + (totals.get(key)?.count ?? 0),
    });
  }
  return [...totals.values()];
}
/** @param {Context} ctx @param {any} args */
export function templateAction(ctx, args) {
  const { actor, db } = ctx;
  const who = ctx.exhibit?.runtime.agent(actor.agentId)?.name ?? actor.agentId;
  const prior = args.target
    ? latest(db, actor.avatar, args.target)[0]
    : undefined;
  const old = prior?.template;
  if (args.target) {
    if (
      !old ||
      (args.action !== "template.craft" && old.authorAvatarId !== actor.avatar)
    )
      deny();
    expected(old, args.expectedVersion);
  }
  if (args.action === "template.craft" && old) {
    for (const row of old.materials) spendMaterial(ctx, row);
    const { id, version, authorAvatarId, authorName, interaction } = old;
    const work = {
      name: args.name ?? old.name,
      description: args.description ?? old.description,
      creatorAvatarId: actor.avatar,
      creatorName: who,
      template: { id, version, authorAvatarId, authorName },
      interaction,
    };
    const target = outputId("item");
    const eventSeq = fact(ctx, "society.item.crafted", {
      target,
      members: [actor.avatar],
    });
    createSocietyItem(ctx, {
      id: target,
      itemType: "craft",
      work,
      owner: actor,
      useLimit: 0,
      originSeq: eventSeq,
    });
    return { target, eventSeq, version: 1, work };
  }
  const visibility =
    args.visibility ??
    (args.sharedWith
      ? args.sharedWith.length
        ? "shared"
        : "private"
      : (old?.visibility ?? "private"));
  if (visibility !== "shared" && args.sharedWith?.length)
    deny("GAIA_ACTION_INVALID");
  const sharedWith =
    visibility !== "shared"
      ? []
      : args.sharedWith
        ? [
            ...new Set(
              args.sharedWith.map(
                (/** @type {string} */ id) => requireRecipient(ctx, id).avatar,
              ),
            ),
          ]
        : (old?.sharedWith ?? []);
  if (visibility === "shared" && !sharedWith.length)
    deny("GAIA_ACTION_INVALID");
  const template = /** @type {Template} */ ({
    id: old?.id ?? outputId("template"),
    authorAvatarId: actor.avatar,
    authorName: who,
    version: (old?.version ?? 0) + 1,
    status: args.action === "template.delete" ? "deleted" : "active",
    visibility,
    sharedWith,
    name: args.name ?? old?.name,
    description: args.description ?? old?.description,
    materials: combineMaterials(args.materials ?? old?.materials ?? []),
    interaction: args.interaction ??
      old?.interaction ?? {
        label: "看一看",
        effect: "你停下来，细细看了看这件作品。",
      },
  });
  const eventSeq = fact(ctx, "society.template.revised", {
    target: template.id,
    root: prior?.root,
    members: [actor.avatar],
    payload: template,
  });
  return { target: template.id, eventSeq, version: template.version };
}
