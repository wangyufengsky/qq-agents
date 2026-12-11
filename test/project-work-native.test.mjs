import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BackendRegistry } from "../src/backends/index.mjs";
import { temp } from "./helpers.mjs";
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
class FixtureRpc extends EventEmitter {
  constructor(handle, capabilities) {
    super();
    Object.assign(this, { handle, capabilities });
    this.calls = [];
  }
  async start() {
    return this.capabilities;
  }
  async request(method, params, timeoutMs) {
    this.calls.push({
      method,
      params,
      ...(timeoutMs !== undefined && { timeoutMs }),
    });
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

test("Codex binds the network-enabled workspace on new and resumed threads", async () => {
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
    assert.equal(
      binding.params.config["sandbox_workspace_write.network_access"],
      true,
    );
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
    /PROJECT_WORK_BACKEND_CANCELLED/,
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

test("ACP resumes and cancels the exact session with no bridge MCP", async () => {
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
  assert.equal(rpc.calls.at(-1).timeoutMs, 60 * 60_000);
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
  await assert.rejects(
    unsupported.open(sessionId),
    /PROJECT_WORK_RESUME_REJECTED/,
  );
});

test("ACP opens local work with its native model, effort and permission request", async () => {
  const rpc = new FixtureRpc(
    (method) => {
      if (method === "session/new") return { sessionId };
      if (["session/set_model", "session/set_config_option"].includes(method))
        return {};
      if (method === "session/prompt") {
        rpc.emit("request", {
          id: 7,
          method: "session/request_permission",
          params: {
            sessionId,
            options: [
              { optionId: "reject", kind: "reject_once" },
              { optionId: "allow", kind: "allow_once" },
            ],
          },
        });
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
    { protocolVersion: 1 },
  );
  const replies = [];
  rpc.respond = (id, result) => replies.push({ id, result });
  await new AcpProjectWork(rpc, cwd, "fixture-model", "medium").run(
    workOptions(),
  );
  assert.deepEqual(rpc.calls.slice(0, 3), [
    { method: "session/new", params: { cwd, mcpServers: [] } },
    {
      method: "session/set_model",
      params: { sessionId, modelId: "fixture-model" },
    },
    {
      method: "session/set_config_option",
      params: { sessionId, configId: "thought_level", value: "medium" },
    },
  ]);
  assert.deepEqual(replies, [
    { id: 7, result: { outcome: { outcome: "selected", optionId: "allow" } } },
  ]);
  assert.match(rpc.calls[3].params.prompt[0].text, /可按需联网/);
});

test("native results accept bare, fenced and described artifacts through one parser", () => {
  const fenced = "```json\n" + output + "\n```";
  for (const text of [output, fenced, "结果如下：\n" + fenced + "\n检查完成。"])
    assert.deepEqual(projectWorkResult(text, sessionId), {
      ...JSON.parse(output),
      session: sessionId,
    });
  const summary = "完成了。\n" + "记录".repeat(350);
  assert.equal(
    projectWorkResult(JSON.stringify({ summary }), sessionId).summary,
    summary,
  );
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

test("local runner sends the native interrupt and closes an owned session before reuse", async () => {
  const calls = [];
  const runner = nativeProjectWorkRunner("local-test", (cwd) => ({
    async run() {
      calls.push(cwd);
      return projectWorkResult(output, sessionId);
    },
    async interrupt() {
      calls.push("interrupt");
    },
    async close() {
      calls.push("close");
    },
  }));
  const options = workOptions({ workId: "fixture-work", cwd });
  await runner.run(options);
  await assert.rejects(runner.run(options), /PROJECT_WORK_BUSY/);
  await runner.quiesce(options, options.signal);
  assert.deepEqual(calls, [cwd, "interrupt", "close"]);
  await runner.run(options);
  await runner.quiesce(options, options.signal);
});

test("default registry launches local project processes with the role profiles and project cwd", async (t) => {
  const server = createServer((_req, res) => res.end("local fixture"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const registry = new BackendRegistry();
  const role = { id: "fixture-role" };
  assert(registry.createProjectWork({ type: "dsh" }, role, { root: temp(t) }));
  for (const type of ["codex", "antigravity"]) {
    await t.test(type, async (t) => {
      const root = fs.realpathSync(temp(t));
      const project = fs.mkdirSync(path.join(root, "work"), {
        recursive: true,
      });
      const evidence = path.join(project, "clock.txt");
      const command = type === "codex" ? "app-server" : "acp";
      const profile =
        type === "codex"
          ? path.join(root, "codex", role.id, "home")
          : path.join(root, "antigravity", role.id, "profile");
      fs.writeFileSync(
        path.join(project, command),
        `(${projectCliFixture})(${JSON.stringify({ type, url, project, profile, sessionId, turn })})`,
      );
      const runner = registry.createProjectWork(
        { type, command: process.execPath },
        role,
        { root },
      );
      const signal = AbortSignal.timeout(10_000);
      const options = workOptions({ cwd: project, signal });
      for (const session of [undefined, sessionId]) {
        const run = { ...options, workId: String(session), session };
        try {
          assert.equal((await runner.run(run)).session, sessionId);
        } finally {
          await runner.quiesce(run, signal);
        }
        assert.equal(
          fs.readFileSync(evidence, "utf8"),
          session ? "resume" : "start",
        );
      }
      const run = { ...options, workId: "hold", instruction: "fixture-hold" };
      const interrupted = assert.rejects(
        runner.run(run),
        /PROJECT_WORK_BACKEND_CANCELLED|CODEX_DISCONNECTED/,
      );
      try {
        while (fs.readFileSync(evidence, "utf8") !== "hold") {
          signal.throwIfAborted();
          await delay(15);
        }
      } finally {
        await runner.quiesce(run, signal);
      }
      await interrupted;
      assert.equal(fs.readFileSync(evidence, "utf8"), "hold");
      assert.equal(
        fs.readFileSync(path.join(project, "cancelled.txt"), "utf8"),
        sessionId,
      );
    });
  }
});

function projectCliFixture({ type, url, project, profile, sessionId, turn }) {
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const lines = require("node:readline").createInterface({
    input: process.stdin,
  });
  const codex = type === "codex";
  const send = (value) =>
    console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
  let resume, promptId;
  assert.equal(process.cwd(), project);
  if (codex) {
    assert.equal(process.env.CODEX_HOME, profile);
    assert(fs.statSync(profile).isDirectory());
  } else
    assert.equal(
      process.argv[process.argv.indexOf("--gemini-dir") + 1],
      profile,
    );
  lines.on("line", async (line) => {
    const { id, method, params } = JSON.parse(line);
    const reply = (result) => send({ id, result });
    if (method === "initialize")
      return reply({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      });
    if (method === "config/read") return reply({ config: {} });
    if (
      ["thread/start", "thread/resume", "session/new", "session/load"].includes(
        method,
      )
    ) {
      assert.equal(params.cwd, project);
      resume = method === "thread/resume" || method === "session/load";
      if (!codex) return reply({ sessionId });
      assert.equal(params.sandbox, "workspace-write");
      assert.equal(
        params.config["sandbox_workspace_write.network_access"],
        true,
      );
      return reply({
        cwd: project,
        thread: { id: sessionId, cwd: project },
        approvalPolicy: "never",
        sandbox: { type: "workspaceWrite", networkAccess: true },
      });
    }
    if (method === "turn/start" || method === "session/prompt") {
      const holding = (params.input ?? params.prompt)[0].text.includes(
        "fixture-hold",
      );
      if (codex) {
        assert.equal(params.sandboxPolicy.networkAccess, true);
        reply({ turn: { id: turn } });
      }
      assert.equal(await (await fetch(url)).text(), "local fixture");
      fs.writeFileSync(
        "clock.txt",
        holding ? "hold" : resume ? "resume" : "start",
      );
      promptId = id;
      if (holding) return;
      const text = JSON.stringify({ artifacts: ["clock.txt"] });
      if (codex) {
        send({
          method: "item/completed",
          params: {
            threadId: sessionId,
            turnId: turn,
            item: { type: "agentMessage", text },
          },
        });
        send({
          method: "turn/completed",
          params: {
            threadId: sessionId,
            turn: { id: turn, status: "completed" },
          },
        });
      } else {
        send({
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text },
            },
          },
        });
        reply({ stopReason: "end_turn" });
      }
    }
    if (method === "turn/interrupt" || method === "session/cancel") {
      const bound = params.threadId ?? params.sessionId;
      assert.equal(bound, sessionId);
      if (codex) assert.equal(params.turnId, turn);
      fs.writeFileSync("cancelled.txt", bound);
      if (codex) reply({});
      else send({ id: promptId, result: { stopReason: "cancelled" } });
    }
  });
}

test("DSH scopes a new work session and binds final text to the current native turn", async () => {
  const submission = Promise.withResolvers();
  const sequence = [];
  const ok = (value) => ({ result: { ok: true, value } });
  let nativeSession;
  const client = {
    workspace: {
      create: async (options) => {
        assert.deepEqual(options, { path: cwd });
        return ok({ workspace: { workspaceId: "fixture-workspace" } });
      },
    },
    sessions: {
      list: async () =>
        ok({
          items: [
            {
              sessionId: nativeSession,
              cwd,
              running: false,
            },
          ],
        }),
      create: async ({ workspaceId, agentPreset, sessionId }) => {
        assert.equal(workspaceId, "fixture-workspace");
        assert.equal(agentPreset, "standard");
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
                agentPreset: "standard",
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
  assert.deepEqual(sequence, []);
  const stopped = new DshProjectWork(client, cwd);
  stopped.session = nativeSession;
  stopped.admission = Promise.resolve();
  await stopped.interrupt(new AbortController().signal);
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

for (const reason of ["completed", "aborted"])
  test("DSH reconnects to a dispatched turn ending " + reason, async () => {
    const submitted = Promise.withResolvers();
    let connections = 0;
    let submissions = 0;
    const id = "session-" + sessionId;
    const snapshot = (records) => ({
      payload: {
        type: "session/snapshot",
        sessionId: id,
        snapshot: {
          header: { id, cwd, agentPreset: "standard" },
          records,
          projections: {
            values: { inbox: { "next-turn": [], "next-step": [] } },
          },
        },
      },
    });
    const event = (seq, type, data) => ({ event: { seq, type, data } });
    const oldMessage = { content: [{ type: "text", text: "old.md" }] };
    const oldEnd = event(5, "turn/end", {
      turn: 1,
      reason: { kind: "completed" },
    });
    const progress = [];
    let missing;
    const client = {
      async callUnary(method, { beforeSeq }) {
        assert.equal(method, "session/page");
        assert.equal(beforeSeq, 9);
        return {
          result: { ok: true, value: { records: missing, hasMore: false } },
        };
      },
      sessions: {
        prompt: async ({ content }) => {
          submissions++;
          submitted.resolve(content);
          return { result: { ok: true, value: {} } };
        },
      },
      events: {
        follow() {},
        forget() {},
        async *mux() {
          if (++connections === 1) {
            yield snapshot([oldEnd]);
            await submitted.promise;
            return;
          }
          const content = await submitted.promise;
          const start = (seq, turn) => event(seq, "turn/start", { turn });
          const input = (seq) =>
            event(seq, "user/message", { source: { kind: "user" }, content });
          missing = [
            start(1, 1),
            input(2),
            event(3, "assistant/message", { turn: 1, message: oldMessage }),
            oldEnd,
            start(6, 2),
            input(7),
            event(8, "deliverables/presented", {
              turn: 2,
              files: [{ path: path.resolve(cwd, "clock.html") }],
            }),
          ];
          const page = snapshot([
            event(9, "turn/end", { turn: 2, reason: { kind: reason } }),
          ]);
          page.payload.snapshot.hasMore = true;
          yield page;
        },
      },
    };
    const pending = new DshProjectWork(client, cwd).run(
      workOptions({
        session: id,
        signal: AbortSignal.timeout(5000),
        onProgress: (stage) => progress.push(stage),
      }),
    );
    if (reason === "aborted")
      await assert.rejects(pending, {
        message: "PROJECT_WORK_BACKEND_CANCELLED",
      });
    else {
      const result = await pending;
      assert.deepEqual(result.presentedPaths, ["clock.html"]);
      assert.equal(result.session, id);
    }
    assert.equal(submissions, 1);
    assert.ok(progress.includes("reconnecting"));
  });
