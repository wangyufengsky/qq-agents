// @ts-check
import { createHash, randomUUID } from "node:crypto";
import { canonical } from "../backends/session-contract.mjs";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { isGiftAction } from "../home/garden-items.mjs";
import { DAY } from "../home/garden-rules.mjs";
import { parseGardenAction } from "../home/garden-service.mjs";
import {
  consumeGardenHarvest,
  creditGardenStock,
  postGardenBalance,
  readGardenEconomy,
} from "./property-economy.mjs";
import {
  displayGardenProperty,
  sendGardenProperty,
  useGardenProperty,
  withdrawGardenProperty,
} from "./property-items.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {import("../home/garden-service.mjs").Settings} Settings */
/** @typedef {ReturnType<typeof parseGardenAction>["action"]} Action */
/** @typedef {Parameters<typeof sendGardenProperty>[1]["giver"] & {kind:"admin"|"agent",turnId?:string}} Actor */

const propertyActions = new Set([
  "buy_seed",
  "buy_fertilizer",
  "sell",
  "gift",
  "send_gift",
  "use_gift",
  "display_gift",
  "withdraw_gift",
]);

/** @param {Db} db */
export function gardenPropertyPolicy(db) {
  const row = db
    .prepare("SELECT settings FROM property_garden_policy WHERE singleton=1")
    .get();
  return row
    ? /** @type {Settings} */ (JSON.parse(String(row.settings)))
    : undefined;
}

/** @param {unknown} input */
export function gardenPropertyHandles(input) {
  return propertyActions.has(parseGardenAction(input).action.kind);
}

/** @param {Db} db @param {Actor} actor @param {Action} action @param {Settings} settings
 * @param {number} at @param {number} day @param {(person:{kind:"admin"|"agent",id:string})=>Actor|undefined} resolveRecipient */
function transactGardenProperty(
  db,
  actor,
  action,
  settings,
  at,
  day,
  resolveRecipient,
) {
  switch (action.kind) {
    case "buy_seed": {
      const crop = settings.crops[action.cropId];
      if (!crop) throw Error("GARDEN_CROP_UNKNOWN");
      if (!crop.enabled || !crop.market) throw Error("GARDEN_SEED_UNAVAILABLE");
      if (crop.seedPrice * action.quantity !== action.price)
        throw Error("GARDEN_PRICE_CHANGED");
      postGardenBalance(db, {
        actor,
        at,
        action: action.kind,
        delta: -action.price,
      });
      creditGardenStock(db, {
        kind: "seed",
        id: action.cropId,
        quantity: action.quantity,
      });
      return { cropId: action.cropId, quantity: action.quantity };
    }
    case "buy_fertilizer": {
      if (settings.fertilizerPrice * action.quantity !== action.price)
        throw Error("GARDEN_PRICE_CHANGED");
      postGardenBalance(db, {
        actor,
        at,
        action: action.kind,
        delta: -action.price,
      });
      creditGardenStock(db, { kind: "fertilizer", quantity: action.quantity });
      return { quantity: action.quantity };
    }
    case "sell":
    case "gift": {
      const harvest = consumeGardenHarvest(db, {
        id: action.harvestId,
        quantity: action.quantity,
        use: action.kind,
      });
      const cropId = String(harvest.crop_id);
      if (action.kind === "sell") {
        const crop = settings.crops[cropId];
        if (!crop) throw Error("GARDEN_CROP_UNKNOWN");
        const multiplier =
          harvest.quality === "perfect"
            ? settings.perfectMultiplier
            : harvest.quality === "fine"
              ? settings.fineMultiplier
              : 1;
        const price = Math.round(crop.salePrice * multiplier * action.quantity);
        if (price !== action.price) throw Error("GARDEN_PRICE_CHANGED");
        postGardenBalance(db, { actor, at, action: action.kind, delta: price });
        return { harvestId: action.harvestId, quantity: action.quantity };
      }
      const recipient = resolveRecipient(action.recipient);
      if (
        !recipient ||
        (recipient.kind === actor.kind && recipient.id === actor.id)
      )
        throw Error("GARDEN_RECIPIENT_UNAVAILABLE");
      const giftId = randomUUID();
      db.prepare(
        "INSERT INTO property_garden_batch_transfers VALUES(?,?,?,?,?,?,?,?)",
      ).run(
        giftId,
        at,
        action.harvestId,
        actor.kind,
        actor.id,
        recipient.kind,
        recipient.id,
        action.quantity,
      );
      return {
        harvestId: action.harvestId,
        quantity: action.quantity,
        giftId,
        cropId,
      };
    }
    case "send_gift": {
      const recipient = resolveRecipient(action.recipient);
      if (!recipient) throw Error("GARDEN_RECIPIENT_UNAVAILABLE");
      const { kind, id, generation, name } = actor;
      return sendGardenProperty(db, {
        ...action,
        giver: { kind, id, generation, name },
        recipient,
        at,
        day,
      });
    }
    case "use_gift":
      return useGardenProperty(db, { ...action, owner: actor });
    case "display_gift":
      return displayGardenProperty(db, { ...action, owner: actor });
    case "withdraw_gift":
      return withdrawGardenProperty(db, { ...action, owner: actor });
    default:
      throw Error("GAIA_ACTION_INVALID");
  }
}

/** @param {{db:Db,settleActionTime:()=>boolean}} world
 * @param {{actor:Actor,input:unknown,at:number,pauseReason:()=>string|null,resolveRecipient:(person:{kind:"admin"|"agent",id:string})=>Actor|undefined}} command */
export function performGardenPropertyAction(
  world,
  { actor, input, at, pauseReason, resolveRecipient },
) {
  const { db } = world;
  const { requestId, action } = parseGardenAction(input);
  if (!propertyActions.has(action.kind)) throw Error("GAIA_ACTION_INVALID");
  const digest = createHash("sha256")
    .update(
      JSON.stringify(
        canonical(
          isGiftAction(action)
            ? { action, generation: actor.generation }
            : action,
        ),
      ),
    )
    .digest("hex");
  const result = withImmediateTransaction(db, () => {
    const settings = gardenPropertyPolicy(db);
    if (!settings) throw Error("GARDEN_NOT_INITIALIZED");
    if (actor.kind === "agent" && settings.roles[actor.id] !== actor.generation)
      throw Error("GARDEN_ROLE_UNAVAILABLE");
    const prior = db
      .prepare(
        `SELECT digest,result,actor_generation FROM property_garden_actions
      WHERE actor_kind=? AND actor_id=? AND request_id=?`,
      )
      .get(actor.kind, actor.id, requestId);
    if (prior) {
      if (
        prior.digest !== digest ||
        (prior.actor_generation && prior.actor_generation !== actor.generation)
      )
        throw Error("GARDEN_REQUEST_CONFLICT");
      return { ...JSON.parse(String(prior.result)), replayed: true };
    }
    const garden = db
      .prepare("SELECT enabled,elapsed FROM ecology_garden WHERE id=1")
      .get();
    if (
      !garden?.enabled ||
      pauseReason() ||
      db.prepare("SELECT paused FROM world").get()?.paused
    )
      throw Error("GARDEN_PAUSED");
    if (actor.kind === "agent") {
      if (!actor.turnId) throw Error("GARDEN_TURN_REQUIRED");
      const used = db
        .prepare(
          `SELECT count(*) n FROM property_garden_actions
        WHERE actor_kind='agent' AND actor_id=? AND turn_id=? AND action<>'set_board_note'`,
        )
        .get(actor.id, actor.turnId);
      if (Number(used?.n) >= settings.turnLimit)
        throw Error("GARDEN_TURN_LIMIT");
    }
    if (!world.settleActionTime()) return null;
    const elapsed = db
      .prepare("SELECT elapsed FROM ecology_garden WHERE id=1")
      .get()?.elapsed;
    const detail = transactGardenProperty(
      db,
      actor,
      action,
      settings,
      at,
      Math.floor(Number(elapsed) / DAY) + 1,
      resolveRecipient,
    );
    const revision = db
      .prepare(
        "UPDATE ecology_garden SET revision=revision+1 WHERE id=1 RETURNING revision",
      )
      .get()?.revision;
    const receipt = {
      action: action.kind,
      revision,
      balance: readGardenEconomy(db).balance,
      ...detail,
    };
    db.prepare(
      `INSERT INTO property_garden_actions
      (actor_kind,actor_id,actor_generation,turn_id,request_id,action,at,digest,result) VALUES(?,?,?,?,?,?,?,?,?)`,
    ).run(
      actor.kind,
      actor.id,
      actor.generation,
      actor.turnId ?? null,
      requestId,
      action.kind,
      at,
      digest,
      JSON.stringify(receipt),
    );
    return { ...receipt, replayed: false };
  });
  if (!result) throw Error("GAIA_BACKLOG_PENDING");
  return result;
}
