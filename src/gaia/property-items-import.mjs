// @ts-check
import {
  legacyPropertyPrincipal,
  registerPropertyPrincipal,
} from "./property-ownership.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */

/** @param {Db} db @param {string} table */
function hasTable(db, table) {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
      .get(table),
  );
}

/** @param {string} originalId */
export function gardenPropertyEntityId(originalId) {
  return "garden-item:" + originalId;
}

/** Import single objects and their receipts from one frozen Garden source.
 * @param {Db} source @param {Db} target */
export function migrateLegacyGardenItems(source, target) {
  if (!target.isTransaction) throw Error("GAIA_RULE_STATE_INVALID");
  const items = hasTable(source, "garden_items");
  const transfers = hasTable(source, "garden_item_transfers");
  const spend = hasTable(source, "garden_gift_spend");
  if (!items && !transfers && !spend) {
    if (
      hasTable(source, "garden_table_loans") &&
      source.prepare("SELECT 1 FROM garden_table_loans LIMIT 1").get()
    )
      throw Error("GAIA_DATABASE_INCOMPATIBLE");
    migrateLegacyGardenBatchTransfers(source, target);
    return;
  }
  if (!items || !transfers || !spend) throw Error("GAIA_DATABASE_INCOMPATIBLE");
  const storage = "property:garden-storage";
  target
    .prepare("INSERT INTO places(id,access,owner) VALUES(?,'private',NULL)")
    .run(storage);
  const entity = target.prepare(`INSERT INTO entities
    (id,place_id,kind,version,state,owner) VALUES(?,?,'society-item',1,?,?)`);
  const item = target.prepare(`INSERT INTO society_items
    (id,owner,placement,item_type,use_limit,portable,origin_seq) VALUES(?,?,'stored',?,2,?,NULL)`);
  const detail = target.prepare(`INSERT INTO property_garden_items
    (entity_id,original_id,name,usable,consumed,source_id,slot,description,public_note,event_note,craft_meta)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
  const columns = new Set(
    source
      .prepare("PRAGMA table_info(garden_items)")
      .all()
      .map(({ name }) => name),
  );
  const notes = columns.has("event_note") ? "event_note" : "''";
  const meta = columns.has("craft_meta") ? "craft_meta" : "NULL";
  for (const row of source
    .prepare(
      `SELECT *,${notes} AS imported_note,${meta} AS imported_meta FROM garden_items ORDER BY rowid`,
    )
    .iterate()) {
    const principal = legacyPropertyPrincipal(String(row.owner));
    const key = registerPropertyPrincipal(target, principal);
    const avatar = target
      .prepare(
        `SELECT a.room_id FROM avatars a
      JOIN property_principals p ON p.avatar_id=a.entity_id WHERE p.id=?`,
      )
      .get(key);
    const id = gardenPropertyEntityId(String(row.id));
    entity.run(
      id,
      avatar?.room_id ?? storage,
      JSON.stringify({ itemType: row.gift_id }),
      principal.kind === "agent" ? principal.id : null,
    );
    item.run(id, key, row.gift_id, Number(!row.consumed));
    detail.run(
      id,
      row.id,
      row.name,
      row.usable,
      row.consumed,
      row.source_id,
      row.slot,
      row.description,
      row.public_note,
      row.imported_note,
      row.imported_meta,
    );
  }
  const insertTransfer = target.prepare(`INSERT INTO property_transfers
    (id,item,giver,recipient,source,result,at) VALUES(?,?,?,?,'garden',?,?)`);
  for (const row of source
    .prepare(
      "SELECT id,item_id,giver,recipient,value,at FROM garden_item_transfers ORDER BY rowid",
    )
    .iterate()) {
    const giver = registerPropertyPrincipal(
      target,
      legacyPropertyPrincipal(String(row.giver)),
    );
    const recipient = registerPropertyPrincipal(
      target,
      legacyPropertyPrincipal(String(row.recipient)),
    );
    insertTransfer.run(
      row.id,
      gardenPropertyEntityId(String(row.item_id)),
      giver,
      recipient,
      row.value,
      row.at,
    );
  }
  const insertSpend = target.prepare(
    "INSERT INTO property_garden_gift_spend VALUES(?,?,?)",
  );
  for (const row of source
    .prepare(
      "SELECT day,agent_id,used FROM garden_gift_spend ORDER BY day,agent_id",
    )
    .iterate())
    insertSpend.run(row.day, row.agent_id, row.used);
  if (hasTable(source, "garden_table_loans")) {
    const loan = target.prepare(
      "INSERT INTO property_garden_loans VALUES(?,?,?)",
    );
    for (const row of source
      .prepare("SELECT * FROM garden_table_loans ORDER BY item_id")
      .iterate()) {
      const owner = registerPropertyPrincipal(
        target,
        legacyPropertyPrincipal(String(row.owner)),
      );
      const item = gardenPropertyEntityId(String(row.item_id));
      if (
        target.prepare("SELECT owner FROM society_items WHERE id=?").get(item)
          ?.owner !== owner
      )
        throw Error("GAIA_DATABASE_INCOMPATIBLE");
      loan.run(item, row.event_id, owner);
    }
  }
  migrateLegacyGardenBatchTransfers(source, target);
}

/** @param {Db} source @param {Db} target */
function migrateLegacyGardenBatchTransfers(source, target) {
  if (hasTable(source, "garden_gifts")) {
    const oldBatches = source.prepare(
      "SELECT * FROM garden_gifts ORDER BY rowid",
    );
    const transfer = target.prepare(
      "INSERT INTO property_garden_batch_transfers VALUES(?,?,?,?,?,?,?,?,NULL)",
    );
    for (const row of oldBatches.iterate())
      transfer.run(
        row.id,
        row.at,
        row.harvest_id,
        row.giver_kind,
        row.giver_id,
        row.recipient_kind,
        row.recipient_id,
        row.quantity,
      );
  }
}
