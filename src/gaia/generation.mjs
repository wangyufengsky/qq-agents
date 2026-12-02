// @ts-check
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  registeredWorldId,
  assertPersonalWorldBinding,
} from "./host-identity.mjs";
import { z } from "zod";
import { readState } from "../core/state-file.mjs";

export const stateFile = "unification-state.json";
export const retiredWorldFile = "unification-retired.json";
export const currentFile = "unification-current.json";
export const lastWorldImportDomain = "garden-history";
export const generation = z.strictObject({
  format: z.literal(1),
  phase: z.enum(["building", "staged", "reconciled", "published", "open"]),
  cutId: z.string().regex(/^[a-f0-9]{64}$/),
  installationId: z.uuid(),
  worldId: z.uuid(),
});
export const selector = generation.extend({
  configPath: z.string().nullable(),
});
const conflict = () => Error("GAIA_HABITAT_MIGRATION_CONFLICT");

/** @param {string} root @param {string} cutId */
export function generationRoot(root, cutId) {
  if (!/^[a-f0-9]{64}$/.test(cutId)) throw conflict();
  return path.join(root, "world-generations", cutId);
}

/** @param {string} root */
export function requireOpenGeneration(root) {
  if (!fs.lstatSync(path.join(root, stateFile), { throwIfNoEntry: false }))
    return;
  const state = generation.parse(readState(path.join(root, stateFile)));
  if (state.phase !== "open") throw conflict();
  return state;
}

/** Starting a staged directory separately would acquire the wrong process lock
 * and create a second control plane. Only the installation selects a generation.
 * @param {string} root @param {string} [config] */
export function selectedWorldPaths(root, config) {
  if (
    [
      stateFile,
      "checkpoint.json",
      "standalone-world.json",
      "gaia.sqlite",
      retiredWorldFile,
    ].some((name) =>
      fs.lstatSync(path.join(root, name), { throwIfNoEntry: false }),
    )
  )
    throw conflict();
  const file = path.join(root, currentFile);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
    if (
      fs.lstatSync(path.join(root, "world-generations"), {
        throwIfNoEntry: false,
      })
    )
      throw conflict();
    const policy = path.resolve(config ?? path.join(root, "config.json"));
    if (
      fs.existsSync(path.join(path.dirname(policy), "gaia", retiredWorldFile))
    )
      throw conflict();
    return {
      data: root,
      config: policy,
      current: null,
    };
  }
  const current = selector.parse(readState(file));
  if (current.phase !== "open") throw conflict();
  const data = generationRoot(root, current.cutId);
  for (const dir of [path.dirname(data), data])
    if (!fs.lstatSync(dir).isDirectory()) throw conflict();
  const state = requireOpenGeneration(data);
  if (
    !state ||
    state.cutId !== current.cutId ||
    state.worldId !== current.worldId ||
    state.installationId !== current.installationId
  )
    throw conflict();
  const policy = path.join(data, "config.json");
  if (
    config &&
    ![policy, current.configPath ?? path.join(root, "config.json")].includes(
      path.resolve(config),
    )
  )
    throw conflict();
  for (const name of [
    policy,
    path.join(data, "memory.sqlite"),
    path.join(data, "gaia", "gaia.sqlite"),
  ])
    if (!fs.lstatSync(name, { throwIfNoEntry: false })?.isFile())
      throw conflict();
  return { data, config: policy, current };
}

/** @param {DatabaseSync} world */
export function importedWorldBinding(world) {
  if (
    !world
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE name='world_import_batches' AND type='table'",
      )
      .get()
  )
    return undefined;
  const terminal = world
    .prepare(
      "SELECT cut_id,installation_id,world_id FROM world_import_batches WHERE domain=?",
    )
    .get(lastWorldImportDomain);
  if (
    typeof terminal?.cut_id !== "string" ||
    typeof terminal.installation_id !== "string" ||
    typeof terminal.world_id !== "string"
  )
    throw conflict();
  const binding = {
    cutId: terminal.cut_id,
    installationId: terminal.installation_id,
    worldId: terminal.world_id,
  };
  if (world.prepare("SELECT id FROM world").get()?.id !== binding.worldId)
    throw conflict();
  if (
    world
      .prepare(
        "SELECT 1 FROM world_import_batches WHERE cut_id IS NOT ? OR installation_id IS NOT ? OR world_id IS NOT ? LIMIT 1",
      )
      .get(binding.cutId, binding.installationId, binding.worldId)
  )
    throw conflict();
  return binding;
}

/** Only runtime-owned asset names indicate prior use. Preset image and voice
 * files can legitimately be present before the first boot.
 * @param {string} root */
function hasRecordedAssets(root) {
  for (const group of ["media", "world-media", "files", "voices"]) {
    const folder = path.join(root, group);
    if (!fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory())
      continue;
    for (const role of fs.readdirSync(folder, { withFileTypes: true })) {
      if (!role.isDirectory()) continue;
      const names = fs.readdirSync(path.join(folder, role.name));
      if (names.some((name) => /^[a-f0-9]{64}\.(bin|json)$/.test(name)))
        return true;
    }
  }
  return false;
}

/** Shared by installation inventory and boot, before either creates storage.
 * @param {string} root @param {string} config */
export function checkMissingPersonalDatabase(root, config) {
  const worldDir = path.join(path.dirname(config), "gaia");
  if (fs.existsSync(path.join(worldDir, retiredWorldFile))) throw conflict();
  if (fs.lstatSync(path.join(root, "memory.sqlite"), { throwIfNoEntry: false }))
    return;
  if (
    [
      "unification-origin.json",
      "memory.sqlite-wal",
      "memory.sqlite-shm",
      "memory.sqlite-journal",
    ].some((name) => fs.existsSync(path.join(root, name))) ||
    fs.existsSync(path.join(worldDir, "gaia.sqlite")) ||
    hasRecordedAssets(root)
  )
    throw Error("GAIA_MEMORY_DATABASE_MISSING");
}

/** @param {string} file @param {(db:DatabaseSync)=>void} read */
function readStartupDatabase(file, read) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    read(db);
  } finally {
    db.close();
  }
}

/** @param {ReturnType<typeof selectedWorldPaths>} paths
 * @param {typeof readStartupDatabase} [inspect] */
export function checkWorldStartup(paths, inspect = readStartupDatabase) {
  if (paths.current) {
    const active = paths.current;
    inspect(path.join(paths.data, "memory.sqlite"), (memory) => {
      try {
        assertPersonalWorldBinding(memory, active);
        inspect(path.join(paths.data, "gaia", "gaia.sqlite"), (world) => {
          const binding = importedWorldBinding(world);
          if (
            !binding ||
            binding.cutId !== active.cutId ||
            binding.installationId !== active.installationId ||
            binding.worldId !== active.worldId
          )
            throw conflict();
        });
      } catch (cause) {
        throw Error("GAIA_HABITAT_MIGRATION_CONFLICT", { cause });
      }
    });
    return;
  }
  checkMissingPersonalDatabase(paths.data, paths.config);
  const file = path.join(paths.data, "memory.sqlite");
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return;
  inspect(file, (db) => {
    if (
      db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE name='gaia_generation_binding'",
        )
        .get()
    )
      throw conflict();
    const expected = registeredWorldId(db);
    if (expected) {
      const worldFile = path.join(
        path.dirname(paths.config),
        "gaia",
        "gaia.sqlite",
      );
      if (!fs.existsSync(worldFile)) throw Error("GAIA_HOST_UNAVAILABLE");
      inspect(worldFile, (world) => {
        if (world.prepare("SELECT id FROM world").get()?.id !== expected)
          throw conflict();
      });
    }
    if (
      db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND (name GLOB 'garden_*' OR name GLOB 'home_*' OR name IN ('story_books','board_entries','habitat_layout_source')) LIMIT 1",
        )
        .get()
    )
      throw conflict();
  });
}
