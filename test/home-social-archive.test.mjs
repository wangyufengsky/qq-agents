import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { ConfigStore, validateConfig } from "../src/core/config.mjs";
import { Runtime } from "../src/core/runtime.mjs";
import { restrictedSources } from "../src/core/protected-mind.mjs";
import { recallBoundary } from "../src/core/recall-boundary.mjs";
import {
  socialMarker,
  socialGrantMarker,
  socialInvitationMarker,
} from "../src/core/social-protection.mjs";
import { SOCIAL_ADMIN_PRINCIPAL } from "../src/home/social-policy.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import {
  importWorldSocial,
  reconcileWorldSocial,
} from "../src/gaia/habitat-social-import.mjs";
import {
  createGaiaCheckpoint,
  restoreGaiaCheckpoint,
} from "../src/gaia/checkpoint.mjs";
import {
  checkWorldStartup,
  selectedWorldPaths,
} from "../src/gaia/generation.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { createServer } from "../src/server.mjs";
import { dispatchTool, TOOL_NAMES, toolSpecs } from "../src/tools/index.mjs";
import { registry } from "../src/tools/registry.mjs";
import {
  config,
  context,
  FakeTransport,
  fixture,
  relayEnvironment,
  settle,
  temp,
} from "./helpers.mjs";
import { seedArchivedVisit } from "./fixtures/home-social-archive.mjs";

const admin = "instance-administrator";
const retired = [
  "home_visit_invite",
  "home_visit_inbox",
  "home_visit_invitation_read",
  "home_visit_decide",
  "home_visit_read",
  "home_visit_mark_read",
  "home_visit_send",
  "home_visit_end",
  "home_visit_retract",
  "home_visit_room_read",
  "home_visit_grant_reduce",
  "home_exchange_propose",
  "home_exchange_decide",
  "home_exchange_status",
  "home_exchange_yield",
  "home_exchange_close",
  "home_social_capabilities",
  "home_social_process",
  "home_social_block",
  "home_social_operation_read",
];

function oldConfig() {
  const cfg = config(3);
  cfg.homeSocial = {
    enabled: true,
    exchangeEnabled: true,
    durationMinutes: 10,
    maxTurns: 12,
    maxMessagesPerTurn: 3,
    invitationTtlHours: 48,
    visitTtlHours: 72,
    maxInvitationsPerDay: 5,
    maxMessagesPerVisitPerDay: 20,
    cooldownHours: 24,
    retentionDays: 2,
    resourceBudget: {
      unit: "tokens",
      maxInputTokensPerInference: 1000,
      maxOutputTokensPerInference: 500,
      maxTokensPerTurn: 5000,
      maxTokensPerWindow: 20000,
      maxTokensPerDay: 100000,
      maxInferencesPerTurn: 4,
    },
  };
  Object.assign(cfg.backends[0], {
    type: "openai",
    baseUrl: "http://127.0.0.1:9/v1",
    model: "gpt-4.1-mini-2025-04-14",
    socialProfile: "openai-gpt-4.1-mini",
  });
  for (const agent of cfg.agents) {
    agent.home = { ...agent.home, enabled: true, social: { enabled: true } };
  }
  cfg.agents[0].tools = [
    "memory_search",
    "social_search",
    "social_read",
    ...retired,
  ];
  cfg.agents[0].functionalAgents = {
    qq: { kind: "qq-dialogue", tools: ["memory_search", ...retired] },
    subject: { kind: "subject", tools: [...retired] },
  };
  cfg.agents[1].tools = [...retired];
  delete cfg.agents[2].tools;
  cfg.agents[2].functionalAgents = {
    qq: { kind: "qq-dialogue" },
    subject: { kind: "subject" },
  };
  return cfg;
}

function openRuntime(root, now, model) {
  const installed = selectedWorldPaths(root);
  checkWorldStartup(installed);
  const configStore = new ConfigStore(installed.config);
  const memory = new MemoryStore(path.join(installed.data, "memory.sqlite"));
  const runtime = new Runtime({
    configStore,
    memory,
    clock: () => new Date(now),
    backendFactory: () => ({
      run: model,
      runSocial: model,
      close: async () => {},
    }),
    transportFactory: () => new FakeTransport(),
  });
  for (const c of configStore.value.connections)
    runtime.transports.set(c.id, new FakeTransport());
  runtime.initializeRuntime();
  return {
    runtime,
    configStore,
    async close() {
      await runtime.close();
      memory.close();
    },
  };
}

test("legacy tool and policy normalization is silent, preserves empty and inherited grants, and survives admin save", async (t) => {
  const raw = oldConfig();
  const root = temp(t);
  const file = path.join(root, "config.json");
  const bytes = JSON.stringify(raw, null, 3);
  fs.writeFileSync(file, bytes);
  const first = openRuntime(root, Date.now(), async () =>
    assert.fail("unexpected model"),
  );
  let closed = false;
  t.after(async () => {
    if (!closed) await first.close();
  });
  const { configStore, runtime } = first;
  assert.equal(fs.readFileSync(file, "utf8"), bytes);
  assert.deepEqual(configStore.migrationWarnings, []);
  const cfg = runtime.config;
  assert.deepEqual(cfg.homeSocial, { retentionDays: 2 });
  assert.equal(cfg.backends[0].socialProfile, undefined);
  assert.equal(cfg.agents[0].home.social, undefined);
  assert.deepEqual(cfg.agents[0].tools, [
    "memory_search",
    "social_search",
    "social_read",
  ]);
  assert.deepEqual(cfg.agents[0].functionalAgents.qq.tools, ["memory_search"]);
  assert.deepEqual(cfg.agents[0].functionalAgents.subject.tools, []);
  assert.deepEqual(cfg.agents[1].tools, []);
  assert.ok(cfg.agents[2].tools.includes("memory_search"));
  assert.equal(cfg.agents[2].functionalAgents.qq.tools, undefined);
  assert.equal(cfg.agents[2].functionalAgents.subject.tools, undefined);
  const legacyUnknown = structuredClone(raw);
  legacyUnknown.agents[0].tools.push("home_social_unknown");
  assert.ok(
    validateConfig(legacyUnknown).agents[0].tools.includes(
      "home_social_unknown",
    ),
  );
  for (const select of [
    (value) => value.agents[0].functionalAgents.qq.tools,
    (value) => value.agents[0].functionalAgents.subject.tools,
  ]) {
    const invalid = structuredClone(raw);
    select(invalid).push("home_social_unknown");
    assert.throws(() => validateConfig(invalid));
  }

  const token = randomUUID();
  const server = createServer({ runtime, token, allowLive: true });
  const port = await server.listen();
  try {
    const response = await fetch("http://127.0.0.1:" + port + "/api/config", {
      method: "PUT",
      headers: { "content-type": "application/json", "x-admin-token": token },
      body: JSON.stringify({ config: raw, revision: configStore.revision }),
    });
    assert.equal(response.status, 200, await response.text());
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(saved.homeSocial, { retentionDays: 2 });
    assert.deepEqual(saved.agents[1].tools, []);
    assert.deepEqual(saved.agents[0].functionalAgents.subject.tools, []);
  } finally {
    await server.close();
  }
  const generation = runtime.home.generation("agent-0");
  await first.close();
  closed = true;
  const next = openRuntime(root, Date.now(), async () =>
    assert.fail("unexpected model"),
  );
  t.after(() => next.close());
  assert.equal(next.runtime.home.generation("agent-0"), generation);
  assert.deepEqual(next.runtime.config, cfg);
});

test("all twenty retired tools are gone from native discovery, real MCP bridge discovery and both dispatch paths", async (t) => {
  const f = fixture(t, { cfg: oldConfig() });
  const ctx = context(f.runtime);
  const token = randomUUID();
  const server = createServer({ runtime: f.runtime, token });
  const port = await server.listen();
  t.after(() => server.close());
  const client = new Client({ name: "archive-fixture", version: "1" });
  const bridge = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../src/mcp.mjs", import.meta.url))],
    env: {
      QQ_UNIFIED_URL: "http://127.0.0.1:" + port,
      ...relayEnvironment(f.root, token),
    },
    stderr: "pipe",
  });
  await client.connect(bridge);
  t.after(() => client.close());
  const available = await client.callTool({
    name: "bridge_tools",
    arguments: { context: ctx.token },
  });
  const discovered = JSON.parse(available.content[0].text).tools.map(
    ({ name }) => name,
  );
  assert.ok(discovered.includes("memory_search"));
  assert.equal(toolSpecs(retired).length, 0);
  assert.equal(
    registry.gaia_act.schema.safeParse({
      action: "process-visit",
      requestId: "synthetic-old-action",
      targetKind: "compose",
      target: "agent-1",
    }).success,
    false,
  );
  for (const name of retired) {
    assert.equal(
      TOOL_NAMES.includes(name) ||
        Object.hasOwn(registry, name) ||
        discovered.includes(name),
      false,
    );
    await assert.rejects(
      dispatchTool(f.runtime, ctx, name, {}),
      /UNKNOWN_TOOL/,
    );
    await assert.rejects(
      f.runtime.callModelTool(ctx, name, {}),
      /TOOL_DISABLED/,
    );
    const missing = await client.callTool({
      name: "bridge_tools",
      arguments: { context: ctx.token, names: [name] },
    });
    const denied = await client.callTool({
      name: "bridge_call",
      arguments: { context: ctx.token, name, arguments: {} },
    });
    assert.equal(missing.isError, true, name);
    assert.equal(denied.isError, true, name);
  }
  const approved = await client.callTool({
    name: "bridge_call",
    arguments: { context: ctx.token, name: "memory_search", arguments: {} },
  });
  assert.equal(approved.isError ?? false, false);
  for (const name of [
    "social_search",
    "social_read",
    "desktop_visit_request",
    "gaia_act",
  ])
    assert.equal(typeof registry[name].handler, "function");
});

test("cold start and paired restore leave old work inert, preserve generations and expire only archive bodies", async (t) => {
  const root = temp(t),
    now = Date.UTC(2026, 10, 5),
    day = 86_400_000;
  const f = fixture(t, { cfg: oldConfig(), clock: () => new Date(now) });
  const visit = seedArchivedVisit(f.runtime);
  const original = visit.append("合成归档正文");
  visit.append("合成隐藏正文", { hidden: now });
  visit.append("合成撤回正文", { retracted: now });
  visit.append("合成已清理正文", { cleared: now });
  const work = visit.seedWork();
  const expired = seedArchivedVisit(f.runtime, {
    at: now - 6 * day,
    expires: now - 5 * day,
  });
  expired.append("合成到期正文");
  const pendingExpired = randomUUID();
  visit.db
    .prepare(
      `
    INSERT INTO habitat_social_invitations
    SELECT ?,host_agent_id,host_generation,guest_agent_id,guest_generation,
      guest_generation,host_generation,room_id,'合成到期邀请','','[]','[]',requested_scope,effective_scope,
      'pending',revision,policy_revision,created_at-?,expires_at-?,NULL,NULL,NULL,NULL,NULL
    FROM habitat_social_invitations WHERE id=?
  `,
    )
    .run(pendingExpired, 6 * day, 6 * day, visit.invitation);
  visit.db.exec(
    "UPDATE habitat_social_policy SET enabled=1,exchange_enabled=1 WHERE singleton=1",
  );
  const markers = [
    socialMarker(visit.id, original),
    socialGrantMarker(visit.id, 1),
    socialInvitationMarker(visit.invitation, 1),
  ].sort();
  const memory = f.store.bind("agent-0");
  const source = memory.append({
    dedupe: "fixture-archived-private",
    conversation: "@social:archived",
    kind: "subject.log",
    direction: "internal",
    body: "受保护的合成来源",
    payload: { protectedSocialSources: markers },
  });
  const derivative = memory.append({
    dedupe: "fixture-archived-derivative",
    conversation: "group:20000",
    kind: "subject.log",
    direction: "internal",
    body: "受保护的合成派生",
    payload: { evidence: [source.id] },
  });
  f.runtime.subjectInbox.save("agent-0", {
    items: [
      {
        id: "group:20000/old",
        status: "pending",
        source: "group:20000",
        proposal: { kind: "social", target: { kind: "visit", id: visit.id } },
        reviewAt: now,
      },
    ],
  });

  const world = path.join(f.root, "gaia", "gaia.sqlite");
  const checkpoint = path.join(root, "checkpoint");
  await createGaiaCheckpoint({
    world,
    memory: path.join(f.root, "memory.sqlite"),
    destination: checkpoint,
  });
  const sealed = path.join(root, "sealed");
  await restoreGaiaCheckpoint({ source: checkpoint, destination: sealed });
  const restored = path.join(root, "restored");
  fs.mkdirSync(path.join(restored, "gaia"), { recursive: true });
  fs.copyFileSync(
    path.join(sealed, "gaia.sqlite"),
    path.join(restored, "gaia", "gaia.sqlite"),
  );
  fs.copyFileSync(
    path.join(sealed, "memory.sqlite"),
    path.join(restored, "memory.sqlite"),
  );
  const file = path.join(restored, "config.json");
  fs.writeFileSync(file, JSON.stringify(oldConfig()));

  let models = 0;
  const cold = openRuntime(restored, now, async () => {
    models++;
  });
  let coldClosed = false;
  t.after(async () => {
    if (!coldClosed) await cold.close();
  });
  const { runtime } = cold;
  runtime.tick();
  await settle(runtime);
  assert.equal(models, 0);
  assert.ok(
    [...runtime.transports.values()].every(
      (transport) => transport.sent.length === 0,
    ),
  );
  const archive = runtime.homeSocial,
    db = runtime.gaia.layoutDatabase();
  assert.equal(runtime.home.generation("agent-0"), visit.host);
  assert.equal(runtime.home.generation("agent-1"), visit.guest);
  assert.equal(
    db
      .prepare("SELECT status FROM habitat_social_windows WHERE id=?")
      .get(work.window).status,
    "active",
  );
  assert.equal(
    db
      .prepare("SELECT status FROM habitat_social_invitations WHERE id=?")
      .get(work.pending).status,
    "pending",
  );
  assert.equal(
    db.prepare("SELECT status FROM habitat_social_dispatches").get().status,
    "pending",
  );
  assert.equal(
    db.prepare("SELECT status FROM habitat_social_outbox").get().status,
    "pending",
  );
  assert.equal(
    db
      .prepare("SELECT purpose FROM habitat_social_invitations WHERE id=?")
      .get(pendingExpired).purpose,
    "",
  );
  assert.equal(
    db
      .prepare("SELECT body FROM habitat_social_messages WHERE visit_id=?")
      .get(expired.id).body,
    "",
  );
  assert.equal(
    runtime.subjectInbox.pending(
      runtime.agent("agent-0"),
      runtime.subjectInbox.state("agent-0"),
      now,
    ).length,
    0,
  );
  const first = archive.adminRead(admin, {
    kind: "visit",
    id: visit.id,
    limit: 1,
  });
  assert.equal(first.state, "archived");
  assert.equal(first.historicalState, "active");
  assert.equal(first.window.state, "archived");
  assert.equal(first.messages[0].body, "合成归档正文");
  assert.deepEqual(first.permittedActions, []);
  const tail = archive.adminRead(admin, {
    kind: "visit",
    id: visit.id,
    cursor: first.nextCursor,
  });
  assert.deepEqual(
    tail.messages.map(({ state, body }) => [state, body]),
    [
      ["hidden", undefined],
      ["retracted", undefined],
      ["expired", undefined],
    ],
  );
  const aged = archive.adminRead(admin, { kind: "visit", id: expired.id });
  assert.equal(aged.messages[0].state, "expired");
  assert.equal(aged.messages[0].body, undefined);
  const token = randomUUID();
  const server = createServer({ runtime, token });
  const base = "http://127.0.0.1:" + (await server.listen());
  try {
    const post = (route, body, authorize = true) =>
      fetch(base + "/api/home-social/" + route, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(authorize && { "x-admin-token": token }),
        },
        body: JSON.stringify(body),
      });
    const denied = await post("read", { kind: "visit", id: visit.id }, false);
    assert.equal(denied.status, 401);
    assert.doesNotMatch(await denied.text(), /合成归档正文/);
    assert.equal(
      db
        .prepare(
          "SELECT count(*) AS count FROM habitat_social_admin_access_audit WHERE authorized=0 AND action='read'",
        )
        .get().count,
      1,
    );
    const renewed = await post("lease-renew", {
      kind: "visit",
      id: visit.id,
      auditId: first.auditId,
    });
    assert.equal(renewed.status, 200);
    assert.doesNotMatch(await renewed.text(), /合成归档正文|messages/);
    const removed = await post("moderate", {
      action: "terminate-visit",
      targetId: visit.id,
    });
    assert.equal(removed.status, 404);
  } finally {
    await server.close();
  }
  for (const conversation of ["@world", "group:20000", "@subject"]) {
    const ctx = {
      agentId: "agent-0",
      conversation,
      privateRead: new Set([derivative.id]),
    };
    assert.deepEqual(
      restrictedSources(runtime, ctx).protectedSocialSources,
      markers,
    );
    assert.equal(
      recallBoundary(runtime, ctx).allowed({
        id: derivative.id,
        conversation: "group:20000",
      }),
      false,
    );
  }
  await cold.close();
  coldClosed = true;
  const reopened = openRuntime(restored, now, async () => {
    models++;
  });
  t.after(() => reopened.close());
  assert.equal(reopened.runtime.home.generation("agent-0"), visit.host);
  assert.equal(
    reopened.runtime.homeSocial.adminRead(admin, {
      kind: "visit",
      id: expired.id,
    }).messages[0].body,
    undefined,
  );
  assert.equal(models, 0);
});

test("extending retention through config save settles unread expired messages and invitations before saving", async (t) => {
  const day = 86400000,
    now = Date.now();
  const cfg = config(2);
  cfg.homeSocial.retentionDays = 1;
  const { runtime, configStore } = fixture(t, {
    cfg,
    clock: () => new Date(now),
  });
  runtime.initializeRuntime();
  const expired = seedArchivedVisit(runtime, {
    at: now - 2 * day,
    expires: now - day - 1,
  });
  const { pending } = expired.seedWork();
  const recent = seedArchivedVisit(runtime, {
    at: now - day,
    expires: now - day + 1,
  });
  expired.append("过期但未清理的合成信件");
  recent.append("尚未过期的合成信件");
  const db = expired.db;
  const message = (id) =>
    db
      .prepare(
        "SELECT body,body_cleared_at FROM habitat_social_messages WHERE visit_id=?",
      )
      .get(id);
  const invite = (id) =>
    db
      .prepare(
        "SELECT purpose,reason,body_cleared_at FROM habitat_social_invitations WHERE id=?",
      )
      .get(id);
  db.prepare(
    "UPDATE habitat_social_invitations SET reason='合成邀请说明'",
  ).run();
  assert.equal(message(expired.id).body_cleared_at, null);
  assert.equal(invite(expired.invitation).purpose, "合成邀请");
  assert.equal(invite(pending).reason, "合成邀请说明");

  const token = randomUUID();
  const server = createServer({ runtime, token, allowLive: true });
  const base = "http://127.0.0.1:" + (await server.listen());
  try {
    const save = () =>
      fetch(base + "/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-admin-token": token },
        body: JSON.stringify({
          config: { ...cfg, homeSocial: { retentionDays: 30 } },
          revision: configStore.revision,
        }),
      });
    const saveFailure = t.mock.method(configStore, "save", () => {
      throw Error("CONFIG_SAVE_FAILED");
    });
    const failed = await save();
    assert.equal(failed.status, 500);
    assert.match(await failed.text(), /CONFIG_SAVE_FAILED/);
    saveFailure.mock.restore();
    assert.equal(runtime.config.homeSocial.retentionDays, 1);
    assert.equal(
      new ConfigStore(configStore.file).value.homeSocial.retentionDays,
      1,
    );
    assert.deepEqual(
      { ...message(expired.id) },
      { body: "", body_cleared_at: now },
    );
    for (const id of [expired.invitation, pending])
      assert.deepEqual(
        { ...invite(id) },
        { purpose: "", reason: "", body_cleared_at: now },
      );
    assert.equal(message(recent.id).body, "尚未过期的合成信件");
    assert.equal(invite(recent.invitation).purpose, "合成邀请");

    const saved = await save();
    assert.equal(saved.status, 200, await saved.text());
    assert.equal(runtime.config.homeSocial.retentionDays, 30);
    assert.equal(
      new ConfigStore(configStore.file).value.homeSocial.retentionDays,
      30,
    );
    const read = (kind, id) =>
      fetch(base + "/api/home-social/read", {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": token },
        body: JSON.stringify({ kind, id }),
      });
    const expiredRead = await read("visit", expired.id);
    assert.equal(expiredRead.status, 200);
    const [expiredMessage] = (await expiredRead.json()).messages;
    assert.equal(expiredMessage.state, "expired");
    assert.equal(Object.hasOwn(expiredMessage, "body"), false);
    for (const id of [expired.invitation, pending]) {
      const response = await read("invitation", id);
      assert.equal(response.status, 403);
      assert.match(await response.text(), /AUDIENCE_DENIED/);
    }
    const recentRead = await read("visit", recent.id);
    assert.equal(
      (await recentRead.json()).messages[0].body,
      "尚未过期的合成信件",
    );
    const recentInvite = await read("invitation", recent.invitation);
    assert.equal((await recentInvite.json()).purpose, "合成邀请");
  } finally {
    await server.close();
  }
});

test("archive names identify matching generations and preserve historical IDs after a role is recreated", (t) => {
  const cfg = config(2);
  const { runtime, configStore } = fixture(t, { cfg });
  const { id, invitation, host, guest, append } = seedArchivedVisit(runtime);
  append("合成旧代次来信");
  const overview = () =>
    runtime.homeSocial.adminOverview(SOCIAL_ADMIN_PRINCIPAL).items;
  const read = (kind, target) =>
    runtime.homeSocial.adminRead(SOCIAL_ADMIN_PRINCIPAL, { kind, id: target });
  const owner = {
    agentId: "agent-0",
    identityGeneration: host,
    name: cfg.agents[0].name,
  };
  const visitor = {
    agentId: "agent-1",
    identityGeneration: guest,
    name: cfg.agents[1].name,
  };
  const assertPeople = (expectedOwner) => {
    for (const record of [
      ...overview(),
      read("visit", id),
      read("invitation", invitation),
    ]) {
      assert.deepEqual(record.owner, expectedOwner);
      assert.deepEqual(record.visitor, visitor);
    }
    assert.deepEqual(read("visit", id).messages[0].author, expectedOwner);
  };
  assertPeople(owner);

  configStore.save({ ...cfg, agents: [cfg.agents[1]] }, configStore.revision);
  runtime.home.syncAgents();
  const renamed = { ...cfg.agents[0], name: "合成新一代昵称" };
  configStore.save(
    { ...cfg, agents: [renamed, cfg.agents[1]] },
    configStore.revision,
  );
  runtime.home.syncAgents();
  assert.notEqual(runtime.home.generation("agent-0"), host);
  assert.equal(runtime.home.generation("agent-1"), guest);
  assertPeople({ ...owner, name: "agent-0" });
  const current = seedArchivedVisit(runtime);
  current.append("合成新代次来信");
  assert.equal(read("visit", current.id).messages[0].author.name, renamed.name);
});

test("legacy memory residents and protected archive rows import and reconcile without resetting generations", (t) => {
  const f = fixture(t);
  const visit = seedArchivedVisit(f.runtime);
  const pending = visit.seedWork();
  const hidden = visit.append("历史已隐藏", { hidden: 1 });
  const world = new WorldKernel(":memory:", {
    create: true,
    clock: () => f.runtime.now(),
  });
  world.initialize();
  const legacy = new DatabaseSync(":memory:");
  t.after(() => {
    legacy.close();
    world.close();
  });
  const source = visit.db;
  for (const suffix of [
    "policy",
    "invitations",
    "visits",
    "messages",
    "windows",
    "turns",
    "dispatches",
    "outbox",
    "recovery_state",
    "residents",
  ]) {
    const native =
      suffix === "residents" ? "habitat_residents" : "habitat_social_" + suffix;
    const target =
      suffix === "residents" ? "home_identities" : "home_social_" + suffix;
    const rows = source.prepare("SELECT * FROM " + native).all();
    const names = Object.keys(rows[0]);
    legacy.exec("CREATE TABLE " + target + "(" + names.join(",") + ")");
    const insert = legacy.prepare(
      "INSERT INTO " +
        target +
        " VALUES(" +
        names.map(() => "?").join(",") +
        ")",
    );
    for (const row of rows) insert.run(...names.map((name) => row[name]));
  }
  const counts = importWorldSocial(legacy, world.db);
  assert.deepEqual(importWorldSocial(legacy, world.db), counts);
  assert.deepEqual(reconcileWorldSocial(legacy, world.db), counts);
  assert.equal(
    world.db
      .prepare(
        "SELECT generation FROM habitat_residents WHERE agent_id='agent-0'",
      )
      .get().generation,
    visit.host,
  );
  assert.equal(
    world.db
      .prepare("SELECT hidden_at FROM habitat_social_messages WHERE id=?")
      .get(hidden).hidden_at,
    1,
  );
  assert.equal(
    world.db
      .prepare("SELECT status FROM habitat_social_invitations WHERE id=?")
      .get(pending.pending).status,
    "pending",
  );
});
