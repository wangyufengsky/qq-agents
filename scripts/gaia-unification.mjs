// @ts-check
import { parseArgs } from "node:util";
import { classifyError } from "../src/core/diagnostics.mjs";
import { reconcileWorldCut } from "../src/gaia/migration-reconcile.mjs";
import { importWorldDomains } from "../src/gaia/migration-domains.mjs";
import { stageWorldCut } from "../src/gaia/migration-stage.mjs";
import { inspectInstallation } from "../src/gaia/migration-inventory.mjs";
import {
  snapshotWorldSource,
  verifyWorldCut,
} from "../src/gaia/migration-snapshot.mjs";

import { probeInstalledWorld } from "../src/updates/world-preflight.mjs";
import { retireWorldSource } from "../src/gaia/migration-retire.mjs";
import {
  publishWorldCut,
  openPublishedWorld,
  probePublishedWorld,
} from "../src/gaia/migration-cutover.mjs";

/** @typedef {{data:string,config?:string,snapshot:string,destination:string}} Inputs */
/** @type {Record<string,{required:(keyof Inputs)[],optional?:(keyof Inputs)[],run:(options:Inputs)=>unknown}>} */
const commands = {
  "runtime-probe": {
    required: ["data"],
    run: ({ data }) => probeInstalledWorld(data),
  },
  inventory: {
    required: ["data"],
    optional: ["config"],
    run: ({ data, config }) => inspectInstallation(data, config),
  },
  snapshot: {
    required: ["data", "destination"],
    optional: ["config"],
    run: snapshotWorldSource,
  },
  verify: {
    required: ["snapshot"],
    run: ({ snapshot }) => verifyWorldCut(snapshot),
  },
  stage: { required: ["snapshot", "destination"], run: stageWorldCut },
  migrate: { required: ["snapshot", "destination"], run: importWorldDomains },
  reconcile: { required: ["snapshot", "destination"], run: reconcileWorldCut },
  retire: { required: ["snapshot", "destination"], run: retireWorldSource },
  publish: {
    required: ["data", "snapshot", "destination"],
    optional: ["config"],
    run: publishWorldCut,
  },
  probe: { required: ["data"], run: ({ data }) => probePublishedWorld(data) },
  open: { required: ["data", "snapshot"], run: openPublishedWorld },
};
try {
  const [command, ...args] = process.argv.slice(2);
  if (!Object.hasOwn(commands, command)) throw Error("GAIA_INVALID_ARGUMENTS");
  const spec = commands[command];
  const names = [...spec.required, ...(spec.optional ?? [])];
  const { values } = parseArgs({
    args,
    options: {
      data: { type: "string" },
      snapshot: { type: "string" },
      destination: { type: "string" },
      config: { type: "string" },
    },
  });
  if (
    Object.keys(values).some(
      (name) => !names.some((allowed) => allowed === name),
    ) ||
    spec.required.some((name) => !values[name]?.trim())
  )
    throw Error("GAIA_INVALID_ARGUMENTS");
  console.log(
    JSON.stringify(
      await spec.run({
        data: values.data ?? "",
        snapshot: values.snapshot ?? "",
        destination: values.destination ?? "",
        config: values.config,
      }),
    ),
  );
} catch (error) {
  const { code } = classifyError(error);
  console.error(
    JSON.stringify({
      code: code === "INTERNAL_ERROR" ? "GAIA_HABITAT_MIGRATION_INVALID" : code,
    }),
  );
  process.exitCode = 1;
}
