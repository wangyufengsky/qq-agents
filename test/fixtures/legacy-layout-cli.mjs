import { selectedWorldPaths } from "../../src/gaia/generation.mjs";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { classifyError } from "../../src/core/diagnostics.mjs";
import { acquireProcessLock } from "../../src/core/process-lifecycle.mjs";
import { createGaiaCheckpoint } from "../../src/gaia/checkpoint.mjs";
import {
  migrateSharedLayouts,
  rollbackSharedLayouts,
} from "./legacy-layout-authority.mjs";
import { openWorldDatabase } from "../../src/gaia/storage.mjs";

const invalid = () => Error("GAIA_HABITAT_MIGRATION_INVALID");

/** @param {string[]} args */
async function main([command, ...args]) {
  if (command !== "migrate" && command !== "rollback") throw invalid();
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: { data: { type: "string" }, backup: { type: "string" } },
    }));
  } catch {
    throw invalid();
  }
  const { data, backup } = values;
  if (!data?.trim() || !backup?.trim()) throw invalid();
  const root = path.resolve(data);
  if (selectedWorldPaths(root).current)
    throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
  const memoryFile = path.join(root, "memory.sqlite");
  const worldFile = path.join(root, "gaia", "gaia.sqlite");
  if (
    ![memoryFile, worldFile].every((file) =>
      fs.lstatSync(file, { throwIfNoEntry: false })?.isFile(),
    )
  )
    throw invalid();

  const processLock = acquireProcessLock(root);
  try {
    const checkpoint = await createGaiaCheckpoint({
      world: worldFile,
      memory: memoryFile,
      destination: backup,
    });
    const memory = new DatabaseSync(
      pathToFileURL(memoryFile).href + "?mode=rw",
    );
    try {
      memory.exec("PRAGMA busy_timeout=5000");
      const world = openWorldDatabase(worldFile);
      try {
        if (
          world.prepare("SELECT id FROM world").get()?.id !== checkpoint.worldId
        )
          throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
        const change =
          command === "migrate" ? migrateSharedLayouts : rollbackSharedLayouts;
        return change(memory, world);
      } finally {
        world.close();
      }
    } finally {
      memory.close();
    }
  } finally {
    processLock.release();
  }
}

try {
  console.log(JSON.stringify(await main(process.argv.slice(2))));
} catch (error) {
  const code = classifyError(error).code;
  console.error(
    JSON.stringify({
      code: code === "INTERNAL_ERROR" ? "GAIA_CLI_FAILED" : code,
    }),
  );
  process.exitCode = 1;
}
