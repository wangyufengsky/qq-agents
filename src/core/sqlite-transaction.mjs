// @ts-check
/**
 * Lock before reading versions or cursors so competing connections serialize
 * their decisions. Callbacks finish synchronously inside the writer transaction.
 * @template T
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {()=>T} apply
 * @returns {T}
 */
export function withImmediateTransaction(db, apply) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = apply();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
