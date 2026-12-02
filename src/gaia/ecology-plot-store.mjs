// @ts-check

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {import("../home/garden-service.mjs").Plot} Plot */
/** @typedef {import("../home/garden-rules.mjs").Plant} Plant */

export const cultivatedGardenCommandsSchema = `
CREATE TABLE IF NOT EXISTS ecology_garden_settings(
  id INTEGER PRIMARY KEY CHECK(id=1) REFERENCES ecology_garden(id),
  settings TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ecology_garden_actions(
  seq INTEGER PRIMARY KEY,
  actor_kind TEXT NOT NULL, actor_id TEXT NOT NULL, actor_generation TEXT NOT NULL,
  turn_id TEXT, request_id TEXT NOT NULL, action TEXT NOT NULL, at INTEGER NOT NULL,
  digest TEXT NOT NULL, result TEXT NOT NULL,
  UNIQUE(actor_kind,actor_id,actor_generation,request_id)
);
CREATE INDEX IF NOT EXISTS ecology_garden_actions_turn ON ecology_garden_actions(actor_id,actor_generation,turn_id);
CREATE UNIQUE INDEX IF NOT EXISTS cultivated_plot_occupant ON entities(container_id)
  WHERE kind='cultivated-plant' AND container_id IS NOT NULL;
`;

/** @param {Db} db @returns {(Plot & {entityId:string,version:number,plantVersion:number|null})[]} */
export function readCultivatedPlots(db) {
  const rows = db
    .prepare(
      `
    SELECT plot.id, plot.state, plot.version, plant.state AS plant, plant.version AS plant_version
    FROM entities plot
    LEFT JOIN entities plant ON plant.container_id=plot.id AND plant.kind='cultivated-plant'
    WHERE plot.kind='garden-plot' AND plot.place_id='garden'
    ORDER BY json_extract(plot.state,'$.plot')
  `,
    )
    .all();
  return rows.map((row) => {
    const plot = JSON.parse(String(row.state));
    return {
      id: plot.plot,
      entityId: String(row.id),
      version: Number(row.version),
      sheltered: Boolean(plot.sheltered),
      plant: row.plant === null ? null : JSON.parse(String(row.plant)),
      plantVersion:
        row.plant_version === null ? null : Number(row.plant_version),
    };
  });
}

/**
 * Keep the entity and original reference after an annual crop is harvested
 * or cleared. A new planting in the same plot gets its own distinct ID.
 * @param {Db} db
 * @param {ReturnType<typeof readCultivatedPlots>[number]} before
 * @param {Plot} after
 */
export function updateCultivatedPlot(db, before, after) {
  if (!db.isTransaction || before.id !== after.id)
    throw Error("GAIA_RULE_STATE_INVALID");
  if (before.sheltered !== after.sheltered) {
    const changed = db
      .prepare(
        `
      UPDATE entities SET state=json_set(state,'$.sheltered',json(?)),version=version+1
      WHERE id=? AND kind='garden-plot' AND version=?
    `,
      )
      .run(String(after.sheltered), before.entityId, before.version);
    if (!changed.changes) throw Error("GAIA_VERSION_CONFLICT");
  }
  if (before.plant) {
    const entityId = "garden-plant:" + before.plant.id;
    if (before.plant.id !== after.plant?.id) {
      const changed = db
        .prepare(
          `
        UPDATE entities SET container_id=NULL,version=version+1
        WHERE id=? AND version=? AND container_id=?
      `,
        )
        .run(entityId, before.plantVersion, before.entityId);
      if (!changed.changes) throw Error("GAIA_VERSION_CONFLICT");
      db.prepare(
        "DELETE FROM scheduled_rules WHERE entity_id=? AND growth_source='cultivated'",
      ).run(entityId);
    } else if (JSON.stringify(before.plant) !== JSON.stringify(after.plant)) {
      const changed = db
        .prepare(
          `
        UPDATE entities SET state=?,version=version+1 WHERE id=? AND version=? AND container_id=?
      `,
        )
        .run(
          JSON.stringify(after.plant),
          entityId,
          before.plantVersion,
          before.entityId,
        );
      if (!changed.changes) throw Error("GAIA_VERSION_CONFLICT");
    }
  }
  if (after.plant && after.plant.id !== before.plant?.id)
    db.prepare(
      `
      INSERT INTO entities(id,kind,place_id,version,state,container_id)
      VALUES(?, 'cultivated-plant', 'garden', 1, ?, ?)
    `,
    ).run(
      "garden-plant:" + after.plant.id,
      JSON.stringify(after.plant),
      before.entityId,
    );
}
