// @ts-check
import { parseArgs } from "node:util";
import { classifyError } from "../src/core/diagnostics.mjs";
import { reconcileWorldCut } from "../src/gaia/migration-reconcile.mjs";
import { importWorldDomains } from "../src/gaia/migration-domains.mjs";
import { stageWorldCut } from "../src/gaia/migration-stage.mjs";
import { inspectWorldSource } from "../src/gaia/migration-inventory.mjs";
import {
  snapshotWorldSource,
  verifyWorldCut,
} from "../src/gaia/migration-snapshot.mjs";

try {
  const [command, ...args] = process.argv.slice(2);
  if (
    ![
      "inventory",
      "snapshot",
      "verify",
      "stage",
      "migrate",
      "reconcile",
    ].includes(command)
  )
    throw Error("GAIA_INVALID_ARGUMENTS");
  const options = ["stage", "migrate", "reconcile"].includes(command)
    ? ["snapshot", "destination"]
    : command === "verify"
      ? ["snapshot"]
      : ["data", "config", ...(command === "snapshot" ? ["destination"] : [])];
  const { values } = parseArgs({
    args,
    options: Object.fromEntries(
      options.map((name) => [name, { type: "string" }]),
    ),
  });
  const data = values.data,
    config = values.config;
  let result;
  if (
    ["stage", "migrate", "reconcile"].includes(command) &&
    typeof values.snapshot === "string" &&
    values.snapshot.trim() &&
    typeof values.destination === "string" &&
    values.destination.trim()
  ) {
    result = await (
      command === "stage"
        ? stageWorldCut
        : command === "reconcile"
          ? reconcileWorldCut
          : importWorldDomains
    )({
      snapshot: values.snapshot,
      destination: values.destination,
    });
  } else if (
    command === "verify" &&
    typeof values.snapshot === "string" &&
    values.snapshot.trim()
  ) {
    result = await verifyWorldCut(values.snapshot);
  } else if (
    typeof data === "string" &&
    data.trim() &&
    (!config || typeof config === "string")
  ) {
    if (command === "inventory")
      result = inspectWorldSource(data, config || undefined);
    else if (
      command === "snapshot" &&
      typeof values.destination === "string" &&
      values.destination.trim()
    )
      result = await snapshotWorldSource({
        data,
        config: config || undefined,
        destination: values.destination,
      });
  }
  if (!result) throw Error("GAIA_INVALID_ARGUMENTS");
  console.log(JSON.stringify(result));
} catch (error) {
  const { code } = classifyError(error);
  console.error(
    JSON.stringify({
      code: code === "INTERNAL_ERROR" ? "GAIA_HABITAT_MIGRATION_INVALID" : code,
    }),
  );
  process.exitCode = 1;
}
