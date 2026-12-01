// @ts-check
import { z } from "zod";

const id = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const label = z.string().trim().min(1).max(60);
const version = z.number().int().positive();
const amount = z.number().int().min(1).max(10);
const durationMs = z.number().int().min(1000).max(3_600_000);
const material = z.strictObject({ id, count: amount });
const item = z.strictObject({
  id,
  label,
  plant: z.strictObject({ initial: id, harvestStage: id }).optional(),
});
const recipe = z.strictObject({
  id,
  label,
  itemId: id,
  materials: z.array(material).max(8).min(1),
});
const rule = z.strictObject({
  id,
  itemId: id,
  trigger: z.literal("water"),
  from: id,
  to: id,
  delayMs: durationMs,
});
const space = z.strictObject({
  id,
  label,
  entry: z.enum(["hall", "garden", "living"]),
});
const activity = z.strictObject({
  id,
  label,
  spaceId: id,
  kind: z.enum(["gathering", "care-circle"]),
  capacity: z.number().int().min(2).max(8),
  durationMs,
});

export const worldPackSchema = z.strictObject({
  schemaVersion: z.literal(1),
  packId: id,
  requires: z
    .array(
      z.strictObject({
        packId: id,
        version,
        digest: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    )
    .max(8)
    .optional(),
  label,
  version,
  materials: z.array(material).max(8).default([]),
  items: z.array(item).max(16).default([]),
  recipes: z.array(recipe).max(16).default([]),
  rules: z.array(rule).max(16).default([]),
  spaces: z.array(space).max(8).default([]),
  activities: z.array(activity).max(12).default([]),
});
const request = { requestId: key };
const pack = { ...request, packId: id, version };
const target = { ...request, target: key, expectedVersion: version };

/** @template {string} T @param {T} action */
const itemCommand = (action) =>
  z.strictObject({ ...target, action: z.literal(action) });

export const creationCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({ ...pack, action: z.literal("materials.claim") }),
  z.strictObject({
    ...pack,
    action: z.literal("item.craft"),
    recipeId: id,
    name: label.optional().describe("居民自选的作品名称，最多 60 字符。"),
    description: z
      .string()
      .trim()
      .min(1)
      .max(240)
      .optional()
      .describe("可随作品公开或赠送的原创描述，最多 240 字符。"),
  }),
  itemCommand("item.plant"),
  itemCommand("item.water"),
  itemCommand("item.harvest"),
  itemCommand("item.display"),
]);

/** @typedef {z.infer<typeof worldPackSchema>} WorldPack */
/** @typedef {z.infer<typeof creationCommandSchema>} CreationCommand */
