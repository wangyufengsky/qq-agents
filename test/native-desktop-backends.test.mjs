import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { EventEmitter } from "node:events";
import { closeDesktopSessions } from "../src/backends/desktop-sessions.mjs";
import { runNativeDesktop } from "../src/backends/native-desktop.mjs";
import { sessionContract } from "../src/backends/session-contract.mjs";
import { SessionPreparationFailure } from "../src/backends/turn-failure.mjs";
import { CodexBackend } from "../src/backends/codex.mjs";
import { DshBackend } from "../src/backends/dsh.mjs";
import { AntigravityBackend } from "../src/backends/antigravity.mjs";
import { saveSession } from "../src/core/session-records.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { config, temp } from "./helpers.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const desktopParams = (runId = "synthetic-desktop-run") => ({
  binding: { runId },
  prompt: "Synthetic desktop input",
  instructions: "Synthetic identity",
  tools: [
    {
      type: "function",
      function: {
        name: "desktop_room_decide",
        parameters: { type: "object" },
      },
    },
  ],
  signal: new AbortController().signal,
  beforeInput: async () => {},
  onRunStarted: async () => {},
  callTool: async () => ({ ok: true }),
  maxToolResultBytes: 32000,
});

test("standalone desktop rooms resume their own session and release it on retirement", async () => {
  const seen = [];
  const disposed = [];
  const backend = {
    async run(input) {
      seen.push(input.session?.id ?? null);
      await input.beforeInputSubmitted();
      input.saveSession({ id: "native-desktop-session" });
    },
  };
  const run = (runId) =>
    runNativeDesktop(
      backend,
      {
        ...desktopParams(runId),
        binding: { runId, roomSessionId: "desktop-room" },
      },
      async (session) => disposed.push(session.id),
    );
  await run("desktop-invitation");
  await run("desktop-chat");
  assert.deepEqual(seen, [null, "native-desktop-session"]);
  assert.deepEqual(disposed, []);
  await closeDesktopSessions(backend, "desktop-room");
  assert.deepEqual(disposed, ["native-desktop-session"]);
  await assert.rejects(run("retired-room"), /SOCIAL_TURN_CLOSED/);
});

class Rpc extends EventEmitter {
  calls = [];
  async start() {}
  async request(method, args) {
    this.calls.push({ method, args });
    if (method === "account/read") return { account: { type: "fixture" } };
    if (method === "model/list") return { data: [{ model: "fixture-model" }] };
    if (method === "config/read")
      return {
        config: { mcp_servers: { unrelated: { command: "never-run" } } },
      };
    if (method === "thread/start")
      return { thread: { id: "isolated-social-thread" } };
    if (method === "turn/start")
      return { turn: { id: "isolated-social-turn" } };
    return {};
  }
  reject() {}
  respond() {}
  close() {}
}

function dshDesktopFixture(t, { hold = false } = {}) {
  const queue = [],
    calls = [];
  let waiting;
  const push = (payload) => {
    queue.push({ payload });
    waiting?.();
    waiting = null;
  };
  const ok = (value) => ({ result: { ok: true, value } });
  const client = {
    agentPresets: { list: async () => ok({ presets: [{ id: "qq-unified" }] }) },
    workspace: {
      create: async (args) => {
        calls.push({ name: "workspace", args });
        return ok({ workspace: { workspaceId: "social-workspace" } });
      },
    },
    sessions: {
      create: async (args) => {
        calls.push({ name: "create", args });
        return ok({ sessionId: "fresh-social-session" });
      },
      selectModel: async () => ok({}),
      prompt: async (args) => {
        calls.push({ name: "prompt", args });
        push({
          type: "session/event",
          sessionId: args.sessionId,
          event: { type: "turn/start", data: { turn: "social-turn" } },
        });
        if (!hold)
          push({
            type: "session/event",
            sessionId: args.sessionId,
            event: {
              type: "turn/end",
              data: { turn: "social-turn", reason: { kind: "completed" } },
            },
          });
        return ok({ accepted: true });
      },
    },
    events: {
      follow: (sessionId) =>
        push({
          type: "session/snapshot",
          sessionId,
          snapshot: {
            records: [],
            projections: {
              values: { inbox: { "next-turn": [], "next-step": [] } },
            },
          },
        }),
      forget() {},
      async *mux(_params, signal, onOpen) {
        onOpen();
        signal.addEventListener("abort", () => waiting?.(), { once: true });
        while (!signal.aborted) {
          while (queue.length) yield queue.shift();
          if (!signal.aborted)
            await new Promise((resolve) => {
              waiting = resolve;
            });
        }
      },
    },
    callUnary: async (name) => {
      calls.push({ name });
      return ok({});
    },
    stopSessionWork: async (id) => {
      calls.push({ name: "drain", id });
    },
  };
  const backend = new DshBackend(
    { id: "dsh-social", preset: "qq-unified", model: "fixture-model" },
    config().agents[0],
    { root: temp(t), client },
  );
  t.after(() => backend.close());
  return { backend, calls };
}

test("DSH upgrades the bridge catalogue and submits in the original desktop session", async (t) => {
  const { backend, calls } = dshDesktopFixture(t);
  const previousTools = [
    { name: "desktop_room_decide", inputSchema: { type: "object" } },
  ];
  const tools = [
    ...previousTools,
    { name: "memory_search", inputSchema: { type: "object" } },
  ];
  const old = {
    backend: "dsh",
    id: "retained-desktop-session",
    signature: backend.sessionSignature(previousTools),
  };
  const previous = sessionContract(backend, previousTools);
  assert.equal(backend.acceptsSession(old, tools, previous), false);
  assert.equal(
    backend.upgradeDesktopSession(
      { ...old, signature: "unverified" },
      tools,
      previous,
    ),
    undefined,
  );
  const changed = new DshBackend(
    { ...backend.config, model: "different-model" },
    backend.agent,
  );
  assert.equal(changed.upgradeDesktopSession(old, tools, previous), undefined);

  const session = backend.upgradeDesktopSession(old, tools, previous);
  assert.equal(session?.id, old.id);
  assert.notEqual(session.signature, old.signature);
  let accepted = false;
  await backend.runDesktop({
    ...desktopParams(),
    desktopUnified: true,
    tools: tools.map(({ name, inputSchema }) => ({
      type: "function",
      function: { name, parameters: inputSchema },
    })),
    desktopContextToken: "synthetic-desktop-capability-token",
    managedContext: {
      conversation: "@desktop",
      session,
      saveSession: () => assert.fail("Upgrade must not replace the session"),
    },
    onInputSubmitted: () => {
      accepted = true;
    },
  });
  assert.ok(accepted);
  assert.ok(
    !calls.some(({ name }) => ["workspace", "create", "drain"].includes(name)),
  );
  const { args } = calls.find(({ name }) => name === "prompt");
  assert.equal(args.sessionId, old.id);
  assert.match(
    args.content[0].text,
    /context=synthetic-desktop-capability-token/,
  );
});

test("DSH desktop invitation and chat share one native session in a desktop workspace", async (t) => {
  const { backend, calls } = dshDesktopFixture(t);
  const managedContext = {
    conversation: "@desktop",
    session: null,
    saveSession(value) {
      this.session = value;
    },
  };
  for (const runId of ["invitation", "chat"]) {
    const params = desktopParams(runId);
    params.tools[0].function.name = "desktop_room_decide";
    await backend.runDesktop({
      ...params,
      managedContext,
      desktopContextToken: "synthetic-desktop-capability-" + runId,
    });
  }
  const workspaces = calls.filter(({ name }) => name === "workspace");
  assert.equal(workspaces.length, 1);
  assert.equal(
    path.basename(path.dirname(workspaces[0].args.path)),
    "dsh-desktop-workspaces",
  );
  assert.equal(path.basename(workspaces[0].args.path), "agent-0-desktop");
  const created = calls.filter(({ name }) => name === "create");
  assert.equal(created.length, 1);
  assert.match(created[0].args.sessionId, /^session-/);
  const prompts = calls.filter(({ name }) => name === "prompt");
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].args.sessionId, prompts[1].args.sessionId);
});

test("Codex desktop retains the thread when a role leaves before input", async (t) => {
  const cfg = config(),
    rpc = new Rpc();
  const backend = new CodexBackend(cfg.backends[0], cfg.agents[0], {
    root: temp(t),
    rpc,
  });
  t.after(() => backend.close());
  const params = desktopParams("desktop-first");
  params.tools[0].function.name = "desktop_room_decide";
  const managedContext = {
    conversation: "@desktop",
    session: null,
    saveSession(value) {
      this.session = value;
    },
  };
  const run = backend.runDesktop({ ...params, managedContext });
  await tick();
  rpc.emit("notification", {
    method: "turn/completed",
    params: {
      threadId: "isolated-social-thread",
      turn: { id: "isolated-social-turn", status: "completed" },
    },
  });
  await run;
  const session = managedContext.session;

  await assert.rejects(
    backend.runDesktop({
      ...params,
      managedContext,
      assertCanStart() {
        if (rpc.calls.some(({ method }) => method === "thread/resume"))
          throw new SessionPreparationFailure(
            Error("DESKTOP_VISIT_UNAVAILABLE"),
          );
      },
    }),
    SessionPreparationFailure,
  );
  assert.deepEqual(managedContext.session, session);
  assert.equal(
    rpc.calls.filter(({ method }) => method === "turn/start").length,
    1,
  );
  assert.equal(
    rpc.calls.some(({ method }) => method === "thread/archive"),
    false,
  );
});

test("Codex desktop screen tools bypass code-mode text projection on a compatible app-server", async (t) => {
  const cfg = config();
  const rpc = new Rpc();
  rpc.start = async () => ({ userAgent: "qq_bridge_codex/0.167.0-alpha.4.1" });
  const responses = [];
  rpc.respond = (id, result) => responses.push({ id, result });
  const backend = new CodexBackend(cfg.backends[0], cfg.agents[0], {
    root: temp(t),
    rpc,
  });
  t.after(() => backend.close());
  const params = desktopParams("desktop-screen");
  params.tools[0].function.name = "desktop_screen_view";
  params.tools.push(
    ...[
      "desktop_room_decide",
      "desktop_native_control",
      "desktop_browser_control",
    ].map((name) => ({
      type: "function",
      function: { name, parameters: { type: "object" } },
    })),
  );
  const image = { type: "image", mimeType: "image/jpeg", data: "AQID" };
  params.callTool = async () => ({ content: [image] });
  const run = backend.runDesktop({
    ...params,
    managedContext: {
      conversation: "@desktop",
      session: null,
      saveSession() {},
    },
  });
  await tick();
  await backend.request({
    id: 1,
    method: "item/tool/call",
    params: {
      threadId: "isolated-social-thread",
      turnId: "isolated-social-turn",
      namespace: "qq_desktop_visual",
      tool: "desktop_screen_view",
      arguments: {},
    },
  });
  rpc.emit("notification", {
    method: "turn/completed",
    params: {
      threadId: "isolated-social-thread",
      turn: { id: "isolated-social-turn", status: "completed" },
    },
  });
  await run;
  const start = rpc.calls.find(({ method }) => method === "thread/start").args;
  assert.deepEqual(start.config["features.code_mode"], {
    enabled: false,
    direct_only_tool_namespaces: ["qq_desktop_visual"],
  });
  assert.equal(start.dynamicTools[0].name, "qq_desktop_visual");
  assert.deepEqual(
    start.dynamicTools[0].tools.map(({ name }) => name),
    ["desktop_screen_view"],
  );
  assert.deepEqual(
    start.dynamicTools.map(({ name, type }) => ({ name, type })),
    [
      { name: "qq_desktop_visual", type: "namespace" },
      { name: "desktop_room_decide", type: "function" },
      { name: "desktop_native_control", type: "function" },
      { name: "desktop_browser_control", type: "function" },
    ],
  );
  assert.deepEqual(responses[0].result.contentItems, [
    { type: "inputImage", imageUrl: "data:image/jpeg;base64,AQID" },
  ]);
});

for (const [version, nativeSignature] of [
  ["0.167.0-alpha.4.1", "desktop-screen-direct"],
  ["0.166.0", "desktop-screen-flat"],
]) {
  test(`Codex desktop persists the ${nativeSignature} route and resumes a turn without a screenshot`, async (t) => {
    const root = temp(t);
    const cfg = config();
    const store = new MemoryStore(path.join(root, "memory.sqlite"));
    t.after(() => store.close());
    const memory = store.bind(cfg.agents[0].id);
    const rpc = new Rpc();
    rpc.start = async () => ({ userAgent: `qq_bridge_codex/${version}` });
    const backend = new CodexBackend(cfg.backends[0], cfg.agents[0], {
      root,
      rpc,
    });
    t.after(() => backend.close());
    for (const turnId of ["desktop-first", "desktop-second"]) {
      const state = memory.state("@desktop");
      memory.setState("@desktop", { ...state, lastTurnId: turnId });
      const params = desktopParams(turnId);
      params.tools[0].function.name = "desktop_screen_view";
      const run = backend.runDesktop({
        ...params,
        managedContext: {
          conversation: "@desktop",
          session: state.session,
          saveSession: (session) =>
            saveSession(memory, "@desktop", session, {
              turnId,
              backendId: cfg.backends[0].id,
              at: Date.now(),
            }),
        },
      });
      await tick();
      rpc.emit("notification", {
        method: "turn/completed",
        params: {
          threadId: "isolated-social-thread",
          turn: { id: "isolated-social-turn", status: "completed" },
        },
      });
      await run;
      assert.equal(
        memory.state("@desktop").session.nativeSignature,
        nativeSignature,
      );
    }
    assert.equal(
      rpc.calls.filter(({ method }) => method === "thread/start").length,
      1,
    );
    assert.equal(
      rpc.calls.filter(({ method }) => method === "thread/resume").length,
      1,
    );
  });
}

for (const type of ["dsh", "codex", "antigravity"]) {
  test(`${type} desktop private frame and tool results stay in a one-run capsule`, async (t) => {
    const cfg = config(),
      root = temp(t),
      inputs = [],
      disposed = [];
    let backend;
    if (type === "dsh")
      backend = new DshBackend(
        { ...cfg.backends[0], preset: "qq-unified" },
        cfg.agents[0],
        {
          root,
          client: { stopSessionWork: async (id) => disposed.push(id) },
        },
      );
    else if (type === "codex") {
      const rpc = new Rpc();
      rpc.request = async (method, args) => {
        if (method === "thread/archive") disposed.push(args.threadId);
        return {};
      };
      backend = new CodexBackend(cfg.backends[0], cfg.agents[0], { root, rpc });
    } else
      backend = new AntigravityBackend(cfg.backends[0], cfg.agents[0], {
        root,
      });
    t.after(() => backend.close());
    backend.run = async (input) => {
      inputs.push(input);
      assert.equal(input.session, null);
      assert.deepEqual(
        input.tools.map(({ name }) => name),
        ["desktop_room_decide"],
      );
      await input.beforeInputSubmitted();
      input.saveSession({ id: `isolated-${inputs.length}` });
      if (inputs.length === 1)
        assert.deepEqual(input.inputImages, [
          {
            mimeType: "image/jpeg",
            data: "unique-frame-marker",
            label: "frame",
          },
        ]);
      else {
        assert.deepEqual(input.inputImages, []);
        assert.ok(
          !JSON.stringify(input.prompt).includes("unique-frame-marker"),
        );
        assert.ok(
          !JSON.stringify(input.prompt).includes("unique-tool-result-marker"),
        );
      }
      if (inputs.length === 1)
        assert.deepEqual(await input.callTool("desktop_room_decide", {}), {
          text: "unique-tool-result-marker",
        });
      await assert.rejects(input.callTool("qq_send", {}), /SOCIAL_TOOL_DENIED/);
    };
    for (let i = 0; i < 2; i++) {
      const params = desktopParams();
      params.binding.runId = `desktop-isolated-${i}`;
      params.tools[0].function.name = "desktop_room_decide";
      params.desktopContextToken = "synthetic-desktop-capability-token";
      params.inputImages = i
        ? []
        : [
            {
              mimeType: "image/jpeg",
              data: "unique-frame-marker",
              label: "frame",
            },
          ];
      params.callTool = async () => ({ text: "unique-tool-result-marker" });
      await backend.runDesktop(params);
    }
    assert.notEqual(inputs[0].conversation, inputs[1].conversation);
    assert.equal(backend.desktopSessionPool.turns.size, 0);
    if (type !== "antigravity") assert.equal(disposed.length, 2);
  });
}

test("DSH desktop forwards a frame only in its current transport submission", async (t) => {
  const { backend, calls } = dshDesktopFixture(t);
  for (let i = 0; i < 2; i++) {
    const params = desktopParams();
    params.binding.runId = `frame-transport-${i}`;
    params.tools[0].function.name = "desktop_room_decide";
    params.desktopContextToken = "synthetic-desktop-capability-token";
    params.inputImages = i
      ? []
      : [
          {
            mimeType: "image/jpeg",
            data: "unique-dsh-frame-marker",
            label: "frame",
          },
        ];
    await backend.runDesktop(params);
  }
  const prompts = calls.filter(({ name }) => name === "prompt");
  assert.equal(prompts.length, 2);
  assert.match(
    JSON.stringify(prompts[0].args.content),
    /unique-dsh-frame-marker/,
  );
  assert.doesNotMatch(
    JSON.stringify(prompts[1].args.content),
    /unique-dsh-frame-marker/,
  );
  assert.equal(calls.filter(({ name }) => name === "create").length, 2);
});
