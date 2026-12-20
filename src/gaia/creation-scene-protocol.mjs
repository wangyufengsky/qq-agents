// @ts-check
import { z } from "zod";
import { astralTilePoint } from "./astral-tile-point.mjs";

const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const operation = { requestId: key };
const packRef = { packId: key, version: z.number().int().positive() };
const proposalRef = {
  target: key,
  expectedVersion: z.number().int().positive(),
};

export const creationSceneCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({
    ...operation,
    action: z.literal("construct.design"),
    name: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .regex(/^[^\p{Cc}\p{Cf}]+$/u),
    purpose: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[^\p{Cc}\p{Cf}]+$/u),
    templateRevision: z.number().int().min(1).max(3),
    parent: key.optional(),
    at: astralTilePoint.optional(),
    dryRun: z.boolean().optional(),
  }),
  z
    .strictObject({
      ...operation,
      action: z.literal("construct.sponsor"),
      target: key,
      clippings: z.literal(1).optional(),
      wood: z.literal(1).optional(),
      durationMs: z.number().int().min(1000).max(3_600_000),
    })
    .refine((v) => !!v.clippings !== !!v.wood),
  z.strictObject({
    ...operation,
    ...proposalRef,
    action: z.literal("construct.manage"),
    operation: z.enum(["close", "open", "release", "take"]),
  }),
  z.strictObject({
    ...operation,
    ...packRef,
    action: z.literal("construct.propose"),
    spaceId: key,
    durationMs: z.number().int().min(1000).max(3_600_000),
  }),
  z.strictObject({
    ...operation,
    ...proposalRef,
    action: z.literal("construct.vote"),
    vote: z.enum(["yes", "no"]),
  }),
  z.strictObject({
    ...operation,
    ...proposalRef,
    action: z.literal("construct.withdraw"),
  }),
  z.strictObject({
    ...operation,
    ...packRef,
    action: z.literal("construct.activity"),
    activityId: key,
    teaBatch: z.number().int().positive().optional(),
  }),
  z.strictObject({
    ...operation,
    ...proposalRef,
    action: z.literal("construct.taste"),
  }),
  z.strictObject({
    ...operation,
    ...proposalRef,
    action: z.literal("construct.cancelTea"),
  }),
  z.strictObject({
    ...operation,
    action: z.literal("construct.tradition"),
    target: key,
  }),
]);
