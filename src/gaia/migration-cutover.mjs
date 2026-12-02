// @ts-check
import { databaseFingerprint } from "../core/sqlite-fingerprint.mjs";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { acquireProcessLock } from "../core/process-lifecycle.mjs";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import {
  readState,
  syncDirectory,
  writeState,
} from "../updates/installation.mjs";
import {
  currentFile,
  retiredWorldFile,
  stateFile,
  generation,
  generationRoot,
  selector,
} from "./generation.mjs";
import { worldSourcePaths } from "./migration-inventory.mjs";
import {
  sourceResourceEntries,
  verifyWorldCut,
} from "./migration-snapshot.mjs";
import { withSourceWriteLocks } from "./checkpoint.mjs";
import { compareDatabaseCopies } from "./migration-data-check.mjs";
import { checkCandidateResources } from "./migration-reconcile.mjs";
import { candidateConfig, readCutConfig } from "./migration-config.mjs";
const conflict = () => Error("GAIA_HABITAT_MIGRATION_CONFLICT");

/** @param {string} file @param {string} expected */
function sealedDatabase(file, expected) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("BEGIN");
    if (databaseFingerprint(db) !== expected) throw conflict();
  } finally {
    db.close();
  }
}

/** @param {string} snapshot @param {string} dest @param {boolean} retired */
async function checkSeals(snapshot, dest, retired) {
  const rec = readState(
    path.join(dest, retired ? "retirement.json" : "reconciliation.json"),
  );
  const state = generation.parse(readState(path.join(dest, stateFile)));
  if (
    rec.cutId !== state.cutId ||
    rec.worldId !== state.worldId ||
    rec.installationId !== state.installationId
  )
    throw conflict();
  sealedDatabase(path.join(dest, "memory.sqlite"), rec.personalHash);
  sealedDatabase(path.join(dest, "gaia", "gaia.sqlite"), rec.worldHash);
  await checkCandidateResources(snapshot, dest);
}

/** @param {{data:string,config?:string,snapshot:string,destination:string}} options */
export async function publishWorldCut({ data, config, snapshot, destination }) {
  const root = fs.realpathSync(data);
  const cut = await verifyWorldCut(snapshot);
  const target = generationRoot(root, cut.cutId);
  const lock = acquireProcessLock(root, { recover: true });
  try {
    const origin = readState(path.join(root, "unification-origin.json"));
    if (
      origin.installationId !== cut.installationId ||
      origin.worldId !== cut.worldId
    )
      throw conflict();
    const marker = path.join(root, currentFile);
    if (fs.existsSync(marker)) {
      const prior = selector.parse(readState(marker));
      if (prior.phase !== "published" || prior.cutId !== cut.cutId)
        throw conflict();
      await checkSeals(snapshot, target, true);
      return prior;
    }
    const candidate = fs.existsSync(target)
      ? target
      : fs.realpathSync(destination);
    const state = generation.parse(readState(path.join(candidate, stateFile)));
    if (
      !["reconciled", "published"].includes(state.phase) ||
      state.cutId !== cut.cutId ||
      state.worldId !== cut.worldId ||
      state.installationId !== cut.installationId
    )
      throw conflict();
    await checkSeals(snapshot, candidate, true);
    const files = worldSourcePaths(root, config);
    if (fs.existsSync(files.world) !== (cut.source === "paired"))
      throw conflict();
    const sourceFiles = [
      files.memory,
      ...(cut.source === "paired" ? [files.world] : []),
    ];
    return await withSourceWriteLocks(sourceFiles, async () => {
      compareDatabaseCopies(
        files.memory,
        path.join(snapshot, "database", "memory.sqlite"),
      );
      if (cut.source === "paired")
        compareDatabaseCopies(
          files.world,
          path.join(snapshot, "database", "gaia.sqlite"),
        );
      if (
        !isDeepStrictEqual(
          await sourceResourceEntries(files, null),
          await sourceResourceEntries(
            worldSourcePaths(path.join(snapshot, "resources")),
            null,
          ),
        )
      )
        throw conflict();
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      if (!fs.lstatSync(path.dirname(target)).isDirectory()) throw conflict();
      if (candidate !== target) {
        fs.renameSync(candidate, target);
        syncDirectory(path.dirname(target));
        syncDirectory(path.dirname(candidate));
      }
      const next = generation.parse({ ...state, phase: "published" });
      writeState(path.join(target, stateFile), next);
      const current = selector.parse({
        ...next,
        configPath:
          files.config === path.join(root, "config.json") ? null : files.config,
      });
      // An external configuration can put the old authority outside the
      // selection root. Fence that path before publishing its replacement.
      if (cut.source === "paired") {
        writeState(path.join(path.dirname(files.world), retiredWorldFile), {
          cutId: cut.cutId,
          worldId: cut.worldId,
          installationId: cut.installationId,
        });
      }
      writeState(marker, current);
      return current;
    });
  } finally {
    lock.release();
  }
}

/** A published probe never creates tables, ticks time or changes a pause.
 * @param {string} root */
export function probePublishedWorld(root) {
  const current = selector.parse(readState(path.join(root, currentFile)));
  if (!["published", "open"].includes(current.phase)) throw conflict();
  const data = generationRoot(root, current.cutId);
  const state = generation.parse(readState(path.join(data, stateFile)));
  if (
    state.cutId !== current.cutId ||
    state.installationId !== current.installationId ||
    state.worldId !== current.worldId ||
    !["published", "open"].includes(state.phase)
  )
    throw conflict();
  const policy = readCutConfig(path.join(data, "config.json"));
  if (!candidateConfig(policy).equals(policy)) throw conflict();
  const db = new DatabaseSync(path.join(data, "gaia", "gaia.sqlite"), {
    readOnly: true,
  });
  try {
    const clock = db
      .prepare("SELECT id,logical_ms,target_ms,paused FROM world")
      .get();
    if (
      clock?.id !== current.worldId ||
      db.prepare("PRAGMA foreign_key_check").get()
    )
      throw conflict();
    return {
      worldId: current.worldId,
      cutId: current.cutId,
      phase: current.phase,
      clock,
    };
  } finally {
    db.close();
  }
}

/** @param {{data:string,snapshot:string,now?:()=>number,afterClock?:()=>void}} options */
export async function openPublishedWorld({
  data,
  snapshot,
  now = Date.now,
  afterClock,
}) {
  const root = fs.realpathSync(data);
  const lock = acquireProcessLock(root, { recover: true });
  try {
    const current = selector.parse(readState(path.join(root, currentFile)));
    const cut = await verifyWorldCut(snapshot);
    if (
      cut.cutId !== current.cutId ||
      cut.worldId !== current.worldId ||
      cut.installationId !== current.installationId
    )
      throw conflict();
    if (current.phase === "open") return probePublishedWorld(root);
    if (current.phase !== "published") throw conflict();
    const dest = generationRoot(root, cut.cutId);
    const state = generation.parse(readState(path.join(dest, stateFile)));
    const at = now();
    if (!Number.isSafeInteger(at) || at < 0) throw conflict();
    const activation = path.join(dest, "unification-activation.json");
    const seal = readState(path.join(dest, "retirement.json"));
    if (
      !["published", "open"].includes(state.phase) ||
      [seal, state].some(
        (part) =>
          part.cutId !== cut.cutId ||
          part.worldId !== cut.worldId ||
          part.installationId !== cut.installationId,
      )
    )
      throw conflict();
    const db = new DatabaseSync(path.join(dest, "gaia", "gaia.sqlite"), {
      readOnly: false,
    });
    try {
      sealedDatabase(path.join(dest, "memory.sqlite"), seal.personalHash);
      await checkCandidateResources(snapshot, dest);
      withImmediateTransaction(db, () => {
        const wall = Number(
          db
            .prepare("SELECT wall_high_ms FROM world WHERE id=?")
            .get(current.worldId)?.wall_high_ms,
        );
        if (!Number.isSafeInteger(wall) || wall < 0) throw conflict();
        if (!fs.existsSync(activation)) {
          if (databaseFingerprint(db) !== seal.worldHash) throw conflict();
          writeState(activation, {
            cutId: cut.cutId,
            worldId: cut.worldId,
            from: wall,
            to: Math.max(wall, at),
          });
        }
        const intent = readState(activation);
        if (
          intent.cutId !== cut.cutId ||
          intent.worldId !== cut.worldId ||
          !Number.isSafeInteger(intent.from) ||
          !Number.isSafeInteger(intent.to) ||
          intent.to < intent.from ||
          (wall !== (intent.before ?? intent.from) && wall !== intent.to) ||
          databaseFingerprint(db, { wallHigh: intent.from }) !== seal.worldHash
        )
          throw conflict();
        const to = Math.max(at, wall, intent.to);
        if (to !== intent.to)
          writeState(activation, { ...intent, before: wall, to });
        if (
          db
            .prepare("UPDATE world SET wall_high_ms=? WHERE id=?")
            .run(to, current.worldId).changes !== 1
        )
          throw conflict();
      });
    } finally {
      db.close();
    }
    afterClock?.();
    writeState(
      path.join(dest, stateFile),
      generation.parse({ ...state, phase: "open" }),
    );
    writeState(path.join(root, currentFile), { ...current, phase: "open" });
    return probePublishedWorld(root);
  } finally {
    lock.release();
  }
}
