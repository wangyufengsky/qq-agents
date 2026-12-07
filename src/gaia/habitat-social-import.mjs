// @ts-check
import { isDeepStrictEqual } from "node:util";
import { withImportTransaction } from "../core/sqlite-transaction.mjs";
import { assertKnownSourceTables } from "./habitat-source-check.mjs";
import { initializeWorldResidents } from "./habitat-scene-store.mjs";
import { migrateHomeSocial } from "../home/social-schema.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */

const social = [
  "policy",
  "blocks",
  "invitations",
  "visits",
  "grants",
  "messages",
  "operations",
  "events",
  "read_cursors",
  "usage",
  "contexts",
  "windows",
  "turns",
  "inference_reservations",
  "handoffs",
  "dispatches",
  "outbox",
  "admin_access_audit",
  "recovery_state",
];
const tables = [
  ["home_identities", "habitat_residents"],
  ...social.map((suffix) => [
    `home_social_${suffix}`,
    `habitat_social_${suffix}`,
  ]),
  ["habitat_visit_authorizations", "habitat_visit_grant_receipts"],
];

/** @param {Db|null} memory @param {Db} candidate */
export function importWorldSocial(memory, candidate) {
  return withImportTransaction(candidate, () => {
    initializeWorldResidents(candidate);
    migrateHomeSocial(candidate, { seed: false });
    const records = socialRows(memory, candidate);
    for (const { target, columns, fields, rows } of records) {
      if (!fields.length) continue;
      const insert = candidate.prepare(
        `INSERT OR IGNORE INTO ${target}(${columns}) VALUES(${fields.map(() => "?").join(",")})`,
      );
      for (const row of rows) insert.run(...fields.map((field) => row[field]));
    }
    const counts = checkSocialRows(candidate, records);
    if (
      memory
        ?.prepare("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'")
        .get()
    ) {
      const cursor = memory
        .prepare(
          "SELECT seq FROM sqlite_sequence WHERE name='home_social_events'",
        )
        .get();
      if (cursor) {
        const update = candidate
          .prepare(
            "UPDATE sqlite_sequence SET seq=max(seq,?) WHERE name='habitat_social_events'",
          )
          .run(cursor.seq);
        if (!update.changes)
          candidate
            .prepare(
              "INSERT INTO sqlite_sequence(name,seq) VALUES('habitat_social_events',?)",
            )
            .run(cursor.seq);
      }
    }
    migrateHomeSocial(candidate);
    return counts;
  });
}

/** @param {Db|null} memory @param {Db} candidate */
function socialRows(memory, candidate) {
  assertKnownSourceTables(memory, /^home_social_/, [
    ...tables.map(([source]) => source),
    "home_social_item_proofs",
  ]);
  return tables.map(([source, target]) => {
    const origin =
      memory?.prepare("SELECT name FROM pragma_table_info(?)").all(source) ??
      [];
    const allowed = candidate
      .prepare("SELECT name FROM pragma_table_info(?)")
      .all(target);
    const fields = origin.map(({ name }) => String(name));
    if (
      !allowed.length ||
      fields.some((name) => !allowed.some((column) => column.name === name))
    )
      throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
    const columns = fields
      .map((field) => '"' + field.replaceAll('"', '""') + '"')
      .join(",");
    const order = fields.map((_, i) => i + 1).join(",");
    const rows = fields.length
      ? (memory
          ?.prepare(`SELECT ${columns} FROM ${source} ORDER BY ${order}`)
          .all() ?? [])
      : [];
    return { target, columns, fields, order, rows };
  });
}

/** @param {Db} candidate @param {ReturnType<typeof socialRows>} records */
function checkSocialRows(candidate, records) {
  const singletons = new Set([
    "habitat_social_policy",
    "habitat_social_recovery_state",
  ]);
  return Object.fromEntries(
    records.map(({ target, columns, fields, order, rows }) => {
      if (!fields.length) {
        if (
          !singletons.has(target) &&
          candidate.prepare(`SELECT 1 FROM ${target} LIMIT 1`).get()
        )
          throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
        return [target, 0];
      }
      const stored = candidate
        .prepare(`SELECT ${columns} FROM ${target} ORDER BY ${order}`)
        .all();
      if (!isDeepStrictEqual(rows, stored))
        throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
      return [target, rows.length];
    }),
  );
}

/** @param {Db|null} memory @param {Db} candidate */
export function reconcileWorldSocial(memory, candidate) {
  return checkSocialRows(candidate, socialRows(memory, candidate));
}
