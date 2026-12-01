// @ts-check
import { z } from "zod";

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
  }),
]);
