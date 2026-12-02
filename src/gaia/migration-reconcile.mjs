// @ts-check
import { databaseFingerprint } from "../core/sqlite-fingerprint.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  assertPersonalWorldBinding,
  generationBindingTable,
  registeredWorldId,
  worldIdentityTable,
} from "./host-identity.mjs";
import { isDeepStrictEqual } from "node:util";
import { readState, writeState } from "../updates/installation.mjs";
import { generation } from "./generation.mjs";
import {
  sourceResourceEntries,
  verifyWorldCut,
} from "./migration-snapshot.mjs";
import { worldSourcePaths } from "./migration-inventory.mjs";
import { checkNativeWorld } from "./migration-data-check.mjs";
import { reconcileCultivatedCutpoint } from "./ecology-import.mjs";
import { reconcileLegacyGardenProperty } from "./property-reconcile.mjs";
import { reconcileSharedWorldLayouts } from "./habitat-layout-import.mjs";
import {
  reconcilePrivateWorldRooms,
  reconcileWorldStories,
  reconcileWorldBoard,
} from "./habitat-room-import.mjs";
import { reconcileWorldSocial } from "./habitat-social-import.mjs";
import { reconcileGardenAuxiliary } from "./garden-auxiliary-import.mjs";
import { reconcileGardenHistory } from "./garden-history.mjs";
import { withGardenHistorySource } from "./legacy-garden-history.mjs";
import { stageWorldMedia } from "./world-media-import.mjs";
import { domainImports } from "./migration-domains.mjs";
import { candidateConfig, readCutConfig } from "./migration-config.mjs";

const conflict = () => Error("GAIA_HABITAT_MIGRATION_CONFLICT");

/** @param {string} snapshot @param {string} candidate */
export async function checkCandidateResources(snapshot, candidate) {
  const source = path.join(snapshot, "resources");
  const entries = await sourceResourceEntries(worldSourcePaths(source), null);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "gaia-media-check-"));
  try {
    const media = stageWorldMedia({
      sourceMedia: path.join(source, "media"),
      sourceWorldMedia: path.join(source, "world-media"),
      targetMedia: path.join(scratch, "media"),
      worldMedia: path.join(scratch, "world-media"),
    });
    const policy = candidateConfig(
      readCutConfig(path.join(source, "config.json")),
    );
    fs.writeFileSync(path.join(scratch, "config.json"), policy, {
      mode: 0o600,
    });
    const relocated = (
      await sourceResourceEntries(worldSourcePaths(scratch), null)
    ).filter(
      (entry) =>
        entry.name === "config.json" || entry.name.startsWith("world-media/"),
    );
    const moved = new Set(
      relocated
        .filter((entry) => entry.name.startsWith("world-media/"))
        .map((entry) => entry.name.slice("world-".length)),
    );
    const expected = entries
      .filter(
        (entry) =>
          entry.name !== "deployment.json" &&
          entry.name !== "config.json" &&
          !entry.name.startsWith("world-media/") &&
          !moved.has(entry.name),
      )
      .concat(relocated);
    const actual = await sourceResourceEntries(
      worldSourcePaths(candidate),
      null,
    );
    /** @param {{name:string}} a @param {{name:string}} b */
    const sort = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    if (!isDeepStrictEqual(expected.sort(sort), actual.sort(sort)))
      throw conflict();
    return { files: actual.length, ...media };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** @param {{snapshot:string,destination:string}} options */
export async function reconcileWorldCut({ snapshot, destination }) {
  const cut = await verifyWorldCut(snapshot);
  const marker = path.join(destination, "unification-state.json");
  const state = generation.parse(readState(marker));
  if (
    !["staged", "reconciled"].includes(state.phase) ||
    state.cutId !== cut.cutId ||
    state.worldId !== cut.worldId ||
    state.installationId !== cut.installationId
  )
    throw conflict();
  const root = path.join(snapshot, "database");
  const source = new DatabaseSync(path.join(root, "memory.sqlite"), {
    readOnly: true,
  });
  let previous, candidate, personal;
  try {
    source.exec("BEGIN");
    personal = new DatabaseSync(path.join(destination, "memory.sqlite"), {
      readOnly: true,
    });
    personal.exec("BEGIN");
    assertPersonalWorldBinding(personal, cut);
    const sourceWorld = registeredWorldId(source);
    if (sourceWorld !== undefined && sourceWorld !== cut.worldId)
      throw conflict();
    const derivedTables = new Set([generationBindingTable]);
    if (sourceWorld === undefined) derivedTables.add(worldIdentityTable);
    if (
      databaseFingerprint(personal, { derivedTables }) !==
      databaseFingerprint(source, { derivedTables })
    )
      throw conflict();
    const personalHash = databaseFingerprint(personal);
    if (cut.source === "paired")
      previous = new DatabaseSync(path.join(root, "gaia.sqlite"), {
        readOnly: true,
      });
    candidate = new DatabaseSync(
      path.join(destination, "gaia", "gaia.sqlite"),
      { readOnly: true },
    );
    candidate.exec("BEGIN");
    if (
      candidate.prepare("SELECT id FROM world").get()?.id !== cut.worldId ||
      candidate.prepare("PRAGMA integrity_check").get()?.integrity_check !==
        "ok" ||
      candidate.prepare("PRAGMA foreign_key_check").get()
    )
      throw conflict();
    const batches = candidate
      .prepare(
        "SELECT domain FROM world_import_batches WHERE cut_id=? AND world_id=? AND installation_id=? ORDER BY domain",
      )
      .all(cut.cutId, cut.worldId, cut.installationId)
      .map((row) => row.domain);
    if (
      !isDeepStrictEqual(
        batches,
        [...domainImports(source, previous ?? null, candidate).keys()].sort(),
      )
    )
      throw conflict();
    const property = reconcileLegacyGardenProperty(source, candidate);
    if (!property.ok) throw conflict();
    const journalTarget = candidate;

    const report = {
      format: 1,
      cutId: cut.cutId,
      worldId: cut.worldId,
      installationId: cut.installationId,
      native: checkNativeWorld(
        previous ? path.join(root, "gaia.sqlite") : null,
        source,
        previous ?? null,
        candidate,
        cut,
      ),
      ecology: reconcileCultivatedCutpoint(source, candidate),
      property: property.sections,
      activities: reconcileGardenAuxiliary(source, candidate),
      social: reconcileWorldSocial(source, candidate),
      rooms: reconcilePrivateWorldRooms(source, candidate),
      stories: reconcileWorldStories(source, candidate),
      board: reconcileWorldBoard(source, candidate),
      shared: reconcileSharedWorldLayouts(source, previous ?? null, candidate),
      history: withGardenHistorySource(source, (history) =>
        reconcileGardenHistory(history, journalTarget),
      ),
      resources: await checkCandidateResources(snapshot, destination),
      personalHash,
      worldHash: databaseFingerprint(candidate),
    };
    writeState(path.join(destination, "reconciliation.json"), report);
    writeState(marker, { ...state, phase: "reconciled" });
    return report;
  } finally {
    try {
      candidate?.close();
    } finally {
      try {
        previous?.close();
      } finally {
        try {
          personal?.close();
        } finally {
          source.close();
        }
      }
    }
  }
}
