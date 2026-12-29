import { selectedWorldPaths } from "../src/gaia/generation.mjs";
import { recoverDeadProcessLock } from "../src/core/process-lifecycle.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, execFileSync } from "node:child_process";
import { resolveManagedStartup } from "../src/updates/startup-target.mjs";
import { waitForDrain } from "../src/updates/drain.mjs";
import {
  NativeQQ,
  processIdentity,
  ownsProcess,
  readJson,
  writeJson,
  sleep,
  portBusy,
} from "./lib/local-process.mjs";

const args = process.argv.slice(2),
  command = args[0] || "status";
const option = (name) =>
  args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const root = path.resolve(
  option("--data") || process.env.QQ_UNIFIED_DATA || ".runtime",
);
const config = readJson(selectedWorldPaths(root).config);
const deployment = fs.existsSync(path.join(root, "deployment.json"))
  ? readJson(path.join(root, "deployment.json"))
  : {};
const codeRoot =
  deployment.codeRoot ||
  path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const base = `http://127.0.0.1:${config.port}`;
const consoleUrl = base + "/?view=overview";
const tokenFile = path.join(root, "admin-token");
const recordFile = path.join(root, "launcher-process.json");
const nativeFile = path.join(root, "native-profiles.json");
const connections = config.connections ?? [];
const warnings = [];
const unavailable = new Set();
function warn(id, error) {
  const code = /^(NATIVE_[A-Z_]+|INVALID_NATIVE_PROFILE)$/.test(error?.message)
    ? error.message
    : "QQ_START_FAILED";
  warnings.push({ id, code });
}
// A stale native profile must never authorize starting, attaching to, or
// stopping an unverified process. Local life can still start independently.
function nativeProfiles() {
  let entries;
  try {
    entries = fs.existsSync(nativeFile) ? readJson(nativeFile).profiles : [];
    if (!Array.isArray(entries)) throw Error("INVALID_NATIVE_PROFILE");
    // A retained rollback profile never authorizes touching a migrated account.
    const selected = entries.filter((p) =>
      connections.some(
        (c) =>
          (c.gateway ?? "napcat") === "napcat" &&
          c.id === p?.id &&
          (command === "qq-stop" || command === "status" || c.enabled),
      ),
    );
    const manager = new NativeQQ(selected);
    for (const p of manager.profiles) {
      const c = connections.find((c) => c.id === p.id);
      if (
        !c ||
        c.accountId !== p.accountId ||
        c.httpUrl !== p.httpUrl ||
        c.wsUrl !== p.wsUrl
      ) {
        if (command === "qq-stop") throw Error("NATIVE_CONNECTION_MISMATCH");
        unavailable.add(p.id);
        warn(p.id, Error("NATIVE_CONNECTION_MISMATCH"));
      }
    }
    return manager;
  } catch (error) {
    if (command === "qq-stop") throw error;
    warn(null, error);
    for (const c of connections)
      if (
        (c.gateway ?? "napcat") === "napcat" &&
        (!Array.isArray(entries) || entries.some((p) => p?.id === c.id))
      )
        unavailable.add(c.id);
    return new NativeQQ([]);
  }
}
const native = nativeProfiles();
async function api(route, body) {
  const response = await fetch(base + "/api/" + route, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "x-admin-token": fs.readFileSync(tokenFile, "utf8").trim(),
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw Error(`CONSOLE_HTTP_${response.status}`);
  return response.json();
}
function bridgeRecord() {
  return fs.existsSync(recordFile) ? readJson(recordFile) : null;
}
function verifiedBridge() {
  const r = bridgeRecord(),
    i = processIdentity(r?.pid);
  if (i && !ownsProcess(r, i, r.command, root))
    throw Error("BRIDGE_PID_OWNERSHIP_MISMATCH");
  return i ? r : null;
}
async function status() {
  const listening = await portBusy(config.port);
  const live = listening ? await api("status") : null;
  return {
    consoleUrl,
    bridge: live
      ? {
          mode: live.mode,
          globalPaused: live.globalPaused,
          connections: live.connections,
          agents: live.agents,
          pendingDisclosureCount: live.disclosureRequests?.length || 0,
        }
      : { running: false },
    native: native.profiles.map((p) => {
      try {
        return native.status(p);
      } catch (error) {
        warn(p.id, error);
        return { id: p.id, owned: false };
      }
    }),
    ...(warnings.length ? { warnings } : {}),
  };
}
async function connectAndResume() {
  const current = await api("status");
  if (current.mode === "isolated") {
    if (args.includes("--resume")) throw Error("ISOLATED_MODE");
    return;
  }
  // Start each enabled channel separately. Native readiness can take a
  // minute and is only a prerequisite for that channel's own attachment.
  const channels = connections
    .filter((c) => c.enabled && !unavailable.has(c.id))
    .map(async (c) => {
      try {
        if (current.connections.some((x) => x.id === c.id && x.connected))
          return;
        if (
          current.connections.some(
            (x) => x.id === c.id && x.manualConnectRequired,
          )
        )
          return;
        if ((c.gateway ?? "napcat") === "napcat") {
          await native.start([c.id]);
          await native.waitReady([c.id]);
        }
        await api("connection", {
          id: c.id,
          action: "connect",
          background: true,
        });
      } catch (error) {
        warn(c.id, error);
      }
    });
  try {
    if (args.includes("--resume")) {
      // Preserve per-agent and per-conversation pause preferences. Only lift the boot barrier.
      for (const a of config.agents.filter((a) => !a.paused))
        await api("models", { agentId: a.id });
      await api("pause", { paused: false });
    }
  } finally {
    await Promise.all(channels);
  }
}
function checkGames() {
  const database = path.join(root, "games", "rooms.sqlite");
  if (!fs.existsSync(database)) return;
  const target =
    deployment.managedUpdates === true
      ? resolveManagedStartup({ root, bundledRoot: codeRoot }).current.codeRoot
      : codeRoot;
  const script = path.join(target, "scripts", "game-compatibility.mjs");
  if (!fs.existsSync(script))
    throw Error("GAME_COMPATIBILITY_CHECK_UNAVAILABLE");
  try {
    execFileSync(process.execPath, [script, database], {
      stdio: "pipe",
      timeout: 15000,
    });
  } catch {
    throw Error("GAME_DEPLOYMENT_INCOMPATIBLE");
  }
}
async function start() {
  checkGames();
  if (await portBusy(config.port)) {
    await api("status");
    await connectAndResume();
    return;
  }
  if (verifiedBridge()) throw Error("BRIDGE_START_IN_PROGRESS");
  recoverDeadProcessLock(root);
  const entry = path.join(
    codeRoot,
    deployment.managedUpdates === true
      ? "src/updates/supervisor.mjs"
      : "src/main.mjs",
  );
  if (!fs.existsSync(entry)) throw Error("DEPLOYED_CODE_MISSING");
  const secretsFile = path.join(root, "secrets.json");
  const secrets = fs.existsSync(secretsFile) ? readJson(secretsFile) : {};
  if (Object.values(secrets).some((v) => typeof v !== "string"))
    throw Error("INVALID_LOCAL_SECRETS");
  const fd = fs.openSync(path.join(root, "bridge.log"), "a", 0o600);
  const childArgs = [
    entry,
    "--data",
    root,
    ...(config.mode === "live" ? ["--live"] : []),
  ];
  let child;
  try {
    child = spawn(process.execPath, childArgs, {
      cwd: codeRoot,
      env: { ...process.env, ...secrets },
      detached: true,
      stdio: ["ignore", fd, fd],
    });
  } finally {
    fs.closeSync(fd);
  }
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", () => reject(Error("BRIDGE_START_FAILED")));
  });
  child.unref();
  const identity = processIdentity(child.pid);
  const record = {
    pid: child.pid,
    born: identity?.born,
    command: [process.execPath, ...childArgs].join(" "),
    scope: root,
  };
  if (!ownsProcess(record, identity, record.command, root))
    throw Error("BRIDGE_PID_OWNERSHIP_MISMATCH");
  writeJson(recordFile, record);
  for (let i = 0; i < 60; i++) {
    if (!processIdentity(child.pid)) throw Error("BRIDGE_EXITED_DURING_START");
    if (await portBusy(config.port)) {
      await connectAndResume();
      return;
    }
    await sleep(500);
  }
  throw Error("BRIDGE_START_TIMEOUT");
}
async function stop() {
  const r = verifiedBridge();
  if (!r) {
    if (await portBusy(config.port))
      throw Error("UNMANAGED_BRIDGE_REQUIRES_EXPLICIT_MIGRATION");
    return;
  }
  // Both entries handle SIGTERM through runtime shutdown. A second HTTP pause
  // would be rejected by the drain gate and prevent an explicitly requested stop.
  process.kill(r.pid, "SIGTERM");
  for (let i = 0; i < 60 && processIdentity(r.pid); i++) await sleep(500);
  if (processIdentity(r.pid)) throw Error("BRIDGE_STOP_INCOMPLETE");
  fs.rmSync(recordFile, { force: true });
}
let lock;
try {
  if (command !== "status") {
    lock = path.join(root, "launcher-operation.lock");
    const fd = fs.openSync(lock, "wx", 0o600);
    fs.writeFileSync(fd, String(process.pid));
    fs.closeSync(fd);
  }
  if (command === "start") await start();
  else if (command === "stop") await stop();
  else if (command === "restart") {
    checkGames();
    if (verifiedBridge() && (await portBusy(config.port)))
      await waitForDrain(() => api("maintenance", {}));
    await stop();
    await start();
  } else if (command === "qq-stop") {
    if (await portBusy(config.port)) throw Error("STOP_BRIDGE_BEFORE_QQ");
    await native.stop();
  } else if (command !== "status" && command !== "open")
    throw Error(
      "Usage: robots.mjs start|stop|restart|status|open|qq-stop --data DIRECTORY [--resume] [--open]",
    );
  if (command === "open" || args.includes("--open"))
    execFileSync("open", [consoleUrl]);
  console.log(JSON.stringify(await status(), null, 2));
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  if (
    lock &&
    fs.existsSync(lock) &&
    fs.readFileSync(lock, "utf8") === String(process.pid)
  )
    fs.rmSync(lock);
}
