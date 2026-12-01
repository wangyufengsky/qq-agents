// @ts-check

const denied = () => Error("GAIA_TARGET_UNAVAILABLE");
const policyDenials = new Set([
  "AUDIENCE_DENIED",
  "HOME_ROOM_NOT_FOUND",
  "IDENTITY_DENIED",
  "PAUSED",
  "VISIT_CLOSED",
]);

/**
 * Check only the layout portion of an existing visit. The social service is
 * still the authority for policy, revocation, TTL and generation validation.
 * @param {any} runtime @param {string} guestId @param {string} visitId @param {string} ownerId
 */
export function assertHabitatVisitGrant(runtime, guestId, visitId, ownerId) {
  const social = runtime.home.social;
  try {
    const guest = social.identity(guestId);
    const { visit, grant, scope, host } = social.assertGrant(
      guest,
      visitId,
      runtime.now(),
    );
    if (
      visit.guest_generation !== guest.generation ||
      host.agentId !== ownerId ||
      !scope.includes("layout")
    )
      throw denied();
    return {
      visitId,
      ownerAgentId: host.agentId,
      ownerGeneration: host.generation,
      guestAgentId: guestId,
      guestGeneration: guest.generation,
      grantRevision: grant.revision,
    };
  } catch (error) {
    if (policyDenials.has(/** @type {Error} */ (error).message))
      throw Error("GAIA_TARGET_UNAVAILABLE", { cause: error });
    throw error;
  }
}

/** @param {any} runtime @param {string} guestId */
export function habitatVisitGrants(runtime, guestId) {
  const generation = runtime.home.generation(guestId);
  const candidates = runtime.memory.db
    .prepare(
      "SELECT id,host_agent_id FROM home_social_visits WHERE guest_generation=? AND status='active' ORDER BY id",
    )
    .all(generation);
  return candidates.flatMap(
    (/** @type {{id:string,host_agent_id:string}} */ row) => {
      try {
        return [
          assertHabitatVisitGrant(runtime, guestId, row.id, row.host_agent_id),
        ];
      } catch (error) {
        if (/** @type {Error} */ (error).message === "GAIA_TARGET_UNAVAILABLE")
          return [];
        throw error;
      }
    },
  );
}

/**
 * The legacy store grants or revokes layout access first. Hold its writer
 * lock while the synchronous Gaia action commits, in Psyche → Gaia order.
 * The local receipt confirms authorization, while the Gaia action ledger
 * remains the source for the actual result. A later read still checks access.
 * @template T
 * @param {any} runtime @param {string} guestId @param {string} visitId @param {string} ownerId
 * @param {(grant:ReturnType<typeof assertHabitatVisitGrant>)=>T} call
 * @param {string} [requestId]
 */
export function withHabitatVisitGrant(
  runtime,
  guestId,
  visitId,
  ownerId,
  call,
  requestId,
) {
  return /** @type {T} */ (
    runtime.memory.transaction(() => {
      const current = assertHabitatVisitGrant(
        runtime,
        guestId,
        visitId,
        ownerId,
      );
      if (requestId !== undefined) {
        const db = runtime.memory.db;
        db.exec(`
        CREATE TABLE IF NOT EXISTS habitat_visit_authorizations(
          guest_generation TEXT NOT NULL,request_id TEXT NOT NULL,
          visit_id TEXT NOT NULL,owner_generation TEXT NOT NULL,
          grant_revision INTEGER NOT NULL,authorized_at INTEGER NOT NULL,
          PRIMARY KEY(guest_generation,request_id)
        )`);
        const prior = db
          .prepare(
            `
        SELECT visit_id,owner_generation FROM habitat_visit_authorizations
        WHERE guest_generation=? AND request_id=?
      `,
          )
          .get(current.guestGeneration, requestId);
        if (
          prior &&
          (prior.visit_id !== visitId ||
            prior.owner_generation !== current.ownerGeneration)
        )
          throw Error("GAIA_REQUEST_CONFLICT");
        if (!prior)
          db.prepare(
            "INSERT INTO habitat_visit_authorizations VALUES(?,?,?,?,?,?)",
          ).run(
            current.guestGeneration,
            requestId,
            visitId,
            current.ownerGeneration,
            current.grantRevision,
            runtime.now(),
          );
      }
      return call(current);
    })
  );
}
