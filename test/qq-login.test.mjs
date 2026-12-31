import { LLBotManager } from "../src/transport/llbot-manager.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { config, fixture, settle } from "./helpers.mjs";
import { validateConfig } from "../src/core/config.mjs";
import { readiness } from "../src/core/readiness.mjs";

async function setup(t) {
  const cfg = config(2);
  const c = cfg.connections[0];
  delete c.wsUrl;
  Object.assign(c, {
    gateway: "milky",
    accountId: "31001",
    messageIdNamespace: "milky",
    tokenEnv: "TEST_PRIMARY",
    satori: { port: 5601, tokenEnv: "TEST_SUPPLEMENT" },
  });
  const { runtime: r } = fixture(t, { cfg: validateConfig(cfg) });
  const id = c.id;
  const other = r.transports.get("qq-1");
  const transport = r.transports.get(id);
  let now = Date.now(),
    online = true,
    probes = 0,
    restarts = 0;
  r.clock = () => new Date(now);
  const loginState = { online: true, checkedAt: now };
  transport.satori = {
    loginState,
    status: { verified: true },
    async checkLogin() {
      probes++;
      Object.assign(loginState, { online, checkedAt: now });
    },
  };
  r.connectionRecovery.armed(id);
  const status = () => r.status().connections[0];
  const advance = async (ms) => {
    now += ms;
    r.connectionRecovery.tick();
    await settle(r);
  };
  return {
    r,
    id,
    other,
    transport,
    advance,
    status,
    now: () => now,
    probes: () => probes,
    restarts: () => restarts,
    set: (value) => {
      online = value;
    },
    manage() {
      r.connectionRecovery.login.manager = {
        bound: () => true,
        async restart() {
          restarts++;
          return true;
        },
      };
    },
  };
}
test("a live socket with an offline account is not QQ-ready after wake", async (t) => {
  const f = await setup(t);
  f.manage();

  await f.advance(1000);
  f.set(false);
  await f.advance(3600000);
  assert.equal(f.status().connected, true);
  assert.equal(f.status().login.online, false);
  assert.ok(f.r.status().agents[0].qqBlockers.includes("QQ_OFFLINE"));
  assert.equal(
    readiness(f.r.config, f.r.status(), { allowLive: true }).agents[0].qqReady,
    false,
  );
  assert.equal(f.restarts(), 0);
  await f.advance(1000);
  assert.equal(f.restarts(), 0);
  await f.advance(16000);
  assert.equal(f.restarts(), 1);
  await f.advance(60000);
  assert.equal(f.restarts(), 1);
  assert.equal(f.r.transports.get("qq-1"), f.other);
  f.set(true);
  await f.advance(31000);
  assert.equal(f.status().login.online, true);
  assert.equal(f.status().login.restartedAt, null);
});
test("a short background wake cannot spend the restart before the network returns", async (t) => {
  const f = await setup(t);
  f.manage();
  f.set(false);
  await f.advance(3600000);
  await f.advance(4000);
  assert.equal(f.probes(), 1);
  await f.advance(600000);
  assert.equal(f.probes(), 2);
  assert.equal(f.restarts(), 0);
  f.set(true);
  await f.advance(16000);
  assert.equal(f.status().login.online, true);
  assert.equal(f.restarts(), 0);
});

test("unknown login, disabled retries and operator disconnect never auto restart", async (t) => {
  const f = await setup(t);
  f.manage();
  f.set(null);
  await f.advance(60000);
  await f.advance(60000);
  assert.equal(f.status().login.online, null);
  f.r.connection(f.id).recovery.autoReconnect = false;
  f.set(false);
  await f.advance(60000);
  await f.advance(16000);
  assert.equal(f.restarts(), 0);
  f.r.connection(f.id).recovery.autoReconnect = true;
  await f.r.stopConnection(f.id);
  await f.advance(3600000);
  assert.equal(f.restarts(), 0);
  assert.equal(f.r.transports.has(f.id), false);
});

test("manual check and reconnect affect only the selected socket", async (t) => {
  const f = await setup(t);
  f.manage();
  const login = f.r.connectionRecovery.login;
  assert.deepEqual(await login.run(f.id, "check"), { online: true });
  assert.equal(f.r.transports.get(f.id), f.transport);
  assert.deepEqual(await login.run(f.id, "reconnect"), { reconnected: true });
  assert.notEqual(f.r.transports.get(f.id), f.transport);
  assert.equal(f.r.transports.get("qq-1"), f.other);
  assert.equal(f.restarts(), 0);
});
test("disconnect cancels a delayed probe; concurrent clicks do not race", async (t) => {
  const f = await setup(t);
  f.manage();
  const wait = Promise.withResolvers(),
    login = f.r.connectionRecovery.login;
  f.transport.satori.checkLogin = () => wait.promise;
  f.transport.satori.loginState.online = false;
  const request = login.run(f.id, "reconnect");
  await assert.rejects(login.run(f.id, "reconnect"), /CONNECTION_IN_PROGRESS/);
  await f.r.stopConnection(f.id);
  wait.resolve();
  assert.deepEqual(await request, { cancelled: true });
  assert.equal(f.restarts(), 0);
  assert.equal(f.r.transports.has(f.id), false);
});
test("wake reopens exhausted transient retries but respects fatal, held and disconnected routes", async (t) => {
  const f = await setup(t),
    recovery = f.r.connectionRecovery;
  f.transport.close();
  recovery.lost(f.id, "CONNECTION_LOST");
  const state = recovery.states.get(f.id);
  Object.assign(state, {
    state: "exhausted",
    attemptError: "MILKY_AUTH_FAILED",
  });
  await f.advance(3600000);
  assert.equal(state.state, "exhausted");
  state.attemptError = "MILKY_UNREACHABLE";
  await f.advance(3600000);
  assert.equal(state.state, "retrying");
  await f.advance(5001);
  assert.equal(f.status().connected, true);
  f.r.gatewayRoutes.hold(f.r.connection(f.id), "QQ_OFFLINE");
  await assert.rejects(
    recovery.login.run(f.id, "reconnect"),
    /QQ_TAKEOVER_REQUIRED/,
  );
  await f.r.stopConnection(f.id);
  await f.advance(3600000);
  assert.equal(f.status().connected, false);
});
test("isolated mode and maintenance prevent recovery", async (t) => {
  const f = await setup(t);
  f.manage();
  f.set(false);
  const login = f.r.connectionRecovery.login;
  f.r.config.mode = "isolated";
  await f.advance(35000);
  await assert.rejects(login.run(f.id, "reconnect"), /ISOLATED_MODE/);
  f.r.config.mode = "live";
  const prev = f.r.maintenance;
  f.r.maintenance = { active: true };
  await assert.rejects(login.run(f.id, "reconnect"), /CONFIG_CONFLICT/);
  f.r.maintenance = prev;
  assert.equal(f.restarts(), 0);
});
test("manager checks the pinned offline account and never reposts uncertain restarts", async (t) => {
  const f = await setup(t);
  f.set(false);
  const c = f.r.connection(f.id);
  const dir = path.join(f.r.installationRoot, "llbot-recovery");
  fs.mkdirSync(dir);
  fs.writeFileSync(
    path.join(dir, "bindings.json"),
    JSON.stringify({
      port: 3123,
      bindings: [
        {
          id: c.id,
          accountId: c.accountId,
          httpUrl: c.httpUrl,
          satoriPort: c.satori.port,
          instance: "example",
        },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(dir, "secrets.json"),
    JSON.stringify({ QQ_AGENTS_LLBOT_WEBUI: "synthetic-only" }),
  );
  let status = 1,
    accountId = "41001",
    denied = false;
  const calls = [];
  const manager = new LLBotManager(
    f.r.installationRoot,
    async (url, options) => {
      calls.push([url, options.method]);
      assert.equal(options.redirect, "error");
      assert.equal(options.headers["x-webui-token"].length, 64);
      if (denied) return new Response("", { status: 403 });
      if (options.method === "POST") throw Error("sensitive failure");
      return Response.json({
        success: true,
        data: [{ platform: "ntqq", selfId: accountId, status }],
      });
    },
  );
  const login = f.r.connectionRecovery.login;
  login.manager = manager;
  assert.equal(manager.bound({ ...c, httpUrl: "http://127.0.0.1:4567" }), null);
  await assert.rejects(login.run(f.id, "reconnect"), /QQ_ACCOUNT_MISMATCH/);
  accountId = c.accountId;
  assert.equal((await login.run(f.id, "reconnect")).restarted, false);
  assert.equal(calls.length, 2);
  status = 0;
  await f.advance(31000);
  await f.advance(16000);
  assert.equal(f.status().login.error, "LLBOT_MANAGER_UNAVAILABLE");
  await f.advance(30000);
  await f.advance(30000);
  assert.deepEqual(calls.slice(2), [
    ["http://127.0.0.1:3123/i/example/api/bots", "GET"],
    ["http://127.0.0.1:3123/api/manager/instances/example/restart", "POST"],
  ]);
  assert.doesNotMatch(
    JSON.stringify(f.status()),
    /synthetic-only|sensitive failure/,
  );
  denied = true;
  await assert.rejects(login.run(f.id, "reconnect"), /LLBOT_MANAGER_DENIED/);
  await assert.rejects(login.run(f.id, "reconnect"), /LLBOT_MANAGER_DENIED/);
  assert.equal(calls.length, 5);
});
