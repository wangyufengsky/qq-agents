// @ts-check
import { prepared } from "../core/recall-boundary.mjs";
import {
  cognitionPerspective,
  storedEvidence,
  visibleCognitionEvidence,
} from "./store.mjs";
import { dreamSources, dreamEvidenceId } from "./source-filter.mjs";

const day = 86_400_000;
/** @typedef {{id:string,version:number,content:string,subjectKey:string,confidence:number,epistemicStatus:string,reasons:string[],evidenceIds:string[]}} Review */

/** @param {any} runtime @param {string} agentId @param {import("./source-filter.mjs").Watermarks} limits @returns {Review[]} */
export function deepReviewCandidates(runtime, agentId, limits) {
  const memory = runtime.memory.bind(agentId),
    db = memory.db,
    role = runtime.agent(agentId);
  const now = runtime.now(),
    weekAgo = now - 7 * day;
  const recent = memory.state("@dream-review").items ?? [];
  const reader = dreamSources(
    runtime,
    { agentId, conversation: "@dream" },
    limits,
  );
  const max = Math.min(
    3,
    role.dream.cognitive.maxOpsPerRun,
    role.dream.cognitive.maxEventsPerBatch,
  );
  const count = Number(
    prepared(
      db,
      "SELECT count(*) AS n FROM cognitions WHERE agent_id=? AND content<>'' AND status IN ('active','disputed')",
    ).get(agentId)?.n,
  );
  if (!count) return [];
  // Advance by the number of review slots. A full-window stride can keep
  // selecting the same prefix after its cooldown expires on the next lap.
  const offset = (Math.floor(now / day) * max) % count;
  const rows = /** @type {import("./store.mjs").Cognition[]} */ (
    prepared(
      db,
      "SELECT * FROM cognitions WHERE agent_id=? AND content<>'' AND status IN ('active','disputed') ORDER BY id LIMIT 24 OFFSET ?",
    ).all(agentId, offset)
  );
  if (offset && rows.length < Math.min(24, count))
    rows.push(
      .../** @type {import("./store.mjs").Cognition[]} */ (
        prepared(
          db,
          "SELECT * FROM cognitions WHERE agent_id=? AND content<>'' AND status IN ('active','disputed') ORDER BY id LIMIT ?",
        ).all(agentId, Math.min(24, count) - rows.length)
      ),
    );
  const opponents = prepared(
    db,
    `SELECT other.* FROM cognition_links l
    JOIN cognitions other ON other.agent_id=l.agent_id AND other.id=CASE WHEN l.from_id=$id THEN l.to_id ELSE l.from_id END
    WHERE l.agent_id=$agent AND l.relation='contradicts' AND (l.from_id=$id OR l.to_id=$id)
    AND other.status IN ('active','disputed') AND other.content<>''`,
  );
  /** @param {string} id */
  function hasVisibleConflict(id) {
    for (const other of opponents.iterate({ $id: id, $agent: agentId })) {
      if (visibleCognitionEvidence(db, other, reader.read)) return true;
    }
    return false;
  }
  const candidates = [];
  for (const row of rows) {
    if (
      recent.some(
        (/** @type {{id:string,version:number,at:number}} */ r) =>
          r.id === row.id && r.version === row.version && r.at > weekAgo,
      )
    )
      continue;
    const refs = storedEvidence(db, row);
    if (!refs.length || !visibleCognitionEvidence(db, row, reader.read))
      continue;
    const { personal, speaker } = cognitionPerspective(db, row);
    const history = prepared(
      db,
      `SELECT count(*) AS n,max(created_at) AS last FROM cognition_revisions
      WHERE agent_id=? AND cognition_id=? AND op IN ('REINFORCE','UPDATE')
       AND json_extract(after_json,'$.confidence')>json_extract(before_json,'$.confidence')`,
    ).get(agentId, row.id);
    const reasons = [];
    if (row.status === "disputed" || hasVisibleConflict(row.id))
      reasons.push("证据冲突");
    if (Number(history?.n) >= 3) reasons.push("反复强化");
    if (now - Date.parse(String(history?.last ?? row.created_at)) >= 30 * day)
      reasons.push("长期未验证");
    if (
      refs.slice(0, 8).some((ref) => {
        if (personal && ref.source_type === "diary") return false;
        const t = reader.readLineage(
          ref.source_id,
          ref.source_revision || undefined,
          !personal,
          speaker,
          ref.relation,
        );
        return !t || t.incomplete || !t.roots.length;
      })
    )
      reasons.push("血缘不明");
    if (reasons.length)
      candidates.push({
        id: row.id,
        version: row.version,
        subjectKey: row.subject_key,
        content: row.content,
        confidence: row.confidence,
        epistemicStatus: row.epistemic_status,
        reasons,
        evidenceIds: refs
          .slice(0, 4)
          .map((ref) => dreamEvidenceId(ref.source_id, ref.source_revision)),
      });
  }
  return candidates
    .sort(
      (a, b) =>
        Number(b.reasons.includes("证据冲突")) -
          Number(a.reasons.includes("证据冲突")) ||
        b.reasons.length - a.reasons.length,
    )
    .slice(0, max);
}

/** @param {any} memory @param {Review[]} candidates @param {ReturnType<typeof dreamSources>["read"]} read */
export function reviewStillVisible(memory, candidates, read) {
  const lookup = prepared(
    memory.db,
    `SELECT * FROM cognitions WHERE agent_id=? AND id=? AND version=?
    AND content<>'' AND status IN ('active','disputed')`,
  );
  // Check only the versions already included in the prompt. Rotation and
  // cooldown decide what to select next time, even if midnight passes now.
  return candidates.every(({ id, version }) => {
    const row = /** @type {import("./store.mjs").Cognition|undefined} */ (
      lookup.get(memory.agentId, id, version)
    );
    return row && visibleCognitionEvidence(memory.db, row, read);
  });
}

/** @param {any} memory @param {Review[]} candidates @param {number} now */
export function recordReview(memory, candidates, now) {
  if (!candidates.length) return;
  const previous = memory.state("@dream-review").items ?? [];
  const ids = new Set(candidates.map((row) => row.id));
  memory.setState("@dream-review", {
    items: [
      ...previous.filter(
        (/** @type {{id:string,at:number}} */ row) =>
          row.at > now - 7 * day && !ids.has(row.id),
      ),
      ...candidates.map(({ id, version }) => ({ id, version, at: now })),
    ].slice(-128),
  });
}
