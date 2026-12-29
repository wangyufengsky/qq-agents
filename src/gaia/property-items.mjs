// @ts-check
import { randomUUID } from "node:crypto";
import {
  clearPropertyDisplays,
  itemRestrictions,
  propertyUnavailable,
} from "./property-state.mjs";
import {
  propertyPrincipalKey,
  registerPropertyPrincipal,
} from "./property-ownership.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {Parameters<typeof propertyPrincipalKey>[0] & {name:string}} Person */

const astralSouvenirs = {
  "seasonal-snack-box": [
    "季节点心盒",
    "系着麻绳的小纸盒，还带着暖炉边的余温。",
  ],
  "sea-blue-shell": ["海蓝小贝壳", "退潮浅滩拾到的弯壳，迎光透着一点淡海蓝。"],
  "ocean-postcard-clip": ["远海明信片夹", "夹着远岸寄来的海鸥邮戳，纸角微潮。"],
  "traveler-pin": ["旅人小徽章", "外海帆船留下的铜色小别针，刻着一道细浪纹。"],
  "yuzu-bath-charm": ["汤池柚香囊", "染着雾林松香与柚皮清气的布袋，暖烘烘的。"],
  "driftwood-bookmark": ["漂木海风书签", "旧船木削成的小书签，边角磨得温润。"],
  "sea-glass-chime": ["海玻璃听潮铃", "三片透蓝海玻璃串成的小铃，迎风轻响。"],
};

/** @param {Db} db @param {string} owner @param {string} type */
function holdsSouvenir(db, owner, type) {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM society_items i
    JOIN property_garden_items d ON d.entity_id=i.id
    WHERE i.owner=? AND i.item_type=? AND d.consumed=0`,
      )
      .get(owner, type),
  );
}

/** @param {Db} db @param {string} recipient @param {string} type */
export function duplicateSouvenir(db, recipient, type) {
  return (
    Object.hasOwn(astralSouvenirs, type) && holdsSouvenir(db, recipient, type)
  );
}

/** @param {Db} db @param {Person} owner @param {keyof typeof astralSouvenirs} type */
export function awardAstralSouvenir(db, owner, type) {
  requireWrite(db);
  if (holdsSouvenir(db, propertyPrincipalKey(owner), type)) return;
  const [name, eventNote] = astralSouvenirs[type];
  return createGardenProperty(db, {
    owner,
    giftId: type,
    name,
    eventNote,
    usable: false,
  });
}

/** @param {Db} db */
function requireWrite(db) {
  if (!db.isTransaction) throw Error("GAIA_RULE_STATE_INVALID");
}

/** @param {Db} db @param {string} key */
function storageFor(db, key) {
  const row = db
    .prepare(
      `SELECT p.identity,p.kind,a.room_id FROM property_principals p
    LEFT JOIN avatars a ON a.entity_id=p.avatar_id WHERE p.id=?`,
    )
    .get(key);
  if (!row) throw Error("GARDEN_RECIPIENT_UNAVAILABLE");
  if (!row.room_id) {
    db.prepare(
      "INSERT OR IGNORE INTO places VALUES('property:garden-storage','private',NULL)",
    ).run();
    const storage = db
      .prepare(
        "SELECT access,owner FROM places WHERE id='property:garden-storage'",
      )
      .get();
    if (storage?.access !== "private" || storage.owner !== null)
      throw Error("GAIA_RULE_STATE_INVALID");
  }
  return {
    place: row.room_id ?? "property:garden-storage",
    owner: row.kind === "agent" ? row.identity : null,
  };
}

/** @param {Db} db @param {{item:string,giver:string,recipient:string,expectedVersion?:number,acceptPending?:boolean}} command */
export function transferPropertyOwnership(
  db,
  { item, giver, recipient, expectedVersion, acceptPending = false },
) {
  requireWrite(db);
  if (giver === recipient) throw Error("GARDEN_RECIPIENT_UNAVAILABLE");
  const row = db
    .prepare(
      `SELECT e.version,o.lifecycle,i.item_type, ${itemRestrictions}
    FROM society_items i JOIN entities e ON e.id=i.id
    LEFT JOIN pack_objects o ON o.entity_id=i.id WHERE i.id=? AND i.owner=?`,
    )
    .get(item, giver);
  if (
    !row ||
    row.lifecycle === "planted" ||
    propertyUnavailable({ ...row, reserved: row.reserved && !acceptPending })
  )
    throw Error("GARDEN_ITEM_UNAVAILABLE");
  const version = Number(row.version);
  if (expectedVersion !== undefined && version !== expectedVersion)
    throw Error("GAIA_VERSION_CONFLICT");
  const type = String(row.item_type);
  if (duplicateSouvenir(db, recipient, type))
    throw Error("GARDEN_RECIPIENT_UNAVAILABLE");
  const storage = storageFor(db, recipient);
  db.prepare(
    "UPDATE society_items SET owner=?,placement='stored' WHERE id=?",
  ).run(recipient, item);
  db.prepare(
    "UPDATE entities SET owner=?,place_id=?,version=version+1 WHERE id=?",
  ).run(storage.owner, storage.place, item);
  clearPropertyDisplays(db, item);
  return version + 1;
}

/** @param {Db} db @param {{id:string,item:string,giver:string,recipient:string,source:string,result:unknown,at:number,live?:boolean}} transfer */
export function recordPropertyTransfer(
  db,
  { id, item, giver, recipient, source, result, at, live = true },
) {
  requireWrite(db);
  db.prepare(
    `INSERT INTO property_transfers(id,item,giver,recipient,source,result,at,delivery_live)
      VALUES(?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    item,
    giver,
    recipient,
    source,
    JSON.stringify(result),
    at,
    Number(live),
  );
}

/** @param {Db} db @param {string} id @param {string} viewer */
export function propertyTransferFor(db, id, viewer) {
  const row = db
    .prepare(
      "SELECT result FROM property_transfers WHERE id=? AND (giver=? OR recipient=?)",
    )
    .get(id, viewer, viewer);
  return row && JSON.parse(String(row.result));
}

/** @param {Db} db @param {string} originalId @param {string} owner */
export function gardenPropertyForOwner(db, originalId, owner) {
  return db
    .prepare(
      `SELECT d.entity_id,d.name,d.usable,d.source_id,d.craft_meta,i.item_type,i.placement,
    ${itemRestrictions} FROM property_garden_items d
    JOIN society_items i ON i.id=d.entity_id WHERE d.original_id=? AND i.owner=?`,
    )
    .get(originalId, owner);
}

/** @param {Person} principal */
function personSummary({ kind, id, name }) {
  return { kind, id, name };
}

/** @param {Db} db @param {{id?:string,itemId:string,giver:Person,recipient:Person,day:number,at:number,note?:string,foodOnly?:boolean}} command */
export function sendGardenProperty(
  db,
  {
    id = randomUUID(),
    itemId,
    giver,
    recipient,
    day,
    at,
    note = "",
    foodOnly = false,
  },
) {
  requireWrite(db);
  const source = registerPropertyPrincipal(db, giver);
  const destination = registerPropertyPrincipal(db, recipient);
  const item = gardenPropertyForOwner(db, itemId, source);
  if (!item) throw Error("GARDEN_ITEM_UNAVAILABLE");
  if (foodOnly && !item.usable) throw Error("GARDEN_ITEM_NOT_USABLE");
  const entityId = String(item.entity_id);
  const giftId = String(item.item_type);
  const name = String(item.name);
  transferPropertyOwnership(db, {
    item: entityId,
    giver: source,
    recipient: destination,
  });
  recordPropertyTransfer(db, {
    id,
    item: entityId,
    giver: source,
    recipient: destination,
    source: "garden",
    at,
    result: {
      id,
      itemId,
      giftId,
      name,
      giver,
      recipient,
      day,
      at,
      note,
      ...(item.craft_meta && {
        craftMeta: JSON.parse(String(item.craft_meta)),
      }),
    },
  });
  if (!Object.hasOwn(astralSouvenirs, giftId))
    db.prepare(
      "UPDATE property_garden_items SET source_id=? WHERE entity_id=?",
    ).run(id, entityId);
  return {
    itemId,
    giftId,
    name,
    recipient: personSummary(recipient),
    transferId: id,
  };
}

/** @param {Db} db @param {{owner:Person,giftId:string,name:string,usable:boolean,craftMeta?:unknown,eventNote?:string}} args */
export function createGardenProperty(
  db,
  { owner, giftId, name, usable, craftMeta, eventNote = "" },
) {
  requireWrite(db);
  const key = registerPropertyPrincipal(db, owner);
  const place = storageFor(db, key);
  const id = randomUUID();
  const entity = "garden-item:" + id;
  db.prepare(
    `INSERT INTO entities(id,place_id,kind,version,state,owner)
    VALUES(?,?,'society-item',1,?,?)`,
  ).run(entity, place.place, JSON.stringify({ itemType: giftId }), place.owner);
  db.prepare(`INSERT INTO society_items VALUES(?,?,'stored',?,2,1,NULL)`).run(
    entity,
    key,
    giftId,
  );
  db.prepare(
    `INSERT INTO property_garden_items VALUES(?,?,?,?,0,NULL,NULL,'','',?,?)`,
  ).run(
    entity,
    id,
    name,
    Number(usable),
    eventNote,
    craftMeta ? JSON.stringify(craftMeta) : null,
  );
  return id;
}

/** @param {Db} db @param {{itemId:string,owner:Person}} command */
export function useGardenProperty(db, { itemId, owner }) {
  requireWrite(db);
  const key = propertyPrincipalKey(owner);
  const item = gardenPropertyForOwner(db, itemId, key);
  if (!item || propertyUnavailable(item))
    throw Error("GARDEN_ITEM_UNAVAILABLE");
  if (!item.usable) throw Error("GARDEN_ITEM_NOT_USABLE");
  const storage = storageFor(db, key);
  clearPropertyDisplays(db, item.entity_id);
  db.prepare(
    "UPDATE property_garden_items SET consumed=1 WHERE entity_id=?",
  ).run(item.entity_id);
  db.prepare(
    "UPDATE society_items SET placement='stored',portable=0 WHERE id=?",
  ).run(item.entity_id);
  db.prepare("UPDATE entities SET place_id=?,version=version+1 WHERE id=?").run(
    storage.place,
    item.entity_id,
  );
  return { itemId, giftId: item.item_type, name: item.name };
}

/** Only whole, traceable dishes can be divided. A serving can be gifted again but never subdivided.
 * @param {string} giftId @param {any} meta */
export function canSplitGardenFood(giftId, meta) {
  return (
    ["craft-roasted-corn", "craft-mint-tea"].includes(giftId) &&
    meta?.recipeId === giftId &&
    !meta.portions
  );
}

/** @param {Db} db @param {Person} owner @param {string} itemId @param {number} portions */
export function splitGardenFood(db, owner, itemId, portions) {
  const item = gardenPropertyForOwner(db, itemId, propertyPrincipalKey(owner));
  if (!item) throw Error("GARDEN_ITEM_UNAVAILABLE");
  const giftId = String(item.item_type);
  const meta = item.craft_meta && JSON.parse(String(item.craft_meta));
  if (!canSplitGardenFood(giftId, meta))
    throw Error("GARDEN_FOOD_NOT_DIVISIBLE");
  // Retire the whole dish and its displays in the same transaction as all deliveries.
  useGardenProperty(db, { owner, itemId });
  return Array.from({ length: portions }, () =>
    createGardenProperty(db, {
      owner,
      giftId,
      name: `${item.name}（1/${portions} 份）`,
      usable: true,
      craftMeta: { ...meta, portions },
    }),
  );
}

/** @param {Db} db @param {{owner:Person,slot:number}} command
 * @param {import("node:sqlite").SQLOutputValue} [replacing] */
export function withdrawGardenProperty(db, { owner, slot }, replacing = null) {
  requireWrite(db);
  const key = propertyPrincipalKey(owner);
  if (
    db
      .prepare(
        `SELECT 1 FROM property_garden_items d JOIN society_gifts g ON g.item=d.entity_id
    WHERE d.slot=? AND g.sender=? AND g.status='pending'`,
      )
      .get(slot, key)
  )
    throw Error("GARDEN_ITEM_UNAVAILABLE");
  const withdrawn = db
    .prepare(
      `UPDATE property_garden_items SET slot=NULL,description='',public_note=''
    WHERE slot=? AND entity_id IN (SELECT id FROM society_items WHERE owner=?)
      AND entity_id IS NOT ? RETURNING entity_id`,
    )
    .all(slot, key, replacing);
  for (const { entity_id } of withdrawn)
    db.prepare("UPDATE entities SET version=version+1 WHERE id=?").run(
      entity_id,
    );
  return { slot };
}

/** @param {Db} db @param {{itemId:string,owner:Person,slot:number,description?:string,publishNote?:boolean}} command */
export function displayGardenProperty(
  db,
  { itemId, owner, slot, description = "", publishNote = false },
) {
  requireWrite(db);
  const key = propertyPrincipalKey(owner);
  const item = gardenPropertyForOwner(db, itemId, key);
  if (!item || item.placement !== "stored" || propertyUnavailable(item))
    throw Error("GARDEN_ITEM_UNAVAILABLE");
  const souvenir = Object.hasOwn(astralSouvenirs, String(item.item_type));
  const source =
    !souvenir &&
    publishNote &&
    item.source_id &&
    db
      .prepare(
        "SELECT result FROM property_transfers WHERE id=? AND recipient=?",
      )
      .get(item.source_id, key);
  const note = source ? (JSON.parse(String(source.result)).note ?? "") : "";
  withdrawGardenProperty(db, { owner, slot }, item.entity_id);
  db.prepare(
    "UPDATE property_garden_items SET slot=?,description=?,public_note=? WHERE entity_id=?",
  ).run(slot, souvenir ? "" : description, note, item.entity_id);
  db.prepare("UPDATE entities SET version=version+1 WHERE id=?").run(
    item.entity_id,
  );
  return { itemId, slot };
}
