// @ts-check
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  assertPersonalWorldBinding,
  bindPersonalWorldGeneration,
} from "./host-identity.mjs";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { generation, stateFile } from "./generation.mjs";
export { requireOpenGeneration } from "./generation.mjs";
import { createHash } from "node:crypto";
import { stageWorldMedia } from "./world-media-import.mjs";
import { WorldKernel } from "./kernel.mjs";
import { candidateConfig, readCutConfig } from "./migration-config.mjs";
import { copyProjectWorkTree, verifyWorldCut } from "./migration-snapshot.mjs";
import {
  readState,
  syncDirectory,
  writeState,
} from "../updates/installation.mjs";

const conflict = () => Error("GAIA_HABITAT_MIGRATION_CONFLICT");

/** @param {string} file */
function fileHash(file) {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const chunk = Buffer.alloc(128 * 1024);
    let read;
    while ((read = fs.readSync(fd, chunk)))
      hash.update(chunk.subarray(0, read));
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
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
  if (fileHash(destination) !== fileHash(source)) throw conflict();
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
  const policy = candidateConfig(
    readCutConfig(path.join(source, "resources", "config.json")),
  );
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
      prior.worldId !== cut.worldId ||
      !readCutConfig(path.join(target, "config.json")).equals(policy)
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
    const memory = new DatabaseSync(path.join(target, "memory.sqlite"), {
      readOnly: true,
    });
    try {
      assertPersonalWorldBinding(memory, prior);
    } finally {
      memory.close();
    }
    return prior;
  }
  const work = fs.mkdtempSync(target + ".building-");
  writeState(path.join(work, stateFile), { ...expected, phase: "building" });
  fs.writeFileSync(path.join(work, "config.json"), policy, {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  for (const name of ["media", "files", "voices"]) {
    const file = path.join(source, "resources", name);
    if (fs.existsSync(file)) copyPrivate(file, path.join(work, name));
  }
  const projectWork = path.join(source, "resources", "project-work");
  if (fs.existsSync(projectWork))
    await copyProjectWorkTree(projectWork, path.join(work, "project-work"));
  stageWorldMedia({
    sourceMedia: path.join(source, "resources", "media"),
    sourceWorldMedia: path.join(source, "resources", "world-media"),
    targetMedia: path.join(work, "media"),
    worldMedia: path.join(work, "world-media"),
  });
  copyPrivate(
    path.join(source, "database", "memory.sqlite"),
    path.join(work, "memory.sqlite"),
  );
  const memory = new DatabaseSync(path.join(work, "memory.sqlite"));
  try {
    withImmediateTransaction(memory, () =>
      bindPersonalWorldGeneration(memory, expected),
    );
  } finally {
    memory.close();
  }
  const worldDir = path.join(work, "gaia");
  fs.mkdirSync(worldDir, { mode: 0o700 });
  const worldFile = path.join(worldDir, "gaia.sqlite");
  if (cut.source === "paired")
    copyPrivate(path.join(source, "database", "gaia.sqlite"), worldFile);
  const personalHistory = new DatabaseSync(path.join(work, "memory.sqlite"), {
    readOnly: true,
  });
  let world;
  try {
    world = new WorldKernel(worldFile, {
      create: cut.source === "legacy",
      clock: () => 0,
      personalHistory,
      expectedWorldId: cut.source === "paired" ? cut.worldId : undefined,
    });
    if (cut.source === "legacy") world.initialize(cut.worldId);
    if (world.db.prepare("SELECT id FROM world").get()?.id !== cut.worldId)
      throw conflict();
  } finally {
    try {
      world?.close();
    } finally {
      personalHistory.close();
    }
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
