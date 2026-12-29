import { backup } from "node:sqlite";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import {
  config,
  context,
  fixture,
  raw,
  temp,
  FakeTransport,
  settle,
  sendReviewed,
} from "./helpers.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { restoreExport } from "../src/memory/migrate.mjs";
import { validateConfig } from "../src/core/config.mjs";
import {
  gatewayPreview,
  prepareGatewayChange,
} from "../src/core/gateway-migration.mjs";
import {
  refreshInput,
  findInput,
  migrateInputBaselines,
  writeProcessed,
  baselineRequired,
} from "../src/memory/input-state.mjs";
import { gatewayMessageId } from "../src/memory/message-ids.mjs";

const chat = "group:20000",
  agent = "agent-0";
const scopeKey = (ns) => JSON.stringify([agent, "qq-0", "10003", chat, ns]);
const senders = { agentId: agent, connectionId: "qq-0", conversation: chat };
function configs(n = 1) {
  const before = config(n);
  before.connections[0].accountId = "10003";
  const next = structuredClone(before);
  const c = next.connections[0];
  delete c.wsUrl;
  Object.assign(c, {
    gateway: "milky",
    httpUrl: "http://127.0.0.1:9/fixture",
    tokenEnv: "QQ_FIXTURE_MILKY",
    messageIdNamespace: "milky",
  });
  return { before, next: validateConfig(next) };
}
function append(memory, ns, id) {
  return memory.append({
    connectionId: "qq-0",
    conversation: chat,
    kind: "message.received",
    dedupe: ns + id,
    senderId: "30000",
    messageId: String(id),
    direction: "in",
    body: "fixture " + ns,
    payload: { trustedInput: true, accountId: "10003", messageNamespace: ns },
  });
}
function legacy(memory) {
  const e = append(memory, "onebot", 41);
  memory.setState(chat, { readThroughSeq: e.seq, paused: false });
  migrateInputBaselines(memory.db);
  const scope = scopeKey("onebot");
  assert.equal(refreshInput(memory, scope).history_required, 0);
  return e;
}
function setup(t, compact = false) {
  const { before, next } = configs(compact ? 2 : 1);
  if (compact)
    Object.assign(before.connections[0], {
      deployment: "native",
      process: { command: "fixture", args: [], env: {} },
      webUrl: "http://127.0.0.1:6099",
      tokenEnv: "QQ_FIXTURE_ONEBOT",
      allowPrivateNetwork: true,
    });
  const root = temp(t),
    manifest = path.join(root, "preview.json"),
    approval = path.join(root, "approval.json"),
    target = path.join(root, "milky.json");
  const save = (file, obj) => fs.writeFileSync(file, JSON.stringify(obj));
  save(path.join(root, "config.json"), before);
  const { id: connectionId, httpUrl, tokenEnv } = next.connections[0];
  save(target, compact ? { connectionId, httpUrl, tokenEnv } : next);
  const file = path.join(root, "memory.sqlite");
  const cli = (action, out = manifest, fullTarget) =>
    spawnSync(
      process.execPath,
      [
        fileURLToPath(
          new URL("../scripts/input-state-preflight.mjs", import.meta.url),
        ),
        action,
        "--data",
        root,
        "--manifest",
        out,
        compact && !fullTarget ? "--milky" : "--target-config",
        fullTarget ?? target,
        ...(action === "apply" ? ["--confirm", approval] : []),
      ],
      { encoding: "utf8", timeout: 20000 },
    );
  const preview = () => {
    const r = cli("preview");
    assert.equal(r.status, 0, r.stderr);
    const plan = JSON.parse(fs.readFileSync(manifest, "utf8"));
    const choices = plan.scopes
      .filter((x) => x.needsConfirmation)
      .map(({ scope }) => ({
        scope,
        closedThrough: 0,
        reason: "checked synthetic scope",
      }));
    save(approval, { manifestDigest: plan.digest, choices });
    return plan;
  };
  return { root, file, manifest, approval, target, cli, preview, before, next };
}
test("a minimal Milky target previews one route and applies only reviewed baselines", (t) => {
  const { file, preview, cli, before, next, root, target, manifest } = setup(
    t,
    true,
  );
  const store = new MemoryStore(file);
  legacy(store.bind(agent));
  const route = JSON.parse(fs.readFileSync(target, "utf8"));
  const plan = preview();
  const fullTarget = path.join(root, "full.json");
  const fullPlan = path.join(root, "full-plan.json");
  fs.writeFileSync(fullTarget, JSON.stringify(next));
  const reference = cli("preview", fullPlan, fullTarget);
  assert.equal(reference.status, 0, reference.stderr);
  assert.deepEqual(plan, JSON.parse(fs.readFileSync(fullPlan, "utf8")));
  assert.equal(JSON.stringify(plan).includes(route.tokenEnv), false);
  assert.equal(JSON.stringify(plan).includes(route.httpUrl), false);
  assert.equal(
    plan.scopes.find((row) => row.conversation === chat).needsConfirmation,
    true,
  );
  store.close();
  const save = (value) => fs.writeFileSync(target, JSON.stringify(value));
  for (const change of [
    { connectionId: "missing" },
    { tokenEnv: "QQ_FIXTURE_ONEBOT" },
    { accountId: "10005" },
    { enabled: false },
    { httpUrl: "http://llbot:3010" },
    { token: "do-not-print-this" },
  ]) {
    save({ ...route, ...change });
    const rejected = cli("preview", path.join(root, "another.json"));
    assert.notEqual(rejected.status, 0);
    assert.doesNotMatch(rejected.stderr + rejected.stdout, /do-not-print-this/);
    assert.ok(!fs.existsSync(path.join(root, "another.json")));
  }
  save({ ...route, httpUrl: "http://127.0.0.1:9/changed" });
  assert.match(cli("apply").stderr, /INPUT_BASELINE_STALE/);
  save(route);
  const result = cli("apply");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).configurationChanged, false);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8")),
    before,
  );
  assert.equal(
    JSON.parse(fs.readFileSync(manifest, "utf8")).digest,
    plan.digest,
  );
  const reopened = new MemoryStore(file);
  try {
    assert.equal(
      refreshInput(reopened.bind(agent), scopeKey("milky")).history_required,
      0,
    );
  } finally {
    reopened.close();
  }
});

test("offline preflight binds an empty second scope without moving the old one; restart and repeated rollback are independent", async (t) => {
  const { file, preview, cli, before, next } = setup(t);
  let store = new MemoryStore(file);
  const original = legacy(store.bind(agent));
  const oldState = () =>
    store.db
      .prepare("SELECT * FROM input_legacy_scopes WHERE agent_id=?")
      .get(agent);
  const saved = oldState();
  // Simulate a consistent copy from before per-namespace evidence existed.
  store.db.exec(
    "ALTER TABLE input_scopes DROP COLUMN migration_digest; DROP TABLE qq_gateway_routes",
  );
  store.close();
  const plan = preview();
  const row = plan.scopes.find((x) => x.conversation === chat);
  assert.equal(row.needsConfirmation, true);
  assert.equal(row.canPrepareEmpty, true);
  assert.equal(row.source.closedThrough, original.seq);
  assert.equal(row.target.closedThrough, 0);
  assert.equal(plan.scopes.filter((x) => x.requiresFriendCheck).length, 1);
  const result = cli("apply");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).applied, 1);
  store = new MemoryStore(file);
  let memory = store.bind(agent);
  assert.deepEqual(oldState(), saved);
  const migrated = refreshInput(memory, scopeKey("milky"));
  assert.equal(migrated.history_required, 0);
  assert.equal(migrated.migration_digest, plan.digest);
  assert.equal(migrated.processed_through, 0);
  assert.equal(findInput(store.db, scopeKey("milky"), original.id), undefined);
  const fresh = append(memory, "milky", 41);
  const old = store.db
    .prepare("SELECT * FROM events WHERE id=?")
    .get(original.id);
  assert.throws(
    () => gatewayMessageId(store.db, senders, old, "milky", "10003"),
    /REPLY_ID_NOT_AVAILABLE_FOR_GATEWAY/,
  );
  refreshInput(memory, scopeKey("milky"));
  const version = findInput(store.db, scopeKey("milky"), fresh.id);
  assert.equal(version.processed, 0);
  writeProcessed(store.db, scopeKey("milky"), version, "fixture");
  store.close();
  store = new MemoryStore(file);
  t.after(() => store.close());
  memory = store.bind(agent);
  for (const [from, to] of [
    [next, before],
    [before, next],
  ]) {
    const preview = gatewayPreview(store.db, from, to);
    assert.equal(
      preview.scopes.some((x) => x.needsConfirmation),
      false,
    );
    assert.equal(
      refreshInput(memory, scopeKey(to.connections[0].messageIdNamespace))
        .history_required,
      0,
    );
  }
  assert.deepEqual(oldState(), saved);
  assert.equal(findInput(store.db, scopeKey("milky"), fresh.id).processed, 1);
  assert.equal(findInput(store.db, scopeKey("onebot"), fresh.id), undefined);
  assert.equal(baselineRequired(store.db, scopeKey("milky"), saved), false);
  const copy = path.join(path.dirname(file), "consistent-copy.sqlite");
  await backup(store.db, copy);
  const restored = new MemoryStore(copy);
  try {
    for (const [current, other] of [
      [before, next],
      [next, before],
    ]) {
      assert.equal(
        gatewayPreview(restored.db, current, other).scopes.some(
          (row) => row.needsConfirmation,
        ),
        false,
      );
    }
    assert.equal(
      findInput(restored.db, scopeKey("milky"), fresh.id).processed,
      1,
    );
    assert.equal(
      findInput(restored.db, scopeKey("onebot"), fresh.id),
      undefined,
    );
  } finally {
    restored.close();
  }
  const archive = memory.export();
  assert.equal(
    archive.tables.input_scopes.find((x) => x.scope === scopeKey("milky"))
      .migration_digest,
    plan.digest,
  );
  const imported = new MemoryStore(":memory:");
  t.after(() => imported.close());
  restoreExport(imported.bind(agent), archive);
  // A logical export is not a local operator's approval, even with a valid checksum.
  assert.equal(
    refreshInput(imported.bind(agent), scopeKey("milky")).history_required,
    1,
  );
});
function gapFixture(t) {
  const f = setup(t);
  const store = new MemoryStore(f.file);
  const memory = store.bind(agent);
  const rows = [append(memory, "onebot", 1), append(memory, "onebot", 2)];
  for (const row of rows)
    store.db
      .prepare("INSERT INTO message_progress VALUES (?,?,?,1)")
      .run(agent, chat, row.seq);
  memory.setState(chat, { readThroughSeq: rows[1].seq, paused: false });
  migrateInputBaselines(store.db);
  refreshInput(memory, scopeKey("onebot"));
  writeProcessed(
    store.db,
    scopeKey("onebot"),
    findInput(store.db, scopeKey("onebot"), rows[0].id),
  );
  store.close();
  const plan = f.preview();
  const row = plan.scopes.find((x) => x.conversation === chat);
  assert.equal(row.source.versions.gaps, 2);
  assert.equal(row.canPrepareEmpty, false);
  const approve = (gaps) => {
    const approval = JSON.parse(fs.readFileSync(f.approval, "utf8"));
    approval.choices.find((c) => c.scope[3] === chat).preserveSourceGaps = gaps;
    fs.writeFileSync(f.approval, JSON.stringify(approval));
  };
  return { ...f, row, rows, approve };
}

test("reviewed source gaps stay on the original route with their exact processing state", (t) => {
  const { file, cli, row, rows, approve } = gapFixture(t);
  const gaps = row.sourceGaps;
  assert.deepEqual(
    gaps?.map((g) => [g.seq, g.processed]),
    [
      [rows[0].seq, true],
      [rows[1].seq, false],
    ],
  );
  assert.ok(gaps.every((g) => /^[a-f0-9]{64}$/.test(g.evidence)));
  assert.ok(!JSON.stringify(gaps).includes("fixture"));
  for (const bad of [
    undefined,
    true,
    [],
    gaps.slice(0, 1),
    [gaps[0], gaps[0]],
  ]) {
    approve(bad);
    assert.match(cli("apply").stderr, /INPUT_BASELINE_CHOICE_INVALID/);
  }
  approve(gaps);
  const result = cli("apply");
  assert.equal(result.status, 0, result.stderr);
  const store = new MemoryStore(file);
  t.after(() => store.close());
  const memory = store.bind(agent);
  const target = refreshInput(memory, scopeKey("milky"));
  assert.equal(target.history_required, 0);
  assert.equal(target.closed_through, 0);
  assert.equal(target.processed_through, 0);
  for (const [i, r] of rows.entries()) {
    const source = findInput(store.db, scopeKey("onebot"), r.id);
    assert.equal(source.legacy_gap, 1);
    assert.equal(source.processed, i === 0 ? 1 : 0);
    assert.equal(source.legacy_closed, 0);
    assert.equal(findInput(store.db, scopeKey("milky"), r.id), undefined);
  }
});

test("a changed gap invalidates the review even with an unchanged count", (t) => {
  const { file, cli, row, approve, preview, manifest } = gapFixture(t);
  approve(row.sourceGaps);
  let store = new MemoryStore(file);
  store.db
    .prepare("UPDATE input_versions SET processed=1-processed WHERE scope=?")
    .run(scopeKey("onebot"));
  store.close();
  assert.match(cli("apply").stderr, /INPUT_BASELINE_STALE/);
  store = new MemoryStore(file);
  store.db
    .prepare("UPDATE events SET body='changed' WHERE seq=?")
    .run(row.sourceGaps[0].seq);
  store.close();
  fs.renameSync(manifest, manifest + ".previous");
  const changed = preview().scopes.find((x) => x.conversation === chat);
  assert.equal(changed.sourceGaps, undefined);
  approve(row.sourceGaps);
  assert.match(cli("apply").stderr, /INPUT_BASELINE_CHOICE_INVALID/);
});

test("a stale manifest or an existing target never authorizes an empty baseline", (t) => {
  const { file, preview, cli, before, next } = setup(t);
  let store = new MemoryStore(file);
  legacy(store.bind(agent));
  store.close();
  preview();
  store = new MemoryStore(file);
  append(store.bind(agent), "milky", 44);
  const target = gatewayPreview(store.db, before, next).scopes.find(
    (x) => x.conversation === chat,
  );
  assert.equal(target.canPrepareEmpty, false);
  store.close();
  const applied = cli("apply");
  assert.notEqual(applied.status, 0);
  assert.match(applied.stderr, /INPUT_BASELINE_STALE/);
  store = new MemoryStore(file);
  t.after(() => store.close());
  assert.equal(
    refreshInput(store.bind(agent), scopeKey("milky")).history_required,
    1,
  );
});
test("a switched account remains held on auto-start; explicit takeover keeps earlier input inactive", async (t) => {
  const { before, next } = configs(2);
  const { runtime: r, configStore, store } = fixture(t, { cfg: before });
  const old = r.transports.get("qq-0"),
    other = r.transports.get("qq-1");
  const local = context(r, agent, "@subject");
  const model = r.backends.get(agent);
  const saved = await r.changeConfig(next, configStore.revision);
  assert.equal(saved.manualConnectRequired, true);
  assert.equal(r.transports.has("qq-0"), false);
  assert.equal(other.connected, true);
  assert.equal(old.connected, false);
  assert.equal(r.backends.get(agent), model);
  assert.equal(local.controller.signal.aborted, false);
  assert.equal(r.gatewayRoutes.manual("qq-0"), true);
  r.connectionRecovery.start("qq-0");
  assert.equal(r.transports.has("qq-0"), false);
  await r.startConnection("qq-0");
  assert.equal(r.gatewayRoutes.manual("qq-0"), false);
  const now = Math.floor(r.now() / 1000);
  const incoming = (timestamp) => ({
    time: timestamp,
    self_id: 10003,
    event_type: "message_receive",
    data: {
      peer_id: 20000,
      sender_id: 30000,
      message_seq: timestamp,
      message_scene: "group",
      time: timestamp,
      segments: [{ type: "text", data: { text: "fixture" } }],
    },
  });
  await r.ingest("qq-0", incoming(now - 5));
  assert.equal(
    store.db
      .prepare("SELECT count(*) n FROM events WHERE kind='gateway.history'")
      .get().n,
    1,
  );
  assert.equal(
    store.db
      .prepare("SELECT count(*) n FROM events WHERE kind='message.received'")
      .get().n,
    0,
  );
  const held = JSON.parse(
    store.db
      .prepare("SELECT payload FROM events WHERE kind='gateway.history'")
      .get().payload,
  );
  assert.equal(held.observedBody, "fixture");
  assert.equal(held.trustedInput, undefined);
  await r.ingest("qq-0", incoming(now + 2));
  assert.equal(
    store.db
      .prepare("SELECT count(*) n FROM events WHERE kind='message.received'")
      .get().n,
    1,
  );
  const tpt = r.transports.get("qq-0");
  tpt.connected = false;
  tpt.emit("fault", "QQ_OFFLINE");
  assert.equal(r.connectionRecovery.snapshot("qq-0").state, "stopped");
  assert.equal(r.gatewayRoutes.manual("qq-0"), true);
  assert.equal(other.connected, true);
  assert.equal(r.status().connections[0].manualConnectRequired, true);
});
test("a route change parks ordinary wakes without discarding scheduled work or moving read progress", async (t) => {
  const { before, next } = configs();
  const { runtime: r, configStore, store } = fixture(t, { cfg: before });
  const memory = store.bind(agent);
  const wake = { reason: "message", seq: 13, at: r.now() };
  const task = { reason: "scheduled", seq: 0, taskRunId: "job-1", at: r.now() };
  const intent = {
    reason: "intent",
    seq: 0,
    intentId: "intent-1",
    at: r.now(),
  };
  memory.setState(chat, {
    pendingWakes: [wake, task, intent],
    pendingWake: true,
    readThroughSeq: 7,
    lastReceivedSeq: 13,
    wakeDueAt: r.now() + 1000,
  });
  const original = configStore.save;
  configStore.save = () => {
    throw Error("CONFIG_SAVE_FAILED");
  };
  await assert.rejects(
    r.changeConfig(next, configStore.revision),
    /CONFIG_SAVE_FAILED/,
  );
  assert.deepEqual(memory.state(chat).pendingWakes, [wake, task, intent]);
  assert.equal(r.gatewayRoutes.state("qq-0"), undefined);
  assert.ok(r.transports.get("qq-0").connected);
  configStore.save = original;
  await r.changeConfig(next, configStore.revision);
  const state = memory.state(chat);
  assert.deepEqual(state.pendingWakes, [task, intent]);
  assert.ok(!state.pendingWake);
  assert.equal(state.readThroughSeq, 7);
  assert.ok(state.wakeDueAt);
  const audit = memory.db.prepare(
    "SELECT payload FROM events WHERE kind='gateway.held-wake'",
  );
  assert.equal(JSON.parse(audit.get().payload).count, 1);
  await r.startConnection("qq-0");
  assert.equal(audit.all().length, 1);
});

test("a restarted pending route holds old queued inputs before manual takeover", async (t) => {
  const { next } = configs();
  const { runtime: r, store } = fixture(t, { cfg: next });
  const memory = store.bind(agent);
  memory.setState(chat, {
    pendingWakes: [{ reason: "message", seq: 13, at: r.now() }],
    pendingWake: true,
    wakeDueAt: r.now(),
    lastReceivedSeq: 13,
    readThroughSeq: 7,
  });
  r.gatewayRoutes.hold(next.connections[0]);
  r.transports.get("qq-0").close();
  await r.startConnection("qq-0");
  const saved = memory.state(chat);
  assert.deepEqual(saved.pendingWakes, []);
  assert.ok(!saved.pendingWake);
  assert.equal(saved.wakeDueAt, undefined);
  assert.equal(saved.readThroughSeq, 7);
});

test("a baseline gap, namespace collision or combined permission change cannot bypass migration checks", async (t) => {
  const { before, next } = configs();
  const { runtime: r, configStore, store } = fixture(t, { cfg: before });
  const original = r.transports.get("qq-0");
  legacy(store.bind(agent));
  await assert.rejects(
    r.changeConfig(next, configStore.revision),
    /QQ_BASELINE_REQUIRED/,
  );
  assert.equal(original.connected, true);
  const wrong = structuredClone(next);
  wrong.agents[0].allow.users.push("30003");
  await assert.rejects(
    r.changeConfig(wrong, configStore.revision),
    /QQ_GATEWAY_CHANGE_INVALID/,
  );
  const collision = structuredClone(next);
  collision.connections[0].messageIdNamespace =
    before.connections[0].messageIdNamespace;
  assert.throws(
    () => gatewayPreview(store.db, before, collision),
    /QQ_GATEWAY_CHANGE_INVALID/,
  );
  assert.equal(r.gatewayRoutes.state("qq-0"), undefined);
  assert.equal(r.transports.get("qq-0"), original);
});
test("route drain keeps admitted QQ work, blocks new QQ work and retains the old transport on timeout", async (t) => {
  const { before, next } = configs();
  const { runtime: r, configStore } = fixture(t, { cfg: before });
  const ctx = context(r),
    original = r.transports.get("qq-0");
  const change = r.changeConfig(next, configStore.revision);
  change.catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(r.config.connections[0].gateway, "napcat");
  assert.equal(r.assertActive(ctx).id, agent);
  assert.throws(() => context(r), /CONFIG_CONFLICT/);
  const local = context(r, agent, "@subject");
  assert.equal(local.controller.signal.aborted, false);
  r.configDrain.deadline = 0;
  await assert.rejects(change, /CONFIG_DRAIN_TIMEOUT/);
  assert.equal(r.transports.get("qq-0"), original);
  assert.equal(original.connected, true);
  assert.equal(r.configDrain, null);
  assert.equal(ctx.controller.signal.aborted, false);
});
test("read-only observation uses a detached client and ignores incoming content", async (t) => {
  const { next } = configs();
  const { runtime: r, store } = fixture(t, { cfg: next });
  const original = r.transports.get("qq-0");
  const probe = new FakeTransport();
  probe.connect = async () => {
    probe.emit("event", raw());
    probe.connected = true;
  };
  r.transportFactory = () => probe;
  const before = store.db.prepare("SELECT count(*) n FROM events").get().n;
  const report = await r.gatewayRoutes.observe(r.connection("qq-0"));
  assert.equal(report.observationOnly, true);
  assert.equal(probe.connected, false);
  assert.equal(
    store.db.prepare("SELECT count(*) n FROM events").get().n,
    before,
  );
  assert.equal(r.transports.get("qq-0"), original);
  assert.equal(probe.sent.length, 0);
});
test("mixed three-account group intake charges one peer message across protocols without aliasing message ids", async (t) => {
  const { next } = configs(3);
  next.peerLimit.maxMessages = 1;
  let calls = 0;
  const { runtime, store } = fixture(t, {
    cfg: next,
    run: async () => {
      calls++;
    },
  });
  const milky = (seq) => ({
    self_id: 10003,
    event_type: "message_receive",
    time: 1800000000,
    data: {
      message_scene: "group",
      peer_id: 20000,
      sender_id: 10001,
      message_seq: seq,
      time: 1800000000,
      segments: [{ type: "text", data: { text: "sample" } }],
    },
  });
  const fromPeer = (account, id, seq) =>
    raw(id, {
      post_type: account === 10001 ? "message_sent" : "message",
      self_id: account,
      user_id: 10001,
      real_seq: String(seq),
      message_seq: id,
    });
  await runtime.ingest("qq-0", milky(13));
  await runtime.ingest("qq-0", milky(13));
  await runtime.ingest("qq-1", fromPeer(10001, 71, 13));
  await runtime.ingest("qq-2", fromPeer(10002, 91, 13));
  await settle(runtime);
  assert.equal(calls, 2);
  await runtime.ingest("qq-0", milky(14));
  await runtime.ingest("qq-2", fromPeer(10002, 13, 14));
  await settle(runtime);
  assert.equal(calls, 2);
  const messages = store.db
    .prepare(
      "SELECT agent_id,message_id,payload,direction FROM events WHERE kind='message.received' ORDER BY seq",
    )
    .all();
  assert.equal(messages.length, 5);
  assert.deepEqual(
    messages.map((m) => m.message_id),
    ["13", "71", "91", "14", "13"],
  );
  assert.equal(messages[1].direction, "out");
  assert.ok(
    messages.every((m) => JSON.parse(m.payload).speakerAgentId === "agent-1"),
  );
  assert.equal(
    store.db.prepare("SELECT count(*) n FROM message_aliases").get().n,
    0,
  );
  await runtime.ingest("qq-2", raw(93, { self_id: 10002 }));
  await settle(runtime);
  assert.equal(calls, 3);
});
test("after the empty baseline a fresh Milky input reaches the normal review and reply path, without reviving old input", async (t) => {
  const { before, next } = configs();
  let result,
    problem,
    turns = 0;
  const {
    runtime: r,
    store,
    configStore,
  } = fixture(t, {
    cfg: before,
    run: async (p) => {
      turns++;
      try {
        result = await sendReviewed(
          (args) => p.callTool("qq_send", args),
          { requestId: "first-reply", text: "reply" },
          (args) => p.callTool("qq_draft", args),
        );
      } catch (error) {
        problem = error;
      }
    },
  });
  const memory = store.bind(agent);
  const past = legacy(memory);
  const plan = gatewayPreview(store.db, before, next);
  store.transaction(() =>
    prepareGatewayChange(store.db, plan, JSON.parse(JSON.stringify(plan)), {
      manifestDigest: plan.digest,
      choices: plan.scopes
        .filter((row) => row.needsConfirmation)
        .map((row) => ({
          scope: row.scope,
          closedThrough: 0,
          reason: "checked",
        })),
    }),
  );
  await r.changeConfig(next, configStore.revision);
  await r.startConnection("qq-0");
  const time = Math.floor(r.now() / 1000) + 2;
  const frame = {
    self_id: 10003,
    time,
    event_type: "message_receive",
    data: {
      message_scene: "group",
      peer_id: 20000,
      sender_id: 30000,
      message_seq: 41,
      time,
      segments: [{ type: "text", data: { text: "new input" } }],
    },
  };
  await r.ingest("qq-0", frame);
  await settle(r);
  if (problem) throw problem;
  assert.equal(turns, 1);
  assert.equal(result.status, "sent");
  assert.equal(r.transports.get("qq-0").sent.length, 1);
  const active = scopeKey("milky");
  assert.equal(refreshInput(memory, active).history_required, 0);
  assert.equal(findInput(store.db, active, past.id), undefined);
  const delivered = store.db
    .prepare("SELECT * FROM events WHERE kind='message.sent'")
    .get();
  assert.equal(JSON.parse(delivered.payload).messageNamespace, "milky");
  await r.ingest("qq-0", frame);
  await settle(r);
  assert.equal(turns, 1);
});
