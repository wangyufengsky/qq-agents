// @ts-check
import { isDeepStrictEqual } from "node:util";
import { assertKnownSourceTables } from "./habitat-source-check.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Database */
const auxiliary = [
  "board_notes",
  "rumors",
  "almanac",
  "almanac_migration",
  "explorer_editions",
  "story_presets",
  "neighbor_pairs",
  "event_followups",
  "events",
  "mystery_bags",
  "reward_stock",
  "delegations",
  "delegation_requests",
  "delegation_steps",
  "explorer_comparisons",
  "table_followups",
  "memory_coverage",
  "memory_days",
  "memory_returns",
  "memory_followups",
  "gate_history",
];
const known = [
  ...auxiliary,
  "state",
  "weather_seed",
  "days",
  "history_start",
  "facts",
  "plant_archive",
  "journal_reads",
  "actions",
  "ledger",
  "harvests",
  "gifts",
  "items",
  "item_transfers",
  "gift_spend",
  "facilities",
  "table_loans",
].map((name) => "garden_" + name);

/** @param {Database|null} db @param {string} table */
function columns(db, table) {
  return (
    db
      ?.prepare("SELECT name, pk FROM pragma_table_info(?) ORDER BY cid")
      .all(table) ?? []
  );
}

/** @param {Database} db @param {string} table */
function rows(db, table) {
  const query = db.prepare(
    `SELECT rowid AS migration_rowid, * FROM "${table}" ORDER BY rowid`,
  );
  query.setReadBigInts(true);
  return query.all();
}

/** @param {Database|null} memory @param {Database} candidate */
function gardenEvidence(memory, candidate) {
  assertKnownSourceTables(memory, /^garden_/, known);
  return auxiliary.map((name) => {
    const source = "garden_" + name;
    const target = "ecology_" + source;
    const sourceColumns = columns(memory, source);
    const targetColumns = columns(candidate, target);
    if (
      !targetColumns.length ||
      (sourceColumns.length && !isDeepStrictEqual(sourceColumns, targetColumns))
    )
      throw Error("GAIA_GARDEN_AUXILIARY_SCHEMA");
    const actual = rows(candidate, target);
    const initial =
      name === "reward_stock" &&
      actual.length === 1 &&
      actual[0].id === 1n &&
      actual[0].fertilizer_credits === 0n;
    return {
      target,
      actual,
      initial,
      expected:
        memory && sourceColumns.length
          ? rows(memory, source)
          : name === "reward_stock"
            ? [
                Object.assign(Object.create(null), {
                  migration_rowid: 1n,
                  id: 1n,
                  fertilizer_credits: 0n,
                }),
              ]
            : [],
    };
  });
}

/** @param {Database|null} memory @param {Database} candidate */
export function reconcileGardenAuxiliary(memory, candidate) {
  /** @type {Record<string,number>} */
  const counts = {};
  for (const { target, expected, actual } of gardenEvidence(
    memory,
    candidate,
  )) {
    if (!isDeepStrictEqual(expected, actual))
      throw Error("GAIA_GARDEN_AUXILIARY_MISMATCH");
    counts[target] = actual.length;
  }
  return counts;
}

/** @param {Database|null} memory @param {Database} candidate */
export function importGardenAuxiliary(memory, candidate) {
  candidate.exec("SAVEPOINT garden_auxiliary_import");
  try {
    for (const { target, actual, expected, initial } of gardenEvidence(
      memory,
      candidate,
    )) {
      if (isDeepStrictEqual(actual, expected)) continue;
      if (actual.length && !initial)
        throw Error("GAIA_GARDEN_AUXILIARY_MISMATCH");
      if (initial) candidate.exec(`DELETE FROM "${target}" WHERE id=1`);
      for (const { migration_rowid, ...values } of expected) {
        const names = Object.keys(values).map(
          (column) => '"' + column.replaceAll('"', '""') + '"',
        );
        const params = Object.values(values);
        candidate
          .prepare(
            `INSERT INTO "${target}" (rowid,${names.join(",")}) VALUES (${params
              .map(() => "?")
              .concat("?")
              .join(",")})`,
          )
          .run(migration_rowid, ...params);
      }
    }
    reconcileGardenAuxiliary(memory, candidate);
    candidate.exec("RELEASE garden_auxiliary_import");
  } catch (error) {
    candidate.exec("ROLLBACK TO garden_auxiliary_import");
    candidate.exec("RELEASE garden_auxiliary_import");
    throw error;
  }
}
