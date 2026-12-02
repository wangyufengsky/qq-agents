// @ts-check
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { acquireProcessLock } from "../core/process-lifecycle.mjs";
import {
  selectedWorldPaths,
  checkWorldStartup,
  stateFile,
  currentFile,
} from "./generation.mjs";
import { registeredWorldId } from "./host-identity.mjs";
import { createCultivatedGardenService } from "./ecology-garden-runtime.mjs";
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
  if (!root && initialize) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = root ? acquireProcessLock(root) : undefined;
  let opened, personalHistory, expectedWorldId;
  try {
    if (root) {
      const active = selectedWorldPaths(root);
      checkWorldStartup(active);
      dir = path.join(path.dirname(active.config), "gaia");
      const memory = path.join(active.data, "memory.sqlite");
      if (fs.existsSync(memory)) {
        personalHistory = new DatabaseSync(memory, { readOnly: true });
        const registered = registeredWorldId(personalHistory);
        expectedWorldId =
          active.current?.worldId ??
          (typeof registered === "string" ? registered : undefined);
      }
    }
    const world = new WorldKernel(path.join(dir, "gaia.sqlite"), {
      create: !root && initialize,
      personalHistory,
      expectedWorldId,
    });
    opened = world;
    // Drain already admitted garden windows without granting offline wall time.
    if (world.db.prepare("SELECT 1 FROM ecology_garden WHERE id=1").get())
      createCultivatedGardenService(world);
    return {
      world,
      close: () => {
        try {
          world.close();
        } finally {
          lock?.release();
        }
      },
    };
  } catch (error) {
    try {
      opened?.close();
    } finally {
      lock?.release();
    }
    throw error;
  } finally {
    personalHistory?.close();
  }
}
