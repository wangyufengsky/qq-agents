// @ts-check
import path from "node:path";
import { execFileSync } from "node:child_process";

/** @type {WeakSet<import("node:child_process").ChildProcess>} */
const terminatedGroups = new WeakSet();
/** @param {import("node:child_process").ChildProcess} child @param {NodeJS.Signals} signal */
export function stopTree(child, signal) {
  if (!child.pid || terminatedGroups.has(child)) return;
  try {
    if (process.platform === "win32") {
      if (child.exitCode !== null || child.signalCode !== null) return;
      execFileSync(
        path.join(
          process.env.SystemRoot || "C:\\Windows",
          "System32",
          "taskkill.exe",
        ),
        ["/pid", String(child.pid), "/T", "/F"],
        { stdio: "ignore", windowsHide: true, timeout: 10000 },
      );
    } else {
      // A dead group leader can leave descendants holding the stdio pipes open.
      // Escalate the owned group once, independently of the leader's exit state.
      if (signal === "SIGKILL") terminatedGroups.add(child);
      process.kill(-child.pid, signal);
    }
  } catch {
    if (child.exitCode === null && child.signalCode === null)
      child.kill(signal);
  }
}
