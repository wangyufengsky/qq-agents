// @ts-check
import { HomeStore } from "../home/store.mjs";
import { publicBlueprintKey } from "./astral-topology-store.mjs";
import { createSocietyItem } from "./society-items.mjs";
import { deny, fact, local, outputId, resident } from "./society-state.mjs";
import { packRecord } from "./pack-registry.mjs";

/** @typedef {import("./society-state.mjs").Context} Context */
/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {Extract<import("zod").infer<typeof import("./creation-scene-protocol.mjs").creationSceneCommandSchema>,{action:"construct.design"}>} Design */
/** @typedef {{id:string,proposer:string,root_seq:number,version:number}} Proposal */
export const shelfId = "society:shelf:garden";
export const shelfSpace = {
  id: "display-shelf",
  label: "公共展架",
  entry: "garden",
};
export const shelfMaterial = { id: "flower-stand", version: 1 };
const digest =
  "dc4348fa3389a029acaf14a66d9ad356a3853394d11b720ea549675ec807a03c";
/** @param {{space_key:string,pack_digest:string}} row */
export function isShelfProposal(row) {
  return row.space_key === shelfSpace.id && row.pack_digest === digest;
}
const cost = { material: "wood", count: 2, each: 1 };

/** @param {Db} db */
function site(db) {
  const pack = packRecord(db, shelfMaterial.id, 1);
  if (
    pack?.status !== "installed" ||
    pack.digest !== digest ||
    db.prepare("SELECT 1 FROM entities WHERE id=?").get(shelfId) ||
    !db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name='habitat_scene_layouts'")
      .get()
  )
    return;
  const { layout, layoutRevision } = new HomeStore(db).read(
    publicBlueprintKey("garden"),
    null,
  );
  // These positions skirt the garden's planting beds, visitor slots and fixed facilities.
  const occupied = [...(layout?.objects ?? []), ...(layout?.anchors ?? [])];
  const positions = [
    [5, 4],
    [0, 5],
    [4, 5],
  ].filter(
    ([x, y]) =>
      !occupied.some(
        /** @param {{at:number[]}} o */ (o) =>
          Math.hypot(o.at[0] - x, o.at[1] - y) < 0.8,
      ),
  );
  return { positions, gardenRevision: Number(layoutRevision) };
}
/** @param {ReturnType<typeof site>} garden @param {number[]} at */
function free(garden, at) {
  return garden?.positions.some(([x, y]) => at[0] === x && at[1] === y);
}
/** @typedef {{gardenRevision:number,at:number[]}} SiteChoice */
/** @param {NonNullable<ReturnType<typeof site>>} garden @param {SiteChoice} choice */
function stillFits(garden, choice) {
  return (
    choice.gardenRevision === garden.gardenRevision && free(garden, choice.at)
  );
}
/** @param {Db} db @param {string|null} id */
function drafts(db, id = null) {
  return db
    .prepare(
      `SELECT e.payload FROM events e JOIN society_event_audiences a USING(seq)
 WHERE e.type='creation.shelf.designed' AND (? IS NULL OR a.target=?) ORDER BY e.seq DESC LIMIT 12`,
    )
    .all(id, id)
    .map((row) => JSON.parse(String(row.payload)));
}
/** @param {Context} ctx @param {Design} args */
export function designShelf(ctx, args) {
  local(ctx, "garden");
  const garden = site(ctx.db);
  if (!garden || (args.parent && !drafts(ctx.db, args.parent).length)) deny();
  const { name, purpose, templateRevision, parent } = args;
  const at = args.at ?? garden.positions[0];
  if (!at || !free(garden, at)) deny("GAIA_SOCIETY_CONFLICT");
  const impact = {
    at,
    cost,
    entry: "garden",
    gardenRevision: garden.gardenRevision,
  };
  if (args.dryRun) return { impact };
  const id = outputId("shelf");
  const eventSeq = fact(ctx, "creation.shelf.designed", {
    target: id,
    members: [ctx.actor.avatar],
    publicPlace: "garden",
    payload: {
      ...impact,
      id,
      name,
      purpose,
      templateRevision,
      parent,
      author: ctx.actor.avatar,
    },
  });
  return { target: id, eventSeq, impact };
}
/** @param {Db} db @param {string} avatar */
function hasWood(db, avatar) {
  return !!db
    .prepare(
      "SELECT 1 FROM pack_materials WHERE avatar=? AND pack_id='flower-stand' AND pack_version=1 AND material='wood' AND quantity>0",
    )
    .get(avatar);
}
/** @param {Db} db @param {number} root */
export function secondDonor(db, root) {
  return db
    .prepare(
      `SELECT json_extract(e.payload,'$.by') AS donor FROM society_event_audiences a JOIN events e USING(seq)
 WHERE a.root_seq=? AND e.type='creation.shelf.sponsored'`,
    )
    .get(root)?.donor;
}
/** @param {Context} ctx @param {string} id */
export function sponsorShelf(ctx, id) {
  local(ctx, "garden");
  const { db, actor } = ctx;
  const garden = site(db);
  if (!garden) deny();
  if (!hasWood(db, actor.avatar)) deny("GAIA_PACK_MATERIALS");
  const row = db
    .prepare(
      `SELECT p.*,json_extract(e.payload,'$.design') AS design FROM creation_space_proposals p
 JOIN events e ON e.seq=p.root_seq WHERE p.id=? AND p.space_key='display-shelf' AND p.pack_digest=? AND p.status='open' AND p.due_ms>?`,
    )
    .get(id, digest, ctx.now);
  const draft = row ? JSON.parse(String(row.design)) : drafts(db, id)[0];
  if (!draft) deny();
  if (!stillFits(garden, draft)) deny("GAIA_SOCIETY_CONFLICT");
  if (!row) return { draft };
  if (row.proposer === actor.avatar || secondDonor(db, Number(row.root_seq)))
    deny("GAIA_SOCIETY_CONFLICT");
  const eventSeq = fact(ctx, "creation.shelf.sponsored", {
    target: id,
    root: Number(row.root_seq),
    publicPlace: "garden",
    members: [actor.avatar, String(row.proposer)],
    payload: { by: actor.avatar },
  });
  db.prepare(
    "UPDATE creation_space_proposals SET version=version+1 WHERE id=?",
  ).run(id);
  return {
    receipt: { target: id, eventSeq, version: Number(row.version) + 1 },
  };
}
/** @param {Context} ctx @param {Proposal} row @param {string[]} voters @param {any} design */
export function buildShelf(ctx, row, voters, design) {
  const { db } = ctx;
  const garden = site(db),
    other = secondDonor(db, row.root_seq);
  if (!garden || typeof other !== "string" || !stillFits(garden, design))
    return;
  const donors = [row.proposer, other];
  const contributors = [];
  for (const avatar of donors) {
    const actor = resident(ctx, avatar);
    if (!actor || !hasWood(db, avatar)) return;
    contributors.push({ agentId: actor.id, generation: actor.generation });
  }
  const debit = db.prepare(
    "UPDATE pack_materials SET quantity=quantity-1 WHERE avatar=? AND pack_id='flower-stand' AND pack_version=1 AND material='wood' AND quantity>=1",
  );
  for (const owner of donors)
    if (!debit.run(owner).changes) deny("GAIA_PACK_MATERIALS");
  const eventSeq = fact(ctx, "creation.shelf.built", {
    target: shelfId,
    root: row.root_seq,
    publicPlace: "garden",
    members: [...donors, ...voters, design.author],
    // Membership also covers voters and the designer. Only debits prove a contribution.
    payload: { design, donors: contributors },
  });
  createSocietyItem(ctx, {
    id: shelfId,
    itemType: shelfSpace.id,
    place: "garden",
    portable: false,
    useLimit: 0,
    originSeq: eventSeq,
  });
  return { id: "garden", eventSeq };
}
/** @param {Context} ctx @param {{id:string,spaceId:string,own:boolean,woodNeeded?:number,design?:SiteChoice}[]} open */
export function shelfPlans(ctx, open) {
  if (ctx.actor.place !== "garden") return;
  const garden = site(ctx.db);
  if (!garden) return;
  const recent = drafts(ctx.db).filter((d) => stillFits(garden, d));
  const live = open.find((o) => o.woodNeeded !== undefined);
  const changed = live?.design && !stillFits(garden, live.design);
  const targets = live
    ? !changed && !live.own && live.woodNeeded === 1
      ? [live]
      : []
    : recent;
  return {
    plans: {
      ...garden,
      drafts: recent,
      ...(changed && { changedProposal: live.id }),
      cost,
      templateRevision: 3,
      pack: shelfMaterial,
    },
    actions: hasWood(ctx.db, ctx.actor.avatar)
      ? targets.map(({ id }) => ({
          action: "construct.sponsor",
          target: id,
          wood: 1,
          durationMs: 300000,
        }))
      : [],
  };
}
