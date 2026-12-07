// @ts-check

/** @type {Record<string,string>} */
export const evidenceColumns = {
  events: "payload",
  diaries: "metadata",
  work_notes: "value",
  intentions: "value",
  self_candidates: "value",
};

/** Collect evidence IDs from stored events, diaries and mind records.
 * @param {any} value @returns {string[]} */
export function referencedEvidence(value) {
  const array = (/** @type {any} */ items) =>
    Array.isArray(items) ? items : [];
  return [
    ...array(value?.evidence),
    ...array(value?.counterEvidence),
    ...array(value?.app?.evidence),
    ...array(value?.eventIds),
    value?.rootEventId,
    value?.sourceEventId,
    value?.confirmedEventId,
    value?.source?.eventId,
    value?.app?.source?.eventId,
    ...array(value?.sources).flatMap((source) => [
      source?.eventId,
      source?.sourceEventId,
      source?.recordId,
    ]),
    ...array(value?.evidenceSnapshot?.references).map(
      (reference) => reference?.id,
    ),
    ...array(value?.counterEvidenceSnapshot?.references).map(
      (reference) => reference?.id,
    ),
  ].filter((id) => typeof id === "string");
}
