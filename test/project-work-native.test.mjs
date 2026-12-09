import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  CodexProjectWork,
  codexWorkSandbox,
} from "../src/backends/project-work-codex.mjs";
import { AcpProjectWork } from "../src/backends/project-work-acp.mjs";
import { DshProjectWork } from "../src/backends/project-work-dsh.mjs";
import {
  nativeProjectWorkRunner,
  projectWorkResult,
} from "../src/backends/project-work-native.mjs";

const cwd = "/fixture/project";
const sessionId = "2a63d48a-77a4-4b5b-a7ae-6831ceaf2c4f";
const output = JSON.stringify({
  summary: "做好时钟。",
  artifacts: ["clock.html"],
});
const turn = "fixture-turn";
const qualified = {
  signature: "fixture-containment",
  toolNetwork: "offline",
  toolFilesystem: "project",
  termination: "execution-unit",
};

class FixtureRpc extends EventEmitter {
  constructor(handle, capabilities) {
    super();
    Object.assign(this, { handle, capabilities });
    this.calls = [];
  }
  async start() {
    return this.capabilities;
  }
  async request(method, params) {
    this.calls.push({ method, params });
    return this.handle(method, params);
  }
  update(method, params) {
    this.emit("notification", { method, params });
  }
  write(message) {
    this.calls.push(message);
  }
}

function opensCodex(method) {
  if (method === "config/read")
    return { config: { mcp_servers: { inherited: {} } } };
  if (["thread/start", "thread/resume"].includes(method))
    return {
      cwd,
      thread: { id: sessionId, cwd },
      approvalPolicy: "never",
      sandbox: codexWorkSandbox(cwd),
    };
}

function workOptions(settings = {}) {
  return {
    instruction: "写时钟",
    inputs: ["inputs-fixture/1-note.txt"],
    signal: new AbortController().signal,
    reportCheck() {},
    ...settings,
  };
}

test("Codex binds the same physical workspace and offline policy on new and resumed threads", async () => {
  for (const session of [undefined, sessionId]) {
    const checks = [];
    const rpc = new FixtureRpc((method) => {
      if (method !== "turn/start") return opensCodex(method);
      rpc.update("item/completed", {
        threadId: sessionId,
        turnId: "old-turn",
        item: { type: "agentMessage", text: "stale" },
      });
      rpc.update("item/completed", {
        threadId: sessionId,
        turnId: turn,
        item: { type: "commandExecution", exitCode: 0 },
      });
      rpc.update("item/completed", {
        threadId: sessionId,
        turnId: turn,
        item: { type: "agentMessage", text: output },
      });
      rpc.update("turn/completed", {
        threadId: sessionId,
        turn: { id: turn, status: "completed" },
      });
      return { turn: { id: turn } };
    });
    const adapter = new CodexProjectWork(rpc, cwd, "fixture-model");
    assert.deepEqual(
      await adapter.run(
        workOptions({ session, reportCheck: (...args) => checks.push(args) }),
      ),
      { ...JSON.parse(output), session: sessionId },
    );
    const binding = rpc.calls[1];
    assert.equal(binding.method, session ? "thread/resume" : "thread/start");
    assert.equal(binding.params.cwd, cwd);
    assert.equal(binding.params.sandbox, "workspace-write");
    assert.equal(binding.params.approvalPolicy, "never");
    assert.deepEqual(binding.params.config.mcp_servers, {
      inherited: { enabled: false },
    });
    assert.deepEqual(rpc.calls[2].params.sandboxPolicy, codexWorkSandbox(cwd));
    assert.deepEqual(checks, [["local-command", 0]]);
  }
});

test("Codex interrupt waits for the turn receipt and targets only that turn", async () => {
  const sent = Promise.withResolvers(),
    receipt = Promise.withResolvers();
  const rpc = new FixtureRpc((method, params) => {
    if (method === "turn/start") {
      sent.resolve();
      return receipt.promise;
    }
    if (method === "turn/interrupt") {
      assert.deepEqual(params, { threadId: sessionId, turnId: turn });
      rpc.update("turn/completed", {
        threadId: sessionId,
        turn: { id: turn, status: "interrupted" },
      });
      return {};
    }
    return opensCodex(method);
  });
  const adapter = new CodexProjectWork(rpc, cwd);
  const running = assert.rejects(
    adapter.run(workOptions()),
    /PROJECT_WORK_RESULT_INVALID/,
  );
  await sent.promise;
  const cancelling = adapter.interrupt();
  assert.equal(
    rpc.calls.some(({ method }) => method === "turn/interrupt"),
    false,
  );
  receipt.resolve({ turn: { id: turn } });
  await cancelling;
  await running;
});

test("Codex keeps a qualified named policy instead of replacing its read scope", async () => {
  const rpc = new FixtureRpc((method) => {
    if (method === "config/read")
      return { config: { default_permissions: "fixture" } };
    if (method === "turn/start") {
      rpc.update("item/completed", {
        threadId: sessionId,
        turnId: turn,
        item: { type: "agentMessage", text: output },
      });
      rpc.update("turn/completed", {
        threadId: sessionId,
        turn: { id: turn, status: "completed" },
      });
      return { turn: { id: turn } };
    }
    return opensCodex(method);
  });
  await new CodexProjectWork(rpc, cwd, undefined, "fixture").run(workOptions());
  assert.equal(rpc.calls[1].params.sandbox, undefined);
  assert.equal(rpc.calls[2].params.sandboxPolicy, undefined);
  await assert.rejects(
    new CodexProjectWork(rpc, cwd, undefined, "other").open(),
    /PROJECT_WORK_BACKEND_UNSUPPORTED/,
  );
});

test("Codex always binds the admitted remote executor, including after thread resume", async () => {
  const executor = {
    id: "fixture-executor",
    url: "ws://127.0.0.1:11990/executor",
    cwd: "/project",
  };
  const environments = [{ environmentId: executor.id, cwd: executor.cwd }];
  for (const session of [undefined, sessionId]) {
    const rpc = new FixtureRpc((method, params) => {
      if (method === "environment/add") {
        assert.equal(params.execServerUrl, executor.url);
        assert.equal(params.environmentId, executor.id);
        return {};
      }
      if (method !== "turn/start") return opensCodex(method);
      rpc.update("item/completed", {
        threadId: sessionId,
        turnId: turn,
        item: { type: "agentMessage", text: output },
      });
      rpc.update("turn/completed", {
        threadId: sessionId,
        turn: { id: turn, status: "completed" },
      });
      return { turn: { id: turn } };
    });
    await new CodexProjectWork(rpc, cwd, undefined, undefined, executor).run(
      workOptions({ session }),
    );
    assert.equal(rpc.calls[2].params.sandbox, "workspace-write");
    assert.deepEqual(
      rpc.calls[2].params.environments,
      session ? undefined : environments,
    );
    assert.deepEqual(rpc.calls[3].params.environments, environments);
    assert.deepEqual(rpc.calls[3].params.sandboxPolicy, {
      type: "externalSandbox",
      networkAccess: "restricted",
    });
  }
  const rpc = new FixtureRpc(() => assert.fail("invalid executor was used"));
  await assert.rejects(
    new CodexProjectWork(rpc, cwd, undefined, undefined, {
      ...executor,
      url: "ws://192.0.2.1:11990/executor",
    }).open(),
    /PROJECT_WORK_BACKEND_UNSUPPORTED/,
  );
});

test("ACP requires load capability, passes no MCP server and cancels the exact session", async () => {
  const pending = Promise.withResolvers(),
    prompting = Promise.withResolvers();
  const rpc = new FixtureRpc(
    (method) => {
      if (method === "session/load") return {};
      if (method === "session/prompt") {
        prompting.resolve();
        return pending.promise;
      }
      throw Error("unexpected fixture method");
    },
    { protocolVersion: 1, agentCapabilities: { loadSession: true } },
  );
  const adapter = new AcpProjectWork(rpc, cwd);
  const running = adapter.run(workOptions({ session: sessionId }));
  await prompting.promise;
  assert.deepEqual(rpc.calls[0], {
    method: "session/load",
    params: { cwd, mcpServers: [], sessionId },
  });
  adapter.interrupt();
  assert.deepEqual(rpc.calls.at(-1), {
    method: "session/cancel",
    params: { sessionId },
  });
  for (const [id, text] of [
    ["another-session", "stale"],
    [sessionId, output],
  ])
    rpc.update("session/update", {
      sessionId: id,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    });
  pending.resolve({ stopReason: "end_turn" });
  assert.deepEqual(await running, {
    ...JSON.parse(output),
    session: sessionId,
  });
  const unsupported = new AcpProjectWork(
    new FixtureRpc(() => {}, { protocolVersion: 1 }),
    cwd,
  );
  await assert.rejects(unsupported.open(), /PROJECT_WORK_BACKEND_UNSUPPORTED/);
});

test("ACP attaches only the lease's offline command route on creation and resume", async () => {
  const tool = {
    name: "qq-agents",
    command: "/fixture/node",
    args: ["/fixture/work-tool.mjs"],
    env: [{ name: "FIXTURE_LEASE", value: "fixture-token" }],
  };
  for (const session of [undefined, sessionId]) {
    const rpc = new FixtureRpc(
      (method) => {
        if (method === "session/new") return { sessionId };
        if (method === "session/load") return {};
        if (method === "session/prompt") {
          rpc.update("session/update", {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: output },
            },
          });
          return { stopReason: "end_turn" };
        }
        assert.fail(method);
      },
      { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    );
    await new AcpProjectWork(rpc, cwd, undefined, tool).run(
      workOptions({ session }),
    );
    assert.deepEqual(rpc.calls[0], {
      method: session ? "session/load" : "session/new",
      params: { cwd, mcpServers: [tool], ...(session && { sessionId }) },
    });
    assert.match(
      rpc.calls[1].params.prompt[0].text,
      /mcp_qq-agents_work_command/,
    );
    assert.doesNotMatch(rpc.calls[1].params.prompt[0].text, /fixture-token/);
  }
});

test("native results accept bare, fenced and described artifacts through one parser", () => {
  const fenced = "```json\n" + output + "\n```";
  for (const text of [output, fenced, "结果如下：\n" + fenced + "\n检查完成。"])
    assert.deepEqual(projectWorkResult(text, sessionId), {
      ...JSON.parse(output),
      session: sessionId,
    });
  const extras =
    '{"display":{"note":"{ready}"},"artifacts":[null,"clock.html"]}';
  assert.deepEqual(
    projectWorkResult("结果 " + extras + " 已就绪。", sessionId),
    {
      summary: "",
      artifacts: [null, "clock.html"],
      session: sessionId,
    },
  );
  assert.equal(
    projectWorkResult("生成了 clock.html。", sessionId).text,
    "生成了 clock.html。",
  );
});

test("native work rejects shared model access and process-group-only termination", () => {
  for (const limits of [
    { toolNetwork: "shared" },
    { toolFilesystem: "shared" },
    { termination: "process-group" },
    { termination: undefined },
  ])
    assert.equal(
      nativeProjectWorkRunner(
        { qualify: () => ({ ...qualified, ...limits }) },
        { type: "dsh" },
        { id: "fixture-role" },
        () => assert.fail("unqualified supervisor opened work"),
      ),
      undefined,
    );
});

test("the runner keeps the writer occupied until the supervisor proves retirement", async () => {
  const calls = [];
  let stopped = false;
  const isolation = {
    qualify: () => qualified,
    open: async (...args) => {
      calls.push(["open", ...args]);
      return {};
    },
    stopAndVerify: async (...args) => {
      calls.push(["verify", ...args]);
      return stopped;
    },
  };
  const runner = nativeProjectWorkRunner(
    isolation,
    { type: "codex" },
    { id: "fixture-role" },
    () => ({
      run: async () => ({}),
      interrupt: () => calls.push(["interrupt"]),
    }),
  );
  const source = { workId: "fixture-work", attempt: 1 };
  const options = workOptions({ cwd, ...source });
  const target = { backend: "codex", agentId: "fixture-role", ...source };
  await runner.run(options);
  assert.equal(await runner.quiesce(source, options.signal), false);
  assert.deepEqual(calls, [
    ["open", target, cwd, options.signal],
    ["interrupt"],
    ["verify", target, options.signal],
  ]);
  await assert.rejects(runner.run(options), /PROJECT_WORK_BUSY/);
  stopped = true;
  assert.equal(await runner.quiesce(source, options.signal), true);
});

test("the native lease records verified command exits only while the turn owns it", async () => {
  let observe;
  const checks = [];
  const source = { workId: "fixture-work", attempt: 1 };
  const runner = nativeProjectWorkRunner(
    {
      qualify: () => qualified,
      open: async () => ({
        cwd,
        observeChecks: (report) => {
          observe = report;
          return () => (observe = undefined);
        },
      }),
      stopAndVerify: async () => true,
    },
    { type: "dsh" },
    { id: "fixture-role" },
    () => ({
      run: async () => {
        observe("local-command", 2);
        observe("local-command", 0);
        return {};
      },
      interrupt() {},
    }),
  );
  const options = workOptions({
    cwd,
    ...source,
    reportCheck: (_, code) => checks.push(code),
  });
  await runner.run(options);
  assert.deepEqual(checks, [2, 0]);
  assert.equal(observe, undefined);
  assert.equal(await runner.quiesce(source, options.signal), true);
});

test("the runner cannot release a writer while its execution unit is still opening", async () => {
  const launching = Promise.withResolvers();
  const opened = Promise.withResolvers();
  const controller = new AbortController();
  let verified = false;
  const runner = nativeProjectWorkRunner(
    {
      qualify: () => qualified,
      open: () => {
        launching.resolve();
        return opened.promise;
      },
      stopAndVerify: async () => (verified = true),
    },
    { type: "dsh" },
    { id: "fixture-role" },
    () => ({
      run: () => assert.fail("cancelled work admitted"),
      interrupt() {},
    }),
  );
  const run = { workId: "fixture-work", attempt: 1 };
  const pending = assert.rejects(
    runner.run(workOptions({ cwd, ...run, signal: controller.signal })),
    { name: "AbortError" },
  );
  await launching.promise;
  controller.abort();
  const quiet = runner.quiesce(run, new AbortController().signal);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(verified, false);
  opened.resolve({ cwd });
  assert.equal(await quiet, true);
  assert.equal(verified, true);
  await pending;
});

test("DSH scopes a new work session and binds final text to the current native turn", async () => {
  const submission = Promise.withResolvers();
  const sequence = [];
  const ok = (value) => ({ result: { ok: true, value } });
  let nativeSession;
  const client = {
    agentPresets: {
      list: async () =>
        ok({ presets: [{ id: "qq-project-work", broken: false }] }),
    },
    workspace: {
      create: async (options) => {
        assert.deepEqual(options, { path: cwd });
        return ok({ workspace: { workspaceId: "fixture-workspace" } });
      },
    },
    sessions: {
      create: async ({ workspaceId, agentPreset, sessionId }) => {
        assert.equal(workspaceId, "fixture-workspace");
        assert.equal(agentPreset, "qq-project-work");
        nativeSession = sessionId;
        return ok({ sessionId });
      },
      prompt: async (args) => {
        submission.resolve(args);
        return ok({ accepted: true });
      },
    },
    events: {
      follow: (id) => assert.equal(id, nativeSession),
      forget: (id) => assert.equal(id, nativeSession),
      async *mux() {
        yield {
          payload: {
            type: "session/snapshot",
            sessionId: nativeSession,
            snapshot: {
              header: {
                id: nativeSession,
                cwd,
                agentPreset: "qq-project-work",
              },
              records: [],
              projections: {
                values: { inbox: { "next-turn": [], "next-step": [] } },
              },
            },
          },
        };
        const args = await submission.promise;
        assert.equal(args.sessionId, nativeSession);
        const frame = (type, data) => ({
          payload: {
            type: "session/event",
            sessionId: nativeSession,
            event: { type, data },
          },
        });
        yield frame("turn/start", { turn: 2 });
        yield frame("user/message", {
          source: { kind: "runtime-context" },
          content: args.content,
        });
        yield frame("user/message", {
          source: { kind: "user" },
          content: args.content,
        });
        yield frame("assistant/message", {
          turn: 1,
          message: { content: [{ type: "text", text: "old" }] },
        });
        yield frame("assistant/message", {
          turn: 2,
          message: { content: [{ type: "text", text: output }] },
        });
        yield frame("turn/end", { turn: 2, reason: { kind: "completed" } });
      },
    },
    stopSessionWork: async (id) => sequence.push(id),
  };
  const adapter = new DshProjectWork(client, cwd);
  assert.deepEqual(await adapter.run(workOptions()), {
    ...JSON.parse(output),
    session: nativeSession,
  });
  assert.deepEqual(sequence, [nativeSession]);
});

test("ACP bounds UTF-8 chunks without discarding a described artifact", async () => {
  for (const chunks of [
    [
      "说明".repeat(9000),
      "说明".repeat(9000),
      "\n```json\n" + output + "\n```",
    ],
    ["说明".repeat(30000) + "已生成 ./clock.html。"],
    [output + "\n" + "说明".repeat(30000)],
    ["说明".repeat(20000) + "\n" + output + "\n" + "附注".repeat(20000)],
  ]) {
    const rpc = new FixtureRpc(
      (method) => {
        if (method === "session/new") return { sessionId };
        assert.equal(method, "session/prompt");
        for (const text of chunks)
          rpc.update("session/update", {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text },
            },
          });
        return { stopReason: "end_turn" };
      },
      { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    );
    const result = await new AcpProjectWork(rpc, cwd).run(workOptions());
    if (chunks.length === 1 && chunks[0].includes("./clock.html")) {
      assert.match(result.text, /\.\/clock\.html/);
      assert.ok(Buffer.byteLength(result.text) <= 32769);
    } else assert.deepEqual(result.artifacts, ["clock.html"]);
  }
});
