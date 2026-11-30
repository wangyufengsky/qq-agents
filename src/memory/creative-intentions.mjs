// @ts-check
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { prepared } from "../core/recall-boundary.mjs";

/** @typedef {ReturnType<import("./store.mjs").MemoryStore["bind"]>} Memory */
/** @typedef {{dreamId:string,index:number}} Inspiration */
/** @typedef {"idea"|"active"|"paused"|"abandoned"} Status */
/** @typedef {{id:string,title:string,why:string,status:Status,inspiration?:Inspiration,projectId?:string,revision:number,createdAt:number,updatedAt:number}} CreativeIntention */
/** @typedef {{writtenIn:string,now:number}} WriteContext */

const titleText = z.string().trim().min(1).max(60);
const reasonText = z.string().trim().min(1).max(300);
const inspirationRef = z.strictObject({
  dreamId: z.string().min(1),
  index: z.number().int().min(0).max(2),
});
const storedRecord = z.strictObject({
  id: z.uuid(),
  title: titleText,
  why: reasonText,
  status: z.enum(["idea", "active", "paused", "abandoned"]),
  inspiration: inspirationRef.optional(),
  projectId: z.uuid().optional(),
  revision: z.number().int().positive(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

/** @param {Memory} memory @param {string} id @param {unknown} raw */
export function validateRestoredCreativeIntention(memory, id, raw) {
  const result = storedRecord.safeParse(raw);
  if (!result.success || result.data.id !== id)
    throw Error("EXPORT_INTEGRITY_FAILED");
  const { status, projectId } = result.data;
  if (projectId) {
    const project = memory.identity.project(projectId);
    if (!project || status === "idea") throw Error("EXPORT_INTEGRITY_FAILED");
    // Only the administrator's actual personal-to-shared conversion permits
    // an existing link to point at an activity.
    if (
      project.activity &&
      !prepared(
        memory.db,
        `SELECT 1 FROM activity_history WHERE agent_id=? AND project_id=?
         AND json_extract(value,'$.author')='administrator'
         AND json_extract(value,'$.action')='join'
         AND json_extract(value,'$.previousProject.id')=project_id
         AND json_extract(value,'$.previousProject.revision')=revision-1
         AND json_extract(value,'$.previousProject.activity') IS NULL LIMIT 1`,
      ).get(memory.agentId, projectId)
    )
      throw Error("EXPORT_INTEGRITY_FAILED");
  } else if (status === "active") {
    throw Error("EXPORT_INTEGRITY_FAILED");
  }
}

/** @param {Memory} memory @param {string} id */
function storedIntention(memory, id) {
  const row = prepared(
    memory.db,
    "SELECT value FROM creative_intentions WHERE agent_id=? AND id=?",
  ).get(memory.agentId, id);
  return row
    ? /** @type {CreativeIntention} */ (JSON.parse(String(row.value)))
    : null;
}

/** @param {Memory} memory @param {Inspiration} inspiration */
function availableInspiration(memory, { dreamId, index }) {
  if (!Number.isSafeInteger(index) || index < 0 || index > 2) return false;
  const dream = prepared(
    memory.db,
    "SELECT inspirations_json FROM imaginative_dreams WHERE agent_id=? AND dream_id=? AND fictional=1",
  ).get(memory.agentId, dreamId);
  if (!dream) return false;
  const entries = JSON.parse(String(dream.inspirations_json));
  return Array.isArray(entries) && entries[index]?.kind === "project";
}

/** @param {Memory} memory @param {CreativeIntention} intention */
function projectIntention(memory, intention) {
  const { inspiration, projectId, ...record } = intention;
  const project = projectId && memory.identity.project(projectId);
  const personalStatus = !project?.activity && project?.status;
  const status =
    personalStatus === "done"
      ? /** @type {const} */ ("completed")
      : personalStatus === "dropped"
        ? /** @type {const} */ ("abandoned")
        : personalStatus === "paused"
          ? /** @type {const} */ ("paused")
          : personalStatus === "active"
            ? /** @type {const} */ ("active")
            : record.status;
  return {
    ...record,
    status,
    ...(project && { projectId }),
    ...(project?.activity && { sharedActivity: true }),
    ...(inspiration &&
      (availableInspiration(memory, inspiration)
        ? { inspiration }
        : { inspirationAvailable: false })),
  };
}

/** @param {Memory} memory */
export function listCreativeIntentions(memory) {
  return prepared(
    memory.db,
    `SELECT value FROM creative_intentions WHERE agent_id=?
     ORDER BY json_extract(value,'$.updatedAt') DESC, rowid DESC`,
  )
    .all(memory.agentId)
    .map((/** @type {{value:string}} */ { value }) =>
      projectIntention(memory, JSON.parse(value)),
    );
}

/** @param {Memory} memory @param {{title:string,why:string,inspiration?:Inspiration}} args @param {WriteContext} context */
export function saveCreativeIntention(
  memory,
  { title, why, inspiration },
  { now },
) {
  if (!titleText.safeParse(title).success || !reasonText.safeParse(why).success)
    throw Error("INVALID_PROJECT");
  if (inspiration && !inspirationRef.safeParse(inspiration).success)
    throw Error("INVALID_PROJECT");
  return memory.store.transaction(() => {
    if (inspiration) {
      if (!availableInspiration(memory, inspiration))
        throw Error("RECORD_NOT_FOUND");
      const row = prepared(
        memory.db,
        `SELECT value FROM creative_intentions WHERE agent_id=?
         AND json_extract(value,'$.inspiration.dreamId')=?
         AND json_extract(value,'$.inspiration.index')=?`,
      ).get(memory.agentId, inspiration.dreamId, inspiration.index);
      if (row) return projectIntention(memory, JSON.parse(String(row.value)));
    }
    /** @type {CreativeIntention} */
    const record = {
      id: randomUUID(),
      title: title.trim(),
      why: why.trim(),
      ...(inspiration && {
        inspiration: { dreamId: inspiration.dreamId, index: inspiration.index },
      }),
      status: "idea",
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };
    prepared(memory.db, "INSERT INTO creative_intentions VALUES(?,?,?)").run(
      memory.agentId,
      record.id,
      JSON.stringify(record),
    );
    return record;
  });
}

/** @param {Memory} memory @param {CreativeIntention} record @param {{status:Status,projectId?:string}} next @param {number} now */
function reviseIntention(memory, record, next, now) {
  const revised = {
    ...record,
    ...next,
    revision: record.revision + 1,
    updatedAt: now,
  };
  prepared(
    memory.db,
    "UPDATE creative_intentions SET value=? WHERE agent_id=? AND id=?",
  ).run(JSON.stringify(revised), memory.agentId, record.id);
  return projectIntention(memory, revised);
}

/** @param {Memory} memory @param {{id:string,expectedRevision:number,projectId?:string}} args @param {WriteContext} context */
export function adoptCreativeIntention(
  memory,
  { id, expectedRevision, projectId },
  context,
) {
  return memory.store.transaction(() => {
    const record = storedIntention(memory, id);
    if (!record) throw Error("RECORD_NOT_FOUND");
    // A retried adoption can identify the original project even after pause or closure.
    if (record.projectId) {
      if (projectId && projectId !== record.projectId)
        throw Error("REVISION_CONFLICT");
      return projectIntention(memory, record);
    }
    if (record.revision !== expectedRevision) throw Error("REVISION_CONFLICT");
    if (record.status !== "idea") throw Error("PROJECT_CLOSED");
    if (projectId) {
      const existing = memory.identity.project(projectId);
      if (!existing) throw Error("RECORD_NOT_FOUND");
      if (existing.activity || existing.status !== "active")
        throw Error("INVALID_PROJECT");
      if (
        prepared(
          memory.db,
          "SELECT 1 FROM creative_intentions WHERE agent_id=? AND json_extract(value,'$.projectId')=?",
        ).get(memory.agentId, projectId)
      )
        throw Error("INVALID_PROJECT");
    }
    const project =
      projectId ??
      memory.identity.saveProject(
        /** @type {any} */ ({ title: record.title, why: record.why }),
        context,
      ).id;
    return reviseIntention(
      memory,
      record,
      { status: "active", projectId: project },
      context.now,
    );
  });
}

/** @param {Memory} memory @param {{id:string,expectedRevision:number,status:"active"|"paused"|"abandoned"}} args @param {WriteContext} context */
export function setCreativeIntentionState(
  memory,
  { id, expectedRevision, status },
  context,
) {
  return memory.store.transaction(() => {
    const record = storedIntention(memory, id);
    if (!record) throw Error("RECORD_NOT_FOUND");
    if (record.revision !== expectedRevision) throw Error("REVISION_CONFLICT");
    if (!["active", "paused", "abandoned"].includes(status))
      throw Error("INVALID_PROJECT");
    const current = projectIntention(memory, record);
    if (status === current.status) return current;
    if (["abandoned", "completed"].includes(current.status))
      throw Error("PROJECT_CLOSED");
    const project =
      record.projectId && memory.identity.project(record.projectId);
    if (record.projectId && !project) throw Error("RECORD_NOT_FOUND");
    // A converted activity may have its own participants, actions and turns.
    if (project?.activity)
      return reviseIntention(memory, record, { status }, context.now);
    if (!project) {
      // Resuming a parked idea returns it to the idea list; adoption is explicit.
      const next = status === "active" ? "idea" : status;
      return next === record.status
        ? current
        : reviseIntention(memory, record, { status: next }, context.now);
    }
    memory.identity.saveProject(
      /** @type {any} */ ({
        id: project.id,
        expectedRevision: project.revision,
        status: status === "abandoned" ? "dropped" : status,
        ...(status === "abandoned" && { outcome: "已放弃创作意愿。" }),
        homeSnapshotProvenance: project.homeSnapshotProvenance,
      }),
      context,
    );
    return reviseIntention(memory, record, { status }, context.now);
  });
}
