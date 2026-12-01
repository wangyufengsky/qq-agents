// @ts-check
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
      ? ["world", "memory", "destination"]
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
  if (command === "backup" && world?.trim() && memory?.trim())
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
