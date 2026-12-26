import test from "node:test";
import assert from "node:assert/strict";
import { config, fixture, settle, raw } from "./helpers.mjs";
import { validateConfig } from "../src/core/config.mjs";
import { AutoResume } from "../src/core/auto-resume.mjs";
import { readiness } from "../src/core/readiness.mjs";
import { liveInput } from "../src/core/live-input.mjs";

test("two independent local residents, zero QQ transport from runtime initialization", async (t) => {
  const cfg = config(2);
  const ids = cfg.agents.map((a) => a.id);
  cfg.globalPaused = true;
  cfg.connections = [];
  cfg.agents.forEach((a) => delete a.connectionId);
  cfg.gaia = {
    ...cfg.gaia,
    avatarRoles: ids,
    lifeEnabled: true,
    lifeRoles: Object.fromEntries(ids.map((id) => [id, "world"])),
  };
  for (const agent of cfg.agents) {
    agent.subject.enabled = false;
    agent.subject.offlineReview = false;
  }
  const valid = validateConfig(cfg);

  let now = Date.UTC(2026, 7, 5, 10);
  const spoken = [],
    calls = [],
    heard = [];
  let qq = 0;
  const { runtime, store } = fixture(t, {
    cfg: valid,
    clock: () => new Date(now),
    run: async ({ agent, conversation, prompt, callTool, saveSession }) => {
      calls.push([agent.id, conversation]);
      await callTool("gaia_observe", {});
      const first = agent.id === ids[0],
        marker = first ? "garden-signal-01" : "garden-reply-02";
      if (prompt.includes(first ? "garden-reply-02" : "garden-signal-01"))
        heard.push(agent.id);
      if (!spoken.includes(marker) && (first || heard.includes(agent.id))) {
        const r = await callTool("gaia_say", {
          requestId: "speak-" + agent.id,
          text: marker,
        });
        if (r.status === "succeeded") spoken.push(marker);
      }
      saveSession({ backend: "codex", id: "simulated-" + agent.id });
    },
  });
  runtime.transports.clear();
  runtime.transportFactory = () => {
    qq++;
    throw Error("unexpected transport");
  };
  const mock = runtime.backendFactory;
  runtime.backendFactory = (...args) =>
    Object.assign(mock(...args), {
      health: async () => ({ models: ["mock"] }),
    });
  runtime.initializeRuntime();
  const resume = await new AutoResume(runtime, {
    enabled: true,
    maxAttempts: 1,
  }).run();

  assert.equal(resume.state, "resumed");
  const tick = async () => {
    runtime.tick();
    await settle(runtime);
    await Promise.allSettled([...runtime.work]);
  };
  await tick();
  now += runtime.config.desktopHome.autonomyMinutes * 60000 + 100;
  for (let i = 0; i < 5; i++) {
    await tick();
    now += 8000;
  }

  assert.equal(runtime.transports.size, 0);
  assert.equal(qq, 0);
  assert.ok(calls.every((c) => c[1] === "@world"));
  assert.equal(spoken.length, 2);
  for (const [i, id] of ids.entries()) {
    const expected = i === 0 ? "garden-reply-02" : "garden-signal-01";
    const rows = store
      .bind(id)
      .search(
        { conversation: "@world", type: "event", q: expected },
        "@world",
      ).items;
    assert.ok(rows.some((x) => x.body === expected));
    assert.ok(heard.includes(id));
  }
});
test("binding is optional and a supplied binding is still unique and valid", () => {
  const cfg = config(3);
  delete cfg.connections;
  for (const a of cfg.agents) delete a.connectionId;
  cfg.agents[1].connectionId = null;
  let result = validateConfig(cfg);
  assert.deepEqual(result.connections, []);
  assert.ok(result.agents.every((a) => !Object.hasOwn(a, "connectionId")));
  cfg.agents[0].connectionId = "";
  assert.throws(() => validateConfig(cfg));
  cfg.agents[0].connectionId = "qq-0";
  assert.throws(() => validateConfig(cfg), /INVALID_REFERENCE/);
  cfg.connections = config(1).connections;
  cfg.agents[1].connectionId = "qq-0";
  assert.throws(() => validateConfig(cfg), /QQ_IDENTITY_ALREADY_BOUND/);
  delete cfg.agents[1].connectionId;
  cfg.agents[1].backendId = "missing";
  assert.throws(() => validateConfig(cfg), /INVALID_REFERENCE/);
});

for (const binding of ["unbound", "offline", "disabled"])
  test(
    "ordinary free time keeps its local budget and permissions when QQ is " +
      binding,
    async (t) => {
      const cfg = config(1);
      const a = cfg.agents[0];
      a.subject.enabled = true;
      a.subject.groups = ["20000"];
      a.subject.offlineReview = false;
      a.subject.intervalMs = 60000;
      a.behavior.preSleepWaitMs = 0;
      if (binding === "unbound") {
        cfg.connections = [];
        delete a.connectionId;
      } else if (binding === "disabled") cfg.connections[0].enabled = false;
      let now = Date.UTC(2026, 1, 2, 12);
      const turns = [];
      const { runtime, store } = fixture(t, {
        cfg: validateConfig(cfg),
        clock: () => new Date(now),
        run: async (p) => {
          turns.push(p);
          p.saveSession({ backend: "codex", id: "local-session" });
        },
      });
      runtime.transports.clear();
      const role = runtime.agent(a.id);
      const m = store.bind(a.id);
      assert.equal(role.subject.offlineReview, undefined);
      assert.equal(runtime.subject.internalAllowed(role), true);
      assert.equal(
        runtime.subject.contactOpportunity(role, "group:20000"),
        false,
      );
      const status = runtime.status();
      assert.deepEqual(status.agents[0].blockers, []);
      assert.deepEqual(
        status.agents[0].qqBlockers,
        binding === "unbound"
          ? []
          : [
              binding === "disabled"
                ? "CONNECTION_DISABLED"
                : "QQ_NOT_CONNECTED",
            ],
      );
      if (binding === "unbound") {
        const checks = readiness(runtime.config, status, { allowLive: true });
        assert.deepEqual(
          checks.steps.map((s) => s.id),
          ["live-flag", "mode", "global-pause", "agent-pause", "backend"],
        );
        assert.deepEqual(runtime.subject.reachableTargets(role), []);
        assert.equal(runtime.writable(role, "group:20000"), false);
        assert.deepEqual(runtime.toolsFor(role, "group:20000"), []);
        assert.equal(runtime.home.residentState(role), "online");
        await assert.rejects(
          runtime.stopConnection(undefined),
          /UNKNOWN_CONNECTION/,
        );
      }
      m.setState("@subject", { stamina: { amount: 24, lastRefillAt: now } });
      runtime.tick();
      now += 60001;
      runtime.tick();
      await settle(runtime);
      assert.deepEqual(
        turns.map((p) => p.conversation),
        ["@subject"],
      );
      const tools = turns[0].tools.map((t) => t.name);
      assert.ok(tools.includes("subject_log"));
      assert.ok(!tools.includes("qq_send"));
      if (binding === "unbound") {
        assert.ok(
          !tools.some((n) => /^(qq_|qzone_|app_share_|intent_create)/.test(n)),
        );
        assert.match(turns[0].instructions, /当前未绑定 QQ/);
        assert.doesNotMatch(
          turns[0].instructions + turns[0].prompt,
          /intent_create|app_share_propose/,
        );
      }
      assert.ok(m.state("@subject").stamina.amount < 24);
      await runtime.pause(a.id, true);
      now += 86400001;
      runtime.tick();
      await settle(runtime);
      assert.equal(turns.length, 1);
      assert.equal(runtime.subject.internalAllowed(runtime.agent(a.id)), false);
      assert.equal(runtime.transports.size, 0);
    },
  );

test("a mixed roster accepts QQ for the bound agent only and preserves memory across unbinding", async (t) => {
  const cfg = config(2);
  delete cfg.agents[1].connectionId;
  cfg.connections.length = 1;
  const { runtime, store, configStore } = fixture(t, { cfg });
  await runtime.ingest("qq-0", raw());
  await settle(runtime);
  const findMessages = (id) =>
    store
      .bind(id)
      .search(
        { type: "event", conversation: "group:20000", q: "约定下周见" },
        "group:20000",
      ).items;
  assert.equal(findMessages("agent-0").length, 1);
  assert.equal(findMessages("agent-1").length, 0);
  const before = store.bind("agent-0").identity.current();
  const id = findMessages("agent-0")[0].id;
  assert.ok(liveInput(runtime, "agent-0", "group:20000", id));
  const next = structuredClone(runtime.config);
  delete next.agents[0].connectionId;
  await runtime.changeConfig(next, configStore.revision);
  assert.equal(
    runtime.writable(runtime.agent("agent-0"), "group:20000"),
    false,
  );
  assert.equal(liveInput(runtime, "agent-0", "group:20000", id), null);
  await runtime.ingest("qq-0", raw(2));
  assert.equal(findMessages("agent-0").length, 1);
  assert.equal(findMessages("agent-1").length, 0);
  assert.deepEqual(store.bind("agent-0").identity.current(), before);
  const rebind = structuredClone(runtime.config);
  rebind.agents[0].connectionId = "qq-0";
  await runtime.changeConfig(rebind, configStore.revision);
  assert.equal(runtime.writable(runtime.agent("agent-0"), "group:20000"), true);
  assert.equal(
    runtime.writable(runtime.agent("agent-0"), "group:99999"),
    false,
  );
  assert.equal(findMessages("agent-0").length, 1);
});

test("disconnect revokes chat capabilities without cancelling free time", async (t) => {
  const cfg = config(1);
  cfg.agents[0].subject.enabled = true;
  const { runtime } = fixture(t, { cfg });
  const local = runtime.makeContext("agent-0", "@subject");
  const chat = runtime.makeContext("agent-0", "group:20000");
  await runtime.stopConnection("qq-0");
  assert.ok(chat.controller.signal.aborted);
  assert.throws(() => runtime.capability(chat.token), /INVALID_CAPABILITY/);
  assert.equal(local.controller.signal.aborted, false);
  assert.equal(runtime.capability(local.token), local);
});

test("an unbound role discovers local tools and sees no QQ repair advice", async (t) => {
  const cfg = config(1);
  cfg.connections = [];
  const a = cfg.agents[0];
  delete a.connectionId;
  a.subject.enabled = true;
  a.behavior.actions.profile = true;
  a.behavior.actions.qzone = true;
  a.apps.enabled = true;
  a.apps.sharing = true;
  a.tools.push("app_capabilities", "app_browse");
  a.tools.push(
    "qq_profile_read",
    "qzone_post",
    "qzone_read",
    "app_share_propose",
    "app_share_send",
  );
  const { runtime } = fixture(t, { cfg });
  const ctx = runtime.makeContext(a.id, "@subject");
  const info = await runtime.callTool(ctx, "deployment_info", {});
  assert.ok(!info.pipeline.includes("QQ"));
  assert.ok(info.tools.includes("subject_log"));
  assert.ok(
    !info.tools.some((n) => /^(qq_|qzone_|app_share_|intent_create)/.test(n)),
  );
  assert.ok(info.tools.includes("app_browse"));
  const apps = await runtime.callTool(ctx, "app_capabilities", {});
  assert.equal(apps.enabled, true);
  assert.equal(apps.sharing, false);
  assert.equal(runtime.agent(a.id).apps.sharing, true);
  const diagnostics = await runtime.callTool(ctx, "diagnostics_read", {});
  assert.equal(diagnostics.connection.bound, false);
  assert.equal(diagnostics.connection.connected, false);
  assert.ok(!diagnostics.advice.some((s) => s.includes("NapCat")));
  await assert.rejects(
    runtime.callTool(ctx, "intent_create", {
      target: "group:20000",
      topic: "test",
      reason: "test",
      expiresAt: runtime.now() + 60000,
    }),
    /TOOL_DISABLED/,
  );
});

test("a minimal local role can omit all QQ-specific configuration", () => {
  const minimal = validateConfig({
    version: 1,
    mode: "isolated",
    globalPaused: true,
    backends: [{ id: "local", type: "codex", label: "Codex" }],
    agents: [
      { id: "resident", name: "小满", backendId: "local", paused: true },
    ],
  });
  assert.deepEqual(minimal.connections, []);
  assert.deepEqual(minimal.agents[0].allow, { groups: [], users: [] });
  assert.equal(minimal.agents[0].subject.enabled, false);
});

test("only current role bindings grant proactive peer access, even for pending intents", async (t) => {
  const cfg = config(2);
  const a = cfg.agents[0],
    peer = cfg.connections[1].accountId,
    target = "private:" + peer;
  a.allow.users.push(peer);
  a.subject.enabled = true;
  a.subject.peers = true;
  const { runtime, configStore } = fixture(t, { cfg });
  const subject = runtime.subject;
  const active = () => runtime.agent(a.id);
  const canReach = () =>
    subject.reachableTargets(active()).some((x) => x.target === target);
  assert.ok(canReach());
  const intent = {
    id: "pending-peer",
    target,
    status: "selected",
    expiresAt: runtime.now() + 60000,
  };
  const ctx = runtime.makeContext(a.id, target);
  subject.assertFresh(ctx, intent);
  const next = structuredClone(runtime.config);
  delete next.agents[1].connectionId;
  await runtime.changeConfig(next, configStore.revision);
  assert.equal(runtime.config.connections.length, 2);
  assert.equal(canReach(), false);
  assert.equal(subject.targetAllowed(active(), target), false);
  assert.throws(
    () => subject.create(ctx, { target }),
    /PROACTIVE_TARGET_NOT_ENABLED/,
  );
  assert.throws(
    () => subject.assertFresh(ctx, intent),
    /INTENT_NO_LONGER_ALLOWED/,
  );
  const explicit = structuredClone(runtime.config);
  explicit.agents[0].subject.users.push(peer);
  await runtime.changeConfig(explicit, configStore.revision);
  assert.equal(canReach(), true);
  assert.equal(subject.targetAllowed(active(), target), true);
});
