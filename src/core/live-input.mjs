// @ts-check
import { hasRecallNotice } from "../memory/recalls.mjs";
import {
  inputBelongsToScope,
  inputScope,
  isLogicalImportInput,
} from "../memory/input-state.mjs";
// Recall notices are append-only. The original row keeps status=observed;
// consult its scoped notice links whenever live input is used as authority.
/** @param {any} runtime @param {string} agentId @param {string} conversation @param {string} id */
export function recordedInput(runtime, agentId, conversation, id) {
  const a = runtime.agent(agentId),
    db = runtime.memory.bind(a.id).db;
  if (!a.connectionId) return null;
  const row = db
    .prepare(
      "SELECT * FROM events WHERE agent_id=? AND id=? AND conversation=? AND connection_id=?",
    )
    .get(a.id, id, conversation, a.connectionId);
  if (
    !row ||
    row.kind !== "message.received" ||
    row.direction !== "in" ||
    row.origin !== "live" ||
    row.status === "recalled" ||
    JSON.parse(row.payload).trustedInput !== true
  )
    return null;
  return hasRecallNotice(db, row) ? null : row;
}

/** @param {any} runtime @param {string} agentId @param {string} conversation @param {string} id */
export function liveInput(runtime, agentId, conversation, id) {
  const row = recordedInput(runtime, agentId, conversation, id);
  const db = runtime.memory.bind(agentId).db;
  return row &&
    inputBelongsToScope(
      row,
      JSON.parse(inputScope(runtime, { agentId, conversation })),
      db,
    ) &&
    !isLogicalImportInput(db, id)
    ? row
    : null;
}
