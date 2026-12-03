// @ts-check

/**
 * A newer source may contain a table the importer cannot represent.
 * Ignore absent and empty additions, stop before losing real records.
 * @param {import("node:sqlite").DatabaseSync|null} db
 * @param {RegExp} scope @param {string[]} known
 */
export function assertKnownSourceTables(db, scope, known) {
  if (!db) return;
  const names = db
    .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
    .all();
  for (const row of names) {
    const name = String(row.name);
    if (!scope.test(name) || known.includes(name)) continue;
    const table = '"' + name.replaceAll('"', '""') + '"';
    if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get())
      throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
  }
}
