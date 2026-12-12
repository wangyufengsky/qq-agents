// @ts-check
import { z } from "zod";

const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
export const societyItemCursor = key;
const agent = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const slot = {
  placeId: key,
  fromMs: z.number().int().nonnegative(),
  untilMs: z.number().int().positive(),
};
const durationMs = z.number().int().min(1000).max(3_600_000);
const useLimit = z.number().int().min(1).max(4);
const base = { requestId: key };
const target = {
  ...base,
  target: key,
  expectedVersion: z.number().int().positive(),
};

/** @template {string} T @param {T} action */
function existing(action) {
  return z.strictObject({ ...target, action: z.literal(action) });
}

export const societyCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({
    ...base,
    action: z.literal("care.request"),
    plantId: key,
    recipient: agent,
  }),
  z.strictObject({
    ...target,
    action: z.literal("care.respond"),
    decision: z.enum(["accept", "decline"]),
  }),
  existing("care.cancel"),
  z.strictObject({
    ...base,
    action: z.literal("appointment.propose"),
    recipient: agent,
    ...slot,
  }),
  z.strictObject({
    ...target,
    action: z.literal("appointment.reschedule"),
    ...slot,
  }),
  z.strictObject({
    ...target,
    action: z.literal("appointment.respond"),
    decision: z.enum(["accept", "decline"]),
  }),
  existing("appointment.cancel"),
  z.strictObject({
    ...base,
    action: z.literal("activity.create"),
    kind: z.enum(["gathering", "care-circle"]),
    access: z.enum(["public", "invited"]),
    capacity: z.number().int().min(2).max(8),
    durationMs,
  }),
  z.strictObject({
    ...target,
    action: z.literal("activity.invite"),
    recipient: agent,
  }),
  z.strictObject({
    ...target,
    action: z.literal("activity.respond"),
    decision: z.enum(["accept", "decline"]),
  }),
  existing("activity.join"),
  existing("activity.leave"),
  existing("activity.start"),
  existing("activity.end"),
  z.strictObject({
    ...target,
    action: z.literal("activity.contribute"),
    contribution: z.enum(["prepare", "tend", "reflect"]),
  }),
  existing("item.claim"),
  existing("item.release"),
  z.strictObject({
    ...target,
    action: z.literal("item.place"),
    placement: z.enum(["public", "stored"]),
  }),
  z.strictObject({
    ...target,
    action: z.literal("item.offer"),
    recipient: agent,
  }),
  z.strictObject({
    ...target,
    action: z.literal("item.respond"),
    decision: z.enum(["accept", "decline", "cancel"]),
  }),
  z.strictObject({
    ...target,
    action: z.literal("proposal.create"),
    useLimit,
    durationMs,
  }),
  z.strictObject({
    ...target,
    action: z.literal("proposal.vote"),
    vote: z.enum(["yes", "no"]),
  }),
  existing("proposal.withdraw"),
]);
