// @ts-check

/** @typedef {import("./source-filter.mjs").SourceRef} SourceRef */
/** @typedef {{source_id:string, source_type:string, source_revision?:number}} EvidenceRef */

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
      const group = groups.get(root.id) ?? { root, evidence: [] };
      group.evidence.push(evidence);
      groups.set(root.id, group);
    }
  }
  return { groups: [...groups.values()], unresolved, mixed, partial };
}
