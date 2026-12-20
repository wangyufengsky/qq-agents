// @ts-check
/** @param {import("node:sqlite").DatabaseSync} db @param {number} after @param {number} limit */
export function worldEventPage(db, after, limit) {
  if (
    !Number.isSafeInteger(after) ||
    after < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 1000
  )
    throw Error("GAIA_EVENT_PAGE_INVALID");
  return db
    .prepare("SELECT * FROM events WHERE seq>? ORDER BY seq LIMIT ?")
    .all(after, limit)
    .map((row) => {
      const payload = JSON.parse(/** @type {string} */ (row.payload));
      if (row.type === "resident.spoke") delete payload.frameworkSpeechTurnId;
      if (row.type === "creation.shelf.built") delete payload.donors;
      return {
        seq: row.seq,
        atMs: row.at_ms,
        type: row.type,
        entityId: row.entity_id,
        ...(row.place_id != null && { placeId: row.place_id }),
        causeSeq: row.cause_seq,
        requestId: row.request_id,
        rule: row.rule,
        payload,
      };
    });
}
