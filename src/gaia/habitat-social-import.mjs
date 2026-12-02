// @ts-check
import { isDeepStrictEqual } from "node:util";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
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
  return withImmediateTransaction(candidate, () => {
    migrateHomeSocial(candidate, { seed: false });
    /** @type {Record<string,number>} */
    const counts = {};
    for (const [source, target] of tables) {
      const origin =
        memory?.prepare("SELECT name FROM pragma_table_info(?)").all(source) ??
        [];
      if (!origin.length) continue;
      const allowed = candidate
        .prepare("SELECT name FROM pragma_table_info(?)")
        .all(target);
      const fields = origin.map(({ name }) => String(name));
      if (
        fields.some((name) => !allowed.some((column) => column.name === name))
      )
        throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
      // sqlite_schema is source data. Quote identifiers even after matching them to
      // columns in the target that was created by our own schema.
      const columns = fields
        .map((field) => '"' + field.replaceAll('"', '""') + '"')
        .join(",");
      const order = fields.map((_, i) => i + 1).join(",");
      const rows =
        memory
          ?.prepare(`SELECT ${columns} FROM ${source} ORDER BY ${order}`)
          .all() ?? [];
      const insert = candidate.prepare(
        `INSERT OR IGNORE INTO ${target}(${columns}) VALUES(${fields.map(() => "?").join(",")})`,
      );
      for (const row of rows) insert.run(...fields.map((field) => row[field]));
      const stored = candidate
        .prepare(`SELECT ${columns} FROM ${target} ORDER BY ${order}`)
        .all();
      if (!isDeepStrictEqual(rows, stored))
        throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
      counts[target] = rows.length;
    }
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
