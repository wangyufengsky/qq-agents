// @ts-check
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { classifyError, Diagnostics } from "../core/diagnostics.mjs";
import { isGaiaCheckpoint, inspectGaiaCheckpoint } from "./checkpoint.mjs";
import { openOfflineWorld } from "./offline-world.mjs";

const argumentsError = () => Error("GAIA_INVALID_ARGUMENTS");
const commandOptions = {
  init: [],
  run: [],
  status: [],
  events: ["after", "limit"],
  pause: ["request-id"],
  resume: ["request-id"],
  "set-moisture": ["request-id", "expected-version", "moist"],
};

const diagnostics = new Diagnostics();

/** @param {unknown} record */
function output(record) {
  console.log(JSON.stringify(record));
}

/** @param {string | undefined} value @param {number} minimum */
function integer(value, minimum) {
  const number = Number(value);
  if (
    !/^\d+$/.test(value ?? "") ||
    !Number.isSafeInteger(number) ||
    number < minimum
  )
    throw argumentsError();
  return number;
}

/** @param {unknown} error */
function safeError(error) {
  if (classifyError(error).code !== "INTERNAL_ERROR") return error;
  return Error("GAIA_CLI_FAILED", { cause: error });
}

/** @param {import("./kernel.mjs").WorldKernel} world */
async function run(world) {
  const stop = new AbortController();
  const signal = () => stop.abort();
  process.on("SIGINT", signal);
  process.on("SIGTERM", signal);
  try {
    output({ event: "started", status: world.status() });
    let backoff = 1000;
    let catchingUp = false;
    while (!stop.signal.aborted) {
      let wait = 1000;
      try {
        const result = world.advance();
        if (!result.paused) {
          if (backoff > 1000) output({ event: "recovered" });
          backoff = 1000;
        }
        const nextCatchingUp = result.backlogged || result.backlogMs > 0;
        if (result.processed > 0 || nextCatchingUp !== catchingUp)
          output({ event: "advanced", ...result });
        catchingUp = nextCatchingUp;
      } catch (error) {
        diagnostics.report(safeError(error), { component: "gaia" });
        wait = backoff;
        backoff = Math.min(backoff * 2, 30000);
      }
      try {
        await delay(wait, undefined, { signal: stop.signal });
      } catch (error) {
        if (!stop.signal.aborted) throw error;
      }
    }
    output({ event: "stopped" });
  } finally {
    process.removeListener("SIGINT", signal);
    process.removeListener("SIGTERM", signal);
  }
}

/** @param {string[]} args */
async function main([command, ...args]) {
  if (!command || !Object.hasOwn(commandOptions, command))
    throw argumentsError();
  /** @type {string[]} */
  const allowed =
    commandOptions[/** @type {keyof typeof commandOptions} */ (command)];
  /** @type {Record<string, {type: "string"}>} */
  const options = Object.fromEntries(
    ["data", ...allowed].map((name) => [name, { type: "string" }]),
  );
  let values;
  try {
    ({ values } = parseArgs({ args, options }));
  } catch {
    throw argumentsError();
  }
  const data = values.data;
  if (!data?.trim()) throw argumentsError();
  const requestId = values["request-id"] ?? "";
  if (allowed.includes("request-id") && !requestId?.trim())
    throw argumentsError();
  if (isGaiaCheckpoint(data)) {
    if (command !== "status" && command !== "events")
      throw Error("GAIA_HABITAT_MIGRATION_CONFLICT");
    output(
      await inspectGaiaCheckpoint(
        data,
        command,
        integer(values.after ?? "0", 0),
        integer(values.limit ?? "100", 1),
      ),
    );
    return;
  }
  const offline = openOfflineWorld(
    data,
    command === "init",
    command === "status" || command === "events",
  );
  const { world } = offline;
  try {
    switch (command) {
      case "init":
        output(offline.initialized);
        break;
      case "run":
        await run(world);
        break;
      case "status":
        output(world.status());
        break;
      case "events":
        output(
          world.events(
            integer(values.after ?? "0", 0),
            integer(values.limit ?? "100", 1),
          ),
        );
        break;
      case "pause":
      case "resume":
        output(world.command("admin", { type: command, requestId }));
        break;
      case "set-moisture":
        if (values.moist !== "true" && values.moist !== "false")
          throw argumentsError();
        output(
          world.command("admin", {
            type: command,
            requestId,
            target: "plant",
            expectedVersion: integer(values["expected-version"], 1),
            moist: values.moist === "true",
          }),
        );
        break;
    }
  } finally {
    offline.close();
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  diagnostics.report(safeError(error), { component: "gaia" });
  process.exitCode = 1;
}
