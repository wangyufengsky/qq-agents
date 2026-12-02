// @ts-check

/** @typedef {import("node:sqlite").DatabaseSync} Db */

/** @param {Db} db */
export function initializeWorldLayouts(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS habitat_scene_layouts(
      scene_key TEXT NOT NULL,
      revision INTEGER NOT NULL,
      layout TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(scene_key,revision)
    );
    CREATE TABLE IF NOT EXISTS habitat_scene_operations(
      scene_key TEXT NOT NULL,
      request_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      result TEXT NOT NULL,
      PRIMARY KEY(scene_key,request_id)
    );
  `);
}

/** @param {Db} db */
export function worldLayoutCommitOptions(db) {
  return {
    /** @param {string} sceneKey @param {{requestId:string}} command @param {{layoutRevision:number}} receipt */
    afterWrite(sceneKey, command, receipt) {
      const placeId = sceneKey === "shared:hall" ? "hall" : "living";
      const payload = {
        sceneKey,
        requestId: command.requestId,
        layoutRevision: receipt.layoutRevision,
      };
      const appended = db
        .prepare(
          `INSERT INTO events(at_ms,type,payload,place_id)
         SELECT logical_ms,'habitat.layout-changed',?,places.id
         FROM world, places WHERE places.id=?`,
        )
        .run(JSON.stringify(payload), placeId);
      if (appended.changes !== 1)
        throw Error("GAIA_HABITAT_LAYOUT_UNAVAILABLE");
    },
  };
}
