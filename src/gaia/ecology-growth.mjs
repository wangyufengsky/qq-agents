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

export const STAGE_TRANSITION_RULE = "plant.stage-transition@1";

/** @typedef {{from:string,to:string,delayMs:number}} StageTransition */
/** @typedef {{stage:string,moist:boolean,stageTransitions:StageTransition[]}} StagedPlant */

/** @param {string} entityId @param {StagedPlant} plant @param {number} atMs */
export function stageDeadline(entityId, plant, atMs) {
  const step = plant.stageTransitions.find(({ from }) => from === plant.stage);
  if (!step) return;
  return {
    id: "stage-growth:" + entityId,
    rule: STAGE_TRANSITION_RULE,
    entityId,
    dueMs: atMs + step.delayMs,
  };
}

/** @param {import("./society-state.mjs").State} ctx @param {string} id */
export function settlePlantStage({ db, now: at }, id) {
  const job = db
    .prepare(
      `
    SELECT j.entity_id,j.cause_seq,e.place_id,e.state
    FROM scheduled_rules j JOIN entities e ON e.id=j.entity_id
    WHERE j.id=? AND j.rule=?
  `,
    )
    .get(id, STAGE_TRANSITION_RULE);
  if (!job) throw Error("GAIA_RULE_STATE_INVALID");
  const plant = /** @type {StagedPlant} */ (JSON.parse(String(job.state)));
  const step = plant.stageTransitions.find(({ from }) => from === plant.stage);
  if (!step) throw Error("GAIA_RULE_STATE_INVALID");
  const next = plant.moist ? { ...plant, stage: step.to } : undefined;
  const entityId = String(job.entity_id);
  const seq = completeGrowth(
    db,
    { id, entityId, state: next },
    (entityVersion) => {
      const event = db
        .prepare(
          `
      INSERT INTO events(at_ms,type,entity_id,place_id,cause_seq,rule,payload)
      VALUES(?,?,?,?,?,?,?) RETURNING seq
    `,
        )
        .get(
          at,
          next ? "ecology.plant.grew" : "ecology.plant.growth-blocked",
          entityId,
          job.place_id,
          job.cause_seq,
          STAGE_TRANSITION_RULE,
          JSON.stringify(
            next ? { stage: next.stage, entityVersion } : { reason: "dry" },
          ),
        );
      return Number(event?.seq);
    },
  );
  const due = next && stageDeadline(entityId, next, at);
  if (due)
    db.prepare(
      `
    INSERT INTO scheduled_rules(id,rule,due_ms,entity_id,cause_seq,growth_source)
    VALUES(?,?,?,?,?,'cultivated')
  `,
    ).run(due.id, due.rule, due.dueMs, due.entityId, seq);
}
