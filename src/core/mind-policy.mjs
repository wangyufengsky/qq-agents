// @ts-check
import { SUBJECT_APP_TOOLS } from "../apps/policy.mjs";
import { z } from "zod";
/** @param {number} min @param {number} max @param {number} value */
const ms = (min, max, value) =>
  z.number().int().min(min).max(max).default(value);
const ids = z
  .array(z.string().regex(/^\d{1,20}$/))
  .max(500)
  .default([]);
export const selfPolicySchema = z
  .object({
    minorDelayMs: ms(0, 604800000, 21600000),
    majorDelayMs: ms(0, 2592000000, 86400000),
    maxBodyChars: ms(500, 16000, 6000),
  })
  .strict()
  .prefault({});
export const contextPolicySchema = z
  .object({
    capacityTokens: ms(4096, 2000000, 32768),
    reserveTokens: ms(1024, 100000, 4096),
    recoverRatio: z.number().min(0.2).max(0.7).default(0.6),
    hardRatio: z.number().min(0.8).max(0.98).default(0.9),
    idleMs: ms(1000, 86400000, 2700000),
    compactCooldownMs: ms(1000, 86400000, 300000),
  })
  .strict()
  .prefault({});
export const staminaTier = z.enum(["relaxed", "balanced", "energetic"]);
const points = z.number().int().min(1).max(100);
export const staminaRules = z
  .strictObject({
    rates: z.strictObject({ awake: points, rest: points }).optional(),
    idleEntry: points.default(24),
    lightCost: points.default(4),
    normalCost: points.default(8),
    heavyCost: points.default(12),
  })
  .refine(
    ({ rates }) => !rates || rates.rest >= rates.awake,
    "休息恢复速度不能低于清醒时",
  )
  .refine(
    ({ idleEntry, lightCost, normalCost, heavyCost }) =>
      lightCost <= normalCost &&
      normalCost <= heavyCost &&
      normalCost <= idleEntry,
    "轻量消耗不能高于常规消耗，复杂消耗与例行检查门槛不能低于常规消耗",
  );
export const subjectPolicySchema = z
  .object({
    enabled: z.boolean().default(false),
    inboxEnabled: z.boolean().default(false),
    intervalMs: ms(60000, 86400000, 3600000),
    staminaTier: staminaTier.optional(),
    staminaRules: staminaRules.prefault({}),
    maxChecksPerDay: z.number().int().min(1).max(96).optional(),
    maxContactsPerDay: ms(1, 100, 4),
    contactCooldownMs: ms(60000, 604800000, 3600000),
    unansweredCooldownMs: ms(60000, 2592000000, 86400000),
    // Reuse free-time context under the same pressure policy as chats.
    // Fresh mode remains an explicit option with a new source boundary.
    sessionMode: z.enum(["fresh", "continuous"]).default("continuous"),
    maxToolCallsPerTurn: ms(1, 30, 8),
    // Validate the former setting on import, then retire the transport gate.
    offlineReview: z.boolean().optional(),
    reviewInSilence: z.boolean().default(true),
    groups: ids,
    users: ids,
    peers: z.boolean().default(true),
    owners: z.boolean().default(true),
    // Existing read adapters only; external_tool must additionally match an explicit allowlist.
    readTools: z
      .array(
        z.enum([
          ...SUBJECT_APP_TOOLS,
          "video_read",
          "web_fetch",
          "web_screenshot",
          "image_save",
          "media_list",
          "file_download",
          "file_list",
          "sticker_read",
          "social_status",
          "social_search",
          "social_read",
          "social_comments",
          "external_tools",
          "external_tool",
        ]),
      )
      .default([]),
    externalReads: z
      .array(
        z
          .object({ serverId: z.string().min(1), tool: z.string().min(1) })
          .strict(),
      )
      .max(50)
      .default([]),
  })
  .strict()
  .transform(
    ({
      maxChecksPerDay = 24,
      offlineReview: _legacyOfflineReview,
      ...subject
    }) => ({
      ...subject,
      staminaTier:
        subject.staminaTier ??
        (maxChecksPerDay < 12
          ? "relaxed"
          : maxChecksPerDay <= 24
            ? "balanced"
            : "energetic"),
    }),
  )
  .prefault({});
