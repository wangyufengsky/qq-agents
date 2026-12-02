// @ts-check
import fs from "node:fs";
import path from "node:path";
import { acquireProcessLock } from "../core/process-lifecycle.mjs";
import {
  selectedWorldPaths,
  checkWorldStartup,
  stateFile,
  currentFile,
} from "./generation.mjs";
import { WorldKernel } from "./kernel.mjs";

/** Operator commands can also act on standalone test worlds. An installed
 * world shares the bridge lock and always resolves via its control root.
 * @param {string} directory @param {boolean} [initialize] */
export function openOfflineWorld(directory, initialize = false) {
  let dir = path.resolve(directory);
  if (fs.existsSync(dir)) dir = fs.realpathSync(dir);
  const parent = path.dirname(dir);
  const looksInstalled = (/** @type {string} */ root) =>
    ["config.json", "memory.sqlite", currentFile, "world-generations"].some(
      (name) => fs.existsSync(path.join(root, name)),
    );
  if (
    fs.existsSync(path.join(dir, stateFile)) ||
    fs.existsSync(path.join(parent, stateFile))
  )
    throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
  const root = looksInstalled(dir)
    ? dir
    : path.basename(dir) === "gaia" && looksInstalled(parent)
      ? parent
      : undefined;
  if (!root) {
    if (initialize) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const world = new WorldKernel(path.join(dir, "gaia.sqlite"), {
      create: initialize,
    });
    return { world, close: () => world.close() };
  }
  const lock = acquireProcessLock(root);
  try {
    const active = selectedWorldPaths(root);
    checkWorldStartup(active);
    const world = new WorldKernel(
      path.join(path.dirname(active.config), "gaia", "gaia.sqlite"),
    );
    return {
      world,
      close: () => {
        try {
          world.close();
        } finally {
          lock.release();
        }
      },
    };
  } catch (error) {
    lock.release();
    throw error;
  }
}
