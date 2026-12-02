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

/** Offline domain imports share a writer transaction with their batch marker.
 * Independent callers still obtain the lock before checking any source key.
 * @template T @param {import("node:sqlite").DatabaseSync} db @param {()=>T} apply @returns {T}
 */
export function withImportTransaction(db, apply) {
  return db.isTransaction ? apply() : withImmediateTransaction(db, apply);
}
