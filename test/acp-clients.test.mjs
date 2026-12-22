import test from "node:test";
import { buildConfig } from "../src/cli/setup.mjs";
import { projectWorkBackend } from "../src/core/functional-agents.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { temp, config, fixture } from "./helpers.mjs";
import { validateConfig } from "../src/core/config.mjs";
import { BackendRegistry } from "../src/backends/index.mjs";
import { acpProfile } from "../src/backends/acp-profile.mjs";

function env(t, key, value) {
  const old = process.env[key];
  t.after(() => {
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
  });
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function setup(t, type) {
  const root = temp(t);
  env(t, "OPENCODE_GO_API_KEY", "go-fixture");
  env(t, "DEEPSEEK_API_KEY", "provider-fixture");
  env(t, "ANTHROPIC_API_KEY", "other-fixture");
  env(t, "QQ_AGENTS_ADMIN_TOKEN", "private-fixture");
  const oc = type === "opencode2",
    id = oc ? "ses_synthetic" : "00000000-0000-0000-0000-000000000001";
  const model = oc ? "opencode-go/demo" : "deepseek-flash[1m]",
    provider = oc ? "" : "deepseek";
  const cfg = validateConfig({
    ...config(1),
    backends: [{ id: "fixture", type, label: "Local", model, provider }],
  }).backends[0];
  const state = {
    opens: [],
    stops: 0,
    permissions: [],
    models: [model],
    images: true,
  };
  function launch(Rpc, options) {
    const rpc = new EventEmitter();
    const send = (text, sessionId = id) =>
      rpc.emit("notification", {
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          },
        },
      });
    rpc.start = async () => ({
      protocolVersion: 1,
      agentInfo: {
        name: oc ? "OpenCode" : "@agentclientprotocol/claude-agent-acp",
        version: "2.4.6",
      },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: oc ? { resume: {} } : {},
        promptCapabilities: { image: state.images },
      },
    });
    rpc.respond = (_, result) => state.permissions.push(result.outcome);
    rpc.reject = () => state.permissions.push("rejected");
    const permission = (kind, sessionId = id) =>
      rpc.emit("request", {
        id: 8,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { kind, toolCallId: "demo" },
          options: [
            { kind: "allow_always", optionId: "always" },
            { kind: "allow_once", optionId: "once" },
          ],
        },
      });
    const choices = (effort = "") => [
      {
        type: "select",
        id: "model",
        currentValue: state.models[0],
        options: state.models.map((value) => ({ value })),
      },
      {
        type: "select",
        id: "effort",
        currentValue: effort,
        options: [{ value: "low" }],
      },
    ];
    rpc.request = async (method, p) => {
      if (method === "session/set_config_option") {
        assert.equal(p.configId, "effort");
        state.selected = p.value;
        return { configOptions: choices(p.value) };
      }
      if (method !== "session/prompt") {
        state.opens.push({ options, method, ...p });
        send("replay");
        if (state.openError) throw state.openError;
        return { sessionId: id, configOptions: choices() };
      }
      send("foreign", "other");
      await state.prompt?.({
        send,
        permission,
        rpc,
        p,
        open: state.opens.at(-1),
      });
      return { stopReason: state.stop || "end_turn" };
    };
    return {
      rpc,
      close: async () => {
        state.stops++;
      },
    };
  }
  const registry = new BackendRegistry(),
    agent = { id: "sample" };
  const b = registry.create(cfg, agent, { root, launch });
  t.after(() => b.close());
  const base = {
    signal: AbortSignal.timeout(10000),
    instructions: "guide",
    prompt: "question",
    tools: [],
    callTool: async () => assert.fail(),
    saveSession: (s) => {
      state.saved = s;
    },
  };
  return {
    cfg,
    root,
    oc,
    b,
    id,
    state,
    base,
    create: (backend, role) => registry.create(backend, role, { root, launch }),
    work: () => registry.createProjectWork(cfg, agent, { root, launch }),
  };
}

for (const type of ["opencode2", "claude"]) {
  test(
    type +
      " role limits tools to the turn and validates model, images and session",
    async (t) => {
      const { cfg, oc, b, state, base, id } = setup(t, type);
      assert.equal(cfg.command, oc ? "opencode2" : "claude-agent-acp");
      assert.equal(cfg.effort, "");
      let calls = 0,
        receipt,
        post;
      const tools = [
        {
          name: "echo",
          description: "Synthetic",
          inputSchema: { type: "object" },
        },
      ];
      state.prompt = async ({ permission, open, p }) => {
        assert.equal(p.prompt.at(-1).type, "image");
        assert.equal(open.method, "session/new");
        const { env } = open.options;
        assert.equal(env.QQ_AGENTS_ADMIN_TOKEN, undefined);
        assert.equal(env.OPENCODE_FILEWATCHER_DISABLE, oc ? "1" : undefined);
        assert.equal(env.ANTHROPIC_API_KEY, undefined);
        if (oc) {
          assert.equal(env.QQ_MODEL_KEY, "go-fixture");
          const policy = JSON.parse(
            fs.readFileSync(
              path.join(env.XDG_CONFIG_HOME, "opencode", "opencode.json"),
            ),
          );
          assert.deepEqual(
            policy.permissions
              .filter((x) => x.effect === "allow")
              .map((x) => x.action),
            ["qq_bridge_tools", "qq_bridge_call"],
          );
        } else {
          assert.equal(
            env.ANTHROPIC_BASE_URL,
            "https://api.deepseek.com/anthropic",
          );
          assert.equal(env.ANTHROPIC_AUTH_TOKEN, "provider-fixture");
          assert.deepEqual(open._meta.claudeCode.options.tools, []);
          assert.equal(open._meta.claudeCode.options.strictMcpConfig, true);
        }
        permission("edit");
        permission("edit", "other");
        const { QQ_AGY_ENDPOINT: url, QQ_AGY_TOKEN: token } =
          Object.fromEntries(
            open.mcpServers[0].env.map((x) => [x.name, x.value]),
          );
        post = (name, input, key = token) =>
          fetch(url + "/call", {
            method: "POST",
            headers: { authorization: "Bearer " + key },
            body: JSON.stringify({ name, arguments: input }),
          });
        assert.equal((await post("bridge_tools", {}, "wrong")).status, 403);
        assert.deepEqual(
          JSON.parse(
            (await (await post("bridge_tools", { name: "echo" })).json())
              .content[0].text,
          ),
          tools[0],
        );
        assert.equal(
          (await post("bridge_call", { name: "unlisted", argumentsJson: "{}" }))
            .status,
          403,
        );
        assert.equal(
          (await post("bridge_call", { name: "echo", argumentsJson: "[]" }))
            .status,
          400,
        );
        assert.equal(
          (await post("bridge_call", { name: "echo", argumentsJson: "{}" }))
            .status,
          200,
        );
      };
      const run = {
        ...base,
        tools,
        effort: "low",
        inputImages: [{ label: "demo", data: "YQ==", mimeType: "image/png" }],
        callTool: async () => {
          calls++;
          return { ok: true };
        },
        commitToolOutput: (_, text) => {
          receipt = text;
        },
      };
      await b.run(run);
      assert.equal(calls, 1);
      assert.match(receipt, /ok/);
      assert.equal(state.saved.id, id);
      assert.equal(state.selected, "low");
      assert.deepEqual(state.permissions, [
        { outcome: "cancelled" },
        "rejected",
      ]);
      await assert.rejects(
        post("bridge_call", { name: "echo", argumentsJson: "{}" }),
      );
      state.prompt = undefined;
      await b.run({ ...run, session: state.saved });
      assert.equal(
        state.opens.at(-1).method,
        oc ? "session/resume" : "session/load",
      );
      assert.equal(state.stops, 2);
      state.images = false;
      await assert.rejects(b.run(run), /ACP_IMAGE_UNSUPPORTED/);
      state.models = ["unavailable"];
      await assert.rejects(b.models(), /BACKEND_MODEL_UNAVAILABLE/);
      state.openError = Object.assign(Error("sensitive provider message"), {
        rpcRejected: true,
      });
      await assert.rejects(b.models(), { message: "ACP_PROTOCOL_ERROR" });
    },
  );
  test(
    type +
      " NPC accepts only own text and rejects tools, forged continuity and incomplete output",
    async (t) => {
      const { cfg, oc, b, state, base, id } = setup(t, type);
      const req = {
        ...base,
        npcText: true,
        npcContinuity: { scope: "relationship" },
        modelSelection: {
          model: cfg.model,
          provider: cfg.provider,
          effort: "",
        },
      };
      state.prompt = ({ send, open }) => {
        assert.deepEqual(open.mcpServers, []);
        if (!oc) assert.deepEqual(open._meta.claudeCode.options.tools, []);
        send("Hi");
      };
      const first = await b.run(req);
      assert.equal(first.text, "Hi");
      assert.equal(state.saved, undefined);
      req.npcContinuity.previous = first.npcSession;
      assert.equal((await b.run(req)).text, "Hi");
      req.npcContinuity.scope = "different";
      await assert.rejects(b.run(req), (e) => b.isSessionUnavailable(e));
      delete req.npcContinuity.previous;
      state.prompt = ({ rpc, send }) => {
        rpc.emit("notification", {
          method: "session/update",
          params: { sessionId: id, update: { sessionUpdate: "tool_call" } },
        });
        send("unsafe");
      };
      await assert.rejects(b.run(req), /ACP_TURN_FAILED/);
      state.prompt = ({ send }) => send("partial");
      state.stop = "max_tokens";
      await assert.rejects(b.run(req), /ACP_TURN_FAILED/);
    },
  );
  test(
    type + " work uses its own directory, limits approval and stops on abort",
    async (t) => {
      const { root, work, oc, base, state, id } = setup(t, type);
      const runner = work(),
        controller = new AbortController();
      const opts = {
        workId: "sample",
        cwd: root,
        instruction: "Write a file",
        signal: base.signal,
      };
      state.prompt = ({ permission, send, open }) => {
        assert.equal(open.options.cwd, root);
        assert.deepEqual(open.mcpServers, []);
        permission("other");
        permission("edit");
        send(JSON.stringify({ summary: "done", artifacts: ["demo.txt"] }));
      };
      const r = await runner.run(opts);
      await runner.quiesce(opts);
      assert.equal(r.session, id);
      assert.deepEqual(r.artifacts, ["demo.txt"]);
      assert.deepEqual(state.permissions, [
        { outcome: "cancelled" },
        oc
          ? { outcome: "cancelled" }
          : { outcome: "selected", optionId: "once" },
      ]);
      state.prompt = ({ send }) => {
        controller.abort();
        send("late");
      };
      await assert.rejects(
        runner.run({ ...opts, session: r.session, signal: controller.signal }),
        { name: "AbortError" },
      );
      await runner.quiesce(opts);
      assert.equal(state.stops, 2);
    },
  );
}
test("only isolated OpenCode ACP workers disable file watching", (t) => {
  const { root, cfg } = setup(t, "opencode2");
  env(t, "OPENCODE_FILEWATCHER_DISABLE", "0");
  for (const purpose of ["probe", "role", "memory", "npc", "work"]) {
    const profile = acpProfile(cfg, root, "sample", purpose, root);
    try {
      assert.equal(
        profile.env.OPENCODE_FILEWATCHER_DISABLE,
        purpose === "work" ? undefined : "1",
        purpose,
      );
    } finally {
      profile.cleanup();
    }
  }
  assert.equal(process.env.OPENCODE_FILEWATCHER_DISABLE, "0");
});

test("OpenCode takes only the selected active API key, never a stale file or another provider", (t) => {
  const { root, cfg } = setup(t, "opencode2");
  delete process.env.OPENCODE_GO_API_KEY;
  env(t, "XDG_DATA_HOME", root);
  const directory = path.join(root, "opencode");
  fs.mkdirSync(directory);
  fs.writeFileSync(
    path.join(directory, "auth.json"),
    JSON.stringify({ "opencode-go": { type: "api", key: "obsolete" } }),
  );
  const db = new DatabaseSync(path.join(directory, "opencode.db"));
  db.exec(
    "CREATE TABLE credential(integration_id TEXT,active INTEGER,value TEXT)",
  );
  const insert = db.prepare("INSERT INTO credential VALUES(?,?,?)");
  for (const [provider, active, key] of [
    ["other", 1, "unrelated"],
    ["opencode-go", 0, "inactive"],
    ["opencode-go", 1, "active"],
  ])
    insert.run(provider, active, JSON.stringify({ type: "key", key }));
  db.close();
  const profile = acpProfile(cfg, root, "sample", "probe", "catalog");
  assert.equal(profile.env.QQ_MODEL_KEY, "active");
  assert.equal(JSON.stringify(profile.env).includes("unrelated"), false);
  profile.cleanup();
  assert.throws(
    () =>
      acpProfile(
        { ...cfg, model: "missing/name" },
        root,
        "sample",
        "role",
        "test",
      ),
    /ACP_LOGIN_REQUIRED/,
  );
});
test("Claude DeepSeek fails closed even if an Anthropic key exists", async (t) => {
  const { b } = setup(t, "claude");
  delete process.env.DEEPSEEK_API_KEY;
  await assert.rejects(b.models(), /ACP_LOGIN_REQUIRED/);
});

test("setup stays isolated and a separate work backend does not inherit the chat model", () => {
  for (const backend of [
    { type: "opencode2", model: "opencode-go/demo" },
    { type: "claude", provider: "deepseek", model: "deepseek-flash" },
  ]) {
    const c = buildConfig({
      qq: {
        accountId: "10000",
        httpUrl: "http://127.0.0.1:9",
        wsUrl: "ws://127.0.0.1:9",
      },
      agent: { name: "Demo" },
      backend,
    });
    assert.equal(c.mode, "isolated");
    const role = {
      ...c.agents[0],
      backendId: "other",
      effort: "high",
      model: "chat",
      functionalAgents: { work: { backendId: c.backends[0].id } },
    };
    assert.equal(projectWorkBackend(role, c).model, backend.model);
    assert.equal(projectWorkBackend(role, c).effort, "");
    assert.throws(
      () =>
        validateConfig({
          ...c,
          gaia: {
            ...c.gaia,
            npcModel: { backendId: c.backends[0].id, model: "wrong" },
          },
        }),
      /CONFIG_NPC_BACKEND_UNSUPPORTED/,
    );
  }
});

test("dedicated OpenCode recall verifies the MCP result without a persistent role session", async (t) => {
  const { cfg, state, create, work, b, base } = setup(t, "opencode2");
  Object.assign(cfg, {
    functionalAgentOnly: true,
    id: "recall",
    effort: "low",
  });
  const raw = config(1);
  raw.backends.push(cfg);
  raw.agents[0].memoryRecall = "enabled";
  raw.agents[0].functionalAgents = {
    memory: { kind: "memory", enabled: true, backendId: "recall" },
  };
  const { runtime } = fixture(t, { cfg: validateConfig(raw) });
  runtime.backendFactory = create;
  assert.equal(work(), undefined);
  const parent = runtime.makeContext("agent-0", "group:20000");
  assert.equal(
    (await runtime.backendConnections.check("recall")).state,
    "ready",
  );
  const homes = [];
  state.prompt = async ({ open, p }) => {
    assert.equal(open.method, "session/new");
    const text = p.prompt[0].text;
    assert.doesNotMatch(text, /context=/);
    assert.match(text, /argumentsJson/);
    homes.push(open.options.env.HOME);
    const { QQ_AGY_ENDPOINT: url, QQ_AGY_TOKEN: token } = Object.fromEntries(
      open.mcpServers[0].env.map((x) => [x.name, x.value]),
    );
    const call = (name) =>
      fetch(url + "/call", {
        method: "POST",
        headers: { authorization: "Bearer " + token },
        body: JSON.stringify({
          name: "bridge_call",
          arguments: {
            name,
            argumentsJson: JSON.stringify({ evidenceIds: [] }),
          },
        }),
      });
    assert.equal((await call("qq_send")).status, 403);
    assert.equal((await call("functional_agent_result")).status, 200);
  };
  for (const resultOnReceipt of [false, true]) {
    const result = await runtime.functionalDelegation.run(parent, "memory", {
      prompt: "核对已有记录",
      resultOnReceipt,
    });
    assert.equal(result.status, "completed");
    assert.deepEqual(result.evidenceIds, []);
    await Promise.all(
      runtime.backendConnections.functionalBackendWork("recall"),
    );
  }
  assert.equal(state.selected, "low");
  assert.equal(new Set(homes).size, 2);
  assert.ok(homes.every((home) => !fs.existsSync(home)));
  assert.equal(runtime.transports.get("qq-0").sent.length, 0);
  await assert.rejects(
    b.run({
      ...base,
      modelSelection: cfg,
      tools: [{ name: "functional_agent_result" }, { name: "qq_send" }],
    }),
    /FUNCTIONAL_AGENT_BACKEND_UNSUPPORTED/,
  );
  raw.agents[0].functionalAgents.memory.model = "opencode-go/other";
  assert.throws(() => validateConfig(raw), /CONFIG_SCHEMA_INVALID/);
  delete raw.agents[0].functionalAgents.memory.model;
  raw.agents[0].dream.backendId = "recall";
  assert.throws(() => validateConfig(raw), /INVALID_REFERENCE/);
});

test("ACP can inspect every current Gaia action without loading an oversized union", async (t) => {
  const { acpBridge } = await import("../src/backends/acp-bridge.mjs");
  const { toolSpecs } = await import("../src/tools/specs.mjs");
  const tools = toolSpecs(["gaia_act"], { worldTurn: true });
  const server = await acpBridge({
    tools,
    signal: new AbortController().signal,
    callTool() {
      assert.fail("discovery must not act");
    },
  });
  t.after(() => server.close());
  server.activate(() => {});
  const { QQ_AGY_ENDPOINT: url, QQ_AGY_TOKEN: auth } = Object.fromEntries(
    server.mcp.env.map((x) => [x.name, x.value]),
  );
  const inspect = async (input) =>
    fetch(url + "/call", {
      method: "POST",
      headers: { authorization: "Bearer " + auth },
      body: JSON.stringify({ name: "bridge_tools", arguments: input }),
    });
  const read = async (action) => {
    const response = await inspect({ name: "gaia_act", action });
    assert.equal(response.status, 200);
    const text = (await response.json()).content[0].text;
    assert.ok(Buffer.byteLength(text) < 51200);
    assert.doesNotMatch(text, /PRIVATE_ARGUMENT/);
    return JSON.parse(text);
  };
  const menu = await read();
  const all = tools[0].inputSchema.oneOf;
  assert.deepEqual(menu.actions, [
    ...new Set(all.map((o) => o.properties.action.const)),
  ]);
  assert.ok(menu.description.includes("requestId"));
  for (const action of menu.actions) {
    const { inputSchema } = await read(action);
    assert.deepEqual(
      inputSchema.oneOf,
      all.filter((o) => o.properties.action.const === action),
    );
  }
  assert.deepEqual((await read("PRIVATE_ARGUMENT")).actions, menu.actions);
  assert.equal((await inspect({ name: "other", action: "move" })).status, 403);
  assert.equal((await read("astral.post")).inputSchema.oneOf.length, 4);
});
