// @ts-check

/** @typedef {import("node:sqlite").DatabaseSync} Db */

/** State shared by Society, the garden economy, and world pack actions. The
 * caller's item alias is i. A use remains held until the world settles its end. */
export const itemRestrictions = `
  EXISTS(SELECT 1 FROM property_garden_items WHERE entity_id=i.id AND consumed=1) AS consumed,
  EXISTS(SELECT 1 FROM property_garden_loans WHERE item=i.id) AS loaned,
  EXISTS(SELECT 1 FROM society_item_uses WHERE item=i.id) AS held,
  EXISTS(SELECT 1 FROM society_gifts WHERE item=i.id AND status='pending') AS reserved
`;

/** @param {{consumed?:unknown,loaned?:unknown,held?:unknown,reserved?:unknown}} item */
export function propertyUnavailable(item) {
  return Boolean(item.consumed || item.loaned || item.held || item.reserved);
}

/** A physical move clears both display projections, preserving the entity and its history.
 * @param {Db} db @param {import("node:sqlite").SQLInputValue} id */
export function clearPropertyDisplays(db, id) {
  db.prepare(
    "UPDATE pack_objects SET display_avatar=NULL WHERE entity_id=? AND display_avatar IS NOT NULL",
  ).run(id);
  db.prepare(
    "UPDATE property_garden_items SET slot=NULL,description='',public_note='' WHERE entity_id=? AND slot IS NOT NULL",
  ).run(id);
}
