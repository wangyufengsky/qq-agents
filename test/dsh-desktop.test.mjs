import { randomBytes } from "node:crypto";
import { WebSocketServer } from "ws";
import { pairDesktop } from "../scripts/dsh-pair.mjs";
import { createDshClient } from "../src/backends/dsh-desktop.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { temp } from "./helpers.mjs";
import {
  discoverDshInstances,
  selectDshInstance,
} from "../src/backends/dsh-discovery.mjs";
import { DshBackend } from "../src/backends/dsh.mjs";

async function fixture(t) {
  const home = temp(t),
    dir = path.join(home, "plugins/dsh-relay/desktop");
  fs.mkdirSync(dir, { recursive: true });
  const calls = [],
    cookie =
      "dsh-remote-" +
      randomBytes(32).toString("base64url") +
      "=v2.fixture.example";
  const state = { status: "completed", reject: false };
  const host = http.createServer(async (req, res) => {
    const url = req.url;
    calls.push([url, req.headers.cookie]);
    if (url === "/") {
      res.writeHead(401, { "content-type": "text/html; charset=utf-8" });
      return res.end(
        '<html><dsh-device-pairing></dsh-device-pairing><script defer src="./pairing/client.js"></script></html>',
      );
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (url === "/pairing/request") {
      state.ticket = body;
      return res.end(
        JSON.stringify({
          ...body,
          authority: req.headers.origin,
          code: "ABCDEFGH",
          expiresInMs: 30000,
          pollIntervalMs: 1000,
        }),
      );
    }
    if (
      url === "/pairing/status" &&
      body.id === state.ticket.id &&
      body.secret === state.ticket.secret
    ) {
      if (state.status === "completed")
        res.setHeader("set-cookie", cookie + "; HttpOnly; Path=/");
      return res.end(JSON.stringify({ status: state.status }));
    }
    if (
      url === "/api/models/catalog" &&
      req.headers.cookie === cookie &&
      !state.reject
    ) {
      state.request = body;
      return res.end(
        JSON.stringify({
          type: "server-response",
          rpcId: body.rpcId,
          result: {
            ok: true,
            value: { groups: [{ id: "test", models: [{ id: "flash" }] }] },
          },
        }),
      );
    }
    res.writeHead(401);
    res.end();
  });
  host.listen(0, "127.0.0.1");
  await once(host, "listening");
  t.after(() => host.close());
  const url = "http://127.0.0.1:" + host.address().port;
  const meta = {
    authorityId: "test",
    ownerEpoch: 1,
    mode: "embedded",
    hostWebUrl: url,
  };
  fs.writeFileSync(path.join(dir, "relay-endpoint.json"), JSON.stringify(meta));
  fs.writeFileSync(
    path.join(dir, "relay-status.json"),
    JSON.stringify({
      ...meta,
      profile: "desktop",
      state: "ready",
      ownerPid: process.pid,
      dshHome: home,
    }),
  );
  const list = async () => [{ pid: process.pid, url }];
  return {
    state,
    cookie,
    home,
    url,
    host,
    calls,
    discover: () => discoverDshInstances({ home, list }),
  };
}
test("DSH desktop login page needs a live matching descriptor and explicit selection", async (t) => {
  const { discover, home, url } = await fixture(t);
  const candidates = await discover();
  assert.deepEqual(
    candidates.map((x) => x.id),
    ["relay:desktop"],
  );
  assert.throws(
    () =>
      selectDshInstance({ recovery: { dshInstance: "relay:web" } }, candidates),
    /DSH_SELECTION_REQUIRED/,
  );
  assert.throws(
    () => selectDshInstance({}, candidates, undefined, { automatic: true }),
    /DSH_SELECTION_REQUIRED/,
  );
  assert.equal(selectDshInstance({}, candidates, "relay:desktop").url, url);
  assert.deepEqual(
    await discoverDshInstances({
      home,
      list: async () => [{ url, pid: process.pid + 1 }],
    }),
    [],
  );
});
test("old clients keep the session catalog", async () => {
  const client = {
    callUnary: async (method) => {
      assert.equal(method, "session.modelCatalog");
      return { result: { ok: true, value: { groups: [] } } };
    },
  };
  assert.deepEqual(await new DshBackend({}, {}, { client }).models(), {
    groups: [],
  });
});

test("approved pairing serves both the current model catalog and mux without exposing cookies to discovery", async (t) => {
  const { home, host, discover, cookie, state, calls } = await fixture(t);
  const [candidate] = await discover();
  const backend = new DshBackend(
    { model: "flash", provider: "test" },
    {},
    { root: home, discover: async () => candidate },
  );
  await assert.rejects(backend.health(), /DSH_PAIRING_REQUIRED/);
  const signal = AbortSignal.timeout(10000);
  await pairDesktop(home, {
    discover,
    display: (code) => assert.equal(code, "ABCDEFGH"),
    signal,
  });
  assert.equal(
    (await backend.health({ routable: true })).models[0].id,
    "flash",
  );
  assert.deepEqual(state.request.payload, { args: {} });
  assert.equal(state.request.method, "models/catalog");
  assert.ok(calls.every(([url, auth]) => url.startsWith("/api/") || !auth));
  const wss = new WebSocketServer({ server: host });
  const client = createDshClient(candidate, home);
  const ctrl = new AbortController();
  const connected = once(wss, "connection", { signal });
  const frames = client.events.mux({}, ctrl.signal, () => {});
  const pump = frames[Symbol.asyncIterator]().next();
  try {
    const [, req] = await connected;
    assert.equal(req.url, "/api/remote.mux");
    assert.equal(req.headers.cookie, cookie);
  } finally {
    ctrl.abort();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    await pump;
  }
  state.reject = true;
  const count = calls.length;
  await assert.rejects(backend.health(), /DSH_PAIRING_REQUIRED/);
  assert.equal(calls.length, count + 1);
  await assert.rejects(
    createDshClient({ ...candidate, ownerEpoch: 2 }, home).ensureAuth(),
    /DSH_INSTANCE_UNAVAILABLE/,
  );
  fs.unlinkSync(path.join(home, "plugins/dsh-relay/desktop/relay-status.json"));
  await assert.rejects(client.ensureAuth(), /DSH_INSTANCE_UNAVAILABLE/);
});
test("denial never stores a credential or attempts the legacy protocol", async (t) => {
  const { home, discover, state, calls } = await fixture(t);
  state.status = "denied";
  await assert.rejects(
    pairDesktop(home, {
      discover,
      display: () => {},
      signal: AbortSignal.timeout(10000),
    }),
    /DSH_PAIRING_REQUIRED/,
  );
  assert.ok(!fs.existsSync(path.join(home, "credentials.dsh-desktop")));
  assert.ok(calls.every(([url]) => !url.startsWith("/api/")));
});
