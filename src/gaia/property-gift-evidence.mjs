// @ts-check
import { propertyPrincipalKey } from "./property-ownership.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {{kind:"item"|"batch",id:string,generation:string,eventSeq?:number}} GiftProof */
/** @typedef {{agent_id?:unknown,kind?:unknown,payload?:unknown}} EventRow */

const attachedSchema = "gaia_evidence";

/** @param {Db} db @param {"main"|"gaia_evidence"} schema @param {string} name */
function hasTable(db, schema, name) {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM ${schema}.sqlite_schema WHERE type='table' AND name=?`,
      )
      .get(name),
  );
}

/** @param {any} value @returns {GiftProof|undefined} */
export function propertyGiftRef(value) {
  if (
    !value ||
    (value.kind !== "item" && value.kind !== "batch") ||
    typeof value.id !== "string" ||
    !value.id ||
    typeof value.generation !== "string" ||
    !value.generation ||
    (value.eventSeq !== undefined &&
      (!Number.isSafeInteger(value.eventSeq) ||
        value.eventSeq <= 0 ||
        value.kind !== "item"))
  )
    return undefined;
  return {
    kind: value.kind,
    id: value.id,
    generation: value.generation,
    ...(value.eventSeq !== undefined && { eventSeq: value.eventSeq }),
  };
}

/** @param {Db} db @param {"main"|"gaia_evidence"} schema @param {string} agentId @param {string} generation */
function owner(db, schema, agentId, generation) {
  const table =
    schema === attachedSchema
      ? "habitat_residents"
      : hasTable(db, "main", "habitat_residents")
        ? "habitat_residents"
        : "home_identities";
  if (!hasTable(db, schema, table)) return undefined;
  const bound = db
    .prepare(
      `SELECT 1 FROM ${schema}.${table}
    WHERE agent_id=? AND generation=? AND active=1`,
    )
    .get(agentId, generation);
  return bound
    ? propertyPrincipalKey({ kind: "agent", id: agentId, generation })
    : undefined;
}

/** @param {Db} db @param {string} agentId @param {GiftProof} ref @param {string} worldId */
export function currentPropertyGift(db, agentId, ref, worldId) {
  if (db.prepare("SELECT id FROM world").get()?.id !== worldId) return false;
  return Boolean(giftDelivery(db, "main", agentId, ref));
}

/** @param {Db} db @param {"main"|"gaia_evidence"} schema @param {string} agentId @param {GiftProof} ref */
function giftDelivery(db, schema, agentId, ref) {
  const key = owner(db, schema, agentId, ref.generation);
  if (!key) return undefined;
  if (ref.kind === "batch") {
    if (!hasTable(db, schema, "property_garden_received_batches"))
      return undefined;
    return db
      .prepare(
        `SELECT b.crop_id AS name,b.quantity FROM ${schema}.property_garden_received_batches b
      WHERE b.transfer_id=? AND b.owner=?`,
      )
      .get(ref.id, key);
  }
  if (!hasTable(db, schema, "property_transfers")) return undefined;
  const gift = db
    .prepare(
      `SELECT coalesce(d.name,json_extract(e.state,'$.work.name'),i.item_type) name,
    CASE WHEN t.source='gaia' THEN json_extract(t.result,'$.eventSeq') END AS event_seq
    FROM ${schema}.property_transfers t JOIN ${schema}.society_items i ON i.id=t.item
    JOIN ${schema}.entities e ON e.id=i.id LEFT JOIN ${schema}.property_garden_items d ON d.entity_id=i.id
    WHERE t.id=? AND t.recipient=? AND t.delivery_live=1`,
    )
    .get(ref.id, key);
  if (!gift || (gift.event_seq ?? undefined) !== ref.eventSeq) return undefined;
  return gift;
}

/** @param {Db} world @param {string} agentId @param {GiftProof} ref */
export function deliveredPropertyGift(world, agentId, ref) {
  return giftDelivery(world, "main", agentId, ref);
}

/** @param {Db} memory @param {EventRow} row @param {boolean} attached */
export function giftEvidenceAllowed(memory, row, attached) {
  if (
    row.kind !== "gaia.experience" &&
    row.kind !== "garden.item_gift" &&
    row.kind !== "garden.gift"
  )
    return true;
  const payload =
    typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload;
  const ref = propertyGiftRef(payload?.propertyGift);
  const agentId = String(row.agent_id);
  if (row.kind === "gaia.experience") {
    if (!payload?.propertyGift) return true;
    return Boolean(
      ref &&
      attached &&
      memory.prepare("SELECT id FROM gaia_evidence.world").get()?.id ===
        payload.worldId &&
      giftDelivery(memory, attachedSchema, agentId, ref),
    );
  }

  const generation = payload?.generation;
  if (typeof generation !== "string" || !generation) return false;
  if (
    attached &&
    hasTable(memory, attachedSchema, "property_garden_accounts") &&
    memory
      .prepare(
        "SELECT 1 FROM gaia_evidence.property_garden_accounts WHERE singleton=1",
      )
      .get()
  ) {
    const key = owner(memory, attachedSchema, agentId, generation);
    if (!key) return false;
    if (row.kind === "garden.item_gift")
      return Boolean(
        memory
          .prepare(
            `SELECT 1 FROM gaia_evidence.property_transfers
        WHERE id=? AND recipient=? AND source='garden' AND delivery_live=0`,
          )
          .get(payload.transferId ?? null, key),
      );
    return Boolean(
      memory
        .prepare(
          `SELECT 1 FROM gaia_evidence.property_garden_batch_transfers
      WHERE id=? AND recipient_id=? AND recipient_kind='agent' AND NOT EXISTS(
        SELECT 1 FROM gaia_evidence.property_garden_received_batches WHERE transfer_id=?
      )`,
        )
        .get(payload.giftId ?? null, agentId, payload.giftId ?? null),
    );
  }

  const key =
    owner(memory, "main", agentId, generation) ||
    (attached && owner(memory, attachedSchema, agentId, generation));
  if (!key) return false;
  if (row.kind === "garden.item_gift")
    return (
      hasTable(memory, "main", "garden_item_transfers") &&
      Boolean(
        memory
          .prepare(
            "SELECT 1 FROM garden_item_transfers WHERE id=? AND recipient=?",
          )
          .get(payload.transferId ?? null, key),
      )
    );
  return (
    hasTable(memory, "main", "garden_gifts") &&
    Boolean(
      memory
        .prepare(
          "SELECT 1 FROM garden_gifts WHERE id=? AND recipient_kind='agent' AND recipient_id=?",
        )
        .get(payload.giftId ?? null, agentId),
    )
  );
}

/** @param {Db} db @param {string} agentId @param {boolean} attached */
export function giftExportGeneration(db, agentId, attached) {
  const schema = attached ? "gaia_evidence" : "main";
  const table = attached ? "habitat_residents" : "home_identities";
  if (!hasTable(db, schema, table)) return undefined;
  return db
    .prepare(
      `SELECT generation FROM ${schema}.${table} WHERE agent_id=? AND active=1`,
    )
    .get(agentId)?.generation;
}
