// @ts-check
import { z } from "zod";
import { gardenRecipeId } from "./garden-craft.mjs";

import {
  gardenGifts,
  giftShelfCapacity,
  isGardenMerchantGift,
} from "../../public/garden-art/gifts.js";

export const gardenCatalogGiftId = z.enum(
  /** @type {[keyof typeof gardenGifts, ...(keyof typeof gardenGifts)[]]} */ (
    Object.keys(gardenGifts)
  ),
);

export const gardenGiftId = z.enum(
  /** @type {[keyof typeof gardenGifts, ...(keyof typeof gardenGifts)[]]} */ (
    Object.keys(gardenGifts).filter(isGardenMerchantGift)
  ),
);
/** @typedef {{kind:"admin"|"agent",id:string,generation:string}} Owner */
/** @typedef {Owner & {name:string}} Person */
/** @typedef {{owner:Person,recipient:(recipient:{kind:"admin"|"agent",id:string})=>Person|undefined}} GiftContext */
/** @typedef {{giftId:keyof typeof gardenGifts,name:string,price:number,originalPrice:number,stock:number,usable:boolean}} GiftOffer */
/** @typedef {import("./garden-craft.mjs").CraftMeta} CraftMeta */
/** @typedef {{id:string,giftId:string,name:string,usable:number,slot:number|null,sourceId:string|null,description:string,note:string,craftMeta?:CraftMeta,loaned?:number}} Item */
/** @typedef {{id:string,itemId:string,giftId:string,name:string,note:string,day:number,at:number,giver:Person,recipient:Person,craftMeta?:CraftMeta}} Transfer */

/** @param {{giftId:keyof typeof gardenGifts,price?:number,stock:number}[]} configured */
export function gardenGiftOffers(configured) {
  return configured
    .filter(({ giftId }) => isGardenMerchantGift(giftId))
    .map(({ giftId, price, stock }) => ({
      ...gardenGifts[giftId],
      giftId,
      stock,
      originalPrice: gardenGifts[giftId].price,
      price: price ?? gardenGifts[giftId].price,
    }));
}

const roleId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const recipient = z.strictObject({
  kind: z.enum(["admin", "agent"]),
  id: roleId,
});
const note = z.string().trim().max(280);
const slot = z.number().int().min(1).max(giftShelfCapacity);
const price = z.number().int().min(0).max(1_000_000);
export const giftBudgetLimits = z.strictObject({
  total: price,
  roles: z.record(roleId, price),
});
export const giftActions = /** @type {const} */ ([
  z
    .strictObject({
      kind: z.literal("craft_gift"),
      recipeId: gardenRecipeId,
      harvestIds: z.array(z.uuid()).min(1).max(2),
      price,
      recipient: recipient.optional(),
      note: note.optional(),
    })
    .refine((action) => !action.note || action.recipient),
  z
    .strictObject({
      kind: z.literal("buy_gift"),
      eventId: z.string().regex(/^\d+:[a-z][a-z0-9-]{0,39}$/),
      giftId: gardenGiftId,
      price,
      recipient: recipient.optional(),
      note: note.optional(),
    })
    .refine((action) => !action.note || action.recipient),
  z.strictObject({
    kind: z.literal("send_gift"),
    itemId: z.uuid(),
    recipient,
    note: note.optional(),
  }),
  z.strictObject({
    kind: z.literal("serve_food"),
    servings: z
      .array(
        z.strictObject({ itemId: z.uuid(), recipient, note: note.optional() }),
      )
      .min(1)
      .max(12),
  }),
  z.strictObject({ kind: z.literal("use_gift"), itemId: z.uuid() }),
  z.strictObject({
    kind: z.literal("display_gift"),
    itemId: z.uuid(),
    slot,
    description: note.optional(),
    publishNote: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal("withdraw_gift"), slot }),
]);
export const giftAction = z.discriminatedUnion("kind", giftActions);
/** @typedef {z.infer<typeof giftAction>} GiftAction */
const giftKinds = new Set(giftActions.map((schema) => schema.shape.kind.value));

/** @param {import("./garden-service.mjs").Action} action @returns {action is z.infer<typeof giftAction>} */
export function isGiftAction(action) {
  return giftKinds.has(
    /** @type {z.infer<typeof giftAction>["kind"]} */ (action.kind),
  );
}

/** @param {Owner} owner */
export function gardenOwnerKey(owner) {
  return JSON.stringify([owner.kind, owner.id, owner.generation]);
}
