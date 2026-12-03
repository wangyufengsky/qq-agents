// @ts-check
import path from "node:path";
import { selectedWorldPaths } from "../src/gaia/generation.mjs";
import { parseArgs } from "node:util";
import { classifyError } from "../src/core/diagnostics.mjs";
import {
  createGaiaCheckpoint,
  restoreGaiaCheckpoint,
} from "../src/gaia/checkpoint.mjs";

const invalid = () => Error("GAIA_INVALID_ARGUMENTS");

/** @param {string[]} args */
async function main([command, ...args]) {
  if (command !== "backup" && command !== "restore") throw invalid();
  const names =
    command === "backup"
      ? ["data", "config", "world", "memory", "destination"]
      : ["source", "destination"];
  /** @type {Record<string,{type:"string"}>} */
  const options = Object.fromEntries(
    names.map((name) => [name, { type: "string" }]),
  );
  let values;
  try {
    ({ values } = parseArgs({ args, options }));
  } catch {
    throw invalid();
  }
  const { world, memory, source, destination } = values;
  if (!destination?.trim()) throw invalid();
  if (command === "backup" && values.data?.trim() && !world && !memory) {
    const active = selectedWorldPaths(path.resolve(values.data), values.config);
    return createGaiaCheckpoint({
      world: path.join(path.dirname(active.config), "gaia", "gaia.sqlite"),
      memory: path.join(active.data, "memory.sqlite"),
      destination,
    });
  }
  if (
    command === "backup" &&
    !values.data &&
    !values.config &&
    world?.trim() &&
    memory?.trim()
  )
    return createGaiaCheckpoint({ world, memory, destination });
  if (command === "restore" && source?.trim())
    return restoreGaiaCheckpoint({ source, destination });
  throw invalid();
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
