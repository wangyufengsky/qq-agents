// @ts-check
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertPersonalWorldBinding } from "./host-identity.mjs";
import { z } from "zod";
import { readState } from "../core/state-file.mjs";

export const stateFile = "unification-state.json";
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
  if (fs.lstatSync(path.join(root, stateFile), { throwIfNoEntry: false }))
    throw conflict();
  const file = path.join(root, currentFile);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
    if (
      fs.lstatSync(path.join(root, "world-generations"), {
        throwIfNoEntry: false,
      })
    )
      throw conflict();
    return {
      data: root,
      config: path.resolve(config ?? path.join(root, "config.json")),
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

/** @param {ReturnType<typeof selectedWorldPaths>} paths */
export function checkWorldStartup(paths) {
  if (paths.current) {
    const memory = new DatabaseSync(path.join(paths.data, "memory.sqlite"), {
      readOnly: true,
    });
    let world;
    try {
      assertPersonalWorldBinding(memory, paths.current);
      world = new DatabaseSync(path.join(paths.data, "gaia", "gaia.sqlite"), {
        readOnly: true,
      });
      const binding = importedWorldBinding(world);
      if (
        !binding ||
        binding.cutId !== paths.current.cutId ||
        binding.installationId !== paths.current.installationId ||
        binding.worldId !== paths.current.worldId
      )
        throw conflict();
    } catch (cause) {
      throw Error("GAIA_HABITAT_MIGRATION_CONFLICT", { cause });
    } finally {
      try {
        world?.close();
      } finally {
        memory.close();
      }
    }
    return;
  }
  const file = path.join(paths.data, "memory.sqlite");
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (
      db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND (name GLOB 'garden_*' OR name GLOB 'home_*' OR name IN ('story_books','board_entries','habitat_layout_source')) LIMIT 1",
        )
        .get()
    )
      throw conflict();
  } finally {
    db.close();
  }
}
