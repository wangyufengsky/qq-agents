// @ts-check
import { createHash, randomUUID } from "node:crypto";
import { CultivatedGardenState } from "./ecology-garden-state.mjs";
import { gardenGifts } from "../../public/garden-art/gifts.js";
import { unlockGardenRumor } from "../home/garden-companion.mjs";
import { gardenFacilityCatalog } from "../home/garden-facilities.mjs";
import { prepareGardenCraftFromLots } from "../home/garden-craft.mjs";
import { canonical } from "../core/canonical-value.mjs";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { isGiftAction } from "../home/garden-items.mjs";
import {
  propertyPrincipalKey,
  registerPropertyPrincipal,
} from "./property-ownership.mjs";
import { DAY } from "../home/garden-rules.mjs";
import { parseGardenAction } from "../home/garden-service.mjs";
import {
  consumeGardenHarvest,
  creditGardenStock,
  gardenSeedAvailable,
  gardenTurnUsed,
  gardenReceiptActorMatches,
  postGardenBalance,
  readGardenEconomy,
  replayGardenActionReceipt,
} from "./property-economy.mjs";
import {
  createGardenProperty,
  displayGardenProperty,
  sendGardenProperty,
  splitGardenFood,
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
  "merchant_buy",
  "merchant_buy_fertilizer",
  "merchant_sell",
  "build_facility",
  "sell",
  "gift",
  "buy_gift",
  "craft_gift",
  "send_gift",
  "serve_food",
  "use_gift",
  "display_gift",
  "withdraw_gift",
]);

/** @param {Db} db */
export function gardenPropertyPolicy(db) {
  if (
    !db
      .prepare("SELECT 1 FROM property_garden_accounts WHERE singleton=1")
      .get()
  )
    return undefined;
  return new CultivatedGardenState(db).settings();
}

/** @param {unknown} input */
export function gardenPropertyHandles(input) {
  return propertyActions.has(parseGardenAction(input).action.kind);
}

/** @param {Db} db @param {Actor} actor @param {Settings} settings
 * @param {number} day @param {number} at @param {string} action @param {number} price */
function spendGiftBudget(db, actor, settings, day, at, action, price) {
  if (actor.kind === "agent") {
    const limit =
      settings.giftBudgetGenerations[actor.id] === actor.generation
        ? (settings.giftBudgets.roles[actor.id] ?? 0)
        : 0;
    const totals = db
      .prepare(
        `SELECT coalesce(sum(CASE WHEN agent_id=? THEN used END),0) AS used,
      coalesce(sum(used),0) AS totalUsed FROM property_garden_gift_spend WHERE day=?`,
      )
      .get(actor.id, day);
    if (
      !limit ||
      !settings.giftBudgets.total ||
      price >
        Math.min(
          limit - Number(totals?.used),
          settings.giftBudgets.total - Number(totals?.totalUsed),
        )
    )
      throw Error("GARDEN_GIFT_BUDGET_LOW");
    db.prepare(
      `INSERT INTO property_garden_gift_spend VALUES(?,?,?)
      ON CONFLICT(day,agent_id) DO UPDATE SET used=used+excluded.used`,
    ).run(day, actor.id, price);
  }
  postGardenBalance(db, { actor, at, action, delta: -price });
}

/** @param {Record<string,import("node:sqlite").SQLOutputValue>} row @param {boolean} personal */
function gardenBatch(row, personal) {
  return {
    origin: String(row.source_harvest_id),
    private: personal,
    quantity: Number(row.quantity),
    last_use: typeof row.last_use === "string" ? row.last_use : null,
    crop_id: String(row.crop_id),
    quality: String(row.quality),
    plant_id: typeof row.plant_id === "string" ? row.plant_id : null,
    harvest_meta:
      typeof row.harvest_meta === "string" ? row.harvest_meta : null,
    leaf_shape: typeof row.leaf_shape === "string" ? row.leaf_shape : null,
    crop_name: typeof row.crop_name === "string" ? row.crop_name : null,
    matured_day: typeof row.matured_day === "number" ? row.matured_day : null,
  };
}

/** @param {Db} db @param {Actor} actor @param {string} id */
function resolveGardenBatch(db, actor, id) {
  const shared = db
    .prepare(
      `SELECT h.*,s.leaf_shape,s.crop_name,s.matured_day,h.id AS source_harvest_id
    FROM property_garden_harvests h LEFT JOIN property_garden_craft_sources s ON s.harvest_id=h.id
    WHERE h.id=?`,
    )
    .get(id);
  if (shared) return gardenBatch(shared, false);
  const received = db
    .prepare(
      `SELECT h.crop_id,h.quality,h.plant_id,h.harvest_meta,r.quantity,r.last_use,s.leaf_shape,s.crop_name,s.matured_day,r.source_harvest_id
    FROM property_garden_received_batches r JOIN property_garden_harvests h ON h.id=r.source_harvest_id
    LEFT JOIN property_garden_craft_sources s ON s.harvest_id=h.id WHERE r.id=? AND r.owner=?`,
    )
    .get(id, propertyPrincipalKey(actor));
  return received && gardenBatch(received, true);
}

/** @param {Db} db @param {Actor} actor @param {string} id @param {number} quantity @param {string} use */
function consumeOwnedGardenBatch(db, actor, id, quantity, use) {
  const lot = resolveGardenBatch(db, actor, id);
  if (!lot || Number(lot.quantity) < quantity)
    throw Error("GARDEN_STOCK_UNAVAILABLE", {
      cause: { available: lot?.quantity ?? 0, lastUse: lot?.last_use ?? null },
    });
  if (lot.private)
    db.prepare(
      "UPDATE property_garden_received_batches SET quantity=quantity-?,last_use=? WHERE id=?",
    ).run(quantity, use, id);
  else consumeGardenHarvest(db, { id, quantity, use });
  return lot;
}

/** @param {Db} db @param {string} harvestId @param {string} plantId @param {(person:{kind:"admin"|"agent",id:string})=>Actor|undefined} resolveRecipient */
function ingredientCarers(db, harvestId, plantId, resolveRecipient) {
  const harvested = db
    .prepare(
      `SELECT id,clock FROM history_garden_facts
    WHERE type='harvest' AND json_extract(detail,'$.harvestId')=?
    ORDER BY id LIMIT 1`,
    )
    .get(harvestId);
  if (typeof harvested?.clock !== "number") return [];
  const carers = db
    .prepare(
      `SELECT DISTINCT actor_kind AS kind,actor_id AS id,
    json_extract(detail,'$.actorGeneration') AS generation
    FROM history_garden_facts AS fact,json_each(fact.plants) AS plant
    WHERE fact.type IN ('planted','water','fertilize') AND fact.clock<=? AND fact.id<?
    AND json_extract(plant.value,'$.plantId')=? ORDER BY fact.id`,
    )
    .all(harvested.clock, harvested.id, plantId)
    .flatMap(({ kind, id, generation }) => {
      if (typeof id !== "string" || (kind !== "admin" && kind !== "agent"))
        return [];
      const carer = resolveRecipient({ kind, id });
      return carer && carer.generation === generation ? [carer.name] : [];
    });
  return [...new Set(carers)];
}

/** @param {Db} db @param {Actor} actor @param {Extract<Action,{kind:"craft_gift"}>} action @param {Settings} settings @param {(person:{kind:"admin"|"agent",id:string})=>Actor|undefined} resolveRecipient */
function worldGardenCraft(db, actor, action, settings, resolveRecipient) {
  const rows = new Map(
    action.harvestIds.flatMap((id) => {
      const row = resolveGardenBatch(db, actor, id);
      return row && Number(row.quantity) > 0 ? [[id, row]] : [];
    }),
  );
  const lots = [...rows].map(([id, row]) => ({
    id,
    cropId: String(row.crop_id),
    quality: String(row.quality),
    ...(row.plant_id && { plantId: String(row.plant_id) }),
    ...(row.leaf_shape && { leafShape: String(row.leaf_shape) }),
    ...(row.harvest_meta && { meta: JSON.parse(String(row.harvest_meta)) }),
  }));
  const rack = Boolean(
    db
      .prepare(
        "SELECT 1 FROM property_garden_craft_facilities WHERE id='drying_rack'",
      )
      .get(),
  );
  return prepareGardenCraftFromLots(action, rack, lots, (lot) => {
    const row = rows.get(lot.id);
    const carers =
      row && lot.plantId
        ? ingredientCarers(db, row.origin, lot.plantId, resolveRecipient)
        : [];
    return {
      cropId: lot.cropId,
      cropName: String(
        row?.crop_name ?? settings.crops[lot.cropId]?.name ?? lot.cropId,
      ),
      quality: lot.quality,
      ...lot.meta,
      ...(lot.plantId && { plantId: lot.plantId }),
      ...(lot.leafShape && { leafShape: lot.leafShape }),
      ...(carers.length && { carers }),
      ...(typeof row?.matured_day === "number" && {
        maturedDay: row.matured_day,
      }),
    };
  });
}

/** @param {Db} db @param {Actor} owner @param {Actor|undefined} recipient
 * @param {{giftId:keyof typeof gardenGifts,price:number,craftMeta?:unknown,note?:string,day:number,at:number,eventId?:string}} sale */
function deliverGardenPurchase(db, owner, recipient, sale) {
  const { giftId, price, craftMeta, day, at, note, eventId } = sale;
  const { name, usable } = gardenGifts[giftId];
  const itemId = createGardenProperty(db, {
    owner,
    giftId,
    name,
    usable,
    craftMeta,
  });
  const transfer =
    recipient &&
    sendGardenProperty(db, { itemId, giver: owner, recipient, day, at, note });
  return {
    itemId,
    giftId,
    name,
    price,
    ...(craftMeta != null && { craftMeta }),
    ...(eventId && { eventId }),
    recipient: transfer?.recipient ?? {
      kind: owner.kind,
      id: owner.id,
      name: owner.name,
    },
    transferId: transfer?.transferId,
  };
}

/** @param {Db} db @param {number} day @param {string} eventId */
function currentMerchant(db, day, eventId) {
  const row = db
    .prepare(
      "SELECT value FROM ecology_garden_events WHERE day=? AND json_extract(value,'$.id')=?",
    )
    .get(day, eventId);
  const event = row && JSON.parse(String(row.value));
  if (!event || event.kind !== "merchant" || event.status !== "open")
    throw Error("GARDEN_EVENT_EXPIRED");
  return event;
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
      if (!gardenSeedAvailable(crop)) throw Error("GARDEN_SEED_UNAVAILABLE");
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
    case "build_facility": {
      if (
        db
          .prepare("SELECT 1 FROM property_garden_craft_facilities WHERE id=?")
          .get(action.facilityId)
      )
        throw Error("GARDEN_FACILITY_ALREADY_BUILT");
      const facility = gardenFacilityCatalog[action.facilityId];
      if (action.price !== facility.price) throw Error("GARDEN_PRICE_CHANGED");
      postGardenBalance(db, {
        actor,
        at,
        action: action.kind,
        delta: -facility.price,
      });
      db.prepare(
        "INSERT INTO property_garden_craft_facilities VALUES(?,?,?,?,?,?)",
      ).run(action.facilityId, day, at, actor.kind, actor.id, actor.generation);
      return {
        facilityId: action.facilityId,
        name: facility.name,
        price: facility.price,
        builtDay: day,
      };
    }
    case "merchant_buy":
    case "merchant_buy_fertilizer": {
      const event = currentMerchant(db, day, action.eventId);
      if (action.kind === "merchant_buy") {
        const crop = settings.crops[action.cropId];
        if (!crop || !gardenSeedAvailable(crop))
          throw Error("GARDEN_SEED_UNAVAILABLE");
      }
      const offer =
        action.kind === "merchant_buy"
          ? event.seedOffers?.find(
              (/** @type {{cropId:string}} */ entry) =>
                entry.cropId === action.cropId,
            )
          : event.fertilizerOffers?.[0];
      if (!offer) throw Error("GARDEN_EVENT_OFFER");
      const amount = offer.rate * action.quantity;
      const price =
        action.kind === "merchant_buy" ? Math.round(amount) : amount;
      if (price !== action.price) throw Error("GARDEN_PRICE_CHANGED");
      postGardenBalance(db, { actor, at, action: action.kind, delta: -price });
      creditGardenStock(
        db,
        action.kind === "merchant_buy"
          ? { kind: "seed", id: action.cropId, quantity: action.quantity }
          : { kind: "fertilizer", quantity: action.quantity },
      );
      return {
        eventId: action.eventId,
        ...(action.kind === "merchant_buy" ? offer : {}),
        price,
        quantity: action.quantity,
      };
    }
    case "merchant_sell": {
      const event = currentMerchant(db, day, action.eventId);
      const lot = consumeOwnedGardenBatch(
        db,
        actor,
        action.harvestId,
        action.quantity,
        "sell",
      );
      const offer = (event.offers ?? (event.offer ? [event.offer] : [])).find(
        (/** @type {{cropId:string}} */ entry) => entry.cropId === lot.crop_id,
      );
      if (!offer) throw Error("GARDEN_EVENT_OFFER");
      const price = Math.round(offer.rates[lot.quality] * action.quantity);
      if (price !== action.price) throw Error("GARDEN_PRICE_CHANGED");
      postGardenBalance(db, { actor, at, action: action.kind, delta: price });
      return {
        eventId: action.eventId,
        harvestId: action.harvestId,
        price,
        quantity: action.quantity,
      };
    }
    case "sell": {
      const harvest = consumeOwnedGardenBatch(
        db,
        actor,
        action.harvestId,
        action.quantity,
        action.kind,
      );
      const crop = settings.crops[harvest.crop_id];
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
    case "gift": {
      const recipient = resolveRecipient(action.recipient);
      if (
        !recipient ||
        (recipient.kind === actor.kind && recipient.id === actor.id)
      )
        throw Error("GARDEN_RECIPIENT_UNAVAILABLE");
      const harvest = consumeOwnedGardenBatch(
        db,
        actor,
        action.harvestId,
        action.quantity,
        action.kind,
      );
      const cropId = harvest.crop_id;
      const giftId = randomUUID();
      db.prepare(
        "INSERT INTO property_garden_batch_transfers VALUES(?,?,?,?,?,?,?,?,?)",
      ).run(
        giftId,
        at,
        harvest.origin,
        actor.kind,
        actor.id,
        recipient.kind,
        recipient.id,
        action.quantity,
        harvest.private ? action.harvestId : null,
      );
      const receivedBatchId = randomUUID();
      const owner = registerPropertyPrincipal(db, recipient);
      db.prepare(
        "INSERT INTO property_garden_received_batches VALUES(?,?,?,?,?,?,?,NULL)",
      ).run(
        receivedBatchId,
        giftId,
        harvest.origin,
        owner,
        cropId,
        harvest.quality,
        action.quantity,
      );
      return {
        harvestId: action.harvestId,
        quantity: action.quantity,
        giftId,
        receivedBatchId,
        cropId,
      };
    }
    case "buy_gift":
    case "craft_gift": {
      const recipient = action.recipient
        ? resolveRecipient(action.recipient)
        : undefined;
      if (
        action.recipient &&
        (!recipient ||
          (recipient.kind === actor.kind && recipient.id === actor.id))
      )
        throw Error("GARDEN_RECIPIENT_UNAVAILABLE");
      if (action.kind === "craft_gift") {
        const receipt = worldGardenCraft(
          db,
          actor,
          action,
          settings,
          resolveRecipient,
        );
        spendGiftBudget(
          db,
          actor,
          settings,
          day,
          at,
          action.kind,
          receipt.price,
        );
        for (const id of action.harvestIds)
          consumeOwnedGardenBatch(db, actor, id, 1, action.kind);
        return deliverGardenPurchase(db, actor, recipient, {
          ...receipt,
          note: action.note,
          day,
          at,
        });
      }
      const event = currentMerchant(db, day, action.eventId);
      const offer = event.giftOffers?.find(
        (/** @type {{giftId:string}} */ entry) =>
          entry.giftId === action.giftId,
      );
      if (!offer) throw Error("GARDEN_EVENT_OFFER");
      if (!offer.stock) throw Error("GARDEN_STOCK_UNAVAILABLE");
      if (offer.price !== action.price) throw Error("GARDEN_PRICE_CHANGED");
      spendGiftBudget(db, actor, settings, day, at, action.kind, offer.price);
      offer.stock--;
      db.prepare("UPDATE ecology_garden_events SET value=? WHERE day=?").run(
        JSON.stringify(event),
        day,
      );
      return deliverGardenPurchase(db, actor, recipient, {
        giftId: action.giftId,
        price: offer.price,
        eventId: action.eventId,
        note: action.note,
        day,
        at,
      });
    }
    case "serve_food": {
      const { kind, id, generation, name } = actor;
      const giver = { kind, id, generation, name };
      /** @type {Map<string,Set<string>>} */
      const guests = new Map();
      for (const { itemId, recipient } of action.servings) {
        const key = recipient.kind + ":" + recipient.id;
        const group = guests.get(itemId) ?? new Set();
        if (group.has(key)) throw Error("GARDEN_RECIPIENT_UNAVAILABLE");
        group.add(key);
        guests.set(itemId, group);
      }
      /** @type {Map<string,string[]>} */
      const splits = new Map();
      for (const [itemId, group] of guests) {
        if (group.size > 1)
          splits.set(itemId, splitGardenFood(db, giver, itemId, group.size));
      }
      return {
        served: action.servings.map(({ itemId, recipient: target, note }) => {
          const recipient = resolveRecipient(target);
          if (!recipient) throw Error("GARDEN_RECIPIENT_UNAVAILABLE");
          const pieces = splits.get(itemId);
          const delivery = sendGardenProperty(db, {
            itemId: pieces?.pop() ?? itemId,
            giver,
            recipient,
            at,
            day,
            note,
            foodOnly: true,
          });
          return pieces ? { ...delivery, sourceItemId: itemId } : delivery;
        }),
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
 * @param {{actor:Actor,input:unknown,at:number,journal:import("../home/garden-journal.mjs").GardenJournal,pauseReason:()=>string|null,resolveRecipient:(person:{kind:"admin"|"agent",id:string})=>Actor|undefined}} command */
export function performGardenPropertyAction(
  world,
  { actor, input, at, journal, pauseReason, resolveRecipient },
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
        (actor.kind === "agent" &&
          !gardenReceiptActorMatches(
            db,
            actor.id,
            actor.generation,
            prior.actor_generation,
          ))
      )
        throw Error("GARDEN_REQUEST_CONFLICT");
      return replayGardenActionReceipt(prior.result, prior.actor_generation);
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
      if (gardenTurnUsed(db, actor.id, actor.turnId) >= settings.turnLimit)
        throw Error("GARDEN_TURN_LIMIT");
    }
    if (!world.settleActionTime()) return null;
    const settled = db
      .prepare("SELECT elapsed,world_logical FROM ecology_garden WHERE id=1")
      .get();
    const current = db.prepare("SELECT logical_ms FROM world").get();
    if (settled?.world_logical !== current?.logical_ms) return null;
    const elapsed = Number(settled?.elapsed);
    const day = Math.floor(elapsed / DAY) + 1;
    const detail = transactGardenProperty(
      db,
      actor,
      action,
      settings,
      at,
      day,
      resolveRecipient,
    );
    if (
      [
        "merchant_buy",
        "merchant_buy_fertilizer",
        "merchant_sell",
        "buy_gift",
      ].includes(action.kind)
    )
      unlockGardenRumor(db, journal, "merchant", day, at);
    const giftId =
      action.kind === "gift" && "giftId" in detail
        ? detail.giftId
        : "transferId" in detail
          ? detail.transferId
          : undefined;
    const deliveries =
      "served" in detail
        ? detail.served
        : giftId && "recipient" in action && action.recipient
          ? [{ transferId: giftId, recipient: action.recipient }]
          : [];
    for (const delivery of deliveries) {
      const recipient = resolveRecipient(delivery.recipient);
      if (!recipient) throw Error("GARDEN_RECIPIENT_UNAVAILABLE");
      journal.record({
        type: "private_gift",
        clock: elapsed,
        source: "action",
        detail: { reader: journal.readerKey(recipient) },
        key: `received:${delivery.transferId}`,
      });
    }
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
