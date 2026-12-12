// @ts-check
import { initializeDreamPurge } from "../dream/purge.mjs";
import {
  gardenEvidenceAllowed,
  giftExportGeneration,
} from "../gaia/property-gift-evidence.mjs";
import { workSourceIn } from "./world-experience.mjs";

/** @param {Db} db @param {Record<string,unknown>} row @param {boolean} attached */
export function exportEvidenceAllowed(db, row, attached) {
  if (row.kind === "gaia.experience") {
    const payload = JSON.parse(String(row.payload));
    if (payload.objectSource) {
      const agentId = String(row.agent_id);
      const generation = giftExportGeneration(db, agentId, attached);
      return (
        typeof generation === "string" &&
        workSourceIn(db, "gaia_evidence", agentId, generation, payload)
      );
    }
  }
  return gardenEvidenceAllowed(db, row, attached);
}

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @param {Db} db @param {string} agentId
 * @param {(db:Db,row:Record<string,unknown>)=>boolean} allowed */
export function redactExcludedGardenRoots(db, agentId, allowed) {
  // Older snapshots may predate the derived views. Install them only on the
  // private export copy or inside the inline export's rolled-back savepoint.
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE name='dream_privacy_purge_apply' AND type='trigger'",
      )
      .get()
  )
    initializeDreamPurge(db);
  const used = db.prepare(
    `SELECT r.id,r.agent_id,r.kind,r.payload FROM events r WHERE r.agent_id=? AND
      (r.kind IN ('garden.observation','garden.gift','garden.item_gift') OR
      (r.kind='gaia.experience' AND (json_type(r.payload,'$.propertyGift')='object' OR json_type(r.payload,'$.objectSource')='object'))) AND (
      EXISTS(SELECT 1 FROM cognition_evidence e WHERE e.agent_id=r.agent_id AND e.source_id=r.id AND e.source_type='event')
      OR EXISTS(SELECT 1 FROM dream_source_dependencies d WHERE d.agent_id=r.agent_id AND d.parent_id=r.id))`,
  );
  const roots = used
    .all(agentId)
    .filter((row) => !allowed(db, row))
    .map(({ id }) => String(id));
  if (!roots.length) return;
  const redact = db.prepare(
    "INSERT INTO dream_privacy_purge(agent_id,source_id,source_type,source_revision) VALUES(?,?,'event',NULL)",
  );
  for (const id of roots) redact.run(agentId, id);
}

/** Inline exports require temporary redaction. Losing world access must not
 * erase the original evidence and personal derivatives in the live database.
 * @template T @param {Db} db @param {string} agentId @param {boolean} attached @param {()=>T} build */
export function withGardenExportPrivacy(db, agentId, attached, build) {
  db.exec("SAVEPOINT garden_export_privacy");
  try {
    redactExcludedGardenRoots(db, agentId, (db, row) =>
      exportEvidenceAllowed(db, row, attached),
    );
    return build();
  } finally {
    db.exec("ROLLBACK TO garden_export_privacy; RELEASE garden_export_privacy");
  }
}
