// @ts-check
import { openSync, closeSync, fstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { classifyError } from "../src/core/diagnostics.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import {
  verifyWorldPack,
  installWorldPack,
  listWorldPacks,
  retireWorldPack,
} from "../src/gaia/world-packs.mjs";

const argumentsError = () => Error("GAIA_INVALID_ARGUMENTS");

/** @param {string} path */
function readManifest(path) {
  const file = openSync(path, "r");
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.size > 131072) throw argumentsError();
    const contents = readFileSync(file, "utf8");
    try {
      return JSON.parse(contents);
    } catch {
      throw argumentsError();
    }
  } finally {
    closeSync(file);
  }
}

/** @param {string[]} argv */
function main([command, ...args]) {
  const commands = {
    verify: ["manifest"],
    install: ["data", "manifest"],
    list: ["data"],
    retire: ["data", "pack", "version"],
  };
  if (!command || !Object.hasOwn(commands, command)) throw argumentsError();
  const names = commands[/** @type {keyof typeof commands} */ (command)];
  /** @type {Record<string, {type:"string"}>} */
  const options = Object.fromEntries(
    names.map((name) => [name, { type: "string" }]),
  );
  const { values, tokens } = parseArgs({ args, options, tokens: true });
  if (
    tokens.length !== names.length ||
    names.some((name) => !values[name]?.trim())
  )
    throw argumentsError();

  const { data = "", manifest = "", pack = "", version = "" } = values;
  if (command === "verify") return verifyWorldPack(readManifest(manifest));
  const world = new WorldKernel(join(resolve(data), "gaia.sqlite"), {
    create: false,
  });
  try {
    world.status();
    if (command === "list") return listWorldPacks(world);
    if (command === "install")
      return installWorldPack(world, readManifest(manifest));
    if (
      !/^[1-9][0-9]*$/.test(version) ||
      !Number.isSafeInteger(Number(version))
    )
      throw argumentsError();
    return retireWorldPack(world, pack, Number(version));
  } finally {
    world.close();
  }
}

try {
  console.log(JSON.stringify(main(process.argv.slice(2))));
} catch (error) {
  const code = classifyError(error).code;
  console.error(
    JSON.stringify({
      code: code === "INTERNAL_ERROR" ? "GAIA_CLI_FAILED" : code,
    }),
  );
  process.exitCode = 1;
}
