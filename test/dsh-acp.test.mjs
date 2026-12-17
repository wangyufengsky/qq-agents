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
test("CLI is opt-in, changes the session contract and cannot claim a dedicated endpoint or NPC preset", () => {
  const b = cfg().backends[0];
  assert.equal(b.command, "dsh");
  const legacy = cfg({ dshMode: undefined }).backends[0];
  assert.deepEqual(
    backendSessionConfig(legacy),
    backendSessionConfig({ ...legacy, dshMode: "desktop" }),
  );
  assert.notDeepEqual(backendSessionConfig(legacy), backendSessionConfig(b));
  assert.equal(supportsIndependentNpc(b), false);
  assert.equal(
    new BackendRegistry().createProjectWork(b, { id: "a" }, { root: "." }),
    undefined,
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
