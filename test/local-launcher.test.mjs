import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { randomInt } from "node:crypto";
import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { temp, fixture, config } from "./helpers.mjs";
import { knownErrorCodes } from "../src/core/error-codes.mjs";
import {
  NativeQQ,
  nativeEnv,
  nativeProfile,
  ownsProcess,
  writeJson,
} from "../scripts/lib/local-process.mjs";
const exec = promisify(execFile);
async function launcherPort() {
  // The launcher needs a fixed port across restart. Use a range below the default
  // ephemeral ports on Linux and macOS so concurrent listen(0) calls cannot race it.
  const first = 16000;
  const count = 8000;
  const start = randomInt(count);
  for (let offset = 0; offset < count; offset++) {
    const port = first + ((start + offset) % count);
    const probe = http.createServer();
    try {
      await new Promise((resolve, reject) => {
        probe.once("error", reject);
        probe.listen(port, "127.0.0.1", resolve);
      });
    } catch (error) {
      if (error.code === "EADDRINUSE") continue;
      throw error;
    }
    await new Promise((resolve) => probe.close(resolve));
    return port;
  }
  throw Error("No available local launcher fixture port");
}

function reportLauncherFailure(t, root) {
  for (const file of ["bridge.log", "updates-runtime/manager.log"]) {
    try {
      // Child logs belong to this synthetic fixture. Only publish known codes.
      const log = fs.readFileSync(path.join(root, file), "utf8");
      const words = log.match(/\b[A-Z][A-Z0-9_]+\b/g) ?? [];
      const codes = new Set(words.filter((word) => knownErrorCodes.has(word)));
      if (codes.size) t.diagnostic(`${file}: ${[...codes].join(", ")}`);
    } catch {
      // Diagnostics must not replace the original failure.
    }
  }
}

async function checkLauncher(t, root, launch, check) {
  try {
    await check();
  } catch (error) {
    reportLauncherFailure(t, root);
    await launch("stop").catch(() => {
      t.diagnostic("Launcher cleanup also failed");
    });
    throw error;
  }
  try {
    await launch("stop");
  } catch (error) {
    reportLauncherFailure(t, root);
    throw error;
  }
}
for (const managedUpdates of [true, false])
  test(
    `local launcher restarts and stops drained services (managed=${managedUpdates})`,
    { skip: process.platform === "win32" },
    async (t) => {
      const root = temp(t),
        codeRoot = fileURLToPath(new URL("..", import.meta.url));
      const port = await launcherPort();
      const value = config(0);
      value.mode = "isolated";
      value.port = port;
      writeJson(path.join(root, "config.json"), value);
      writeJson(path.join(root, "deployment.json"), {
        codeRoot,
        managedUpdates,
      });
      const launch = (action) =>
        exec(
          process.execPath,
          [path.join(codeRoot, "scripts/robots.mjs"), action, "--data", root],
          { timeout: 45000 },
        );
      await checkLauncher(t, root, launch, async () => {
        await launch("start");
        const record = JSON.parse(
          fs.readFileSync(path.join(root, "launcher-process.json")),
        );
        const supervisor = managedUpdates
          ? JSON.parse(
              fs.readFileSync(
                path.join(root, "updates-runtime/supervisor.lock"),
              ),
            )
          : null;
        const bridge = JSON.parse(
          fs.readFileSync(path.join(root, "process.lock")),
        );
        if (managedUpdates) {
          assert.equal(record.pid, supervisor.pid);
          assert.notEqual(record.pid, bridge.pid);
        } else assert.equal(record.pid, bridge.pid);
        const updates = await (
          await fetch(`http://127.0.0.1:${port}/api/updates`, {
            headers: {
              "x-admin-token": fs
                .readFileSync(path.join(root, "admin-token"), "utf8")
                .trim(),
            },
          })
        ).json();
        assert.equal(updates.upgrade.managed, managedUpdates);
        await launch("restart");
        const restarted = JSON.parse(
          fs.readFileSync(path.join(root, "process.lock")),
        );
        assert.notEqual(restarted.pid, bridge.pid);
        const drained = await fetch(
          `http://127.0.0.1:${port}/api/maintenance`,
          {
            method: "POST",
            headers: {
              "x-admin-token": fs
                .readFileSync(path.join(root, "admin-token"), "utf8")
                .trim(),
              "content-type": "application/json",
            },
            body: "{}",
          },
        );
        assert.equal(drained.status, 200);
        assert.equal((await drained.json()).active, true);
      });
      assert.equal(fs.existsSync(path.join(root, "process.lock")), false);
      assert.equal(
        fs.existsSync(path.join(root, "updates-runtime/supervisor.lock")),
        false,
      );
      assert.equal(
        fs.existsSync(path.join(root, "launcher-process.json")),
        false,
      );
    },
  );
function profile(t, id = "fixture", offset = 0) {
  const workdir = temp(t),
    accountId = String(10001 + offset);
  fs.mkdirSync(path.join(workdir, "config"));
  const endpoint = (port) => ({
    host: "127.0.0.1",
    port,
    enable: true,
    token: "fixture-only",
  });
  writeJson(path.join(workdir, "config", `onebot11_${accountId}.json`), {
    network: {
      httpServers: [endpoint(23010 + offset * 10)],
      websocketServers: [endpoint(23011 + offset * 10)],
    },
  });
  writeJson(
    path.join(workdir, "config/webui.json"),
    endpoint(23012 + offset * 10),
  );
  return { id, accountId, workdir };
}
function record(p, pid) {
  return {
    pid,
    account: p.accountId,
    workdir: p.workdir,
    born: "fixture-start",
  };
}
function identity(p, pid) {
  return {
    pgid: pid,
    born: "fixture-start",
    command: `/Applications/QQ.app/Contents/MacOS/QQ --no-sandbox -q ${p.accountId}`,
  };
}
test("native launcher reuses verified legacy ownership and does not spawn a second QQ", async (t) => {
  const p = profile(t);
  writeJson(path.join(p.workdir, "process.json"), record(p, 100));
  const n = new NativeQQ([p], {
    identity: () => identity(p, 100),
    launch: () => {
      throw Error("unexpected spawn");
    },
  });
  await n.start();
  assert.equal(n.status(n.profiles[0]).owned, true);
});
test("native launcher rejects reused PIDs and never kills another process", async (t) => {
  const p = profile(t);
  writeJson(path.join(p.workdir, "process.json"), record(p, 100));
  let kills = 0;
  const n = new NativeQQ([p], {
    identity: () => ({ ...identity(p, 100), born: "different-start" }),
    kill: () => kills++,
  });
  await assert.rejects(n.start(), /OWNERSHIP/);
  await assert.rejects(n.stop(), /OWNERSHIP/);
  assert.equal(kills, 0);
  assert.equal(
    ownsProcess(
      { pid: 100, born: "fixture-start", scope: "a" },
      identity(p, 100),
      identity(p, 100).command,
      "b",
    ),
    false,
  );
});
test("native stop preserves peer QQ and profile files", async (t) => {
  const p = profile(t),
    peer = profile(t, "peer", 1);
  const alive = new Map([
    [100, identity(p, 100)],
    [200, identity(peer, 200)],
  ]);
  writeJson(path.join(p.workdir, "process.json"), record(p, 100));
  writeJson(path.join(peer.workdir, "process.json"), record(peer, 200));
  const n = new NativeQQ([p], {
    identity: (id) => alive.get(id),
    kill: (id) => alive.delete(-id),
    wait: async () => {},
  });
  await n.stop();
  assert.ok(alive.has(200));
  assert.ok(fs.existsSync(path.join(p.workdir, "config/webui.json")));
  assert.ok(fs.existsSync(path.join(peer.workdir, "process.json")));
});
test("native port conflict and invalid binding fail before spawn", async (t) => {
  const p = profile(t);
  const n = new NativeQQ([p], {
    identity: () => null,
    busy: async () => true,
    launch: () => {
      throw Error("unexpected spawn");
    },
  });
  await assert.rejects(n.start(), /PORT_ALREADY/);
  assert.throws(() => new NativeQQ([p, p]), /PORT_COLLISION/);
  const file = path.join(p.workdir, "config/webui.json");
  const x = JSON.parse(fs.readFileSync(file));
  x.host = "0.0.0.0";
  writeJson(file, x);
  assert.throws(() => nativeProfile(p), /LOOPBACK_AUTH/);
});
test("native start isolates environment and persists verified account ownership", async (t) => {
  const p = profile(t);
  let running = false,
    options;
  const n = new NativeQQ([p], {
    identity: () => (running ? identity(p, 100) : null),
    busy: async () => false,
    launch: (cmd, args, opts) => {
      options = opts;
      const child = new EventEmitter();
      child.pid = 100;
      child.unref = () => {};
      process.nextTick(() => {
        running = true;
        child.emit("spawn");
      });
      return child;
    },
  });
  await n.start();
  assert.equal(n.status(n.profiles[0]).owned, true);
  assert.equal(options.env.NAPCAT_QUICK_ACCOUNT, p.accountId);
  const env = nativeEnv(
    {
      HOME: "/fixture",
      DEEPSEEK_API_KEY: "private",
      QQ_UNIFIED_TOKEN: "private",
      PATH: "/bin",
    },
    n.profiles[0],
  );
  assert.equal(env.DEEPSEEK_API_KEY, undefined);
  assert.equal(env.QQ_UNIFIED_TOKEN, undefined);
});
test("launcher resume checks active models, preserves agent pauses and never sends QQ", async (t) => {
  const root = temp(t),
    calls = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({ path: req.url, body: body ? JSON.parse(body) : null });
    assert.equal(req.headers["x-admin-token"], "fixture");
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify(
        req.url === "/api/status"
          ? {
              mode: "live",
              connections: [
                { id: "a", connected: true },
                { id: "b", connected: false },
              ],
              agents: [],
            }
          : { ok: true },
      ),
    );
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  writeJson(path.join(root, "config.json"), {
    port: server.address().port,
    connections: [
      { id: "a", enabled: true },
      { id: "b", enabled: true },
      { id: "c", enabled: false },
    ],
    agents: [
      { id: "active", paused: false },
      { id: "paused", paused: true },
    ],
  });
  fs.writeFileSync(path.join(root, "admin-token"), "fixture");
  await exec(process.execPath, [
    "scripts/robots.mjs",
    "start",
    "--data",
    root,
    "--resume",
  ]);
  assert.deepEqual(
    calls.filter((x) => x.path === "/api/models").map((x) => x.body.agentId),
    ["active"],
  );
  assert.deepEqual(
    calls.filter((x) => x.path === "/api/pause").map((x) => x.body),
    [{ paused: false }],
  );
  assert.deepEqual(
    calls.filter((x) => x.path === "/api/connection").map((x) => x.body),
    [{ id: "b", action: "connect", background: true }],
  );
  assert.equal(
    calls.some((x) => x.path.includes("send")),
    false,
  );
  assert.ok(
    calls.findIndex((x) => x.path === "/api/pause") >
      calls.findIndex((x) => x.path === "/api/models"),
  );
});
test("successful retry clears stale backend error while safe DSH error is diagnosable", async (t) => {
  let failure = true;
  const f = fixture(t, {
    run: async () => {
      if (failure) throw Error("DSH_UNIFIED_PRESET_BROKEN");
    },
  });
  await f.runtime.wake("agent-0", "private:30000");
  assert.equal(f.runtime.faults.get("agent-0"), "DSH_UNIFIED_PRESET_BROKEN");
  failure = false;
  await f.runtime.wake("agent-0", "private:30000");
  assert.equal(f.runtime.faults.has("agent-0"), false);
});

function readiness(
  t,
  {
    responses = [],
    online = true,
    account = "10001",
    alive = true,
    wsReady = true,
  } = {},
) {
  const p = profile(t);
  writeJson(path.join(p.workdir, "process.json"), record(p, 100));
  let now = 0;
  const calls = [];
  const n = new NativeQQ([p], {
    identity: () => (alive ? identity(p, 100) : null),
    now: () => now,
    wait: async (ms) => {
      now += ms;
    },
    busy: async () => wsReady,
    fetchImpl: async (url, options) => {
      calls.push(url);
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.authorization, "Bearer fixture-only");
      if (responses.length) {
        const response = responses.shift();
        if (response instanceof Error) throw response;
        return response;
      }
      return Response.json({
        status: "ok",
        retcode: 0,
        data: url.endsWith("get_status")
          ? { online, good: true }
          : { user_id: account },
      });
    },
  });
  return { n, p, calls, elapsed: () => now };
}
test("native readiness waits through cold endpoint startup before bridge connection", async (t) => {
  const f = readiness(t, {
    responses: [
      new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }),
    ],
  });
  await f.n.waitReady([f.p.id], 2000);
  assert.equal(f.elapsed(), 500);
  assert.equal(f.calls.length, 3);
});
test("native readiness bounds login and websocket waits and detects exited process", async (t) => {
  const offline = readiness(t, { online: false });
  await assert.rejects(
    offline.n.waitReady([offline.p.id], 1000),
    /NATIVE_LOGIN_REQUIRED/,
  );
  assert.equal(offline.elapsed(), 1000);
  const ws = readiness(t, { wsReady: false });
  await assert.rejects(ws.n.waitReady([ws.p.id], 1000), /NATIVE_READY_TIMEOUT/);
  const dead = readiness(t, { alive: false });
  await assert.rejects(dead.n.waitReady([dead.p.id]), /NATIVE_EXITED/);
});
test("native readiness fails immediately on auth, protocol or account mismatch", async (t) => {
  for (const options of [
    { responses: [new Response("credential", { status: 401 })] },
    { responses: [new Response("credential")] },
    { responses: [Response.json({ status: "failed", retcode: 1 })] },
    { account: "99999" },
  ]) {
    const f = readiness(t, options);
    await assert.rejects(
      f.n.waitReady([f.p.id]),
      /NATIVE_(READINESS_|ACCOUNT_MISMATCH)/,
    );
    assert.equal(f.elapsed(), 0);
  }
});

test("native readiness retries response-body timeout but rejects malformed status", async (t) => {
  const f = readiness(t, {
    responses: [
      {
        ok: true,
        json: async () => {
          throw new DOMException("timeout", "AbortError");
        },
      },
    ],
  });
  await f.n.waitReady([f.p.id], 2000);
  assert.equal(f.elapsed(), 500);
  const bad = readiness(t, {
    responses: [Response.json({ status: "ok", retcode: 0, data: {} })],
  });
  await assert.rejects(
    bad.n.waitReady([bad.p.id]),
    /NATIVE_READINESS_INVALID_RESPONSE/,
  );
  assert.equal(bad.elapsed(), 0);
});

test(
  "managed launcher preflights the selected release instead of its obsolete bootstrap checker",
  { skip: process.platform === "win32" },
  async (t) => {
    const { frameworkBuildDigest } =
      await import("../src/core/framework-knowledge.mjs");
    const root = temp(t),
      source = fileURLToPath(new URL("..", import.meta.url)),
      bootstrap = path.join(root, "bootstrap"),
      release = path.join(root, "updates-runtime", "releases", "synthetic");
    fs.mkdirSync(path.join(bootstrap, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(bootstrap, "src", "updates"), { recursive: true });
    writeJson(path.join(bootstrap, "package.json"), { version: "0.0.0" });
    fs.writeFileSync(
      path.join(bootstrap, "scripts", "game-compatibility.mjs"),
      'throw Error("GAME_OLD_CHECKER");\n',
    );
    fs.writeFileSync(
      path.join(bootstrap, "src", "updates", "supervisor.mjs"),
      `import { supervise } from ${JSON.stringify(new URL("../src/updates/supervisor.mjs", import.meta.url).href)};\nawait supervise();\n`,
    );
    fs.mkdirSync(release, { recursive: true });
    for (const name of [
      "src",
      "scripts",
      "public",
      "vendor",
      "docs",
      "README.md",
      "NOTICE.md",
      "package.json",
      "package-lock.json",
    ])
      fs.cpSync(path.join(source, name), path.join(release, name), {
        recursive: true,
      });
    fs.symlinkSync(
      path.join(source, "node_modules"),
      path.join(release, "node_modules"),
      "dir",
    );
    const pkg = JSON.parse(
      fs.readFileSync(path.join(release, "package.json"), "utf8"),
    );
    pkg.version = "99.0.0";
    writeJson(path.join(release, "package.json"), pkg);
    fs.writeFileSync(
      path.join(release, "scripts", "game-compatibility.mjs"),
      'console.log("compatible");\n',
    );
    const commit = "b".repeat(40);
    writeJson(path.join(release, "framework-build.json"), {
      commit,
      buildDigest: frameworkBuildDigest(release),
    });
    const pointer = { codeRoot: release, version: pkg.version, commit };
    writeJson(path.join(root, "updates-runtime", "current.json"), pointer);
    fs.mkdirSync(path.join(root, "games"));
    fs.writeFileSync(
      path.join(root, "games", "rooms.sqlite"),
      "synthetic preflight input",
    );
    const value = config(0);
    value.mode = "isolated";
    value.port = await launcherPort();
    writeJson(path.join(root, "config.json"), value);
    writeJson(path.join(root, "deployment.json"), {
      codeRoot: bootstrap,
      managedUpdates: true,
    });
    const launch = (action) =>
      exec(
        process.execPath,
        [path.join(source, "scripts", "robots.mjs"), action, "--data", root],
        { timeout: 45000 },
      );
    await assert.rejects(
      exec(process.execPath, [
        path.join(bootstrap, "scripts", "game-compatibility.mjs"),
      ]),
    );
    await checkLauncher(t, root, launch, async () => {
      await launch("start");
      await launch("restart");
      const token = fs
        .readFileSync(path.join(root, "admin-token"), "utf8")
        .trim();
      const state = await (
        await fetch(`http://127.0.0.1:${value.port}/api/updates`, {
          headers: { "x-admin-token": token },
        })
      ).json();
      assert.equal(state.installed.commit, commit);
      assert.equal(state.installed.version, pkg.version);
      assert.deepEqual(
        JSON.parse(
          fs.readFileSync(path.join(root, "updates-runtime", "current.json")),
        ),
        pointer,
      );
    });
  },
);

test("missing or invalid native QQ never blocks a local launcher, failed models do", async (t) => {
  const root = temp(t);
  const calls = [];
  let modelsOk = true;
  const server = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    calls.push(req.url);
    if (req.url === "/api/models" && !modelsOk) res.statusCode = 503;
    res.end(
      JSON.stringify(
        req.url === "/api/status"
          ? { mode: "live", agents: [], connections: [] }
          : { ok: true },
      ),
    );
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  fs.writeFileSync(path.join(root, "admin-token"), "fixture");
  const file = path.join(root, "config.json"),
    cfg = {
      port: server.address().port,
      agents: [{ id: "active", paused: false }],
    };
  writeJson(file, cfg);
  const launch = () =>
    exec(process.execPath, [
      "scripts/robots.mjs",
      "start",
      "--data",
      root,
      "--resume",
    ]);
  await launch();
  assert.deepEqual(
    calls.filter((x) => !x.endsWith("status")),
    ["/api/models", "/api/pause"],
  );
  calls.length = 0;
  writeJson(file, { ...cfg, connections: [{ id: "a", enabled: true }] });
  writeJson(path.join(root, "native-profiles.json"), {
    profiles: [{ id: "a", accountId: "invalid", workdir: root }],
  });
  const { stdout } = await launch();
  assert.equal(JSON.parse(stdout).warnings[0].code, "INVALID_NATIVE_PROFILE");
  assert.deepEqual(
    calls.filter((x) => !x.endsWith("status")),
    ["/api/models", "/api/pause"],
  );
  calls.length = 0;
  modelsOk = false;
  await assert.rejects(launch(), /CONSOLE_HTTP_503/);
  assert.ok(!calls.includes("/api/pause"));
  assert.ok(!calls.includes("/api/connection"));
});
test("mixed start ignores retained NapCat profiles for Milky and never bypasses a pending takeover", async (t) => {
  const root = temp(t),
    calls = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/api/connection") calls.push(JSON.parse(body));
    res.end(
      JSON.stringify(
        req.url === "/api/status"
          ? {
              mode: "live",
              agents: [],
              connections: [
                { id: "ready", connected: false },
                { id: "held", connected: false, manualConnectRequired: true },
                { id: "other", connected: true },
              ],
            }
          : { ok: true },
      ),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  writeJson(path.join(root, "config.json"), {
    port: server.address().port,
    agents: [],
    connections: [
      { id: "ready", gateway: "milky", enabled: true },
      { id: "held", gateway: "milky", enabled: true },
      { id: "other", gateway: "onebot", enabled: true },
    ],
  });
  // An invalid retired profile must neither block nor launch the new connection.
  writeJson(path.join(root, "native-profiles.json"), {
    profiles: [
      { id: "ready", accountId: "invalid" },
      { id: "held", accountId: "invalid" },
    ],
  });
  fs.writeFileSync(path.join(root, "admin-token"), "fixture");
  const { stdout } = await exec(process.execPath, [
    "scripts/robots.mjs",
    "start",
    "--data",
    root,
    "--resume",
  ]);
  assert.equal(JSON.parse(stdout).warnings?.length ?? 0, 0);
  assert.deepEqual(calls, [
    { id: "ready", action: "connect", background: true },
  ]);
});
