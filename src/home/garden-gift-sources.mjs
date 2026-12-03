import {
  reconcileBoardWithdrawals,
  worldEvidenceConnection,
} from "../dream/board-history.mjs";
import { gardenEvidenceAllowed } from "../gaia/property-gift-evidence.mjs";

export function gardenGiftSources(runtime, agentId) {
  const db = runtime.memory.db;
  let attached;
  try {
    reconcileBoardWithdrawals(db);
    attached = Boolean(worldEvidenceConnection(db));
  } catch (error) {
    if (error?.message !== "GAIA_HOST_UNAVAILABLE") throw error;
    return [];
  }
  const sources = [];
  const rows = db
    .prepare(
      `SELECT id,agent_id,body,occurred_at,kind,payload FROM events
    WHERE agent_id=? AND (
      (conversation='@garden' AND origin='garden' AND kind IN ('garden.gift','garden.item_gift')) OR
      (conversation='@gaia' AND origin='gaia' AND kind='gaia.experience' AND json_type(payload,'$.propertyGift')='object')
    ) ORDER BY seq DESC`,
    )
    .iterate(agentId);
  for (const row of rows) {
    if (!gardenEvidenceAllowed(db, row, attached)) continue;
    sources.push({ evidenceId: row.id, text: row.body, at: row.occurred_at });
    if (sources.length === 12) break;
  }
  return sources;
}
