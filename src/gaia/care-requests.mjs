// @ts-check
import { canRequestPackWater } from "./world-packs.mjs";
import {
  deny,
  expected,
  fact,
  memberRevisions,
  outputId,
  requireRecipient,
  resident,
} from "./society-state.mjs";

/** @typedef {import("./society-state.mjs").Context} Context */
/** @typedef {{id:string,version:number,plantId:string,pair:string[],state:string}} Request */
/** @typedef {Request & {root:number,seq:number}} Revision */

/** @param {Context} ctx @param {string} target @param {string} owner */
function planted({ db }, target, owner) {
  if (target.startsWith("garden-plant:"))
    return db
      .prepare(
        `SELECT 1 FROM entities e JOIN avatars a ON a.entity_id=?
    JOIN history_garden_facts f ON f.type='planted' AND f.actor_kind='agent' AND f.actor_id=a.agent_id
    AND json_extract(f.detail,'$.actorGeneration')=a.generation
    WHERE e.id=? AND e.kind='cultivated-plant' AND e.container_id IS NOT NULL
    AND json_extract(e.state,'$.status')='growing' AND json_extract(f.plants,'$[0].plantId')=json_extract(e.state,'$.id')`,
      )
      .get(owner, target);
  return canRequestPackWater(db, target, owner);
}

// The first change after the request wins. Event order also disambiguates
// watering, acceptance and cancellation within the same world millisecond.
/** @param {Context} ctx @param {Revision} row */
function result(ctx, row) {
  const { db } = ctx;
  if (row.state !== "requested" && row.state !== "accepted")
    return { state: row.state };
  const [owner, helper] = row.pair;
  const first = row.plantId.startsWith("garden-plant:")
    ? db
        .prepare(
          `SELECT f.event_seq AS eventSeq,f.id AS careFactId,a.entity_id AS actor
 FROM history_garden_facts f LEFT JOIN avatars a ON f.actor_kind='agent' AND f.actor_id=a.agent_id
 AND json_extract(f.detail,'$.actorGeneration')=a.generation
 WHERE f.type='water' AND f.source='action' AND f.event_seq>? AND json_extract(f.plants,'$[0].plantId')=?
 ORDER BY f.event_seq LIMIT 1`,
        )
        .get(row.root, row.plantId.slice("garden-plant:".length))
    : db
        .prepare(
          `SELECT e.seq AS eventSeq,r.avatar_id AS actor FROM events e
 LEFT JOIN avatar_receipts r ON r.request_id=e.request_id AND json_extract(r.result,'$.eventSeq')=e.seq
 WHERE e.entity_id=? AND e.type='creation.item.watered' AND e.seq>? ORDER BY e.seq LIMIT 1`,
        )
        .get(row.plantId, row.root);
  if (
    first &&
    first.actor === helper &&
    row.state === "accepted" &&
    first.eventSeq > row.seq
  ) {
    const { eventSeq, careFactId } = first;
    return {
      state: "fulfilled",
      proof: { eventSeq, ...(careFactId && { careFactId }) },
    };
  }
  if (first || !planted(ctx, row.plantId, owner)) return { state: "changed" };
  return { state: row.state };
}

/** @param {Context} ctx @param {string} [id] @returns {Revision[]} */
function requests(ctx, id) {
  return memberRevisions(ctx, "care", id);
}

/** @param {Context} ctx @param {any} args */
export function careAction(ctx, args) {
  const me = ctx.actor.avatar;
  /** @type {Request} */
  let entry;
  let root;
  if (args.action === "care.request") {
    const { plantId } = args;
    const helper = requireRecipient(ctx, args.recipient).avatar;
    if (!resident(ctx, helper) || !planted(ctx, plantId, me)) deny();
    if (
      requests(ctx).some(
        (row) =>
          row.plantId === plantId &&
          row.pair[1] === helper &&
          ["requested", "accepted"].includes(result(ctx, row).state),
      )
    )
      deny();
    entry = {
      id: outputId("care"),
      version: 1,
      plantId,
      pair: [me, helper],
      state: "requested",
    };
  } else {
    const prior = requests(ctx, args.target)[0];
    if (!prior) deny();
    expected(prior, args.expectedVersion);
    const { id, version, plantId, pair } = prior;
    const { state } = result(ctx, prior);
    if (state === "fulfilled") deny("GAIA_VERSION_CONFLICT");
    if (!["requested", "accepted", "changed"].includes(state)) deny();
    const cancel = args.action === "care.cancel";
    if (!cancel) {
      const owner = resident(ctx, pair[0]);
      if (
        state !== "requested" ||
        me !== pair[1] ||
        !owner ||
        (ctx.eligible && !ctx.eligible.has(owner.id))
      )
        deny();
    }
    root = prior.root;
    entry = {
      id,
      version: version + 1,
      plantId,
      pair,
      state: cancel
        ? "canceled"
        : args.decision === "accept"
          ? "accepted"
          : "declined",
    };
  }
  const eventSeq = fact(ctx, "society.care." + entry.state, {
    target: entry.id,
    members: entry.pair,
    root,
    payload: { ...entry },
  });
  return {
    eventSeq,
    target: entry.id,
    version: entry.version,
    change: entry.state,
  };
}

/** @param {Context} ctx */
export function careRequests(ctx) {
  return requests(ctx).flatMap((row) => {
    const mine = row.pair[0] === ctx.actor.avatar;
    const peer = resident(ctx, row.pair[mine ? 1 : 0]);
    if (!peer || (ctx.eligible && !ctx.eligible.has(peer.id))) return [];
    const outcome = result(ctx, row);
    return [
      {
        id: row.id,
        version: row.version,
        plantId: row.plantId,
        peer: peer.id,
        requestedByMe: mine,
        ...outcome,
        canRespond: !mine && outcome.state === "requested",
        canCancel: ["requested", "accepted", "changed"].includes(outcome.state),
      },
    ];
  });
}
