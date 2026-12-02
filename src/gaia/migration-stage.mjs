// @ts-check
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { WorldKernel } from "./kernel.mjs";
import { verifyWorldCut } from "./migration-snapshot.mjs";
import {
  readState,
  syncDirectory,
  writeState,
} from "../updates/installation.mjs";

const stateFile = "unification-state.json";
const generation = z.strictObject({
  format: z.literal(1),
  phase: z.enum(["building", "staged", "reconciled", "published", "open"]),
  cutId: z.string().regex(/^[a-f0-9]{64}$/),
  installationId: z.uuid(),
  worldId: z.uuid(),
});
const conflict = () => Error("GAIA_HABITAT_MIGRATION_CONFLICT");

/** Check before any constructive store or maintenance probe.
 * @param {string} root */
export function requireOpenGeneration(root) {
  const file = path.join(root, stateFile);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return;
  const state = generation.parse(readState(file));
  if (state.phase !== "open") throw conflict();
  return state;
}

/** @param {string} source @param {string} destination */
function copyPrivate(source, destination) {
  const st = fs.lstatSync(source);
  if (st.isDirectory()) {
    fs.mkdirSync(destination, { mode: 0o700 });
    for (const name of fs.readdirSync(source))
      copyPrivate(path.join(source, name), path.join(destination, name));
    syncDirectory(destination);
    return;
  }
  if (!st.isFile()) throw conflict();
  fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(destination, 0o600);
  const fd = fs.openSync(destination, "r+");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Stage only from a verified offline cut. A matching named generation can be
 * recovered after a crash. Every partial copy has its own unpublished directory.
 * @param {{snapshot:string,destination:string}} options */
export async function stageWorldCut({ snapshot, destination }) {
  const source = fs.realpathSync(snapshot);
  const target = path.join(
    fs.realpathSync(path.dirname(path.resolve(destination))),
    path.basename(path.resolve(destination)),
  );
  if (
    source === target ||
    target.startsWith(source + path.sep) ||
    source.startsWith(target + path.sep)
  )
    throw Error("BACKUP_SAME_PATH");
  const cut = await verifyWorldCut(source);
  const expected = {
    format: 1,
    cutId: cut.cutId,
    installationId: cut.installationId,
    worldId: cut.worldId,
  };
  if (fs.existsSync(target)) {
    const prior = generation.parse(readState(path.join(target, stateFile)));
    if (
      prior.phase !== "staged" ||
      prior.cutId !== cut.cutId ||
      prior.installationId !== cut.installationId ||
      prior.worldId !== cut.worldId
    )
      throw conflict();
    const db = new DatabaseSync(path.join(target, "gaia", "gaia.sqlite"), {
      readOnly: true,
    });
    try {
      if (db.prepare("SELECT id FROM world").get()?.id !== prior.worldId)
        throw conflict();
    } finally {
      db.close();
    }
    return prior;
  }
  const work = fs.mkdtempSync(target + ".building-");
  writeState(path.join(work, stateFile), { ...expected, phase: "building" });
  for (const name of ["config.json", "media", "files", "voices"]) {
    const file = path.join(source, "resources", name);
    if (fs.existsSync(file)) copyPrivate(file, path.join(work, name));
  }
  copyPrivate(
    path.join(source, "database", "memory.sqlite"),
    path.join(work, "memory.sqlite"),
  );
  const worldDir = path.join(work, "gaia");
  fs.mkdirSync(worldDir, { mode: 0o700 });
  const worldFile = path.join(worldDir, "gaia.sqlite");
  if (cut.source === "paired")
    copyPrivate(path.join(source, "database", "gaia.sqlite"), worldFile);
  const world = new WorldKernel(worldFile, {
    create: cut.source === "legacy",
    clock: () => 0,
  });
  try {
    if (cut.source === "legacy") world.initialize(cut.worldId);
    if (world.db.prepare("SELECT id FROM world").get()?.id !== cut.worldId)
      throw conflict();
  } finally {
    world.close();
  }
  // Hash the immutable source again to detect changes while copying files.
  if ((await verifyWorldCut(source)).cutId !== cut.cutId) throw conflict();
  const state = generation.parse({ ...expected, phase: "staged" });
  writeState(path.join(work, stateFile), state);
  syncDirectory(worldDir);
  syncDirectory(work);
  fs.renameSync(work, target);
  syncDirectory(path.dirname(target));
  return state;
}
