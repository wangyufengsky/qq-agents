// @ts-check
import { z } from "zod";

export const SOCIAL_ADMIN_PRINCIPAL = "instance-administrator";

const id = z.uuid();
const pagination = {
  cursor: z.string().max(2048).optional(),
  limit: z.number().int().min(1).max(50).default(20),
};
export const adminOverviewSchema = z
  .object({
    agentId: z.string().min(1).max(64).optional(),
    roomOwnerAgentId: z.string().min(1).max(64).optional(),
    kind: z.enum(["invitation", "visit"]).optional(),
    ...pagination,
  })
  .strict();
export const adminReadSchema = z.strictObject({
  kind: z.enum(["invitation", "visit"]),
  id,
  ...pagination,
});
export const adminLeaseSchema = z.strictObject({
  kind: z.enum(["invitation", "visit"]),
  id,
  auditId: z.uuid(),
});
