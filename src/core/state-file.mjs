// @ts-check
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
/** @param {string} directory */
export function syncDirectory(directory) {
  let fd;
  try {
    fd = fs.openSync(directory, "r");
    fs.fsyncSync(fd);
  } catch (error) {
    // Windows does not expose directory fsync through Node. File contents are
    // still flushed before replacement; unknown failures stop the transaction.
    if (
      process.platform !== "win32" ||
      !["EPERM", "EACCES", "EINVAL", "EISDIR", "EBADF"].includes(
        /** @type {NodeJS.ErrnoException} */ (error).code ?? "",
      )
    )
      throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
/** @param {string} file @param {unknown} value */
export function writeState(file, value) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    const fd = fs.openSync(tmp, "r+");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    syncDirectory(path.dirname(file));
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
/** @param {string} file */
export function readState(file) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size > 65536)
    throw Error("UPDATE_STATE_INVALID");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
