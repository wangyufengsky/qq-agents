// @ts-check
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  checkWorldStartup,
  currentFile,
  selectedWorldPaths,
} from "../gaia/generation.mjs";
import { readWorldDatabase } from "../gaia/storage.mjs";
import { databaseFingerprint } from "../core/sqlite-fingerprint.mjs";

/** @param {string} root */
export function probeInstalledWorld(root) {
  const selected = selectedWorldPaths(root);
  checkWorldStartup(selected);
  const memory = new DatabaseSync(path.join(selected.data, "memory.sqlite"), {
    readOnly: true,
  });
  try {
    const hasPair = memory
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE name='gaia_host_identity' AND type='table'",
      )
      .get();
    const pair = hasPair
      ? memory
          .prepare("SELECT world_id FROM gaia_host_identity WHERE singleton=1")
          .get()?.world_id
      : undefined;
    const expected = selected.current?.worldId ?? pair;
    if (!expected || (pair && pair !== expected))
      throw Error("UPDATE_HEALTH_FAILED");
    const policy = JSON.parse(fs.readFileSync(selected.config, "utf8"));
    if (policy?.version !== 1 || !Array.isArray(policy.agents))
      throw Error("UPDATE_HEALTH_FAILED");
    if (memory.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
      throw Error("UPDATE_HEALTH_FAILED");
    return readWorldDatabase(
      path.join(path.dirname(selected.config), "gaia", "gaia.sqlite"),
      (db) => {
        const row = db
          .prepare("SELECT id,paused,logical_ms,target_ms FROM world")
          .get();
        if (
          row?.id !== expected ||
          db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok" ||
          db.prepare("PRAGMA foreign_key_check").get()
        )
          throw Error("UPDATE_HEALTH_FAILED");
        return { worldId: expected, cutId: selected.current?.cutId ?? null };
      },
    );
  } finally {
    memory.close();
  }
}

/** An old release must never be pointed at a generation it cannot select.
 * @param {string} root */
export function hasPublishedGeneration(root) {
  return (
    fs.existsSync(path.join(root, currentFile)) ||
    fs.existsSync(path.join(root, "world-generations"))
  );
}

/** @param {string} root */
function generationDigest(root) {
  const selected = selectedWorldPaths(root);
  if (!selected.current) return null;
  checkWorldStartup(selected);
  const hash = createHash("sha256").update(JSON.stringify(selected.current));
  /** @param {string} base @param {string} rel @param {"generation"|"control"} kind */
  function resource(base, rel, kind) {
    const file = path.join(base, rel);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(file).sort())
        resource(base, path.join(rel, name), kind);
    } else if (st.isFile()) {
      const bytes = createHash("sha256");
      const fd = fs.openSync(file, "r");
      try {
        const buf = Buffer.alloc(128 * 1024);
        let n;
        while ((n = fs.readSync(fd, buf))) bytes.update(buf.subarray(0, n));
      } finally {
        fs.closeSync(fd);
      }
      hash.update(JSON.stringify([kind, rel, bytes.digest("hex")]));
    } else throw Error("UPDATE_DATA_LINK_UNSUPPORTED");
  }
  for (const rel of ["config.json", "files", "media", "world-media", "voices"])
    resource(selected.data, rel, "generation");
  for (const rel of ["admin-token", "secrets.json"])
    resource(root, rel, "control");
  for (const rel of ["memory.sqlite", "gaia/gaia.sqlite"]) {
    const db = new DatabaseSync(path.join(selected.data, rel), {
      readOnly: true,
    });
    try {
      hash.update(databaseFingerprint(db));
    } finally {
      db.close();
    }
  }
  return hash.digest("hex");
}

/** @param {string} root @param {string} backup */
export function assertWorldRestoreAllowed(root, backup) {
  if (!hasPublishedGeneration(root) && !hasPublishedGeneration(backup)) return;
  if (
    !hasPublishedGeneration(root) ||
    !hasPublishedGeneration(backup) ||
    generationDigest(root) !== generationDigest(backup)
  )
    throw Error("UPDATE_RECOVERY_REQUIRED");
}
