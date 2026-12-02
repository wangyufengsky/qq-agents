// @ts-check
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readState, writeState } from "../core/state-file.mjs";
import { readWorldDatabase } from "./storage.mjs";
import { DatabaseSync } from "node:sqlite";
import { acquireProcessLock } from "../core/process-lifecycle.mjs";
import {
  selectedWorldPaths,
  checkWorldStartup,
  checkMissingPersonalDatabase,
  stateFile,
  retiredWorldFile,
  currentFile,
} from "./generation.mjs";
import { registeredWorldId } from "./host-identity.mjs";
import { createCultivatedGardenService } from "./ecology-garden-runtime.mjs";
import { WorldKernel } from "./kernel.mjs";
import {
  copyInspectionSnapshot,
  readInspectionSnapshot,
} from "./inspection-snapshot.mjs";

const standaloneDescriptor = "standalone-world.json";

/** Once set, the independent writer belongs to this canonical directory and
 * world. An old cold database alone cannot identify an independent authority.
 * @param {string} dir @param {string} database @param {boolean} initialize */
function standaloneOwner(dir, database, initialize) {
  const marker = path.join(dir, standaloneDescriptor);
  if (!fs.existsSync(marker)) {
    if (!initialize || fs.existsSync(database))
      throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
    checkMissingPersonalDatabase(dir, path.join(dir, "config.json"));
    writeState(marker, {
      format: 1,
      phase: "initializing",
      directory: dir,
      worldId: randomUUID(),
    });
  }
  const record = readState(marker);
  const file = fs.lstatSync(database, { throwIfNoEntry: false });
  if (
    record.format !== 1 ||
    record.directory !== dir ||
    !["ready", "initializing"].includes(record.phase) ||
    (record.phase === "initializing" && !initialize) ||
    (file && (!file.isFile() || file.nlink !== 1)) ||
    (record.phase === "ready" && !file?.size) ||
    typeof record.worldId !== "string" ||
    !/^[a-f0-9-]{36}$/.test(record.worldId)
  )
    throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
  if (file?.size) {
    const initializing = record.phase === "initializing";
    const prior = readWorldDatabase(
      database,
      (db, info) =>
        info.version ? db.prepare("SELECT id FROM world").get() : undefined,
      { allowEmpty: initializing },
    );
    if (prior ? prior.id !== record.worldId : !initializing)
      throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
  }
  return record;
}

/** Operator commands can also act on standalone test worlds. An installed
 * world shares the bridge lock and always resolves via its control root.
 * @param {string} directory @param {boolean} [initialize] @param {boolean} [readOnly] */
export function openOfflineWorld(
  directory,
  initialize = false,
  readOnly = false,
) {
  let dir = path.resolve(directory);
  if (fs.existsSync(dir)) dir = fs.realpathSync(dir);
  const parent = path.dirname(dir);
  const hasLock = (/** @type {string} */ root) =>
    fs.existsSync(path.join(root, "process.lock"));
  const looksInstalled = (/** @type {string} */ root) =>
    ["config.json", "memory.sqlite", currentFile, "world-generations"].some(
      (name) => fs.existsSync(path.join(root, name)),
    );
  const separateRetiredWorld =
    fs.existsSync(path.join(dir, retiredWorldFile)) &&
    !fs.existsSync(path.join(parent, currentFile));
  if (
    (separateRetiredWorld && !readOnly) ||
    fs.existsSync(path.join(dir, "checkpoint.json")) ||
    fs.existsSync(path.join(dir, stateFile)) ||
    fs.existsSync(path.join(parent, stateFile))
  )
    throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
  const root = separateRetiredWorld
    ? undefined
    : looksInstalled(dir)
      ? dir
      : path.basename(dir) === "gaia" &&
          (looksInstalled(parent) || hasLock(parent))
        ? parent
        : undefined;
  if (!root && initialize) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    dir = fs.realpathSync(dir);
  }
  const lockRoot = root ?? (initialize || hasLock(dir) ? dir : undefined);
  const lock = lockRoot
    ? acquireProcessLock(lockRoot, { recover: initialize && !root })
    : undefined;
  /** @type {WorldKernel|undefined} */
  let opened;
  let personalHistory, expectedWorldId;
  /** @type {ReturnType<typeof copyInspectionSnapshot>|undefined} */
  let snapshot;
  const close = () => {
    try {
      opened?.close();
    } finally {
      try {
        snapshot?.close();
      } finally {
        lock?.release();
      }
    }
  };
  try {
    if (root) {
      const active = selectedWorldPaths(root);
      checkWorldStartup(active, readOnly ? readInspectionSnapshot : undefined);
      dir = path.join(path.dirname(active.config), "gaia");
      const memory = path.join(active.data, "memory.sqlite");
      expectedWorldId = active.current?.worldId;
      if (fs.existsSync(memory) && (!readOnly || !expectedWorldId)) {
        if (!readOnly)
          personalHistory = new DatabaseSync(memory, { readOnly: true });
        const registered = personalHistory
          ? registeredWorldId(personalHistory)
          : readInspectionSnapshot(memory, registeredWorldId);
        expectedWorldId ??=
          typeof registered === "string" ? registered : undefined;
      }
    }
    if (readOnly && !root) {
      for (const name of [retiredWorldFile, standaloneDescriptor]) {
        const marker = path.join(dir, name);
        if (!fs.existsSync(marker)) continue;
        const record = readState(marker);
        const recorded = record?.worldId;
        if (recorded === undefined && name === retiredWorldFile) continue;
        if (
          typeof recorded !== "string" ||
          !recorded ||
          (expectedWorldId !== undefined && expectedWorldId !== recorded)
        )
          throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
        expectedWorldId = recorded;
      }
    }
    const database = path.join(dir, "gaia.sqlite");
    const owner =
      !root && !readOnly
        ? standaloneOwner(dir, database, initialize)
        : undefined;
    if (readOnly) snapshot = copyInspectionSnapshot(database);
    const world = new WorldKernel(snapshot?.file ?? database, {
      create: owner?.phase === "initializing",
      readOnly,
      personalHistory,
      expectedWorldId:
        owner?.phase === "ready" ? owner.worldId : expectedWorldId,
    });
    opened = world;
    const initialized = initialize
      ? world.initialize(owner?.worldId)
      : undefined;
    if (owner?.phase === "initializing")
      writeState(path.join(dir, standaloneDescriptor), {
        ...owner,
        phase: "ready",
      });
    // Drain already admitted garden windows without granting offline wall time.
    if (
      !readOnly &&
      world.db.prepare("SELECT 1 FROM ecology_garden WHERE id=1").get()
    )
      createCultivatedGardenService(world);
    return {
      world,
      initialized,
      close,
    };
  } catch (error) {
    close();
    throw error;
  } finally {
    personalHistory?.close();
  }
}
