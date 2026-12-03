// @ts-check
import { gardenGifts } from "../../public/garden-art/gifts.js";
import {
  createGardenProperty,
  gardenPropertyForOwner,
  useGardenProperty,
} from "./property-items.mjs";
import { itemRestrictions, propertyUnavailable } from "./property-state.mjs";
import { propertyPrincipalKey } from "./property-ownership.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {import("../home/garden-items.mjs").Owner} Owner */
/** @typedef {import("../home/garden-craft.mjs").CraftMeta} CraftMeta */
/** @typedef {{items:string,loans:string,consume:(id:string,owner:Owner)=>boolean,
 * loan:(id:string,event:string,owner:Owner)=>void,returnItems:(event:string,mark:string)=>void,
 * grant:(owner:Owner,giftId:keyof typeof gardenGifts,description?:string,craftMeta?:CraftMeta)=>void}} FixtureAssets */
/** @type {WeakMap<Db,FixtureAssets>} */
const fixtures = new WeakMap();

/** @param {Db} db @param {FixtureAssets} fixture */
export function bindGardenFixtureAssets(db, fixture) {
  fixtures.set(db, fixture);
}

/** @param {Db} db @param {Owner} owner @param {keyof typeof gardenGifts} giftId
 * @param {string} [description] @param {CraftMeta} [craftMeta]
 */
export function grantGardenEffectItem(
  db,
  owner,
  giftId,
  description = "",
  craftMeta,
) {
  const fixture = fixtures.get(db);
  if (fixture) return fixture.grant(owner, giftId, description, craftMeta);
  const gift = gardenGifts[giftId];
  const itemId = createGardenProperty(db, {
    owner: { ...owner, name: owner.id },
    giftId,
    name: gift.name,
    usable: gift.usable,
    craftMeta,
  });
  if (description)
    db.prepare(
      "UPDATE property_garden_items SET event_note=? WHERE original_id=?",
    ).run(description, itemId);
}

/** SQL read projection for the original garden rule arguments.
 * @param {Db} db @param {boolean} [availableOnly] */
export function gardenEffectItems(db, availableOnly = false) {
  return (
    fixtures.get(db)?.items ??
    `(
    SELECT g.original_id AS id, i.item_type AS gift_id,g.name,g.usable,i.owner,g.consumed,
      g.source_id,g.slot,g.description,g.public_note,g.event_note,g.craft_meta,g.rowid AS rowid
    FROM property_garden_items g JOIN society_items i ON i.id=g.entity_id
    ${
      availableOnly
        ? `WHERE i.placement='stored' AND NOT EXISTS(
      SELECT 1 FROM (SELECT ${itemRestrictions}) WHERE consumed OR loaned OR held OR reserved
    )`
        : ""
    }
  )`
  );
}

/** @param {Db} db */
export function gardenEffectLoans(db) {
  return (
    fixtures.get(db)?.loans ??
    `(
    SELECT g.original_id AS item_id,l.event_id,l.owner
    FROM property_garden_loans l JOIN property_garden_items g ON g.entity_id=l.item
  )`
  );
}

/** @param {Db} db @param {string} itemId @param {Owner} owner */
export function consumeGardenEffectItem(db, itemId, owner) {
  const fixture = fixtures.get(db);
  if (fixture) return fixture.consume(itemId, owner);
  useGardenProperty(db, { itemId, owner: { ...owner, name: owner.id } });
  return true;
}

/** @param {Db} db @param {string} itemId @param {string} eventId @param {Owner} owner */
export function loanGardenEffectItem(db, itemId, eventId, owner) {
  const fixture = fixtures.get(db);
  if (fixture) return fixture.loan(itemId, eventId, owner);
  const key = propertyPrincipalKey(owner);
  if (!db.isTransaction) throw Error("GAIA_RULE_STATE_INVALID");
  const item = gardenPropertyForOwner(db, itemId, key);
  if (!item || item.placement !== "stored" || propertyUnavailable(item))
    throw Error("GARDEN_EVENT_CHOICE_INVALID");
  // Keep the slot so the display can reappear when custody returns.
  db.prepare(
    "INSERT INTO property_garden_loans(item,event_id,owner) VALUES(?,?,?)",
  ).run(item.entity_id, eventId, key);
  db.prepare("UPDATE entities SET version=version+1 WHERE id=?").run(
    item.entity_id,
  );
}

/** @param {Db} db @param {string} eventId @param {string} mark */
export function returnGardenEffectItems(db, eventId, mark) {
  const fixture = fixtures.get(db);
  if (fixture) return fixture.returnItems(eventId, mark);
  if (!db.isTransaction) throw Error("GAIA_RULE_STATE_INVALID");
  const actual = db
    .prepare(
      `
    UPDATE property_garden_items SET
      event_note=CASE WHEN event_note='' THEN :mark WHEN instr(event_note,:mark)>0 THEN event_note ELSE event_note || ' ' || :mark END,
      craft_meta=CASE WHEN craft_meta IS NOT NULL THEN json_set(craft_meta,'$.mothMark',json('true')) ELSE NULL END
    WHERE consumed=0 AND EXISTS(
      SELECT 1 FROM property_garden_loans l JOIN society_items i ON i.id=l.item
      WHERE l.event_id=:eventId AND l.item=property_garden_items.entity_id AND l.owner=i.owner
    ) RETURNING entity_id
  `,
    )
    .all({ ":eventId": eventId, ":mark": mark });
  for (const { entity_id } of actual)
    db.prepare("UPDATE entities SET version=version+1 WHERE id=?").run(
      entity_id,
    );
  db.prepare("DELETE FROM property_garden_loans WHERE event_id=?").run(eventId);
}
