// @ts-check
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readState } from "../updates/installation.mjs";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { verifyWorldCut } from "./migration-snapshot.mjs";
import { openWorldDatabase, WorldIdentityMismatch } from "./storage.mjs";
import {
  importCultivatedCutpoint,
  readCultivatedCutpoint,
} from "./ecology-import.mjs";
import { migrateLegacyGardenEconomy } from "./property-economy-import.mjs";
import { migrateLegacyGardenItems } from "./property-items-import.mjs";
import { importSharedWorldLayouts } from "./habitat-layout-import.mjs";
import {
  importPrivateWorldRooms,
  importWorldBoard,
  importWorldStories,
} from "./habitat-room-import.mjs";
import { importWorldSocial } from "./habitat-social-import.mjs";
import { importGardenAuxiliary } from "./garden-auxiliary-import.mjs";
import { bindNativeGardenTables } from "./ecology-rule-tables.mjs";
import { initializeGardenRuleTables } from "./ecology-rule-schema.mjs";
import { installCultivatedGardenCommands } from "./ecology-garden-commands.mjs";
import { installCultivatedCalendarQueue } from "./ecology-calendar-queue.mjs";
import { importGardenHistory } from "./garden-history.mjs";
import { withGardenHistorySource } from "./legacy-garden-history.mjs";

import { lastWorldImportDomain } from "./generation.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @param {Db} memory @param {Db|null} previous @param {Db} world */
export function domainImports(memory, previous, world) {
  return new Map([
    [
      "residents-and-visits",
      () => {
        importWorldSocial(memory, world);
      },
    ],
    [
      "shared-layout",
      () => {
        importSharedWorldLayouts(memory, previous, world);
      },
    ],
    [
      "private-rooms",
      () => {
        importPrivateWorldRooms(memory, world);
      },
    ],
    [
      "stories",
      () => {
        importWorldStories(memory, world);
      },
    ],
    [
      "board",
      () => {
        importWorldBoard(memory, world);
      },
    ],
    [
      "ecology",
      () => {
        const cut = readCultivatedCutpoint(memory);
        if (cut) {
          importCultivatedCutpoint(world, cut);
          installCultivatedGardenCommands(world, cut.settings);
          installCultivatedCalendarQueue(world);
        }
      },
    ],
    [
      "garden-activities",
      () => {
        bindNativeGardenTables(world);
        initializeGardenRuleTables(world, { seed: false });
        importGardenAuxiliary(memory, world);
      },
    ],
    [
      "economy",
      () => {
        migrateLegacyGardenEconomy(memory, world);
      },
    ],
    [
      "property",
      () => {
        migrateLegacyGardenItems(memory, world);
      },
    ],
    [
      lastWorldImportDomain,
      () => {
        withGardenHistorySource(memory, (history) =>
          importGardenHistory(history, world),
        );
      },
    ],
  ]);
}

/** @param {Db} memory @param {Db|null} previous @param {Db} db
 * @param {{cutId:string,worldId:string,installationId:string}} cut @param {(domain:string)=>void} [afterDomain] */
export function applyWorldDomainBatches(
  memory,
  previous,
  db,
  cut,
  afterDomain,
) {
  const conflict = () => Error("GAIA_HABITAT_MIGRATION_CONFLICT");
  if (db.prepare("SELECT id FROM world").get()?.id !== cut.worldId)
    throw conflict();
  db.exec(`CREATE TABLE IF NOT EXISTS world_import_batches(
      domain TEXT PRIMARY KEY,cut_id TEXT NOT NULL, installation_id TEXT NOT NULL, world_id TEXT NOT NULL
    )`);
  const imports = domainImports(memory, previous ?? null, db);
  for (const [name, apply] of imports) {
    withImmediateTransaction(db, () => {
      const prior = db
        .prepare("SELECT * FROM world_import_batches WHERE domain=?")
        .get(name);
      if (prior) {
        if (
          prior.cut_id !== cut.cutId ||
          prior.installation_id !== cut.installationId ||
          prior.world_id !== cut.worldId
        )
          throw conflict();
        return;
      }
      apply();
      if (db.prepare("PRAGMA foreign_key_check").get()) throw conflict();
      db.prepare("INSERT INTO world_import_batches VALUES(?,?,?,?)").run(
        name,
        cut.cutId,
        cut.installationId,
        cut.worldId,
      );
    });
    afterDomain?.(name);
  }
  return [...imports.keys()];
}

/** @param {{snapshot:string,destination:string,afterDomain?:(name:string)=>void}} options */
export async function importWorldDomains({
  snapshot,
  destination,
  afterDomain,
}) {
  const cut = await verifyWorldCut(snapshot);
  const selector = readState(path.join(destination, "unification-state.json"));
  const conflict = () => Error("GAIA_HABITAT_MIGRATION_CONFLICT");
  if (
    selector.phase !== "staged" ||
    selector.cutId !== cut.cutId ||
    selector.worldId !== cut.worldId ||
    selector.installationId !== cut.installationId
  )
    throw conflict();
  const files = path.join(snapshot, "database");
  const memory = new DatabaseSync(path.join(files, "memory.sqlite"), {
    readOnly: true,
  });
  let previous, world;
  try {
    if (cut.source === "paired")
      previous = new DatabaseSync(path.join(files, "gaia.sqlite"), {
        readOnly: true,
      });
    world = openWorldDatabase(path.join(destination, "gaia", "gaia.sqlite"), {
      expectedWorldId: cut.worldId,
    });
    const domains = applyWorldDomainBatches(
      memory,
      previous ?? null,
      world,
      cut,
      afterDomain,
    );
    return {
      cutId: cut.cutId,
      worldId: cut.worldId,
      phase: selector.phase,
      domains,
    };
  } catch (error) {
    if (error instanceof WorldIdentityMismatch) throw conflict();
    throw error;
  } finally {
    try {
      world?.close();
    } finally {
      try {
        previous?.close();
      } finally {
        memory.close();
      }
    }
  }
}
