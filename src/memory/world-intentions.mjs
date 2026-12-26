// @ts-check
import { randomUUID } from "node:crypto";
import { z } from "zod";

const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
export const worldEventType = z.string().regex(/^[a-z][a-z0-9_.-]{1,79}$/);
export const goalText = z.string().trim().min(1).max(240);
export const intentState = z.enum([
  "active",
  "paused",
  "completed",
  "abandoned",
]);
export const worldMs = z.number().int().nonnegative();
export const planDetails = z
  .strictObject({
    nextStep: goalText.optional(),
    appointmentId: key.optional(),
    placeId: key.optional(),
    fromMs: worldMs.optional(),
    untilMs: worldMs.optional(),
    condition: z.enum(["dry", "rain", "night-ferry", "low-tide"]).optional(),
  })
  .refine(
    (p) => p.untilMs === undefined || p.untilMs > (p.fromMs ?? 0),
    "结束时间须晚于开始时间",
  );
const feedback = z.strictObject({
  requestId: key,
  status: z.enum([
    "succeeded",
    "rejected",
    "running",
    "completed",
    "canceled",
    "interrupted",
  ]),
  eventSeq: z.number().int().positive().optional(),
  activityId: key.optional(),
});
const stored = z.strictObject({
  id: z.uuid(),
  worldId: z.uuid(),
  goal: goalText,
  eventType: worldEventType.optional(),
  plan: planDetails.optional(),
  entityId: key.optional(),
  status: intentState,
  revision: z.number().int().positive(),
  updatedAt: z.number().int().nonnegative(),
  action: feedback.optional(),
  postcard: z
    .strictObject({
      generation: z.string().min(1),
      bottleId: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .optional(),
});

/** @typedef {z.infer<typeof stored>} WorldIntention */
/** @typedef {import("node:sqlite").DatabaseSync} DatabaseSync */
/** @typedef {{agentId:string,db:DatabaseSync,store:{transaction:<T>(fn:()=>T)=>T}}} BoundMemory */

/** @param {string} id @param {unknown} raw */
export function validateRestoredWorldIntention(id, raw) {
  const parsed = stored.safeParse(raw);
  if (!parsed.success || parsed.data.id !== id)
    throw Error("EXPORT_INTEGRITY_FAILED");
  return parsed.data;
}

/** @param {BoundMemory} memory @param {string} worldId @param {number} [limit] */
export function listWorldIntentions(memory, worldId, limit = 100) {
  return memory.db
    .prepare(
      "SELECT value FROM world_intentions WHERE agent_id=? AND json_extract(value,'$.worldId')=? ORDER BY rowid DESC LIMIT ?",
    )
    .all(memory.agentId, worldId, limit)
    .map(({ value }) => stored.parse(JSON.parse(String(value))));
}

/** @param {BoundMemory} memory @param {string} worldId @param {{type:string,legacyEventType?:string,entityId?:string|null,requestId?:string|null,activityId?:string|null,payload?:{activityId?:string}|unknown}} event */
export function matchingWorldIntentions(memory, worldId, event) {
  const { entityId, requestId, type, legacyEventType } = event;
  const raw = event.payload;
  const activityId =
    event.activityId ??
    (raw &&
    typeof raw === "object" &&
    "activityId" in raw &&
    typeof raw.activityId === "string"
      ? raw.activityId
      : undefined);
  return memory.db
    .prepare(
      `SELECT value FROM world_intentions
      WHERE agent_id=? AND json_extract(value,'$.worldId')=?
      AND json_extract(value,'$.status')='active' AND json_extract(value,'$.eventType') IN (?,?)
      AND (json_extract(value,'$.entityId') IS NULL OR json_extract(value,'$.entityId')=?)
      AND (json_extract(value,'$.action.requestId') IS NULL OR json_extract(value,'$.action.requestId')=?
           OR json_extract(value,'$.action.activityId')=?)
      ORDER BY rowid DESC LIMIT 20`,
    )
    .all(
      memory.agentId,
      worldId,
      type,
      legacyEventType ?? null,
      entityId ?? null,
      requestId ?? null,
      activityId ?? null,
    )
    .map(({ value }) => {
      const item = stored.parse(JSON.parse(String(value)));
      return { ...item, requestId: item.action?.requestId };
    });
}

/** @param {BoundMemory} memory @param {string} worldId */
export function activeWorldPlans(memory, worldId) {
  return memory.db
    .prepare(
      `SELECT value FROM world_intentions
  WHERE agent_id=? AND json_extract(value,'$.worldId')=? AND json_extract(value,'$.status')='active'
  AND (json_type(value,'$.plan')='object' OR json_type(value,'$.postcard')='object')`,
    )
    .all(memory.agentId, worldId)
    .map(({ value }) => stored.parse(JSON.parse(String(value))));
}

/** @param {BoundMemory} memory @param {string} worldId @param {string} id */
function get(memory, worldId, id) {
  const row = memory.db
    .prepare(
      "SELECT value FROM world_intentions WHERE agent_id=? AND id=? AND json_extract(value,'$.worldId')=?",
    )
    .get(memory.agentId, id, worldId);
  if (!row) throw Error("GAIA_INTENTION_NOT_FOUND");
  return stored.parse(JSON.parse(String(row.value)));
}

/** @param {BoundMemory} memory @param {string} worldId @param {string} id */
export function readWorldIntention(memory, worldId, id) {
  const intention = get(memory, worldId, id);
  const history = memory.db
    .prepare(
      "SELECT value FROM world_intention_revisions WHERE agent_id=? AND id=? ORDER BY revision DESC LIMIT 30",
    )
    .all(memory.agentId, id)
    .map(({ value }) => stored.parse(JSON.parse(String(value))));
  return { intention, history };
}

/** @param {BoundMemory} memory @param {WorldIntention} value */
function save(memory, value) {
  const canonical = stored.parse(JSON.parse(JSON.stringify(value)));
  const row = JSON.stringify(canonical);
  memory.db
    .prepare(
      "INSERT INTO world_intentions(agent_id,id,value) VALUES(?,?,?) ON CONFLICT(agent_id,id) DO UPDATE SET value=excluded.value",
    )
    .run(memory.agentId, value.id, row);
  memory.db
    .prepare(
      "INSERT INTO world_intention_revisions(agent_id,id,revision,value) VALUES(?,?,?,?)",
    )
    .run(memory.agentId, value.id, value.revision, row);
  return canonical;
}

/** @param {BoundMemory} memory @param {string} worldId @param {Pick<WorldIntention,"goal"|"eventType"|"entityId"|"postcard"|"plan">} proposed @param {number} now */
export function createWorldIntention(memory, worldId, proposed, now) {
  return memory.store.transaction(() =>
    save(memory, {
      id: randomUUID(),
      worldId,
      ...proposed,
      status: "active",
      revision: 1,
      updatedAt: now,
    }),
  );
}

/** @param {BoundMemory} memory @param {string} worldId @param {string} id @param {number} expectedRevision
 * @param {(prior:WorldIntention)=>WorldIntention} revise @param {number} now
 */
export function reviseWorldIntention(
  memory,
  worldId,
  id,
  expectedRevision,
  revise,
  now,
) {
  return memory.store.transaction(() => {
    const prior = get(memory, worldId, id);
    if (prior.revision !== expectedRevision)
      throw Error("GAIA_INTENTION_CONFLICT");
    if (prior.status === "abandoned") throw Error("GAIA_INTENTION_ABANDONED");
    const next = stored.parse(JSON.parse(JSON.stringify(revise(prior))));
    if (JSON.stringify(prior) === JSON.stringify(next)) return prior;
    return save(memory, {
      ...next,
      revision: prior.revision + 1,
      updatedAt: now,
    });
  });
}

/** Advances only already-linked intentions when their role actually receives
 * the terminal action feedback. Replaying an older running receipt can't
 * overwrite the result previously confirmed by the role.
 * @param {BoundMemory} memory @param {string} worldId @param {unknown} receipt @param {number} now
 */
export function recordWorldIntentionFeedback(memory, worldId, receipt, now) {
  const parsed = feedback.safeParse(receipt);
  if (!parsed.success || parsed.data.status === "running") return;
  const action = parsed.data;
  const matches = memory.db
    .prepare(
      `SELECT value FROM world_intentions WHERE agent_id=? AND json_extract(value,'$.worldId')=?
      AND json_extract(value,'$.status')<>'abandoned' AND json_extract(value,'$.action.requestId')=?
      AND json_extract(value,'$.action.status')='running'`,
    )
    .all(memory.agentId, worldId, action.requestId);
  for (const { value } of matches) {
    const prior = stored.parse(JSON.parse(String(value)));
    if (
      prior.action?.activityId &&
      prior.action.activityId !== action.activityId
    )
      continue;
    save(memory, {
      ...prior,
      action,
      revision: prior.revision + 1,
      updatedAt: now,
    });
  }
}
