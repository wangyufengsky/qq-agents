// @ts-check
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { assertPersonalWorldBinding } from "./host-identity.mjs";
import { readState, writeState } from "../updates/installation.mjs";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { stateFile, generation } from "./generation.mjs";
import { tableInventory } from "../core/sqlite-fingerprint.mjs";
import { databaseFingerprint } from "../core/sqlite-fingerprint.mjs";
import { verifyWorldCut } from "./migration-snapshot.mjs";
import { checkCandidateResources } from "./migration-reconcile.mjs";

const conflict = () => Error("GAIA_HABITAT_MIGRATION_CONFLICT");
/** @param {string} name */
const quote = (name) => '"' + name.replaceAll('"', '""') + '"';
const worldLegacy = new Set([
  "habitat_layout_target",
  "home_layouts",
  "home_operations",
]);
/** @param {string} name */
const memoryLegacy = (name) =>
  /^(home_|garden_|board_|story_)/.test(name) ||
  ["habitat_visit_authorizations", "habitat_layout_source"].includes(name);

/** Build a fingerprint for the surviving personal records, including schema and
 * sequence allocators. The obsolete dream view is derived from the old board.
 * @param {DatabaseSync} db @param {boolean} memory */
function retained(db, memory) {
  const names = db
    .prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
    .all()
    .map((r) => String(r.name));
  const remove = names.filter((name) =>
    memory ? memoryLegacy(name) : worldLegacy.has(name),
  );
  const removed = new Set(remove);
  const schema = db
    .prepare(
      "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name",
    )
    .all()
    .filter(
      (row) =>
        !removed.has(String(row.tbl_name)) &&
        !(memory && row.name === "dream_board_sources"),
    );
  const hash = createHash("sha256").update(JSON.stringify(schema));
  for (const name of names) {
    if (removed.has(name)) continue;
    if (name === "sqlite_sequence") {
      hash.update(
        JSON.stringify(
          db
            .prepare("SELECT name,seq FROM sqlite_sequence ORDER BY name")
            .all()
            .filter((row) => !removed.has(String(row.name))),
        ),
      );
    } else hash.update(JSON.stringify(tableInventory(db, name)));
  }
  return { remove, hash: hash.digest("hex") };
}

/** Only the unpublished candidate can be changed. Each file has its own
 * durable transaction; a restart checks the surviving rows on either side.
 * @param {{snapshot:string,destination:string,afterFile?:(which:string)=>void}} options */
export async function retireWorldSource({ snapshot, destination, afterFile }) {
  const cut = await verifyWorldCut(snapshot);
  const state = generation.parse(readState(path.join(destination, stateFile)));
  if (
    state.phase !== "reconciled" ||
    state.cutId !== cut.cutId ||
    state.worldId !== cut.worldId ||
    state.installationId !== cut.installationId
  )
    throw conflict();
  await checkCandidateResources(snapshot, destination);
  const checked = readState(path.join(destination, "reconciliation.json"));
  if (
    checked.cutId !== cut.cutId ||
    checked.worldId !== cut.worldId ||
    checked.installationId !== cut.installationId
  )
    throw conflict();
  const memory = new DatabaseSync(path.join(destination, "memory.sqlite"));
  let world;
  try {
    world = new DatabaseSync(path.join(destination, "gaia", "gaia.sqlite"));
    assertPersonalWorldBinding(memory, cut);
    const planFile = path.join(destination, "retirement-plan.json");
    const owned = {
      personal: retained(memory, true),
      world: retained(world, false),
    };
    if (!fs.existsSync(planFile)) {
      if (
        checked.personalHash !== databaseFingerprint(memory) ||
        checked.worldHash !== databaseFingerprint(world)
      )
        throw conflict();
      writeState(planFile, { cutId: cut.cutId, ...owned });
    }
    const plan = readState(planFile);
    if (
      plan.cutId !== cut.cutId ||
      plan.personal.hash !== owned.personal.hash ||
      plan.world.hash !== owned.world.hash
    )
      throw conflict();
    for (const [db, personal] of /** @type {const} */ ([
      [memory, true],
      [world, false],
    ])) {
      db.exec("PRAGMA foreign_keys=OFF");
      withImmediateTransaction(db, () => {
        const { remove, hash } = retained(db, personal);
        const expected = personal ? plan.personal : plan.world;
        if (
          hash !== expected.hash ||
          remove.some((name) => !expected.remove.includes(name))
        )
          throw conflict();
        if (personal) db.exec("DROP VIEW IF EXISTS dream_board_sources");
        for (const name of remove) db.exec("DROP TABLE " + quote(name));
        if (
          db.prepare("PRAGMA foreign_key_check").get() ||
          retained(db, personal).hash !== expected.hash
        )
          throw conflict();
      });
      afterFile?.(personal ? "memory" : "world");
    }
    assertPersonalWorldBinding(memory, cut);
    const result = {
      format: 1,
      cutId: cut.cutId,
      installationId: cut.installationId,
      worldId: cut.worldId,
      personalHash: databaseFingerprint(memory),
      worldHash: databaseFingerprint(world),
      retired: { personal: plan.personal.remove, world: plan.world.remove },
    };
    writeState(path.join(destination, "retirement.json"), result);
    return result;
  } finally {
    try {
      world?.close();
    } finally {
      memory.close();
    }
  }
}
