// @ts-check
import { DAY } from "./ecology-cultivated.mjs";
import { packRecord } from "./pack-registry.mjs";
import { consumeGardenHarvest } from "./property-economy.mjs";
import { deny, expected, fact, local } from "./society-state.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {import("./society-state.mjs").Context} Context */
/** @typedef {ReturnType<typeof batches>[number]} Batch */

// Only the trial pack depends on the original rose garden. Retiring it stops
// new donations without changing the lifetime promised on existing batches.
/** @param {Db} db */
export function teaEnabled(db) {
  const pack = packRecord(db, "pavilion-tea", 1);
  return (
    pack?.status === "installed" &&
    pack.digest ===
      "b4fa5c29da5b9f4b94acb82ffdaf78b0ac0d2a64c3d5dcb3d03b63316c87bcf4"
  );
}

/** @param {Db} db @param {number} now */
export function donationTerms(db, now) {
  if (!teaEnabled(db)) return;
  const available = Number(
    db
      .prepare(
        "SELECT coalesce(sum(quantity),0) AS n FROM property_garden_harvests WHERE crop_id='strawberry'",
      )
      .get()?.n,
  );
  return {
    crop: "strawberry",
    quantity: 3,
    shortfall: Math.max(0, 3 - available),
    portions: 3,
    expiresMs: now + DAY,
    lifetimeMs: DAY,
  };
}

/** @param {Db} db @param {number} now @param {string} avatar @param {string} requestId @param {string[]} harvestIds @param {string} snack */
export function bake(db, now, avatar, requestId, harvestIds, snack) {
  const terms = donationTerms(db, now);
  if (!terms) return { status: "rejected", reason: "GAIA_TARGET_UNAVAILABLE" };
  const inputs = [...new Set(harvestIds)].map((id) => ({
    id,
    count: harvestIds.filter((x) => x === id).length,
  }));
  const stock = db.prepare(
    "SELECT 1 FROM property_garden_harvests WHERE id=? AND crop_id='strawberry' AND quantity>=?",
  );
  if (inputs.some(({ id, count }) => !stock.get(id, count)))
    return { status: "rejected", reason: "GARDEN_STOCK_UNAVAILABLE" };
  for (const { id, count } of inputs)
    consumeGardenHarvest(db, { id, quantity: count, use: "pavilion-tea" });
  // Keep harvest identifiers in the donor's ledger only.
  const output = {
    snack,
    portions: terms.portions,
    expiresMs: terms.expiresMs,
    recipe: "pavilion-tea@1",
  };
  const eventSeq = fact({ db, now, requestId }, "creation.tea.baked", {
    members: [avatar],
    target: "pastry-chef",
    payload: { ...output, inputs },
  });
  return { status: "succeeded", eventSeq, batch: eventSeq, ...output };
}

/** @param {Db} db @param {number} now @param {number|null} [id] */
function batches(db, now, id = null) {
  const rows = db
    .prepare(
      `WITH servings AS (
 SELECT a.root_seq,json_extract(e.payload,'$.batch') AS batch FROM events e JOIN society_event_audiences a USING(seq) WHERE e.type='creation.tea.tasted'
 ), holds AS (
 SELECT json_extract(root.payload,'$.teaBatch') AS batch,2-(SELECT count(*) FROM servings WHERE root_seq=root.seq) AS held
 FROM society_activities a JOIN events root ON root.seq=a.root_seq
 WHERE a.status IN ('open','active') AND a.due_ms>? AND json_extract(root.payload,'$.teaBatch') IS NOT NULL)
 SELECT seq,payload,coalesce(held,0) AS held,coalesce(used,0) AS used FROM events
 LEFT JOIN holds ON holds.batch=seq LEFT JOIN (SELECT batch,count(*) used FROM servings GROUP BY batch) totals ON totals.batch=seq
 WHERE type='creation.tea.baked' AND (? IS NULL OR seq=?) ORDER BY seq DESC`,
    )
    .all(now, id, id);
  return rows.map((row) => {
    const batch = Number(row.seq);
    const { snack, portions, expiresMs } =
      /** @type {{snack:string,portions:number,expiresMs:number}} */ (
        JSON.parse(String(row.payload))
      );
    const consumed = Number(row.used);
    const lost = now >= expiresMs ? portions - consumed : 0;
    const remaining = portions - consumed - lost;
    const reserved = Number(row.held);
    return {
      batch,
      snack,
      portions,
      expiresMs,
      consumed,
      remaining,
      reserved,
      lost,
    };
  });
}

/** @param {Context} ctx */
function venue(ctx) {
  const place = ctx.actor.place;
  return (
    place.startsWith("pack-space:") &&
    Boolean(
      ctx.db
        .prepare(
          "SELECT 1 FROM creation_spaces WHERE place_id=? AND pack_id='rose-garden' AND pack_version=1 AND space_key='rose-pavilion'",
        )
        .get(place),
    )
  );
}

/** @param {Batch} item @param {number} until */
export function canReserve(item, until) {
  return item.expiresMs >= until && item.remaining - item.reserved >= 2;
}

/** @param {Context} ctx @param {number} id @param {number} duration */
export function reserveTea(ctx, id, duration) {
  if (!venue(ctx) || !teaEnabled(ctx.db)) return deny();
  const item = batches(ctx.db, ctx.now, id)[0];
  if (!item || !canReserve(item, ctx.now + duration))
    return deny("GAIA_SOCIETY_CONFLICT");
}

/** @param {Context} ctx */
export function teaGathering(ctx) {
  const { actor, db, now } = ctx;
  const row = db
    .prepare(
      `SELECT a.*,json_extract(e.payload,'$.teaBatch') AS batch FROM society_activities a JOIN events e ON e.seq=a.root_seq
 WHERE a.place_id=? AND a.status IN ('open','active') AND a.due_ms>? AND json_extract(e.payload,'$.teaBatch') IS NOT NULL`,
    )
    .get(actor.place, now);
  if (!row) return;
  const tasted = db
    .prepare(
      `SELECT m.avatar FROM events e JOIN society_event_members m USING(seq) JOIN society_event_audiences a USING(seq)
 WHERE a.root_seq=? AND e.type='creation.tea.tasted'`,
    )
    .all(row.root_seq)
    .map((/** @type {{avatar:string}} */ m) => m.avatar);
  const joined = db
    .prepare(
      "SELECT 1 FROM society_activity_members WHERE avatar=? AND activity=? AND status='joined'",
    )
    .get(actor.avatar, row.id);
  return {
    row,
    tasted,
    canTaste:
      row.status === "active" &&
      Boolean(joined) &&
      tasted.length < 2 &&
      !tasted.includes(actor.avatar),
    canCancel: row.owner === actor.avatar && tasted.length < 2,
  };
}

/** @param {Context} ctx */
function occasions(ctx) {
  const recent = ctx.db
    .prepare(
      `SELECT seq,type FROM events WHERE place_id=? AND type IN ('creation.tea.shared','creation.tea.tradition') ORDER BY seq DESC LIMIT 2`,
    )
    .all(ctx.actor.place);
  return recent.length === 2 &&
    recent.every(
      (/** @type {{type:string}} */ r) => r.type === "creation.tea.shared",
    )
    ? recent
    : undefined;
}

/** @param {Context} ctx @param {{action:string,target:string,expectedVersion:number}} args */
export function tasteTea(ctx, args) {
  const party = teaGathering(ctx);
  if (!party || party.row.id !== args.target || !party.canTaste) return deny();
  const { row, tasted } = party;
  local(ctx, row.place_id);
  expected(row, args.expectedVersion);
  const item = batches(ctx.db, ctx.now, row.batch)[0];
  if (!item?.remaining) return deny("GAIA_SOCIETY_CONFLICT");
  const scope = {
    target: row.id,
    root: row.root_seq,
    publicPlace: row.place_id,
    payload: { batch: row.batch },
  };
  const eventSeq = fact(ctx, "creation.tea.tasted", {
    ...scope,
    members: [ctx.actor.avatar],
  });
  if (tasted.length === 1)
    fact(ctx, "creation.tea.shared", {
      ...scope,
      members: [...tasted, ctx.actor.avatar],
    });
  ctx.db
    .prepare("UPDATE society_activities SET version=version+1 WHERE id=?")
    .run(row.id);
  return {
    target: row.id,
    eventSeq,
    version: row.version + 1,
    batch: item.batch,
    remaining: item.remaining - 1,
  };
}

/** @param {Context} ctx @param {string} target */
export function proposeTradition(ctx, target) {
  local(ctx, target);
  if (!venue(ctx) || !teaEnabled(ctx.db)) return deny();
  const recent = occasions(ctx);
  if (!recent) return deny();
  const eventSeq = fact(ctx, "creation.tea.tradition", {
    target,
    publicPlace: target,
    members: [ctx.actor.avatar],
    payload: {
      occasions: recent.map((/** @type {{seq:number}} */ r) => r.seq),
    },
  });
  return { target, eventSeq };
}

/** @param {Context} ctx */
export function teaView(ctx) {
  if (!venue(ctx)) return;
  const party = teaGathering(ctx);
  const enabled = teaEnabled(ctx.db);
  if (!enabled && !party) return;
  const stock = batches(ctx.db, ctx.now);
  const canPropose = enabled && occasions(ctx);
  const actions = [];
  if (canPropose)
    actions.push({ action: "construct.tradition", target: ctx.actor.place });
  if (party) {
    const ref = { target: party.row.id, expectedVersion: party.row.version };
    if (party.canTaste) actions.push({ action: "construct.taste", ...ref });
    if (party.canCancel)
      actions.push({ action: "construct.cancelTea", ...ref });
  }
  return {
    enabled,
    stock: stock.filter((item) => item.remaining > 0),
    lost: stock.reduce((sum, item) => sum + item.lost, 0),
    actions,
    ...(party && { activity: party.row.id, batch: party.row.batch }),
  };
}
