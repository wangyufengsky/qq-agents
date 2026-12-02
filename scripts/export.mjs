// @ts-check
import { selectedWorldPaths } from "../src/gaia/generation.mjs";
import fs from "node:fs";
import path from "node:path";
import { MemoryStore } from "../src/memory/store.mjs";
import { restoreExport } from "../src/memory/migrate.mjs";
import { exportToFile } from "../src/memory/export.mjs";
const args = process.argv.slice(2),
  get = (/** @type {string} */ k) => args[args.indexOf(k) + 1];
if (
  !args.includes("--data") ||
  !args.includes("--agent") ||
  !args.includes("--file")
)
  throw Error(
    "Usage: --data DATA_DIR --agent AGENT_ID --file PRIVATE_EXPORT_JSON [--restore]",
  );
const root = path.resolve(get("--data"));
if (fs.existsSync(path.join(root, "process.lock")))
  throw Error("STOP_DESTINATION_BEFORE_EXPORT_OR_RESTORE");
const selected = selectedWorldPaths(
  root,
  args.includes("--config") ? get("--config") : undefined,
);
const file = path.join(selected.data, "memory.sqlite");
const controller = new AbortController();
const cancel = () => controller.abort();
process.once("SIGINT", cancel);
process.once("SIGTERM", cancel);
try {
  const agentId = get("--agent");
  if (args.includes("--restore")) {
    const store = new MemoryStore(file);
    try {
      restoreExport(
        store.bind(agentId),
        JSON.parse(fs.readFileSync(get("--file"), "utf8")),
      );
    } finally {
      store.close();
    }
    console.log("Restored into empty database. Start paused.");
  } else {
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile())
      throw Error("EXPORT_FILE_REQUIRED");
    await exportToFile({ file }, agentId, get("--file"), {
      offline: true,
      worldFile: path.join(
        path.dirname(selected.config),
        "gaia",
        "gaia.sqlite",
      ),
      signal: controller.signal,
    });
    console.log(
      "Private export written. Back up both media directories in the selected data generation.",
    );
  }
} finally {
  process.off("SIGINT", cancel);
  process.off("SIGTERM", cancel);
}
