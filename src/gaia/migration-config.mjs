// @ts-check
import fs from "node:fs";
import { openNoFollow } from "../core/no-follow.mjs";
import { parsePersistedConfig } from "../core/config.mjs";

/** @param {string} file */
export function readCutConfig(file) {
  const fd = openNoFollow(file);
  try {
    if (!fs.fstatSync(fd).isFile()) throw Error("CONFIG_READ_FAILED");
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** @param {Buffer} bytes */
export function candidateConfig(bytes) {
  const { input, value, migrationWarnings } = parsePersistedConfig(
    bytes.toString("utf8"),
  );
  if (input.gaia?.version === 1 && migrationWarnings.length === 0) return bytes;
  // Keep explicit persisted fields and omissions outside the compatibility
  // repairs. Materializing runtime defaults here would freeze unrelated policy.
  return Buffer.from(
    JSON.stringify(
      { ...input, gaia: input.gaia?.version === 1 ? input.gaia : value.gaia },
      null,
      2,
    ) + "\n",
  );
}
