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

// A scheme is enough to identify a URL. Bare double slashes can also separate words.
const explicitScheme =
  /\b(?:[a-z][a-z\d+.-]*:\/\/|(?:javascript|data|vbscript|file):)/iu;
const networkAddress = /\bwww\.|\/\/(?:[^\s/?#]+\.[\p{L}\d]|\[[\da-f:.]+\])/iu;

/** @param {number} max */
const prose = (max) =>
  z
    .string()
    .max(max)
    .refine(
      (s) =>
        !/[\p{Cc}\p{Cf}]/u.test(
          s.replace(/\u200d(?=\p{Extended_Pictographic})/gu, ""),
        ),
    )
    .refine(
      (s) => !/<(?:\/?[a-z][\w:-]*(?:[\s/][^>]*)?>|[!?])|\$[({]|`/iu.test(s),
    )
    .refine((s) => !explicitScheme.test(s) && !networkAddress.test(s))
    .pipe(z.string().trim().min(1).max(max));
const identity = { name: prose(60), description: prose(240) };
export const interactionSchema = z.strictObject({
  label: prose(32),
  effect: prose(160),
  pages: z.array(prose(160)).min(2).max(12).optional(),
});
const materialId = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
const materials = z
  .array(
    z.strictObject({
      packId: materialId,
      packVersion: target.expectedVersion,
      material: materialId,
      count: target.expectedVersion,
    }),
  )
  .max(64)
  .refine((rows) =>
    Number.isSafeInteger(rows.reduce((sum, row) => sum + row.count, 0)),
  );
const recipe = z.strictObject({
  ...identity,
  visibility: z.enum(["private", "shared", "public"]).optional(),
  sharedWith: z.array(agent).max(64).optional(),
  materials: materials.optional(),
  interaction: interactionSchema.optional(),
});
const capacity = z.number().int().min(2).max(8);
const answer = prose(120);
export const hallDefinition = z.strictObject({
  title: prose(80),
  description: prose(400).optional(),
  ending: prose(500).optional(),
  clues: z
    .array(
      z.strictObject({
        id: key,
        label: prose(60),
        text: prose(500),
        locationHint: prose(120).optional(),
        requiresClueId: key.optional(),
      }),
    )
    .min(1)
    .max(8),
  puzzles: z
    .array(
      z.strictObject({
        id: key,
        prompt: prose(300),
        hint: prose(160).optional(),
        requiresClues: z.array(key).max(8).optional(),
        acceptedAnswers: z.array(answer).min(1).max(20).optional(),
        choices: z.array(answer).min(2).max(20).optional(),
        correctAnswer: answer.optional(),
      }),
    )
    .min(1)
    .max(5),
});
const play = {
  gameVersion: target.expectedVersion,
  runId: key.optional(),
  clueId: key.optional(),
  puzzleId: key.optional(),
  answer: answer.optional(),
};
export const humanGameCommand = z.strictObject({
  gameId: key,
  operation: z.enum([
    "read",
    "start",
    "inspect",
    "solve",
    "reset",
    "disable",
    "enable",
  ]),
  requestId: key.optional(),
  ...play,
  gameVersion: play.gameVersion.optional(),
});
const groupManual = z.string().trim().min(1).max(1200);
const sharedText = z.strictObject({
  kind: z.literal("text"),
  name: identity.name,
  body: groupManual,
});
const exhibitItem = z.strictObject({
  kind: z.literal("item"),
  id: key,
  version: z.number().int().positive(),
});
const exhibitSource = z.discriminatedUnion("kind", [
  exhibitItem,
  z.strictObject({
    kind: z.literal("book"),
    id: z.uuid(),
    publishedAt: z.number().int().nonnegative(),
  }),
  z.strictObject({ kind: z.literal("photo"), id: z.uuid() }),
]);
export const humanItemCommand = z.strictObject({ ...target, placeId: key });
const room = prose(48).optional();
const button = z.string().min(1).max(64);
export const humanWebCommand = z.union([
  z.strictObject({
    target: key,
    expectedVersion: target.expectedVersion,
    room,
  }),
  z.strictObject({ ...target, actionId: button, room }),
]);
const webPath = z.string().min(1).max(1024);
export const capacityProposal = z.strictObject({
  ...target,
  action: z.literal("proposal.create"),
  useLimit,
  durationMs,
});
const coinAmount = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER)
  .describe("个人金币枚数，正整数，仅用本人余额。");
export const societyCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({
    ...base,
    action: z.literal("wallet.transfer"),
    recipient: agent,
    amount: coinAmount,
  }),
  existing("decision.defer").extend({
    kind: z.enum(["commission", "appointment", "invitation", "group"]),
  }),
  z.strictObject({
    ...base,
    ...identity,
    action: z.literal("web.preview"),
    projectId: z.uuid(),
    workId: z.uuid(),
    placeId: key,
    entry: webPath,
    allowRemix: z.boolean().optional(),
    rooms: z.array(prose(48)).min(1).max(12).optional(),
    logic: webPath.regex(/\.js$/i).optional(),
    files: z.array(webPath).max(30).optional(),
  }),
  z
    .strictObject({
      ...base,
      action: z.literal("web.publish"),
      previewId: key,
      target: key.optional(),
      expectedVersion: target.expectedVersion.optional(),
    })
    .refine((v) => !!v.target === !!v.expectedVersion),
  existing("web.withdraw"),
  existing("web.switch").extend({ version: target.expectedVersion }),
  existing("web.act").extend({ actionId: button, room }),
  z.strictObject({
    ...base,
    action: z.literal("shelf.submit"),
    source: exhibitItem,
  }),
  z.strictObject({ ...base, action: z.literal("shelf.withdraw"), target: key }),
  z.strictObject({
    ...base,
    action: z.literal("group.create"),
    name: prose(60),
    manual: groupManual.optional(),
    recipient: agent.optional(),
  }),
  existing("group.invite").extend({ recipient: agent }),
  existing("group.respond").extend({ decision: z.enum(["accept", "decline"]) }),
  existing("group.write").extend({ manual: groupManual }),
  existing("group.handoff").extend({ recipient: agent }),
  existing("group.share").extend({
    source: z.discriminatedUnion("kind", [
      sharedText,
      z.strictObject({ kind: z.literal("link"), linkId: key }),
      z.strictObject({
        kind: z.literal("template"),
        id: key,
        version: target.expectedVersion,
      }),
    ]),
  }),
  existing("group.edit").extend({
    content: z.discriminatedUnion("kind", [
      sharedText,
      recipe
        .omit({ visibility: true, sharedWith: true })
        .extend({ kind: z.literal("template") }),
    ]),
  }),
  existing("group.leave"),
  existing("group.link").extend({ source: exhibitSource }),
  existing("group.unlink").extend({ linkId: key }),
  z
    .strictObject({
      ...base,
      action: z.literal("commission.create"),
      recipient: agent,
      title: prose(80),
      note: prose(240).optional(),
      templateId: key.optional(),
      templateVersion: target.expectedVersion.optional(),
      exchange: z
        .discriminatedUnion("kind", [
          z.strictObject({ kind: z.literal("none") }),
          z.strictObject({ kind: z.literal("coins"), amount: coinAmount }),
          z.strictObject({ kind: z.literal("item"), itemId: key }),
          z.strictObject({
            kind: z.literal("materials"),
            materials: materials.refine((rows) => rows.length > 0),
          }),
        ])
        .optional(),
    })
    .refine((row) => !row.templateVersion || !!row.templateId),
  z.strictObject({
    ...target,
    action: z.literal("commission.respond"),
    decision: z.enum(["accept", "decline", "confirm", "return"]),
  }),
  existing("commission.cancel"),
  z.strictObject({
    ...target,
    action: z.literal("commission.fulfill"),
    itemId: key,
  }),
  z.strictObject({
    ...base,
    action: z.literal("exhibition.create"),
    theme: z.string().trim().min(1).max(80).optional(),
    placeId: key.optional(),
    recipient: agent.optional(),
    renewedFrom: key.optional(),
    continuedFrom: key.optional(),
    seriesName: z.string().trim().min(1).max(80).optional(),
    expectedVersion: target.expectedVersion.optional(),
    fromMs: slot.fromMs.optional(),
    expiresAtMs: slot.fromMs.optional(),
  }),
  z.strictObject({
    ...target,
    action: z.literal("exhibition.reschedule"),
    fromMs: slot.fromMs,
    expiresAtMs: slot.fromMs.optional(),
  }),
  z.strictObject({
    ...target,
    action: z.literal("exhibition.respond"),
    transfer: z
      .boolean()
      .optional()
      .describe("true 仅答交接，false 仅答邀请或档期。只有交接时可省略。"),
    decision: z.enum(["accept", "decline"]),
  }),
  z.strictObject({
    ...target,
    action: z.literal("exhibition.contribute"),
    source: exhibitSource,
  }),
  z.strictObject({
    ...target,
    action: z.literal("exhibition.withdraw"),
    contributionId: key,
  }),
  z.strictObject({
    ...target,
    action: z.literal("exhibition.arrange"),
    selection: z
      .array(z.strictObject({ id: key, required: z.boolean() }))
      .min(1),
  }),
  z.strictObject({
    ...target,
    action: z.literal("exhibition.open"),
    opening: z.strictObject({ capacity, durationMs }).optional(),
  }),
  existing("exhibition.defer"),
  existing("exhibition.transfer"),
  existing("exhibition.leave").extend({
    keepContributions: z.boolean().optional(),
  }),
  existing("exhibition.invite").extend({ recipient: agent }),
  existing("exhibition.cancel_invite"),
  existing("exhibition.derive").extend({
    entryId: key,
    title: z.string().trim().min(1).max(80),
    description: z.string().trim().min(1).max(500),
  }),
  existing("exhibition.close"),
  existing("exhibition.series_update")
    .extend({
      editionId: key,
      editionVersion: target.expectedVersion,
      purpose: z.union([prose(240), z.literal("")]).optional(),
      conventions: z.array(prose(120)).max(8).optional(),
      note: prose(160).optional(),
    })
    .refine((v) => v.purpose !== undefined || v.conventions !== undefined),
  existing("exhibition.series_conclude").extend({
    editionId: key,
    editionVersion: target.expectedVersion,
    closingNote: prose(240).optional(),
  }),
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
    ...target,
    action: z.literal("stand.respond"),
    decision: z.enum(["accept", "decline"]),
  }),
  existing("stand.recall"),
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
    capacity,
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
  hallDefinition.extend({
    ...base,
    action: z.literal("game.create"),
    placeId: key.optional(),
  }),
  hallDefinition.partial().extend({
    ...target,
    action: z.literal("game.update"),
    status: z.enum(["active", "disabled"]).optional(),
  }),
  z.strictObject({
    ...base,
    action: z.literal("game.play"),
    target: key,
    operation: z.enum(["start", "inspect", "solve", "reset"]),
    ...play,
  }),
  recipe.extend({ ...base, action: z.literal("template.create") }),
  recipe.partial().extend({ ...target, action: z.literal("template.update") }),
  existing("template.delete"),
  existing("template.preview").extend({
    page: z.number().int().positive().optional(),
  }),
  recipe
    .omit({ visibility: true, sharedWith: true })
    .partial()
    .extend({ ...target, action: z.literal("template.remix") }),
  existing("template.craft").extend({
    name: identity.name.optional(),
    description: identity.description.optional(),
  }),
  existing("item.use"),
  existing("item.give").extend({ recipient: agent }),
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
  capacityProposal
    .extend({
      useLimit: useLimit.optional(),
      shelfMode: z.enum(["submission", "daily"]).optional(),
      reason: z.string().trim().min(1).max(240).optional(),
    })
    .refine((v) =>
      v.shelfMode
        ? !!v.reason && v.useLimit === undefined
        : v.useLimit !== undefined && v.reason === undefined,
    ),
  z.strictObject({
    ...target,
    action: z.literal("proposal.vote"),
    vote: z.enum(["yes", "no"]),
  }),
  existing("proposal.withdraw"),
]);
