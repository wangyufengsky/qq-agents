// @ts-check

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

/** @param {any} payload */
export function worldExperienceRoots(payload) {
  const { worldId, facts, eventSeq, status } = payload ?? {};
  if (typeof worldId !== "string" || !/^[a-f0-9-]{36}$/i.test(worldId))
    return [];
  const social = societyFact(payload?.societyFact);
  if (social && positiveSequence(social.rootSeq))
    return [`gaia:${worldId}:${social.rootSeq}`];
  if (status === "rejected") return [];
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

/** @param {{config:{gaia?:{enabled:boolean,avatarRoles:string[]}}}} runtime
 * @param {{agentId:string}} ctx */
export function canRecallWorldExperience(runtime, ctx) {
  return (
    !!runtime.config.gaia?.enabled &&
    runtime.config.gaia.avatarRoles.includes(ctx.agentId)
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
    const current = societyFact(result.events[0]);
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
        // Older archived game observations used an external source hash.
        (current.type === "creation.subworld.observed" &&
          current.entityId === undefined))
    );
  } catch {
    // An inaccessible, withdrawn or inoperative authority cannot prove a visible fact.
    return false;
  }
}
