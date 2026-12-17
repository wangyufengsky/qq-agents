import { runDoctor } from "../src/cli/doctor.mjs";
import { sessionWasUnchanged } from "../src/backends/turn-failure.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { config, temp, fixture } from "./helpers.mjs";
import { BackendRegistry } from "../src/backends/index.mjs";
import { validateConfig } from "../src/core/config.mjs";
import { backendSessionConfig } from "../src/backends/session-contract.mjs";
import { supportsIndependentNpc } from "../src/gaia/astral-npc-model-policy.mjs";
import { apply } from "../src/backends/dsh-acp-guard.mjs";

const cli = {
  id: "fixture",
  label: "DSH",
  type: "dsh",
  model: "fixture-model",
  provider: "mock",
  dshMode: "cli",
};
const cfg = (patch = {}) =>
  validateConfig({ ...config(1), backends: [{ ...cli, ...patch }] });
const script = fileURLToPath(
  new URL("./fixtures/dsh-acp-fixture.mjs", import.meta.url),
);
function setup(t, model = cli.model, host = "127.0.0.1") {
  const root = temp(t);
  const c = cfg({ model });
  const registry = new BackendRegistry();
  const create = () =>
    registry.create(c.backends[0], c.agents[0], {
      root,
      port: 4123,
      host,
      spawn: (cmd, args, opts) => {
        assert.equal(cmd, "dsh");
        return spawn(process.execPath, [script, ...args], opts);
      },
    });
  const backend = create();
  const trace = () =>
    fs
      .readFileSync(
        path.join(root, "dsh-workspaces", "agent-0", "trace.jsonl"),
        "utf8",
      )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  return { backend, trace, create };
}
const turn = (overrides = {}) => ({
  tools: [],
  prompt: "hello",
  saveSession() {},
  signal: AbortSignal.timeout(20000),
  ...overrides,
});
test("CLI is opt-in, changes the session contract and can serve NPC and work without claiming a dedicated endpoint", () => {
  const b = cfg().backends[0];
  assert.equal(b.command, "dsh");
  const legacy = cfg({ dshMode: undefined }).backends[0];
  assert.deepEqual(
    backendSessionConfig(legacy),
    backendSessionConfig({ ...legacy, dshMode: "desktop" }),
  );
  assert.notDeepEqual(backendSessionConfig(legacy), backendSessionConfig(b));
  assert.equal(supportsIndependentNpc(b), true);
  assert.equal(
    new BackendRegistry().createProjectWork(b, { id: "a" }, { root: "." })
      .signature,
    "local-dsh-acp-v1",
  );
  for (const patch of [
    { baseUrl: "http://127.0.0.1:3210" },
    { recovery: { dshInstance: "relay:desktop" } },
    { type: "codex" },
    { provider: "" },
    { model: "" },
    { functionalAgentOnly: true },
    { preset: "coding" },
  ])
    assert.throws(() => cfg(patch));
});
test("CLI guard denies all native tools even when a future tool is not in the discovery mask", () => {
  let guard;
  const abort = new AbortController();
  apply(
    {
      tools: {
        guard(fn) {
          guard = fn;
        },
      },
      on(name, cb) {
        if (name === "dispose") {
          cb();
          abort.abort();
        }
      },
    },
    {},
  );
  assert.ok(abort.signal.aborted);
  for (const name of [
    "bash",
    "read",
    "new_native_tool",
    "mcp__qq-unified__other",
  ])
    assert.ok(guard({ name }));
  for (const name of ["bridge_call", "bridge_tools"])
    assert.equal(guard({ name: "mcp__qq-unified__" + name }), undefined);
});
test("CLI verifies the route, supplies scoped MCP, resumes across process restart and reports image input and usage", async (t) => {
  const { backend, create, trace } = setup(t);
  let session,
    accepted = 0,
    usage;
  try {
    assert.equal((await backend.health()).endpoint, "DSH ACP");
    assert.equal((await backend.models()).groups[0].models[0].id, cli.model);
    await backend.run(
      turn({
        instructions: "identity",
        saveSession: (s) => (session = s),
        onInputSubmitted: () => accepted++,
        inputImages: [{ label: "card", data: "eA==", mimeType: "image/jpeg" }],
        appendPrompt: () => "!",
        onUsage: (u) => (usage = u),
      }),
    );
    assert.equal(usage.contextTokens, 76);
    assert.equal(accepted, 1);
    assert.ok(session.id);
  } finally {
    await backend.close();
  }
  const next = create();
  try {
    await next.run(
      turn({ session, instructions: "do not repeat", effort: "low" }),
    );
    await next.run(turn({ session }));
    await assert.rejects(
      next.run(turn({ session: { ...session, signature: "foreign" } })),
      /SESSION_REQUIRES_HANDOFF/,
    );
    const rows = trace();
    assert.equal(rows.find((r) => r.url).url, "http://127.0.0.1:4123");
    assert.deepEqual(
      rows.filter((r) => r.method === "session/resume").map((r) => r.session),
      [session.id, session.id],
    );
    assert.deepEqual(
      rows.filter((r) => r.prompt).map((r) => r.prompt[0].text),
      ["identity\n\nhello!", "hello", "hello"],
    );
    assert.equal(rows.find((r) => r.prompt).prompt[2].type, "image");
    assert.deepEqual(
      rows.filter((r) => r.effort).map((r) => r.effort),
      ["high", "low", "high"],
    );
    assert.equal(rows.filter((r) => r.denied).length, 3);
  } finally {
    await next.close();
  }
});
test("CLI process loss does not replay an uncertain prompt, cancellation stops only its own worker", async (t) => {
  const { backend, trace } = setup(t);
  try {
    await assert.rejects(backend.run(turn({ prompt: "disconnect" })));
    let accepted;
    const started = new Promise((r) => (accepted = r));
    const controller = new AbortController();
    const pending = backend.run(
      turn({
        prompt: "pending",
        onInputSubmitted: accepted,
        signal: controller.signal,
      }),
    );
    await Promise.race([started, pending]);
    await backend.run(turn({ prompt: "other" }));
    controller.abort();
    await assert.rejects(pending);
    await backend.run(turn({ prompt: "fresh" }));
    assert.deepEqual(
      trace()
        .filter((x) => x.prompt)
        .map((x) => x.prompt[0].text),
      ["disconnect", "pending", "other", "fresh"],
    );
  } finally {
    await backend.close();
  }
});
test("early CLI exit fails closed and sends no prompt", async (t) => {
  const { backend } = setup(t, "early-exit");
  try {
    await assert.rejects(backend.health(), /DSH_NOT_READY/);
  } finally {
    await backend.close();
  }
});
test("CLI reconnect never discovers a desktop or saves a candidate", async (t) => {
  const { runtime } = fixture(t, { cfg: cfg() });
  const b = runtime.backendConnections;
  b.discover = () => assert.fail("unexpected discovery");
  runtime.backendFactory = () => ({ health: async () => ({ models: [] }) });
  assert.equal((await b.recover("fixture")).state, "ready");
  await assert.rejects(
    b.handle({ id: "fixture", action: "discover" }),
    /DSH_BACKEND_REQUIRED/,
  );
  assert.equal(
    (await b.recover("fixture", { candidateId: "relay:desktop" })).error,
    "BACKEND_RECOVERY_FAILED",
  );
});

test("a failed ACP handshake before resume does not consume or retire the existing session", async (t) => {
  const { backend } = setup(t, "early-exit");
  try {
    const session = {
      backend: "dsh",
      signature: backend.sessionSignature([]),
      id: "11111111-2222-3333-4444-555555555555",
    };
    await assert.rejects(
      backend.run(
        turn({ session, onInputSubmitted: () => assert.fail("no input") }),
      ),
      sessionWasUnchanged,
    );
  } finally {
    await backend.close();
  }
});
test("doctor leaves an active DSH CLI profile to its owner", async (t) => {
  const root = temp(t);
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify(cfg()));
  fs.writeFileSync(path.join(root, "process.lock"), "{}");
  const report = await runDoctor({
    root,
    env: {},
    registry: { create: () => assert.fail("second CLI") },
    fetchImpl: async () => Promise.reject(Error("unreachable console")),
  });
  assert.equal(
    report.checks.find((c) => c.id === "backend:fixture")?.status,
    "skip",
  );
});

test("CLI associates a delayed native refusal with the failed ACP turn", async (t) => {
  const { backend, trace } = setup(t);
  try {
    await assert.rejects(backend.run(turn({ prompt: "refused" })), {
      category: "content-refused",
      turnId: "1",
      recoverable: false,
    });
    assert.equal(trace().filter((r) => r.prompt).length, 1);
  } finally {
    await backend.close();
  }
});
test("CLI connects its MCP child to the IPv6 loopback listener", async (t) => {
  const { backend, trace } = setup(t, cli.model, "::1");
  try {
    await backend.run(turn());
    assert.equal(trace().find((r) => r.url).url, "http://[::1]:4123");
  } finally {
    await backend.close();
  }
});
test("CLI NPC dispatch verifies continuity before charging and rejects missing native evidence", async (t) => {
  const { backend } = setup(t);
  const modelSelection = {
    model: "npc-model",
    provider: "fixture-provider",
    effort: "",
  };
  let count = 0;
  const run = (previous, prompt = "greet") =>
    backend.run(
      turn({
        npcText: true,
        npcContinuity: { scope: "visitor", previous },
        modelSelection,
        instructions: "NPC",
        prompt,
        onInputDispatch: () => count++,
      }),
    );
  try {
    const r = await run();
    assert.equal(r.text, "hello");
    assert.equal(r.provider, modelSelection.provider);
    assert.equal(r.model, modelSelection.model);
    assert.deepEqual(r.tools, []);
    const next = await run(r.npcSession);
    assert.equal(next.npcSession.id, r.npcSession.id);
    await assert.rejects(run({ ...r.npcSession, proof: "invalid" }), (e) =>
      backend.isSessionUnavailable(e),
    );
    assert.equal(count, 2);
    await assert.rejects(
      run(undefined, "bad-result"),
      /DSH_RECOVERY_STATE_UNVERIFIED/,
    );
    assert.equal(count, 3);
    await assert.rejects(
      backend.run(
        turn({ npcText: true, modelSelection, tools: [{ name: "qq_send" }] }),
      ),
      /UNSUPPORTED/,
    );
  } finally {
    await backend.close();
  }
});

function project(t) {
  const cwd = temp(t);
  const runner = new BackendRegistry().createProjectWork(
    cfg().backends[0],
    { id: "owner" },
    {
      root: cwd,
      discoverDsh: () => assert.fail("no desktop"),
      spawn: (command, args, options) => {
        assert.equal(fs.realpathSync(options.cwd), fs.realpathSync(cwd));
        assert.notEqual(path.dirname(path.dirname(args.at(-1))), cwd);
        return spawn(process.execPath, [script, ...args], options);
      },
    },
  );
  const trace = () =>
    fs
      .readFileSync(path.join(cwd, "trace.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s));
  async function run(patch = {}) {
    const workId = "fixture";
    try {
      return await runner.run({
        cwd,
        workId,
        instruction: "build",
        signal: AbortSignal.timeout(15000),
        ...patch,
      });
    } finally {
      await runner.quiesce({ workId });
    }
  }
  return { run, trace };
}
test("CLI project work uses the project cwd, scoped approvals, result chunks and only compatible sessions", async (t) => {
  const { run, trace } = project(t);
  const first = await run();
  assert.equal(first.summary, "test");
  assert.deepEqual(first.artifacts, ["a.txt"]);
  const second = await run({ session: first.session });
  assert.equal(second.session, first.session);
  assert.deepEqual(
    trace()
      .filter((x) => x.permission)
      .map((x) => x.permission),
    ["once", "denied", "once", "denied"],
  );
  assert.equal(
    trace().find((x) => x.method === "session/resume").session,
    first.session,
  );
  for (const session of [
    "session-" + first.session,
    "dead0000-0000-0000-0000-000000000000",
  ])
    await assert.rejects(run({ session }), {
      code: "PROJECT_WORK_RESUME_REJECTED",
      inputSubmitted: false,
    });
  await assert.rejects(
    run({ session: "beef0000-0000-0000-0000-000000000000" }),
    /PROJECT_WORK_BACKEND_FAILED/,
  );
  await assert.rejects(
    run({ instruction: "fail" }),
    /PROJECT_WORK_BACKEND_FAILED/,
  );
  assert.equal(trace().filter((x) => x.method === "session/prompt").length, 3);
});
test("CLI project cancellation shuts down the owned process and releases the execution slot", async (t) => {
  const { run } = project(t);
  const controller = new AbortController();
  await assert.rejects(
    run({
      instruction: "wait",
      signal: controller.signal,
      onProgress: (phase) => {
        if (phase === "submitted") setTimeout(() => controller.abort(), 30);
      },
    }),
    { name: "AbortError" },
  );
  assert.equal((await run()).summary, "test");
});
test("project guard permits only known native tools and rejects the QQ bridge", () => {
  let guard;
  apply(
    {
      tools: {
        guard: (fn) => {
          guard = fn;
        },
      },
      on: (name, fn) => {
        if (name === "dispose") fn();
      },
    },
    { purpose: { kind: "work" } },
  );
  assert.equal(guard({ name: "write" }), undefined);
  for (const name of [
    "mcp__qq-unified__bridge_call",
    "mcp__qq-unified__bridge_tools",
    "unregistered",
    "subagent",
  ])
    assert.ok(guard({ name }));
});
