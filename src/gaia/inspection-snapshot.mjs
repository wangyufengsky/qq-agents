// @ts-check
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

/** @param {string} file */
function revision(file) {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw Error("GAIA_DATABASE_INCOMPATIBLE");
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs];
}

/** SQLite can create or update sidecars even when opened read-only. Take the
 * database and committed WAL together without letting SQLite open the source.
 * Verify that the pair stayed still across the copy; the copied WAL recovers
 * on the private filesystem, with its own shared-memory file.
 * @param {string} file */
export function copyInspectionSnapshot(file) {
  if (!revision(file)) throw Error("GAIA_NOT_INITIALIZED");
  const main = fs.realpathSync(file);
  const files = [main, main + "-wal", main + "-journal"];
  for (let attempt = 0; attempt < 5; attempt++) {
    const before = files.map(revision);
    if (!before[0]) throw Error("GAIA_NOT_INITIALIZED");
    const directory = fs.mkdtempSync(path.join(tmpdir(), "gaia-inspection-"));
    const close = () => fs.rmSync(directory, { recursive: true, force: true });
    let stable = false;
    try {
      for (const [index, source] of files.entries())
        if (before[index])
          fs.copyFileSync(
            source,
            path.join(directory, path.basename(source)),
            fs.constants.COPYFILE_FICLONE,
          );
      stable = isDeepStrictEqual(before, files.map(revision));
      if (stable)
        return { file: path.join(directory, path.basename(main)), close };
    } catch (error) {
      // A checkpoint may remove a sidecar between stat and copy. Only retry
      // when the source actually changed; surface other I/O failures.
      if (
        !(
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "ENOENT"
        ) ||
        isDeepStrictEqual(before, files.map(revision))
      )
        throw error;
    } finally {
      if (!stable) close();
    }
  }
  throw Error("DATABASE_UNAVAILABLE");
}

/** @template T @param {string} file @param {(db:DatabaseSync)=>T} read */
export function readInspectionSnapshot(file, read) {
  const snapshot = copyInspectionSnapshot(file);
  try {
    const db = new DatabaseSync(snapshot.file, { readOnly: true });
    try {
      return read(db);
    } finally {
      db.close();
    }
  } finally {
    snapshot.close();
  }
}
