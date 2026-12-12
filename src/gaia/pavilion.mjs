// @ts-check
import { createHash } from "node:crypto";
import {
  emptyWorkshopDraft,
  workshopBlueprint,
} from "../../public/home-space/astral-workshop-blueprint.mjs";
import {
  AstralTileLayoutError,
  AstralRouteAnchorError,
} from "../../public/home-space/astral-tiles.mjs";
import { HomeStore } from "../home/store.mjs";
import { publicBlueprintKey } from "./astral-topology-store.mjs";
import { workshopCatalog } from "./astral-workshop.mjs";
import { validatePublicLayout } from "./astral-world.mjs";
import { packRecord } from "./pack-registry.mjs";
import {
  deny,
  expected,
  fact,
  local,
  outputId,
  resident,
} from "./society-state.mjs";

/** @typedef {import("./society-state.mjs").Context} Context */
/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {import("zod").infer<typeof import("./creation-scene-protocol.mjs").creationSceneCommandSchema>} Command */
/** @typedef {Extract<Command,{action:"construct.design"}>} Design */
/** @typedef {Pick<Design,"name"|"purpose"|"templateRevision"|"at"|"parent"> & {id:string, author:string, cost:typeof cost, digest:string, gardenRevision:number, reviewOnly:boolean}} Draft */
/** @typedef {{manager:string|null,open:boolean}} Operation */

export const pavilionPack = {
  id: "rose-garden",
  version: 1,
  spaceId: "rose-pavilion",
};
// The published pack is immutable. A similarly named pack is not this recipe.
const roseDigest =
  "83d30d845e9b0bca6e4c7ed435f1a281b3822522256be9d7d2afadb20a143567";
const cost = { material: "garden-clipping", count: 1 };
const templates = [
  { revision: 1, label: "花径双椅" },
  { revision: 2, label: "晚灯小院" },
];

/** @param {Db} db */
function pavilionEnabled(db) {
  const pack = packRecord(db, pavilionPack.id, 1);
  return (
    pack?.status === "installed" &&
    pack.digest === roseDigest &&
    Boolean(
      db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE name='habitat_scene_layouts'",
        )
        .get(),
    )
  );
}

/** @param {Db} db */
function gardenRevision(db) {
  return Number(
    new HomeStore(db).read(publicBlueprintKey("garden"), null).layoutRevision,
  );
}

/** @param {Pick<Design,"templateRevision"|"at">} design */
function plan({ templateRevision, at }) {
  const draft = emptyWorkshopDraft();
  const evening = templateRevision === 2;
  const rows = draft.rows.map((row) => [...row]);
  for (let y = 5; y <= 10; y++) for (const x of [9, 10]) rows[y][x] = "#";
  for (let x = 4; x <= 15; x++) rows[7][x] = "#";
  for (const y of [6, 8])
    for (let x = 7; x <= 12; x++) rows[y][x] = evening ? "w" : "#";
  const objects = [
    { id: "pavilion", ref: "street-pavilion", at: at ?? [9, 2] },
    { id: "shade", ref: "old-elm", at: [3, 1] },
    { id: "east-tree", ref: "old-elm", at: [14, 1] },
    { id: "west-seat", ref: "sea-bench", at: [5, 6] },
    { id: "east-seat", ref: evening ? "warm-lamp" : "sea-bench", at: [13, 6] },
    ...[
      [7, 3],
      [12, 3],
      [4, 8],
      [15, 8],
      [8, 9],
      [11, 9],
    ].map((at, i) => ({
      id: "border-" + i,
      ref: evening && i % 4 < 2 ? "warm-lamp" : "star-planter",
      at,
    })),
  ];
  return workshopBlueprint(
    { ...draft, objects, rows: rows.map((row) => row.join("")) },
    workshopCatalog(),
  );
}

/** @param {Db} db @param {string} place @param {Pick<Design,"templateRevision"|"at">} design */
function preview(db, place, design) {
  const board = plan(design);
  // Only a new pixel island is possible here. The garden and its routes are never overwritten.
  validatePublicLayout(undefined, db, place, board);
  return {
    board,
    digest: createHash("sha256").update(JSON.stringify(board)).digest("hex"),
  };
}

/** @param {Db} db @param {string|null} id */
function drafts(db, id = null, reviewOnly = false) {
  return db
    .prepare(
      `SELECT e.payload FROM events e JOIN society_event_audiences a USING(seq)
 WHERE e.type='creation.pavilion.designed' AND a.public_place='garden' AND (? IS NULL OR a.target=?)
 AND (NOT ? OR json_extract(e.payload,'$.reviewOnly')=1) ORDER BY e.seq DESC LIMIT 12`,
    )
    .all(id, id, Number(reviewOnly))
    .map((row) => /** @type {Draft} */ (JSON.parse(String(row.payload))));
}

/** @param {Context} ctx @param {Design} args @param {string} place */
export function designPavilion(ctx, args, place) {
  local(ctx, "garden");
  const { name, purpose, templateRevision, parent, at } = args;
  if (
    ctx.db.prepare("SELECT 1 FROM places WHERE id=?").get(place) ||
    !pavilionEnabled(ctx.db) ||
    (parent && !drafts(ctx.db, parent).length)
  )
    return deny();
  const spec = { name, purpose, templateRevision, parent, at };
  let result;
  try {
    result = preview(ctx.db, place, spec);
  } catch (error) {
    if (
      error instanceof Error &&
      (error.cause instanceof AstralTileLayoutError ||
        error.cause instanceof AstralRouteAnchorError)
    )
      return {
        status: "rejected",
        reason: error.message,
        layout: error.cause.layout,
      };
    throw error;
  }
  const { board, digest } = result;
  const reviewOnly = Boolean(at && (at[0] !== 9 || at[1] !== 2));
  const garden = gardenRevision(ctx.db);
  const impact = {
    cost,
    reviewOnly,
    entry: "garden",
    gardenRevision: garden,
    newPlace: place,
    affectedRoutes: [],
    objects: board.objects,
  };
  if (args.dryRun) return { impact };
  const id = outputId("pavilion");
  const draft = {
    ...spec,
    id,
    author: ctx.actor.avatar,
    gardenRevision: garden,
    digest,
    reviewOnly,
    cost,
  };
  const eventSeq = fact(ctx, "creation.pavilion.designed", {
    target: id,
    publicPlace: "garden",
    members: [ctx.actor.avatar],
    payload: draft,
  });
  return { target: id, eventSeq, impact };
}

// An open proposal is the reservation. Closing it releases the clipping without
// a second ledger, including after a restart or the donor's departure.
/** @param {Db} db @param {string} owner */
function clippingStock(db, owner) {
  return Number(
    db
      .prepare(
        "SELECT quantity FROM pack_materials WHERE avatar=? AND pack_id='rose-garden' AND pack_version=1 AND material='garden-clipping'",
      )
      .get(owner)?.quantity ?? 0,
  );
}

/** @param {Context} ctx @param {string} id @param {string} place */
export function sponsorPavilion(ctx, id, place) {
  local(ctx, "garden");
  const draft = drafts(ctx.db, id)[0];
  if (!draft || draft.reviewOnly || !pavilionEnabled(ctx.db)) return deny();
  if (!clippingStock(ctx.db, ctx.actor.avatar))
    return deny("GAIA_PACK_MATERIALS");
  if (!matches(ctx.db, place, draft)) return deny("GAIA_SOCIETY_CONFLICT");
  return draft;
}

/** @param {Db} db @param {string} place @param {Draft} draft */
function matches(db, place, draft) {
  if (
    draft.gardenRevision !== gardenRevision(db) ||
    new HomeStore(db).read(publicBlueprintKey(place), null).layoutRevision !== 0
  )
    return;
  const { board, digest } = preview(db, place, draft);
  if (digest === draft.digest) return board;
}

/** @param {Db} db @param {number} root */
export function sponsoredDesign(db, root) {
  const data = db
    .prepare(
      "SELECT json_extract(payload,'$.design') AS design FROM events WHERE seq=?",
    )
    .get(root);
  return /** @type {Draft|undefined} */ (
    data?.design ? JSON.parse(String(data.design)) : undefined
  );
}

/** @param {Db} db @param {string} place @param {Draft} draft @param {string} owner */
export function preparePavilion(db, place, draft, owner) {
  const board = matches(db, place, draft);
  if (
    !board ||
    !db
      .prepare("SELECT 1 FROM avatars WHERE entity_id=? AND resident_active=1")
      .get(owner)
  )
    return;
  const used = db
    .prepare(
      "UPDATE pack_materials SET quantity=quantity-1 WHERE avatar=? AND pack_id='rose-garden' AND pack_version=1 AND material='garden-clipping' AND quantity>=1",
    )
    .run(owner);
  return used.changes ? board : undefined;
}

/** @param {Context} ctx @param {string} place */
function operation(ctx, place) {
  const row = ctx.db
    .prepare(
      `SELECT e.seq,e.payload,s.event_seq AS builtSeq FROM events e JOIN society_event_audiences a USING(seq) JOIN creation_spaces s ON s.place_id=a.target
 WHERE a.target=? AND e.type IN ('creation.space.built','creation.pavilion.managed')
 ORDER BY e.seq DESC LIMIT 1`,
    )
    .get(place);
  if (!row) return;
  const { management, design } = JSON.parse(row.payload);
  if (!management) return;
  const { manager, open } = /** @type {Operation} */ (management);
  const own = manager === ctx.actor.avatar;
  const canTake = !manager || !resident(ctx, manager);
  return {
    id: place,
    builtSeq: Number(row.builtSeq),
    version: Number(row.seq),
    open,
    manager,
    design: /** @type {Draft} */ (design),
    options: own
      ? [open ? "close" : "open", "release"]
      : canTake
        ? ["take"]
        : [],
  };
}

/** @param {Context} ctx */
export function pavilionAt(ctx) {
  return ctx.actor.place.startsWith("pack-space:")
    ? operation(ctx, ctx.actor.place)
    : undefined;
}

/** @param {Context} ctx @param {Extract<Command,{action:"construct.manage"}>} args */
export function managePavilion(ctx, args) {
  local(ctx, args.target);
  const current = pavilionAt(ctx);
  if (!current || !current.options.includes(args.operation)) return deny();
  expected(current, args.expectedVersion);
  const manager =
    args.operation === "take"
      ? ctx.actor.avatar
      : args.operation === "release"
        ? null
        : current.manager;
  const open =
    args.operation === "open" || (args.operation !== "close" && current.open);
  const eventSeq = fact(ctx, "creation.pavilion.managed", {
    target: args.target,
    publicPlace: args.target,
    members: [ctx.actor.avatar],
    payload: {
      design: current.design,
      management: { manager, open },
      operation: args.operation,
    },
  });
  return { target: args.target, eventSeq, version: eventSeq, open, manager };
}

/** @param {Context} ctx @param {boolean} available */
export function pavilionView(ctx, available) {
  const atGarden =
    available && ctx.actor.place === "garden" && pavilionEnabled(ctx.db);
  const pavilion = pavilionAt(ctx);
  const recent = atGarden ? drafts(ctx.db) : [];
  const garden = atGarden ? gardenRevision(ctx.db) : 0;
  const canSponsor = atGarden && clippingStock(ctx.db, ctx.actor.avatar) > 0;
  const actions = [
    ...(canSponsor
      ? recent
          .filter((d) => !d.reviewOnly && d.gardenRevision === garden)
          .map(({ id }) => ({
            action: "construct.sponsor",
            target: id,
            clippings: 1,
            durationMs: 300000,
          }))
      : []),
    ...(pavilion?.options.map((operation) => ({
      action: "construct.manage",
      operation,
      target: pavilion.id,
      expectedVersion: pavilion.version,
    })) ?? []),
  ];
  return {
    pavilion,
    plans: atGarden
      ? { templates, cost, gardenRevision: garden, drafts: recent }
      : undefined,
    actions,
  };
}

/** @param {Db} db @param {string|null} id */
export function residentWorkshop(db, id) {
  if (id === null)
    return drafts(db, null, true).map((d) => ({
      id: d.id,
      label: "居民待审 · " + d.name,
    }));
  const draft = drafts(db, id)[0];
  if (!draft?.reviewOnly) return;
  const blueprint = plan(draft);
  if (
    createHash("sha256").update(JSON.stringify(blueprint)).digest("hex") !==
    draft.digest
  )
    return;
  return { label: draft.name, blueprint };
}
