// @ts-check
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { readLegacySharedRows, sharedSourceAtCut } from "./habitat-layout.mjs";
import { initializeWorldLayouts } from "./habitat-scene-store.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */

/**
 * Reads the frozen source pair before opening a transaction on the candidate.
 * The layout and receipt keys are already stable across bridge phases.
 * @param {Db|null} memory @param {Db|null} world @param {Db} candidate
 */
export function importSharedWorldLayouts(memory, world, candidate) {
  const selection = sharedSourceAtCut(memory, world);
  const source = selection.authority === "world" ? world : memory;
  const tables =
    source
      ?.prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('home_layouts','home_operations')",
      )
      .all() ?? [];
  if (
    tables.length === 1 ||
    (!tables.length && selection.authority === "world")
  )
    throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
  const rows =
    source && tables.length
      ? readLegacySharedRows(source)
      : { layouts: [], operations: [] };
  return withImmediateTransaction(candidate, () => {
    initializeWorldLayouts(candidate);
    const insertLayout = candidate.prepare(
      "INSERT OR IGNORE INTO habitat_scene_layouts VALUES(?,?,?,?)",
    );
    const findLayout = candidate.prepare(
      "SELECT layout,created_at FROM habitat_scene_layouts WHERE scene_key=? AND revision=?",
    );
    for (const { scene_key, revision, layout, created_at } of rows.layouts) {
      insertLayout.run(scene_key, revision, layout, created_at);
      const stored = findLayout.get(scene_key, revision);
      if (stored?.layout !== layout || stored?.created_at !== created_at)
        throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
    }
    const insertOperation = candidate.prepare(
      "INSERT OR IGNORE INTO habitat_scene_operations VALUES(?,?,?,?)",
    );
    const findOperation = candidate.prepare(
      "SELECT digest,result FROM habitat_scene_operations WHERE scene_key=? AND request_id=?",
    );
    for (const { scene_key, request_id, digest, result } of rows.operations) {
      insertOperation.run(scene_key, request_id, digest, result);
      const stored = findOperation.get(scene_key, request_id);
      if (stored?.digest !== digest || stored?.result !== result)
        throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
    }
    const count = (/** @type {string} */ table) =>
      candidate
        .prepare(
          `SELECT count(*) AS n FROM ${table} WHERE scene_key IN ('shared:living','shared:hall')`,
        )
        .get()?.n;
    if (
      count("habitat_scene_layouts") !== rows.layouts.length ||
      count("habitat_scene_operations") !== rows.operations.length
    )
      throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
    return {
      ...selection,
      layouts: rows.layouts.length,
      operations: rows.operations.length,
    };
  });
}
