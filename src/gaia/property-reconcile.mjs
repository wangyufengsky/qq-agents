// @ts-check
import { gardenPropertyEntityId } from "./property-items-import.mjs";
import { canonical } from "../backends/session-contract.mjs";
import {
  readLegacyGardenEconomy,
  readLegacyGardenReceiptFences,
} from "./property-economy-import.mjs";
import { readGardenEconomy } from "./property-economy.mjs";
import {
  legacyPropertyPrincipal,
  propertyPrincipalKey,
} from "./property-ownership.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {Record<string,any>} Row */
/** @typedef {{key:string,reason:"missing"|"unexpected"|"different",fields?:string[]}} Difference */

/** @param {Db} db @param {string} table @param {string} [sql] @returns {Row[]} */
function rows(db, table, sql = `SELECT * FROM ${table}`) {
  return db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
    .get(table)
    ? db.prepare(sql).all()
    : [];
}

/** @param {unknown} value */
function json(value) {
  if (value == null) return null;
  try {
    return JSON.parse(String(value));
  } catch {
    throw Error("GAIA_DATABASE_INCOMPATIBLE");
  }
}

/** @param {unknown} value */
function packed(value) {
  return JSON.stringify(canonical(value));
}

/** @param {unknown} value */
function principal(value) {
  try {
    return propertyPrincipalKey(legacyPropertyPrincipal(String(value)));
  } catch {
    throw Error("GAIA_DATABASE_INCOMPATIBLE");
  }
}

/** @param {Row[]} from @param {Row[]} to @param {(row:Row)=>string} key */
function compare(from, to, key) {
  const left = new Map(from.map((row) => [key(row), row]));
  const right = new Map(to.map((row) => [key(row), row]));
  /** @type {Difference[]} */
  const differences = [];
  for (const id of new Set([...left.keys(), ...right.keys()])) {
    const expected = left.get(id);
    const candidate = right.get(id);
    if (!expected) differences.push({ key: id, reason: "unexpected" });
    else if (!candidate) differences.push({ key: id, reason: "missing" });
    else {
      const fields = [
        ...new Set([...Object.keys(expected), ...Object.keys(candidate)]),
      ].filter((field) => packed(expected[field]) !== packed(candidate[field]));
      if (fields.length)
        differences.push({ key: id, reason: "different", fields });
    }
  }
  return { source: from.length, target: to.length, differences };
}

/** @param {Row} row */
function lot(row) {
  return {
    id: row.id,
    cropId: row.crop_id,
    plantedBy: row.planted_by,
    quality: row.quality,
    quantity: row.quantity,
    harvestedAt: row.harvested_at,
    plantId: row.plant_id ?? null,
    harvestMeta: json(row.harvest_meta),
    lastUse: row.last_use ?? null,
  };
}

/** @param {Row} row @param {Map<string,unknown>} ownerRooms */
function item(row, ownerRooms) {
  const owner = principal(row.owner);
  return {
    id: row.id,
    entity: row.entity_id ?? gardenPropertyEntityId(String(row.id)),
    placement: row.placement ?? "stored",
    place: row.place_id ?? ownerRooms.get(owner) ?? "property:garden-storage",
    portable: row.portable ?? Number(!row.consumed),
    type: row.gift_id,
    name: row.name,
    usable: row.usable,
    owner,
    consumed: row.consumed,
    source: row.source_id ?? null,
    slot: row.slot ?? null,
    description: row.description ?? "",
    note: row.public_note ?? "",
    eventNote: row.event_note ?? "",
    craft: json(row.craft_meta),
  };
}

/** @param {Row} row */
function transfer(row) {
  return {
    id: row.id,
    item: row.item_id,
    giver: principal(row.giver),
    recipient: principal(row.recipient),
    at: row.at,
    payload: json(row.value),
  };
}

/** @param {Row} row */
function action(row) {
  return {
    seq: row.seq,
    actorKind: row.actor_kind,
    actorId: row.actor_id,
    generation: row.actor_generation ?? null,
    turn: row.turn_id,
    request: row.request_id,
    action: row.action,
    at: row.at,
    digest: row.digest,
    result: json(row.result),
  };
}

/**
 * Read-only check over one frozen legacy snapshot and its unpublished candidate.
 * The report includes row counts, keys, and differing field names. It omits
 * item bodies, gift notes, receipt contents, and account values.
 * @param {Db} source @param {Db} world
 */
export function reconcileLegacyGardenProperty(source, world) {
  const snapshot = readLegacyGardenEconomy(source);
  const candidate = rows(world, "property_garden_accounts").length
    ? readGardenEconomy(world)
    : undefined;
  const worldLedger = rows(world, "property_garden_ledger").map((row) => ({
    seq: row.seq,
    at: row.at,
    actor: {
      kind: row.actor_kind,
      id: row.actor_id,
      ...(row.actor_generation != null && { generation: row.actor_generation }),
    },
    action: row.action,
    delta: row.delta,
    balance: row.balance,
  }));
  const ownerRooms = new Map(
    rows(
      world,
      "property_principals",
      `SELECT p.id,a.room_id FROM property_principals p
    JOIN avatars a ON a.entity_id=p.avatar_id`,
    ).map(({ id, room_id }) => [id, room_id]),
  );
  const expectedItems = rows(source, "garden_items").map((row) =>
    item(row, ownerRooms),
  );
  const worldItems = rows(
    world,
    "property_garden_items",
    `SELECT d.original_id AS id,d.entity_id,i.placement,e.place_id,i.portable,i.item_type AS gift_id,
    d.name,d.usable,i.owner,d.consumed,d.source_id,d.slot,d.description,d.public_note,d.event_note,d.craft_meta
    FROM property_garden_items d JOIN society_items i ON i.id=d.entity_id JOIN entities e ON e.id=i.id`,
  ).map((row) => item(row, ownerRooms));
  const expectedTransfers = rows(source, "garden_item_transfers").map(transfer);
  const worldTransfers = rows(
    world,
    "property_transfers",
    `SELECT t.id,d.original_id AS item_id,t.giver,
    t.recipient,t.at,t.result AS value FROM property_transfers t
    LEFT JOIN property_garden_items d ON d.entity_id=t.item WHERE t.source='garden'`,
  ).map(transfer);
  const expectedLoans = rows(source, "garden_table_loans").map(
    ({ item_id, event_id, owner }) => ({
      id: item_id,
      event: event_id,
      owner: principal(owner),
    }),
  );
  const worldLoans = rows(
    world,
    "property_garden_loans",
    `SELECT d.original_id AS item_id,l.event_id,l.owner
    FROM property_garden_loans l LEFT JOIN property_garden_items d ON d.entity_id=l.item`,
  ).map(({ item_id, event_id, owner }) => ({
    id: item_id,
    event: event_id,
    owner: principal(owner),
  }));
  const candidateBatchTransfers = rows(
    world,
    "property_garden_batch_transfers",
  ).map(({ input_batch_id, ...row }) => ({
    ...row,
    ...(input_batch_id != null && { input_batch_id }),
  }));
  const candidateFacilities = rows(
    world,
    "property_garden_craft_facilities",
  ).map(({ builder_generation, ...row }) => ({
    ...row,
    ...(builder_generation != null && { builder_generation }),
  }));
  const expectedMerchants = rows(
    source,
    "garden_events",
    `SELECT day,value,json_extract(value,'$.id') AS event_id
    FROM garden_events WHERE json_extract(value,'$.kind')='merchant'`,
  ).map((row) => ({ ...row, value: json(row.value) }));
  const candidateMerchants = rows(
    world,
    "ecology_garden_events",
    `SELECT day,value,json_extract(value,'$.id') AS event_id
    FROM ecology_garden_events WHERE json_extract(value,'$.kind')='merchant'`,
  ).map((row) => ({ ...row, value: json(row.value) }));
  const stock = (/** @type {typeof candidate} */ account) =>
    account
      ? [
          { key: "fertilizer", quantity: account.fertilizer },
          ...Object.entries(account.seeds).map(([id, quantity]) => ({
            key: "seed:" + id,
            quantity,
          })),
        ]
      : [];
  const id = (/** @type {Row} */ row) => String(row.id);
  const sections = {
    balance: compare(
      snapshot ? [{ id: "balance", value: snapshot.account.balance }] : [],
      candidate ? [{ id: "balance", value: candidate.balance }] : [],
      id,
    ),
    stock: compare(
      stock(snapshot?.account),
      stock(candidate),
      (row) => row.key,
    ),
    ledger: compare(snapshot?.ledger ?? [], worldLedger, (row) =>
      String(row.seq),
    ),
    harvests: compare(
      snapshot?.harvests ?? [],
      rows(world, "property_garden_harvests").map(lot),
      id,
    ),
    items: compare(expectedItems, worldItems, id),
    itemTransfers: compare(expectedTransfers, worldTransfers, id),
    loans: compare(expectedLoans, worldLoans, id),
    batchTransfers: compare(
      rows(source, "garden_gifts"),
      candidateBatchTransfers,
      id,
    ),
    unearnedBatches: compare(
      [],
      rows(world, "property_garden_received_batches"),
      id,
    ),
    giftSpend: compare(
      rows(source, "garden_gift_spend"),
      rows(world, "property_garden_gift_spend"),
      (row) => packed([row.day, row.agent_id]),
    ),
    facilities: compare(
      rows(source, "garden_facilities"),
      candidateFacilities,
      id,
    ),
    merchants: compare(expectedMerchants, candidateMerchants, (row) =>
      String(row.event_id),
    ),
    receiptFences: compare(
      readLegacyGardenReceiptFences(source),
      rows(world, "property_garden_receipt_fences"),
      (row) => String(row.agent_id),
    ),
    actions: compare(
      rows(source, "garden_actions").map(action),
      rows(world, "property_garden_actions").map(action),
      (row) => packed([row.actorKind, row.actorId, row.request]),
    ),
  };
  return {
    ok: Object.values(sections).every(
      (section) =>
        section.source === section.target && !section.differences.length,
    ),
    sections,
  };
}
