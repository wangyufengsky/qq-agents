// @ts-check
import { propertyGiftRef } from "../gaia/property-gift-evidence.mjs";

/**
 * Only events archived through the Gaia presentation receipt may serve as a
 * firsthand observation. The scope by itself could also hold internal logs.
 * @param {{kind?:unknown,origin?:unknown,conversation?:unknown,direction?:unknown,status?:unknown}} row
 */
export function isWorldExperience(row) {
  return (
    row.kind === "gaia.experience" &&
    row.origin === "gaia" &&
    row.conversation === "@gaia" &&
    row.direction === "internal" &&
    row.status === "observed"
  );
}

/** @param {{kind?:string,body:string}} row @param {any} payload */
export function experienceBody(row, payload) {
  if (
    row.kind === "gaia.experience" &&
    payload.tool === "gaia_observe" &&
    payload.objects?.length === 0
  )
    return row.body.replace(
      "看见：没有可见物件。",
      "这次观察没有保存物件详情。",
    );
  return row.body;
}

/** @param {any} payload */
export function worldExperienceRoots(payload) {
  const { worldId, facts, eventSeq, status, gardenCareFact } = payload ?? {};
  if (typeof worldId !== "string" || !/^[a-f0-9-]{36}$/i.test(worldId))
    return [];
  const gift = propertyGiftRef(payload.propertyGift);
  if (gift)
    return [
      gift.eventSeq
        ? `gaia:${worldId}:${gift.eventSeq}`
        : `gaia:${worldId}:property:${gift.kind}:${gift.id}`,
    ];
  const social = worldExperienceSocietySource(payload);
  if (social && positiveSequence(social.rootSeq))
    return [`gaia:${worldId}:${social.rootSeq}`];
  if (status === "rejected") return [];
  if (
    Array.isArray(payload.sights) &&
    /^[a-f0-9]{64}$/.test(payload.observationId)
  )
    return [`gaia:${worldId}:observation:${payload.observationId}`];
  if (positiveSequence(gardenCareFact?.id))
    return [`gaia:${worldId}:garden:${gardenCareFact.id}`];
  /** @type {unknown[]} */
  const refs = [eventSeq];
  if (Array.isArray(facts))
    for (const fact of facts.slice(0, 12)) refs.push(fact?.seq);
  return [
    ...new Set(
      refs.filter(
        (seq) =>
          typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0,
      ),
    ),
  ].map((seq) => `gaia:${worldId}:${seq}`);
}

/** @param {{db:import("node:sqlite").DatabaseSync,agentId:string}} memory */
export function hasWorldExperience(memory) {
  return Boolean(
    memory.db
      .prepare(
        `SELECT 1 FROM events WHERE agent_id=? AND conversation='@gaia'
      AND kind='gaia.experience' AND origin='gaia' AND direction='internal' AND status='observed' LIMIT 1`,
      )
      .get(memory.agentId),
  );
}

/** @param {unknown} value */
function positiveSequence(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** @typedef {{seq:number,rootSeq:number,atMs:number,type:string,relation:"public"|"participant",entityId?:string,placeId?:string,causeSeq?:number}} SocietyFact */

/** @param {any} input @returns {SocietyFact|undefined} */
export function societyFact(input) {
  if (
    !input ||
    !positiveSequence(input.seq) ||
    !positiveSequence(input.rootSeq) ||
    input.rootSeq > input.seq ||
    (input.relation !== "public" && input.relation !== "participant") ||
    !Number.isSafeInteger(input.atMs) ||
    input.atMs < 0 ||
    typeof input.type !== "string" ||
    !/^[a-z][a-z0-9_.-]{1,79}$/.test(input.type)
  )
    return undefined;
  return {
    seq: input.seq,
    rootSeq: input.rootSeq,
    atMs: input.atMs,
    type: input.type,
    relation: input.relation,
    ...(typeof input.entityId === "string" && { entityId: input.entityId }),
    ...(typeof input.placeId === "string" && { placeId: input.placeId }),
    ...(positiveSequence(input.causeSeq) && { causeSeq: input.causeSeq }),
  };
}

/** @param {any} payload */
export function worldExperienceSocietySource(payload) {
  return societyFact(payload?.societyFact ?? payload?.objectSource);
}

/** @param {SocietyFact|undefined} current @param {SocietyFact} seen */
function sameEvidence(current, seen) {
  return (
    current?.seq === seen.seq &&
    current.rootSeq === seen.rootSeq &&
    current.type === seen.type &&
    current.atMs === seen.atMs &&
    current.causeSeq === seen.causeSeq &&
    (current.relation === seen.relation ||
      (seen.relation === "public" && current.relation === "participant")) &&
    current.placeId === seen.placeId &&
    (current.entityId === seen.entityId ||
      // Earlier confirmed subworld receipts stored a source key that is now withheld.
      (current.type === "creation.subworld.observed" &&
        current.entityId === undefined))
  );
}

/** @param {any} runtime @param {string} agentId @param {unknown} worldId @param {SocietyFact} seen
 * @param {{agentId:string,conversation:string}} [ctx] */
export function currentSocietyFact(runtime, agentId, worldId, seen, ctx) {
  try {
    const world = runtime.gaia?.boundWorld(agentId);
    if (
      !world ||
      typeof worldId !== "string" ||
      world.db.prepare("SELECT id FROM world").get()?.id !== worldId
    )
      return false;
    const result = runtime.gaia.societyEventsFor(agentId, seen.seq - 1, 1, ctx);
    return sameEvidence(societyFact(result.events[0]), seen);
  } catch {
    // An inaccessible, withdrawn or inoperative authority cannot prove a visible fact.
    return false;
  }
}

/**
 * An already delivered native work can be recalled away from Gaia while its
 * historical audience and the resident's durable identity still match.
 * @param {any} runtime @param {string} agentId @param {any} payload
 */
export function confirmedWorkSource(runtime, agentId, payload) {
  try {
    const generation = runtime.home.generation(agentId);
    return runtime.gaia.readHistory(
      (/** @type {import("node:sqlite").DatabaseSync} */ db) =>
        workSourceIn(db, "main", agentId, generation, payload),
    );
  } catch {
    return false;
  }
}

/** @param {import("node:sqlite").DatabaseSync} db @param {"main"|"gaia_evidence"} schema
 * @param {string} agentId @param {string} generation @param {any} payload */
export function workSourceIn(db, schema, agentId, generation, payload) {
  const { worldId, observedAvatarId, object, placeId } = payload;
  const seen = societyFact(payload.objectSource);
  if (
    !seen?.entityId ||
    seen.entityId !== object?.id ||
    typeof worldId !== "string" ||
    typeof placeId !== "string" ||
    typeof observedAvatarId !== "string"
  )
    return false;
  if (seen.type === "creation.item.displayed") {
    if (seen.relation !== "participant" || seen.placeId) return false;
  } else if (
    !["creation.item.planted", "society.item.placed"].includes(seen.type) ||
    !seen.placeId ||
    seen.placeId !== placeId
  )
    return false;
  const row = db
    .prepare(
      `
          SELECT e.seq,e.at_ms AS atMs,e.type,a.target AS entityId,
            a.public_place AS placeId,e.cause_seq AS causeSeq,a.root_seq AS rootSeq,
            CASE WHEN m.avatar IS NULL THEN 'public' ELSE 'participant' END AS relation
          FROM ${schema}.events e JOIN ${schema}.society_event_audiences a ON a.seq=e.seq
          JOIN ${schema}.events root ON root.seq=a.root_seq
          JOIN ${schema}.world w ON w.id=:worldId
          JOIN ${schema}.avatars v ON v.agent_id=:agentId AND v.entity_id=:avatarId AND v.generation=:generation
          LEFT JOIN ${schema}.events cause ON cause.seq=e.cause_seq
          LEFT JOIN ${schema}.places p ON p.id=a.public_place
          LEFT JOIN ${schema}.society_event_members m ON m.seq=e.seq AND m.avatar=v.entity_id
          WHERE e.seq=:seq AND (e.cause_seq IS NULL OR cause.seq IS NOT NULL)
          AND ((a.public_place IS NULL AND m.avatar IS NOT NULL AND v.room_id=:placeId) OR p.access='public')
        `,
    )
    .get({
      worldId,
      agentId,
      avatarId: observedAvatarId,
      placeId,
      generation,
      seq: seen.seq,
    });
  return sameEvidence(societyFact(row), seen);
}

/** A delivered fact remains part of the resident's history when they
 * leave the location. Later ownership changes and source restrictions still
 * matter. First delivery must continue to use currentSocietyFact.
 * @param {any} runtime @param {string} agentId @param {unknown} worldId
 * @param {SocietyFact} seen @param {unknown} observedAvatarId @param {any} [ctx]
 */
export function confirmedSocietyFact(
  runtime,
  agentId,
  worldId,
  seen,
  observedAvatarId,
  ctx,
) {
  if (
    (seen.relation === "public" && !seen.placeId) ||
    typeof observedAvatarId !== "string" ||
    seen.type.startsWith("creation.subworld.")
  )
    return currentSocietyFact(runtime, agentId, worldId, seen, ctx);

  if (typeof worldId !== "string") return false;
  if (seen.relation === "participant" && runtime.gaia?.boundWorld(agentId))
    return currentSocietyFact(runtime, agentId, worldId, seen, ctx);
  try {
    const generation = runtime.home.generation(agentId);
    return runtime.gaia.readHistory(
      (/** @type {import("node:sqlite").DatabaseSync} */ db) => {
        const current = db
          .prepare(
            `
          SELECT e.seq,e.at_ms AS atMs,e.type,a.target AS entityId,
            a.public_place AS placeId,e.cause_seq AS causeSeq,a.root_seq AS rootSeq,
            CASE WHEN m.avatar IS NULL THEN 'public' ELSE 'participant' END AS relation
          FROM events e JOIN society_event_audiences a ON a.seq=e.seq
          JOIN events root ON root.seq=a.root_seq
          LEFT JOIN places p ON p.id=a.public_place
          JOIN world w ON w.id=?
          JOIN avatars v ON v.agent_id=? AND v.generation=? AND v.entity_id=?
          LEFT JOIN society_event_members m ON m.seq=e.seq AND m.avatar=v.entity_id
          LEFT JOIN events cause ON cause.seq=e.cause_seq
          WHERE e.seq=? AND (m.avatar IS NOT NULL OR p.access='public')
          AND (e.cause_seq IS NULL OR cause.seq IS NOT NULL)
        `,
          )
          .get(worldId, agentId, generation, observedAvatarId, seen.seq);
        return sameEvidence(societyFact(current), seen);
      },
    );
  } catch {
    return false;
  }
}

/** The same source check is used at personal delivery and later when suggesting a partner.
 * @param {any} runtime @param {string} agentId @param {string} worldId @param {SocietyFact | undefined} seen
 * @returns {{agentId:string,generation:string}|undefined} */
export function shelfPartner(runtime, agentId, worldId, seen) {
  if (seen?.type !== "creation.shelf.built" || seen.relation !== "participant")
    return;
  try {
    const generation = runtime.home.generation(agentId);
    const donors = runtime.gaia.readHistory(
      (/** @type {import("node:sqlite").DatabaseSync} */ db) =>
        db
          .prepare(
            `SELECT json_extract(e.payload,'$.donors') AS donors
         FROM events e JOIN society_event_audiences a ON e.seq=a.seq
         WHERE e.seq=? AND a.root_seq=? AND e.type='creation.shelf.built'
           AND EXISTS (SELECT 1 FROM world WHERE id=?)`,
          )
          .get(seen.seq, seen.rootSeq, worldId)?.donors,
    );
    if (typeof donors !== "string") return;
    const paid = JSON.parse(donors);
    if (
      !Array.isArray(paid) ||
      paid.length !== 2 ||
      !paid.some((x) => x?.agentId === agentId && x.generation === generation)
    )
      return;
    const peer = paid.find((x) => x?.agentId !== agentId);
    if (
      typeof peer?.agentId === "string" &&
      typeof peer.generation === "string"
    )
      return { agentId: peer.agentId, generation: peer.generation };
  } catch {
    // Missing attribution must not make a previously delivered fact unreadable.
  }
}

/** Read the exact committed care fact under the original role's identity.
 * @param {any} runtime @param {string} agentId @param {unknown} id @param {unknown} worldId */
export function gardenCareFact(runtime, agentId, id, worldId) {
  if (
    typeof id !== "number" ||
    !positiveSequence(id) ||
    typeof worldId !== "string"
  )
    return undefined;
  const generation = runtime.home.generation(agentId);
  const row = runtime.gaia.readHistory(
    (/** @type {import("node:sqlite").DatabaseSync} */ db) =>
      db
        .prepare(
          `SELECT clock, plants FROM history_garden_facts
     WHERE EXISTS(SELECT 1 FROM world WHERE id=?) AND id=? AND type='water' AND source='action' AND actor_kind='agent'
       AND actor_id=? AND json_extract(detail,'$.actorGeneration')=?`,
        )
        .get(worldId, id, agentId, generation),
  );
  if (!row || row.clock == null) return undefined;
  const [plant] = JSON.parse(row.plants);
  if (
    !plant ||
    !Number.isInteger(plant.plot) ||
    typeof plant.plantId !== "string"
  )
    return undefined;
  return {
    id,
    generation,
    activeMs: Number(row.clock),
    plot: plant.plot,
    plantId: plant.plantId,
    name:
      typeof plant.name === "string"
        ? [...plant.name.trim()]
            .slice(0, 60)
            .map((character) => {
              const code = character.charCodeAt(0);
              return code < 32 || code === 127 ? " " : character;
            })
            .join("")
            .trim()
        : undefined,
  };
}

/** @param {any} runtime @param {string} agentId @param {any} seen @param {unknown} worldId */
export function currentGardenCareFact(runtime, agentId, seen, worldId) {
  try {
    const current = gardenCareFact(runtime, agentId, seen?.id, worldId);
    return (
      !!current &&
      current.generation === seen.generation &&
      current.activeMs === seen.activeMs &&
      current.plot === seen.plot &&
      current.plantId === seen.plantId &&
      current.name === seen.name
    );
  } catch {
    return false;
  }
}
