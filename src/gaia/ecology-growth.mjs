// @ts-check

/** Commit one completed plant deadline inside the kernel's ordered writer batch.
 * The rule supplies the transition and public/participant fact projection.
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {{id:string, entityId:string, state?:Record<string,unknown>, replace?:boolean}} mutation
 * @param {(version:number|undefined)=>number} emit
 */
export function completeGrowth(
  db,
  { id, entityId, state, replace = false },
  emit,
) {
  if (!db.isTransaction) throw Error("GAIA_RULE_STATE_INVALID");
  const removed = db
    .prepare(
      "DELETE FROM scheduled_rules WHERE id=? AND entity_id=? AND growth_source IS NOT NULL",
    )
    .run(id, entityId);
  if (!removed.changes) throw Error("GAIA_RULE_STATE_INVALID");
  let version;
  if (state) {
    const changed = db
      .prepare(
        `
      UPDATE entities SET state=CASE WHEN ? THEN json(?) ELSE json_patch(state,json(?)) END,
        version=version+1 WHERE id=? RETURNING version
    `,
      )
      .get(
        Number(replace),
        JSON.stringify(state),
        JSON.stringify(state),
        entityId,
      );
    if (!changed) throw Error("GAIA_RULE_STATE_INVALID");
    version = Number(changed.version);
  }
  return emit(version);
}
