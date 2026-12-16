import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import * as YAML from "js-yaml";
import { temp, relayEnvironment } from "./helpers.mjs";
import { deriveRelayToken, readRelayToken } from "../src/core/relay-auth.mjs";

test("DSH retained preset revisions have private compaction realms shared by engine and command", (t) => {
  const out = path.join(temp(t), "bundle");
  execFileSync(process.execPath, ["scripts/dsh-bundle.mjs", "--out", out]);
  const patch = YAML.load(
    fs.readFileSync(path.join(out, "unified.patch.yml"), "utf8"),
  );
  const preset = patch[0].insert.find((x) => x.id === "preset-qq-unified");
  const group = preset.config.plugins.find(
    (x) => x.group && x.isolate?.compaction === true,
  );
  assert.ok(
    group,
    "each retained revision needs a fresh boolean isolation realm, not a globally named realm",
  );
  const engine = group.config.find(
    (x) => x.name === "@deepseek-ai/dsh-compaction-basic",
  );
  const command = group.config.find(
    (x) => x.name === "@deepseek-ai/dsh-command-compact",
  );
  assert.ok(
    engine && command,
    "manual compact must consume the same isolated service",
  );
  assert.equal(engine.config.auto, false);
  assert.equal(engine.config.thresholdRatio, 0.75);
  assert.equal(engine.isolate, undefined);
  assert.equal(command.isolate, undefined);
});

test("DSH bundle points only to the data directory's private derived relay credential", (t) => {
  const root = temp(t);
  const data = path.join(root, "isolated-data");
  const out = path.join(root, "bundle");
  execFileSync(process.execPath, [
    "scripts/dsh-bundle.mjs",
    "--out",
    out,
    "--data",
    data,
  ]);
  const patch = YAML.load(
    fs.readFileSync(path.join(out, "unified.patch.yml"), "utf8"),
  );
  const env = patch[0].insert.find((x) => x.id === "qq-unified-mcp").config.env;
  assert.equal(env.QQ_UNIFIED_RELAY_TOKEN_FILE, path.join(data, "relay-token"));
  assert.equal(fs.existsSync(env.QQ_UNIFIED_RELAY_TOKEN_FILE), false);

  const token = "fixture-administrator-key";
  fs.mkdirSync(data);
  assert.deepEqual(relayEnvironment(data, token), {
    QQ_UNIFIED_RELAY_TOKEN_FILE: env.QQ_UNIFIED_RELAY_TOKEN_FILE,
  });
  assert.equal(
    readRelayToken(env.QQ_UNIFIED_RELAY_TOKEN_FILE),
    deriveRelayToken(token),
  );
  assert.notEqual(readRelayToken(env.QQ_UNIFIED_RELAY_TOKEN_FILE), token);
  if (process.platform !== "win32")
    assert.equal(
      fs.statSync(env.QQ_UNIFIED_RELAY_TOKEN_FILE).mode & 0o777,
      0o600,
    );
});

test("optional desktop pairing panel requires explicit owner action on one matching local ticket", async (t) => {
  const { runInNewContext } = await import("node:vm");
  const out = path.join(temp(t), "panel");
  execFileSync(process.execPath, ["scripts/dsh-pair-ui.mjs", "--out", out]);
  let factory, Panel;
  runInNewContext(fs.readFileSync(path.join(out, "client.js"), "utf8"), {
    window: { __ModuleLoader__: { load: (m) => (factory = m.factory) } },
    dshDesktop: {},
    AbortSignal,
  });
  const code = "ABCDEFGH",
    decisions = [];
  const react = {
    createElement: (tag, props, ...children) => ({ tag, props, children }),
    useState: (v) => [v === "" ? code : v, () => {}],
    useRef: () => ({ current: false }),
  };
  const row = {
    code,
    id: "one",
    sourceIp: "127.0.0.1",
    authority: "http://127.0.0.1:1234",
    expiresInMs: 5000,
  };
  let requests = [row];
  const scope = {
    slots: {
      inject: (_, fn) => fn(),
      register: (_, component) => (Panel = component),
    },
    remote: {
      remoteConnection: {
        pairingRequests: async () => ({ ok: true, value: { requests } }),
        decidePairing: async (id, d) => {
          decisions.push([id, d]);
          return { ok: true, value: d === "allow" ? "approved" : "denied" };
        },
      },
    },
  };
  factory(() => react).apply({ inject: (_, fn) => fn(scope) });
  const [deny, approve] = Panel().children.find(
    (c) => c.tag === "div",
  ).children;
  await approve.props.onClick({ isTrusted: false });
  for (const invalid of [
    [row, row],
    [{ ...row, sourceIp: "192.0.2.1" }],
    [{ ...row, code: "ZZZZZZZZ" }],
    [{ ...row, expiresInMs: 0 }],
  ]) {
    requests = invalid;
    await approve.props.onClick({ isTrusted: true });
  }
  assert.deepEqual(decisions, []);
  requests = [row];
  await approve.props.onClick({ isTrusted: true });
  await deny.props.onClick({ isTrusted: true });
  assert.deepEqual(decisions, [
    ["one", "allow"],
    ["one", "deny"],
  ]);
});

test("the bundled NPC preset masks scoped tools and independently blocks execution", async (t) => {
  const { pathToFileURL } = await import("node:url");
  const out = path.join(temp(t), "bundle");
  // Simulate a desktop Host which already imported the old fixed path.
  const installed = temp(t);
  const legacy = path.join(installed, "npc.mjs");
  fs.writeFileSync(
    legacy,
    "export function apply(ctx) { ctx.on('agent/request', async () => ({ maxTokens: 192 })) }",
  );
  await import(pathToFileURL(legacy));
  execFileSync(process.execPath, ["scripts/dsh-bundle.mjs", "--out", out]);
  fs.cpSync(out, installed, { recursive: true });
  const patch = YAML.load(
    fs.readFileSync(path.join(out, "unified.patch.yml"), "utf8"),
  );
  const npc = patch[0].insert.find(
    (entry) => entry.config.id === "qq-town-npc-v2",
  );
  const plugin = npc.config.plugins.find((p) => p.id === "qq-npc-text-only");
  const moduleName = plugin.name.slice("qq-unified-dsh/".length);
  const { apply } = await import(
    pathToFileURL(path.join(installed, moduleName))
  );
  const hooks = new Map();
  let root, deny, restriction;
  apply({
    effect: (f) => f(),
    on: (name, f) => hooks.set(name, f),
    tools: {
      restrict: (value) => {
        restriction = value;
        return () => {};
      },
      guard: (guard) => {
        deny = guard;
        return () => {};
      },
      setRoot: (value) => {
        root = value;
        return () => {};
      },
    },
  });
  assert.deepEqual(restriction, { allow: [] });
  root.include({ getAll: () => [{ name: "fixture" }] });
  assert.deepEqual(root.getAll(), []);
  assert.equal(root.get("fixture"), undefined);
  assert.ok(deny({ name: "fixture" }));
  assert.deepEqual(
    await hooks.get("agent/request")({}, async () => ({ model: "fixture" })),
    { model: "fixture", maxTokens: 1024 },
  );
});
