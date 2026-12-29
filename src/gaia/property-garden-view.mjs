// @ts-check
import { gardenCraftRecipesFromLots } from "../home/garden-craft.mjs";
import {
  gardenFacilityCatalog,
  gardenFacilityId,
} from "../home/garden-facilities.mjs";
import { readGardenEconomy } from "./property-economy.mjs";
import { itemRestrictions } from "./property-state.mjs";
import { propertyPrincipalKey } from "./property-ownership.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {Parameters<typeof propertyPrincipalKey>[0] & {name?:string}} Owner */
/** @typedef {import("../home/garden-rules.mjs").Settings} Settings */

/** @param {Db} db @param {Owner} owner @param {number} day @param {Settings} settings */
function budget(db, owner, day, settings) {
  if (owner.kind !== "agent") return null;
  const limit =
    settings.giftBudgetGenerations[owner.id] === owner.generation
      ? (settings.giftBudgets.roles[owner.id] ?? 0)
      : 0;
  const row = db
    .prepare(
      `SELECT coalesce(sum(CASE WHEN agent_id=? THEN used END),0) AS used,
    coalesce(sum(used),0) AS totalUsed FROM property_garden_gift_spend WHERE day=?`,
    )
    .get(owner.id, day);
  const used = Number(row?.used);
  const totalUsed = Number(row?.totalUsed);
  const remaining = Math.max(0, limit - used);
  const totalRemaining = Math.max(0, settings.giftBudgets.total - totalUsed);
  return {
    limit,
    used,
    remaining,
    total: settings.giftBudgets.total,
    totalUsed,
    totalRemaining,
    available: Math.min(
      readGardenEconomy(db).balance,
      remaining,
      totalRemaining,
    ),
  };
}

/** @param {Db} db @param {Owner} owner @returns {Array<{note?:string, [field:string]:unknown}>} */
export function worldGardenShelf(db, owner) {
  return db
    .prepare(
      `SELECT d.slot,i.item_type AS giftId,d.name,
    COALESCE(NULLIF(d.description,''),d.event_note) AS description,d.public_note AS note,d.craft_meta
    FROM property_garden_items d JOIN society_items i ON i.id=d.entity_id
    WHERE i.owner=? AND i.placement='stored' AND d.consumed=0 AND d.slot IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM property_garden_loans WHERE item=d.entity_id)
    ORDER BY d.slot`,
    )
    .all(propertyPrincipalKey(owner))
    .map(({ craft_meta, ...row }) => ({
      ...row,
      ...(typeof craft_meta === "string" && {
        craftMeta: JSON.parse(craft_meta),
      }),
    }));
}

/** @param {Db} db @param {Owner[]} owners */
export function worldGardenShelves(db, owners) {
  return owners.flatMap((owner) => {
    const items = worldGardenShelf(db, owner).map(({ note, ...item }) => ({
      ...item,
      ...(note && { note }),
    }));
    const { kind, id, name } = owner;
    return items.length ? [{ owner: { kind, id, name }, items }] : [];
  });
}

/** @param {Db} db @param {Owner} owner @param {number} day @param {Settings} settings */
export function worldGardenGifts(db, owner, day, settings) {
  const key = propertyPrincipalKey(owner);
  const visibleTransfers = (/** @type {"giver"|"recipient"} */ participant) =>
    db
      .prepare(
        `SELECT result FROM property_transfers WHERE source='garden' AND ${participant}=? ORDER BY rowid DESC`,
      )
      .all(key)
      .map((row) => {
        const {
          giver: { kind: gk, id: gi, name: gn },
          recipient: { kind: rk, id: ri, name: rn },
          ...transfer
        } = JSON.parse(String(row.result));
        return {
          ...transfer,
          giver: { kind: gk, id: gi, name: gn },
          recipient: { kind: rk, id: ri, name: rn },
        };
      });
  const received = visibleTransfers("recipient");
  const sent = visibleTransfers("giver");
  const sources = new Map(received.map((transfer) => [transfer.id, transfer]));
  const items = db
    .prepare(
      `SELECT d.original_id AS id,i.item_type AS giftId,d.name,d.usable,i.placement,
    CASE WHEN i.placement='stored' AND NOT EXISTS(SELECT 1 FROM property_garden_loans WHERE item=i.id) THEN d.slot END AS slot,d.source_id,
    COALESCE(NULLIF(d.description,''),d.event_note) AS description,d.public_note AS note,d.craft_meta,
    ${itemRestrictions}
    FROM property_garden_items d JOIN society_items i ON i.id=d.entity_id
    WHERE i.owner=? AND d.consumed=0 ORDER BY d.rowid DESC`,
    )
    .all(key)
    .map(
      ({
        source_id,
        craft_meta,
        consumed: _consumed,
        loaned,
        held,
        reserved,
        ...row
      }) => ({
        ...row,
        id: String(row.id),
        giftId: String(row.giftId),
        name: String(row.name),
        usable: Boolean(row.usable),
        ...(loaned && { loaned: true, placement: "stored" }),
        ...(held && { inUse: true }),
        ...(reserved && { reserved: true }),
        ...(typeof craft_meta === "string" && {
          craftMeta: JSON.parse(craft_meta),
        }),
        ...(source_id &&
          sources.has(source_id) && { source: sources.get(source_id) }),
      }),
    );
  return {
    items,
    nativeReceived: db
      .prepare(
        `SELECT t.id,t.item AS itemId,json_extract(t.result,'$.eventSeq') AS eventSeq,
      coalesce(json_extract(e.state,'$.work.name'),i.item_type) AS name
      FROM property_transfers t JOIN society_items i ON i.id=t.item
      JOIN entities e ON e.id=i.id WHERE t.source='gaia' AND t.recipient=? AND t.delivery_live=1
      ORDER BY t.rowid DESC LIMIT 24`,
      )
      .all(key),
    received,
    sent,
    shelf: worldGardenShelf(db, owner),
    budget: budget(db, owner, day, settings),
    receivedBatches: db
      .prepare(
        `SELECT id,crop_id AS cropId,quality,quantity,transfer_id AS transferId
      FROM property_garden_received_batches WHERE owner=? AND quantity>0 ORDER BY rowid DESC`,
      )
      .all(key),
    worldItems: db
      .prepare(
        `SELECT i.id,i.item_type AS kind,i.placement,e.version,
      json_extract(e.state,'$.work.name') AS name
      FROM society_items i JOIN entities e ON e.id=i.id WHERE i.owner=?
      AND NOT EXISTS(SELECT 1 FROM property_garden_items d WHERE d.entity_id=i.id)
      ORDER BY i.id`,
      )
      .all(key),
  };
}

/** @param {Db} db */
export function worldGardenStock(db) {
  return {
    ...readGardenEconomy(db),
    harvests: db
      .prepare(
        `SELECT id,crop_id,quality,quantity,planted_by,harvested_at,last_use,plant_id,harvest_meta
      FROM property_garden_harvests WHERE quantity>0 ORDER BY rowid`,
      )
      .all(),
  };
}

/** @param {Db} db */
export function worldGardenFacilities(db) {
  const built = new Map(
    db
      .prepare("SELECT id,built_day FROM property_garden_craft_facilities")
      .all()
      .map(({ id, built_day }) => [id, Number(built_day)]),
  );
  return gardenFacilityId.options.map((id) => ({
    id,
    ...gardenFacilityCatalog[id],
    built: built.has(id),
    builtDay: built.get(id) ?? null,
  }));
}

/** @param {Db} db */
export function worldGardenCraftRecipes(db) {
  const lots = db
    .prepare(
      `SELECT h.id,h.crop_id,h.quality,h.plant_id,h.harvest_meta,s.leaf_shape
    FROM property_garden_harvests h LEFT JOIN property_garden_craft_sources s ON s.harvest_id=h.id
    WHERE h.quantity>0 ORDER BY h.rowid`,
    )
    .all()
    .map((row) => ({
      id: String(row.id),
      cropId: String(row.crop_id),
      quality: String(row.quality),
      ...(row.plant_id && { plantId: String(row.plant_id) }),
      ...(row.leaf_shape && { leafShape: String(row.leaf_shape) }),
      ...(typeof row.harvest_meta === "string" && {
        meta: JSON.parse(row.harvest_meta),
      }),
    }));
  const rack = Boolean(
    db
      .prepare(
        "SELECT 1 FROM property_garden_craft_facilities WHERE id='drying_rack'",
      )
      .get(),
  );
  return gardenCraftRecipesFromLots(lots, rack);
}

/** @param {Db} db @param {number} day */
export function worldGardenMerchant(db, day) {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE name='ecology_garden_events' AND type='table'",
      )
      .get()
  )
    return undefined;
  const row = db
    .prepare(
      `SELECT value FROM ecology_garden_events
    WHERE day=? AND json_extract(value,'$.kind')='merchant'`,
    )
    .get(day);
  return row ? JSON.parse(String(row.value)) : undefined;
}
