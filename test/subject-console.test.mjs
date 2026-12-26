import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { randomBytes } from "node:crypto";
import { fixture, config, settle } from "./helpers.mjs";
import { createServer } from "../src/server.mjs";

async function consoleFixture(t, options) {
  const f = fixture(t, options),
    token = randomBytes(32).toString("hex");
  const app = createServer({ runtime: f.runtime, token, allowLive: true });
  const port = await app.listen();
  t.after(() => app.close());
  const api = async (route, data, method = "POST") => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: data === undefined ? "GET" : method,
      headers: { "x-admin-token": token, "content-type": "application/json" },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  return { ...f, api };
}

// Free-time status, logs and settings live on the 空闲时间 tab.
async function render(f, tab = "subject") {
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, {});
    return nodes.get(id);
  };
  const sandbox = vm.createContext({
    config: f.runtime.config,
    revision: f.configStore.revision,
    tab,
    api: f.api,
    $: node,
    esc: (x) => String(x ?? ""),
    modelExcludesImages: () => false,
    check: () => "",
    input: () => "",
    select: () => "",
    area: () => "",
    // Shared parts from app.js; mind-pages.test.mjs renders the real ones.
    pageLabels: {
      diary: "日记",
      projects: "项目",
      intents: "意图",
      sessions: "会话",
    },
    fold: (id, title, body) =>
      `<details data-fold="${id}">${title}${body}</details>`,
    ids: () => "",
    range: () => "",
    advanced: () => "",
    fillIds: () => {},
    conversationLabel: (c) => c,
    URLSearchParams,
    document: { querySelectorAll: () => [], addEventListener: () => {} },
  });
  for (const script of [
    "agent-form.js",
    "mood-ui.js",
    "people-ui.js",
    "mind-ui.js",
  ])
    vm.runInContext(
      fs.readFileSync(new URL(`../public/${script}`, import.meta.url), "utf8"),
      sandbox,
    );
  // The mood chart and person panel need a real DOM; this harness checks markup only.
  vm.runInContext("bindMood = () => {}; bindPeople = () => {}", sandbox);
  await vm.runInContext("renderMind()", sandbox);
  return node("#mind-body").innerHTML;
}

test("subject history and console survive more than fifty later chat turns", async (t) => {
  const f = await consoleFixture(t);
  const m = f.store.bind("agent-0");
  const start = Date.now() - 3600000;
  for (let n = 0; n < 12; n++)
    m.identity.put("model_turns", {
      id: "subject-" + n,
      conversation: "@subject",
      startedAt: start + n,
      status: n === 11 ? "failed" : "completed-no-send",
      selfVersion: 1,
    });
  for (let n = 0; n < 60; n++)
    m.identity.put("model_turns", {
      id: "chat-" + n,
      conversation: "group:20000",
      startedAt: start + 100 + n,
      status: "completed-no-send",
      selfVersion: 1,
    });
  f.store.bind("agent-1").identity.put("model_turns", {
    id: "other-agent",
    conversation: "@subject",
    startedAt: start + 200,
  });
  // Updating an old record must not reorder history by SQLite insertion order.
  m.identity.put("model_turns", m.identity.get("model_turns", "subject-0"));
  const data = await f.api("/api/mind?agentId=agent-0");
  assert.deepEqual(
    data.subject.turns?.map((x) => x.id),
    Array.from({ length: 10 }, (_, n) => "subject-" + (11 - n)),
  );
  const html = await render(f);
  assert.doesNotMatch(html, /尚未思考/);
  assert.match(html, /已完成（无 QQ 发送）/);
  assert.match(html, /思考失败/);
  // Current self reads in full on its own tab; the editor stays hidden until 修改.
  const self = await render(f, "mind");
  assert.match(self, /<div id="self-view" class="self-view">[^<]+<\/div>/);
  assert.match(self, /<button type="button" id="self-edit">修改<\/button>/);
  assert.match(self, /<form id="self-form" hidden>/);
  assert.match(self, /id="self-cancel">取消<\/button>/);
  // Each tab carries only its own job.
  assert.doesNotMatch(self, /空闲时间日志|工作会话|聊天意图与结果/);
  assert.doesNotMatch(html, /当前 self|工作会话|聊天意图与结果/);
});

test("home, detail and membership use the same stamina for world-only residents", async (t) => {
  const cfg = config(1),
    a = cfg.agents[0];
  cfg.gaia = {
    avatarRoles: [a.id],
    lifeEnabled: true,
    lifeRoles: { [a.id]: "world" },
  };
  a.tools.push("gaia_observe");
  const now = Date.UTC(2026, 2, 5, 10);
  const f = await consoleFixture(t, { cfg, clock: () => new Date(now) });
  f.runtime.initializeRuntime();
  f.runtime.transports.get(a.connectionId).close();
  const memory = f.store.bind(a.id);
  memory.setState("@subject", {
    stamina: { amount: 2, lastRefillAt: now - 60000 },
  });
  const home = (await f.api("/api/home")).agents[0].freeTimeCheck;
  assert.equal(home.state, "depleted");
  assert.equal(home.worldOnly, true);
  assert.deepEqual(
    (await f.api("/api/mind?agentId=agent-0")).subject.checkStatus,
    home,
  );
  assert.deepEqual(
    (await f.api("/api/gaia/membership")).residents[0].stamina,
    home,
  );
  assert.match(await render(f), /自然恢复.*回满/s);
});

test("subject stamina and recovery estimates are independent of QQ", async (t) => {
  const cfg = config(1);
  cfg.agents[0].subject.enabled = true;
  cfg.agents[0].subject.staminaTier = "balanced";
  const f = await consoleFixture(t, { cfg });
  const now = Date.UTC(2026, 1, 3, 12);
  f.runtime.clock = () => new Date(now);
  const m = f.store.bind("agent-0");
  const checks = [now - 30000, now - 20000, now - 10000];
  m.setState("@subject", {
    checks,
    nextCheckAt: now - 1000,
    stamina: { amount: 0, lastRefillAt: now },
  });
  const before = m.state("@subject");
  let data = await f.api("/api/mind?agentId=agent-0");
  assert.equal(data.subject.checkStatus.state, "depleted");
  assert.equal(data.subject.checkStatus.readyAt, now + 48 * 60000);
  assert.equal(data.subject.checkStatus.nextEligibleAt, now + 144 * 60000);
  assert.equal(data.subject.checkStatus.amount, 0);
  assert.match(await render(f), /暂停自主活动/);
  f.runtime.transports.get("qq-0").close();
  data = await f.api("/api/mind?agentId=agent-0");
  assert.equal(data.subject.checkStatus.state, "depleted");
  assert.equal(data.subject.checkStatus.nextEligibleAt, now + 144 * 60000);
  assert.deepEqual(m.state("@subject"), before);
});

test("changing tier preserves connection, old history and earned stamina", async (t) => {
  const cfg = config(1);
  cfg.agents[0].subject.enabled = true;
  cfg.agents[0].subject.staminaTier = "relaxed";
  let calls = 0;
  const f = await consoleFixture(t, {
    cfg,
    run: async () => {
      calls++;
    },
  });
  const now = Date.UTC(2026, 1, 3, 12);
  f.runtime.clock = () => new Date(now);
  const m = f.store.bind("agent-0");
  m.setState("@subject", {
    checks: [now - 7200000],
    stamina: { amount: 10, lastRefillAt: now },
    nextCheckNote: "看花",
    lastOpportunityAt: now - 7200000,
    nextCheckAt: now - 3600000,
  });
  f.runtime.subject.tick();
  await settle(f.runtime);
  assert.equal(calls, 1);
  const transport = f.runtime.transports.get("qq-0");
  const next = structuredClone(f.runtime.config);
  next.agents[0].subject.staminaTier = "balanced";
  const saved = await f.api(
    "/api/config",
    { config: next, revision: f.configStore.revision },
    "PUT",
  );
  assert.equal(saved.reconnectRequired, false);
  assert.equal(f.runtime.transports.get("qq-0"), transport);
  assert.equal(transport.connected, true);
  f.runtime.subject.tick();
  await settle(f.runtime);
  assert.equal(calls, 1);
  assert.deepEqual(m.state("@subject").checks, [now - 7200000]);
  assert.equal(m.state("@subject").stamina.amount, 6);
  f.runtime.subject.tick();
  await settle(f.runtime);
  assert.equal(calls, 1);
  const data = await f.api("/api/mind?agentId=agent-0");
  assert.equal(data.subject.checkStatus.state, "depleted");
  assert.equal(data.subject.checkStatus.nextEligibleAt, now + 108 * 60000);
});

test("a stamina edit checkpoints old recovery and keeps the running turn's original price", async (t) => {
  const cfg = config(1);
  cfg.agents[0].subject.enabled = true;
  const entered = Promise.withResolvers(),
    finish = Promise.withResolvers();
  const f = await consoleFixture(t, {
    cfg,
    run: async () => {
      entered.resolve();
      await finish.promise;
    },
  });
  t.after(() => finish.resolve());
  let now = Date.UTC(2026, 1, 3, 12);
  const r = f.runtime;
  r.clock = () => new Date(now);
  const m = f.store.bind("agent-0");
  m.setState("@subject", {
    nextCheckAt: now,
    stamina: { amount: 40, lastRefillAt: now },
  });
  const job = r.runTurn("agent-0", "@subject", {
    reasons: [{ reason: "subject-opportunity" }],
  });
  await entered.promise;
  now += 3600000;
  const next = structuredClone(r.config);
  next.agents[0].subject.staminaRules = {
    idleEntry: 30,
    lightCost: 3,
    normalCost: 6,
    heavyCost: 10,
    rates: { awake: 16, rest: 36 },
  };
  const result = await f.api(
    "/api/config",
    { config: next, revision: f.configStore.revision },
    "PUT",
  );
  assert.equal(result.reconnectRequired, false);
  assert.equal(m.state("@subject").stamina.amount, 42);
  finish.resolve();
  await job;
  assert.equal(m.state("@subject").stamina.amount, 46);
  now += 3600000;
  const check = (await f.api("/api/mind?agentId=agent-0")).subject.checkStatus;
  assert.equal(check.amount, 62);
  assert.equal(check.entry, 30);
});

test("interval changes recompute due time while current model work and permissions remain intact", async (t) => {
  const cfg = config(1);
  cfg.agents[0].subject.enabled = true;
  let finish;
  const f = await consoleFixture(t, {
    cfg,
    run: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  const now = Date.UTC(2026, 1, 3, 12);
  f.runtime.clock = () => new Date(now);
  const m = f.store.bind("agent-0");
  m.setState("@subject", {
    checks: [now - 1800000],
    lastOpportunityAt: now - 1800000,
    nextCheckAt: now + 1800000,
  });
  const job = f.runtime.wake("agent-0", "group:20000");
  const ctx = f.runtime.running.get("agent-0|group:20000");
  const backend = f.runtime.backends.get("agent-0");
  for (const intervalMs of [60000, 7200000]) {
    const next = structuredClone(f.runtime.config);
    next.agents[0].subject.intervalMs = intervalMs;
    const result = await f.runtime.changeConfig(next, f.configStore.revision);
    assert.equal(result.reconnectRequired, false);
    assert.equal(f.runtime.capability(ctx.token), ctx);
    assert.equal(ctx.controller.signal.aborted, false);
    assert.equal(f.runtime.backends.get("agent-0"), backend);
    assert.equal(m.state("@subject").nextCheckAt, now - 1800000 + intervalMs);
    assert.deepEqual(m.state("@subject").checks, [now - 1800000]);
  }
  finish();
  await job;
  const next = structuredClone(f.runtime.config);
  next.agents[0].subject.staminaTier = "balanced";
  next.agents[0].subject.enabled = false;
  assert.equal(
    (await f.runtime.changeConfig(next, f.configStore.revision))
      .reconnectRequired,
    false,
  );
  assert.equal(f.runtime.transports.size, 1);
});
