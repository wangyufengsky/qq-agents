// @ts-check
import {
  checkWorldStartup,
  selectedWorldPaths,
} from "../src/gaia/generation.mjs";
import { registeredWorldId } from "../src/gaia/host-identity.mjs";
import { attachWorldEvidence } from "../src/dream/board-history.mjs";
import { acquireProcessLock } from "../src/core/process-lifecycle.mjs";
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
const restoring = args.includes("--restore");
if (restoring) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
const lock = acquireProcessLock(root);
const controller = new AbortController();
const cancel = () => controller.abort();
process.once("SIGINT", cancel);
process.once("SIGTERM", cancel);
try {
  const selected = selectedWorldPaths(
    root,
    args.includes("--config") ? get("--config") : undefined,
  );
  if (selected.current) checkWorldStartup(selected);
  const file = path.join(selected.data, "memory.sqlite");
  const worldFile = path.join(
    path.dirname(selected.config),
    "gaia",
    "gaia.sqlite",
  );
  const agentId = get("--agent");
  if (restoring) {
    const archive = JSON.parse(fs.readFileSync(get("--file"), "utf8"));
    const store = new MemoryStore(file, { worldFile });
    try {
      const worldId = registeredWorldId(store.db);
      if (typeof worldId === "string")
        attachWorldEvidence(store.db, worldFile, worldId);
      // Defer evidence reconciliation until restore owns its transaction.
      restoreExport(store.bind(agentId, { reconcileBoard: false }), archive, {
        requireWorldEvidence: true,
      });
    } finally {
      store.close();
    }
    console.log("Restored into empty role. Start paused.");
  } else {
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile())
      throw Error("EXPORT_FILE_REQUIRED");
    await exportToFile({ file }, agentId, get("--file"), {
      offline: true,
      worldFile,
      signal: controller.signal,
    });
    console.log(
      "Private export written. Back up both media directories in the selected data generation.",
    );
  }
} finally {
  process.off("SIGINT", cancel);
  process.off("SIGTERM", cancel);
  lock.release();
}
