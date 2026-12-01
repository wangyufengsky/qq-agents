// @ts-check
import { z } from "zod";
import { homeRequestId } from "../home/policy.mjs";
import { socialTargetSchema } from "../home/social-policy.mjs";

export const societyVisitActionSchema = z.strictObject({
  action: z.literal("process-visit"),
  requestId: homeRequestId,
  targetKind: socialTargetSchema.shape.kind,
  target: socialTargetSchema.shape.id,
});
