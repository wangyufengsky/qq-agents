// @ts-check

/** @typedef {import("./source-filter.mjs").SourceRef} SourceRef */
/** @typedef {{source_id:string, source_type:string, source_revision?:number,relation?:string}} EvidenceRef */

/**
 * Resolve the direct evidence already selected for one cognition revision.
 * @param {ReturnType<typeof import("./source-filter.mjs").dreamSources>} sources
 * @param {EvidenceRef[]} refs
 * @param {{allowRoot?:(root:SourceRef)=>boolean}} [options]
 */
export function cognitionEvidenceLineage(sources, refs, { allowRoot } = {}) {
  /** @type {Map<string, {root:SourceRef, evidence:SourceRef[]}>} */
  const groups = new Map();
  /** @type {SourceRef[]} */
  const unresolved = [];
  /** @type {{evidence:SourceRef, roots:SourceRef[]}[]} */
  const mixed = [];
  /** @type {{evidence:SourceRef, roots:SourceRef[]}[]} */
  const partial = [];
  for (const ref of refs) {
    // The current diary does not stand in for an unrecorded historical revision.
    if (ref.source_type === "diary" && !ref.source_revision) continue;
    const trace = sources.readLineage(
      ref.source_id,
      ref.source_revision || undefined,
    );
    if (!trace || trace.source.type !== ref.source_type) continue;
    const { source } = trace;
    const roots = allowRoot ? trace.roots.filter(allowRoot) : trace.roots;
    const incomplete = trace.incomplete || roots.length !== trace.roots.length;
    const evidence = {
      id: source.id,
      type: source.type,
      ...(source.revision && { revision: source.revision }),
    };
    const [root] = roots;
    if (!root) {
      unresolved.push(evidence);
    } else if (incomplete) {
      partial.push({ evidence, roots });
    } else if (roots.length > 1) {
      mixed.push({ evidence, roots });
    } else {
      const group = groups.get(root.key ?? root.id) ?? { root, evidence: [] };
      group.evidence.push(evidence);
      groups.set(root.key ?? root.id, group);
    }
  }
  return { groups: [...groups.values()], unresolved, mixed, partial };
}

/**
 * Compare frozen references in the role's snapshot. A separate, fully traced
 * citation can establish support even when another citation is incomplete.
 * @param {ReturnType<typeof import("./source-filter.mjs").dreamSources>} reader
 * @param {EvidenceRef[]} previous
 * @param {EvidenceRef[]} proposed
 * @param {boolean} personal
 * @param {string} [speaker] Managed speaker reporting their own preference.
 * @returns {"independent"|"baseline"|"same"|"unknown"}
 */
export function cognitionSupport(
  reader,
  previous,
  proposed,
  personal,
  speaker = "",
) {
  const key = (/** @type {EvidenceRef} */ ref) =>
    JSON.stringify([ref.source_id, ref.source_revision ?? 0]);
  const used = new Set(previous.map(key));
  const fresh = proposed.filter((ref) => !used.has(key(ref)));
  if (!fresh.length) return "same";
  // A new first-person diary can record another experience of the same activity.
  if (
    personal &&
    fresh.some(
      (ref) =>
        ref.source_type === "diary" &&
        !previous.some((prior) => prior.source_id === ref.source_id),
    )
  )
    return "independent";
  const known = new Set();
  let comparable = false;
  for (const ref of previous) {
    if (ref.source_type === "diary" && !ref.source_revision) continue;
    const origin = reader.readLineage(
      ref.source_id,
      ref.source_revision || undefined,
    );
    if (!origin) continue;
    comparable ||= !origin.incomplete && origin.roots.length > 0;
    for (const root of origin.roots) known.add(root.key ?? root.id);
  }
  let unknown = false;
  for (const ref of fresh) {
    const origin = reader.readLineage(
      ref.source_id,
      ref.source_revision || undefined,
      !personal,
      speaker,
      ref.relation,
    );
    if (!origin || origin.incomplete || !origin.roots.length) {
      unknown = true;
      continue;
    }
    if (origin.roots.some((root) => !known.has(root.key ?? root.id))) {
      return !previous.length || comparable ? "independent" : "baseline";
    }
  }
  return unknown ? "unknown" : "same";
}
