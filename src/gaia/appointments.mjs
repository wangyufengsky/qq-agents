// @ts-check
import {
  deny,
  expected,
  fact,
  outputId,
  requireRecipient,
} from "./society-state.mjs";
import {
  astralAvatarPosition,
  planPublicAstralRoute,
} from "./astral-navigation.mjs";

/** @typedef {import("./society-state.mjs").Context} Context */
/** @typedef {{placeId:string,fromMs:number,untilMs:number}} Slot */
/** @typedef {{id:string,version:number,pair:string[],pending?:Slot & {by:string},confirmed?:Slot & {seq:number,agreedAt:number,epochs:number[],present:boolean[]},ended?:"declined"|"canceled"}} Meeting */

// Each revision is already a private society fact. Only the two bound
// avatars can see it; no appointment scheduler or second ledger is needed.
/** @param {Context} ctx @param {string} [id] @returns {(Meeting & {root:number})[]} */
function latest({ db, actor }, id) {
  return db
    .prepare(
      `SELECT a.root_seq AS root,e.payload,max(e.seq)
    FROM society_event_members m JOIN society_event_audiences a USING(seq) JOIN events e USING(seq)
    WHERE m.avatar=? AND e.type LIKE 'society.appointment.%' AND (? IS NULL OR a.target=?)
    GROUP BY a.root_seq ORDER BY max(e.seq) DESC`,
    )
    .all(actor.avatar, id ?? null, id ?? null)
    .map((/** @type {any} */ r) => ({
      ...JSON.parse(r.payload),
      root: r.root,
    }));
}

/** @param {Context} ctx @param {string} avatar */
function resident({ db }, avatar) {
  return db
    .prepare(
      `SELECT a.agent_id AS id,a.visit_epoch AS epoch,e.place_id AS place
    FROM avatars a JOIN entities e ON e.id=a.entity_id
    WHERE a.entity_id=? AND a.resident_active=1 AND a.agent_id NOT LIKE 'retired:%'`,
    )
    .get(avatar);
}

/** @param {Context} ctx @param {Slot} slot */
function validSlot({ db, now }, { placeId, fromMs, untilMs }) {
  if (fromMs >= untilMs || untilMs <= now) deny("GAIA_CLOCK_INVALID");
  if (
    !db
      .prepare("SELECT 1 FROM places WHERE id=? AND access='public'")
      .get(placeId)
  )
    deny();
  return { placeId, fromMs, untilMs };
}

/** @param {Context} ctx @param {any} args */
export function appointmentAction(ctx, args) {
  const me = ctx.actor.avatar;
  /** @type {Meeting} */
  let item;
  let root;
  let change;
  if (args.action === "appointment.propose") {
    const peer = requireRecipient(ctx, args.recipient);
    if (!resident(ctx, peer.avatar)) deny();
    item = {
      id: outputId("appointment"),
      version: 1,
      pair: [me, peer.avatar],
      pending: { ...validSlot(ctx, args), by: me },
    };
    change = "proposed";
  } else {
    const prior = latest(ctx, args.target)[0];
    if (!prior) deny();
    expected(prior, args.expectedVersion);
    const { pending, confirmed } = prior;
    if (
      prior.ended ||
      Math.max(pending?.untilMs ?? 0, confirmed?.untilMs ?? 0) <= ctx.now
    )
      deny();
    root = prior.root;
    item = {
      id: prior.id,
      pair: prior.pair,
      version: prior.version + 1,
      confirmed,
    };
    if (args.action === "appointment.cancel") {
      change = item.ended = "canceled";
      delete item.confirmed;
    } else {
      const peer = resident(ctx, prior.pair.find((id) => id !== me) ?? "");
      if (!peer || (ctx.eligible && !ctx.eligible.has(peer.id))) deny();
      if (args.action === "appointment.reschedule") {
        item.pending = { ...validSlot(ctx, args), by: me };
        change = "rescheduled";
      } else {
        if (!pending || pending.by === me || pending.untilMs <= ctx.now) deny();
        if (args.decision === "decline") {
          change = "declined";
          if (!confirmed) item.ended = "declined";
        } else {
          const slot = validSlot(ctx, pending);
          const pair = item.pair.map((id) => resident(ctx, id));
          if (pair.some((r) => !r)) deny();
          const seq = ctx.db
            .prepare("SELECT max(seq) AS n FROM events")
            .get().n;
          item.confirmed = {
            ...slot,
            agreedAt: ctx.now,
            seq,
            epochs: pair.map((r) => r.epoch),
            present: pair.map(
              (r, i) =>
                r.place === slot.placeId &&
                !ctx.db
                  .prepare(
                    "SELECT 1 FROM astral_avatar_journeys WHERE avatar=? AND json_extract(plan,'$.place')<>?",
                  )
                  .get(item.pair[i], slot.placeId),
            ),
          };
          change = "accepted";
        }
      }
    }
  }
  const eventSeq = fact(ctx, "society.appointment." + change, {
    target: item.id,
    members: item.pair,
    root,
    payload: { ...item },
  });
  return { target: item.id, version: item.version, eventSeq, change };
}

// Visit epochs advance on moves and on loss of residency. If the movement
// history cannot explain every epoch, it cannot prove continuous presence.
/** @param {Context} ctx @param {Meeting} item */
function overlap(ctx, item) {
  const c = item.confirmed;
  if (!c || ctx.now <= c.fromMs) return;
  const rows = ctx.db
    .prepare(
      `SELECT at_ms AS at,entity_id AS avatar,json_extract(payload,'$.to') AS dest
    FROM events WHERE seq>? AND entity_id IN (?,?) AND type IN ('avatar.moved','avatar.relocated') ORDER BY seq`,
    )
    .all(c.seq, ...item.pair);
  const epoch = c.epochs.slice(),
    here = c.present.slice();
  let from = Math.max(c.fromMs, c.agreedAt);
  const until = Math.min(c.untilMs, ctx.now);
  // Entities remain at their origin until arrival. Subtract both residents'
  // transit intervals even if a crossing was interrupted or already settled.
  const trips = ctx.db
    .prepare(
      `SELECT json_extract(result,'$.departedMs') AS start,
    CASE WHEN json_extract(result,'$.status')='running' THEN ? ELSE json_extract(result,'$.logicalMs') END AS finish
    FROM avatar_receipts WHERE avatar_id IN (?,?) AND start IS NOT NULL AND start<? AND finish>? ORDER BY start`,
    )
    .all(ctx.now, ...item.pair, until, from);
  const presentUntil = (/** @type {number} */ end) => {
    if (!here.every(Boolean)) return false;
    let at = from;
    for (const trip of trips) {
      if (trip.start > at) break;
      at = Math.max(at, trip.finish);
    }
    return at < end;
  };
  let together = false;
  for (const row of rows) {
    const i = item.pair.indexOf(row.avatar);
    epoch[i]++;
    if (presentUntil(Math.min(until, row.at))) together = true;
    here[i] = row.dest === c.placeId;
    from = Math.max(from, row.at);
  }
  if (!item.pair.every((id, i) => resident(ctx, id)?.epoch === epoch[i]))
    return;
  return together || presentUntil(until);
}

/** @param {Context} ctx @param {Slot} slot */
function route(ctx, slot) {
  const { db, actor, now } = ctx;
  if (now >= slot.untilMs) return;
  if (
    !actor.publicPlace ||
    db
      .prepare("SELECT 1 FROM astral_avatar_journeys WHERE avatar=?")
      .get(actor.avatar)
  )
    return { reason: "check-after-arrival" };
  if (actor.place === slot.placeId)
    return { travelMs: 0, arrivalMs: now, latestDepartureMs: slot.untilMs - 1 };
  const position = astralAvatarPosition(db, actor.avatar, actor.place)?.at;
  const estimate = (/** @type {number} */ at) =>
    planPublicAstralRoute(db, {
      origin: actor.place,
      destination: slot.placeId,
      at,
      position,
      mode: "walk",
      waitForWindows: true,
      goal: () => ({}),
    });
  const path = estimate(now);
  if (!path) return { reason: "no-route" };
  if (path.arrival >= slot.untilMs)
    return { reason: "too-late", arrivalMs: path.arrival };
  // Waiting for a sailing window makes elapsed time depend on departure.
  // Earliest arrival is monotone, even across midnight.
  let low = path.edges.some((e) => e.edge.openWhen)
      ? now
      : slot.untilMs - 1 - (path.arrival - now),
    high = path.edges.some((e) => e.edge.openWhen) ? slot.untilMs : low;
  while (high - low > 1) {
    const mid = low + Math.floor((high - low) / 2);
    if ((estimate(mid)?.arrival ?? Infinity) < slot.untilMs) low = mid;
    else high = mid;
  }
  return {
    mode: "walk",
    travelMs: path.arrival - now,
    arrivalMs: path.arrival,
    latestDepartureMs: low,
    via: path.edges.map((e) => e.to),
  };
}

/** @param {Context} ctx @param {{fromMs?:number,untilMs?:number,travel?:boolean,id?:string}} [options] */
export function appointments(
  ctx,
  { fromMs = ctx.now, untilMs = Infinity, travel = false, id } = {},
) {
  const items = latest(ctx, id);
  const result = items.flatMap((item) => {
    const pending =
      item.pending && item.pending.untilMs > fromMs ? item.pending : undefined;
    const confirmed =
      item.confirmed && item.confirmed.untilMs > fromMs
        ? item.confirmed
        : undefined;
    const peer = resident(
      ctx,
      item.pair.find((v) => v !== ctx.actor.avatar) ?? "",
    );
    if (!peer || (ctx.eligible && !ctx.eligible.has(peer.id)) || item.ended)
      return [];
    const slot = (/** @type {Slot} */ s) => ({
      placeId: s.placeId,
      fromMs: s.fromMs,
      untilMs: s.untilMs,
      ...(travel && { route: route(ctx, s) }),
    });
    const inside = (/** @type {Slot|undefined} */ s) =>
      s && s.fromMs < untilMs && s.untilMs > fromMs;
    if (!inside(confirmed) && !inside(pending)) return [];
    return [
      {
        id: item.id,
        version: item.version,
        peer: peer.id,
        ...(confirmed && {
          confirmed: slot(confirmed),
          presence: overlap(ctx, item) ? "together" : "unconfirmed",
        }),
        ...(pending && {
          pending: {
            ...slot(pending),
            proposedByMe: pending.by === ctx.actor.avatar,
          },
          canRespond:
            pending.by !== ctx.actor.avatar && pending.untilMs > ctx.now,
        }),
      },
    ];
  });
  return result.map((row) => ({
    ...row,
    conflicts: result
      .filter(
        (other) =>
          row !== other &&
          [row.confirmed, row.pending].some(
            (slot) =>
              slot &&
              [other.confirmed, other.pending].some(
                (s) => s && slot.fromMs < s.untilMs && slot.untilMs > s.fromMs,
              ),
          ),
      )
      .map((other) => other.id),
  }));
}
