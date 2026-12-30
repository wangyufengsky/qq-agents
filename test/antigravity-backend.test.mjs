import { desktopCaptureBatch } from "../src/home/desktop-capture-protocol.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { EventEmitter } from "node:events";
import { PassThrough, Readable, Writable } from "node:stream";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  AntigravityBackend,
  antigravityFailure,
  antigravityShellQuote,
  antigravitySchemaContract,
} from "../src/backends/antigravity.mjs";
import { antigravityToolAllowed } from "../src/backends/antigravity-guard.mjs";
import {
  BackendRegistry,
  backendCapabilities,
} from "../src/backends/index.mjs";
import { validateConfig } from "../src/core/config.mjs";
import { buildChildEnv } from "../src/core/child-env.mjs";
import { config, temp, fixture as runtimeFixture } from "./helpers.mjs";
import { toolSpecs } from "../src/tools/specs.mjs";
import { AntigravityMedia } from "../src/backends/antigravity-media.mjs";
import { bridgeBody } from "../src/backends/antigravity-http.mjs";
import { mediaLease, mediaSubmitted } from "../src/tools/media-lease.mjs";
import { colorGrid } from "../scripts/fixtures/antigravity-media.mjs";
import { registry } from "../src/tools/registry.mjs";
import { SessionPreparationFailure } from "../src/backends/turn-failure.mjs";
import { sessionReference } from "../src/core/session-records.mjs";

const fixture = fileURLToPath(
  new URL("./antigravity-fixture.mjs", import.meta.url),
);
test("Antigravity bridge decodes UTF-8 after collecting request bytes", async () => {
  const value = JSON.stringify({ message: "您好" });
  const bytes = Buffer.from(value);
  const split = bytes.indexOf(Buffer.from("您")) + 1;
  const parts = [bytes.subarray(0, split), bytes.subarray(split)];
  assert.equal(await bridgeBody(Readable.from(parts), bytes.length), value);
  assert.equal(await bridgeBody(Readable.from(parts), bytes.length - 1), null);
});

const tool = {
  name: "probe",
  description: "Synthetic test",
  inputSchema: { type: "object", properties: {} },
};
function setup(
  t,
  mode = "success",
  root = temp(t),
  { fakeChild = false, cliProtocol = "headless", reuse = false } = {},
) {
  const cfg = config();
  const backendConfig = validateConfig({
    ...cfg,
    backends: [
      {
        id: "fixture",
        label: "Fixture",
        type: "antigravity",
        model: "fixture-model",
        effort: "",
        ...(cliProtocol ? { cliProtocol } : {}),
        ...(reuse ? { cliReuse: { enabled: true } } : {}),
      },
    ],
  }).backends[0];
  const launches = [];
  const backend = new AntigravityBackend(backendConfig, cfg.agents[0], {
    root,
    spawn(command, args, options) {
      const child = fakeChild
        ? createFakeChild()
        : spawn(process.execPath, [fixture, ...args], {
            ...options,
            env: { ...options.env, AGY_FIXTURE_MODE: mode },
          });
      launches.push({ command, args, options, pid: child.pid });
      if (fakeChild) launches.at(-1).child = child;
      return child;
    },
    ...(fakeChild
      ? {
          stop(child, signal) {
            child.kill(signal);
          },
        }
      : {}),
  });
  t.after(() => backend.close());
  const controller = new AbortController();
  const sessions = [];
  const calls = [];
  const params = {
    conversation: "private:synthetic",
    prompt: "PRIVATE_SYNTHETIC_PROMPT",
    instructions: "Synthetic role.",
    tools: [tool],
    signal: controller.signal,
    saveSession: (s) => sessions.push(s),
    callTool: async (name, args) => {
      calls.push({ name, args });
      return { ok: true };
    },
  };
  return {
    backend,
    params,
    sessions,
    calls,
    launches,
    controller,
    root,
    backendConfig,
  };
}

function createFakeChild() {
  const child = new EventEmitter();
  child.pid = 5252;
  child.exitCode = null;
  child.signalCode = null;
  child.inputs = [];
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let inputBuffer = "";
  let resolveInput;
  child.inputReady = new Promise((resolve) => {
    resolveInput = resolve;
  });
  child.stdin = new Writable({
    write(chunk, _encoding, callback) {
      inputBuffer += chunk.toString();
      while (inputBuffer.includes("\n")) {
        const end = inputBuffer.indexOf("\n");
        const line = inputBuffer.slice(0, end);
        inputBuffer = inputBuffer.slice(end + 1);
        if (line.trim()) {
          const input = JSON.parse(line);
          child.inputs.push(input);
          resolveInput(input);
          resolveInput = () => {};
        }
      }
      callback();
    },
  });
  child.kill = (signal) => {
    child.killedBy = signal;
    return true;
  };
  child.emitFrames = (...frames) =>
    child.stdout.write(
      `${frames.map((frame) => JSON.stringify(frame)).join("\n")}\n`,
    );
  child.closeWith = (code, signal = null) => {
    child.exitCode = signal ? null : code;
    child.signalCode = signal;
    child.emit("close", code, signal);
  };
  child.breakStdin = (code = "EPIPE") => {
    const error = Object.assign(Error("SYNTHETIC_PRIVATE_IO_DETAIL"), { code });
    child.stdin.emit("error", error);
  };
  return child;
}

function successfulFrames(id) {
  return [
    {
      event: "init",
      conversation_id: id,
      init: { agent: "qq-agents-fixture" },
    },
    {
      event: "step_update",
      step_update: {
        conversation_id: id,
        step_index: 1,
        step_type: "agent_response",
        state: "DONE",
        usage: { input_tokens: 10, output_tokens: 2, cache_read_tokens: 1 },
      },
    },
    {
      event: "result",
      result: {
        status: "SUCCESS",
        conversation_id: id,
        response: "Synthetic success.",
      },
    },
  ];
}

function assertSafeDiagnostics(entries) {
  const enums = {
    origin: [
      "terminal",
      "process-exit",
      "stdin",
      "protocol",
      "finalization",
      "tool-hook",
    ],
    hookReason: ["ANTIGRAVITY_HOOK_TOOL_DENIED"],
    phase: ["preparing", "running", "settling", "terminal-observed", "settled"],
    terminalStatus: ["SUCCESS", "ERROR", "CANCELLED", "unrecognized"],
    ioCode: [
      "EPIPE",
      "ECONNRESET",
      "ERR_STREAM_DESTROYED",
      "ERR_STREAM_WRITE_AFTER_END",
    ],
    signal: ["SIGINT", "SIGTERM", "SIGKILL", "SIGABRT", "SIGSEGV"],
    workerOutcome: ["recycled", "exit-warning", "healthy"],
    sessionDisposition: ["retained", "retiring", "retired"],
    backendOutcome: ["success", "failed", "cancelled"],
  };
  const allowedFields = new Set([
    ...Object.keys(enums),
    "trustedTerminal",
    "exitCode",
    "elapsedMs",
    "wrapperError",
  ]);
  for (const entry of entries) {
    assert.deepEqual(
      Object.keys(entry).filter((key) => !allowedFields.has(key)),
      [],
      "diagnostics expose only approved fields",
    );
    for (const [key, allowed] of Object.entries(enums))
      if (key in entry) assert(allowed.includes(entry[key]), `${key} is safe`);
    if ("trustedTerminal" in entry)
      assert.equal(typeof entry.trustedTerminal, "boolean");
    if ("exitCode" in entry)
      assert(
        Number.isSafeInteger(entry.exitCode) &&
          entry.exitCode >= -2147483648 &&
          entry.exitCode <= 2147483647,
      );
    if ("elapsedMs" in entry)
      assert(
        Number.isFinite(entry.elapsedMs) &&
          entry.elapsedMs >= 0 &&
          entry.elapsedMs <= 86400000,
      );
    if ("wrapperError" in entry)
      assert.equal(typeof entry.wrapperError, "boolean");
  }
  assert(!JSON.stringify(entries).includes("SYNTHETIC_PRIVATE_IO_DETAIL"));
}

function startFakeTurn(fixture, overrides = {}) {
  let markSubmitted;
  const inputSubmitted = new Promise((resolve) => {
    markSubmitted = resolve;
  });
  const run = fixture.backend.run({
    ...fixture.params,
    ...overrides,
    onInputSubmitted() {
      overrides.onInputSubmitted?.();
      markSubmitted();
    },
  });
  return { run, inputSubmitted };
}

test("ACP reply entry forwards original arguments only to permitted reply tools", async (t) => {
  const fixture = setup(t, "success", temp(t), {
    fakeChild: true,
    cliProtocol: "acp",
  });
  const diagnostics = [];
  const { run, inputSubmitted } = startFakeTurn(fixture, {
    onDiagnostic: (event) => diagnostics.push(event),
    tools: toolSpecs(["qq_send", "board_read"]),
  });
  await inputSubmitted;
  const { child, options } = fixture.launches[0];
  await child.inputReady;
  const endpoint = options.env.QQ_AGY_ENDPOINT;
  const headers = {
    authorization: `Bearer ${options.env.QQ_AGY_TOKEN}`,
    "content-type": "application/json",
  };
  const call = (name, argumentsJson, route = "qq_reply_call") =>
    fetch(`${endpoint}/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: route,
        arguments: { name, argumentsJson },
      }),
    });
  try {
    const denial = (reason, auth = headers.authorization) =>
      fetch(endpoint + "/hook-denied", {
        method: "POST",
        headers: { authorization: auth, "x-qq-hook-reason": reason },
      });
    assert.equal(
      (
        await denial(
          "ANTIGRAVITY_HOOK_IMAGE_DENIED",
          "Bearer synthetic-wrong-token",
        )
      ).status,
      403,
    );
    assert.equal((await denial("SYNTHETIC_PRIVATE_HOOK_DETAIL")).status, 200);
    assert.equal((await denial("ANTIGRAVITY_HOOK_TOOL_DENIED")).status, 200);
    assert.deepEqual(
      diagnostics
        .filter(({ origin }) => origin === "tool-hook")
        .map(({ hookReason }) => hookReason),
      ["ANTIGRAVITY_HOOK_TOOL_DENIED"],
    );
    const { tools } = await (
      await fetch(`${endpoint}/catalog`, { headers })
    ).json();
    assert.deepEqual(
      tools.find(({ name }) => name === "qq_tool_call").inputSchema.properties
        .name,
      { type: "string" },
    );
    const dispatch = tools.find(({ name }) => name === "qq_reply_call");
    assert.deepEqual(dispatch.inputSchema.properties.name.enum, ["qq_send"]);
    assert.equal((await call("qq_draft", "{}")).status, 403);
    assert.equal((await call("board_read", "{}")).status, 403);
    const malformed = await (await call("qq_send", "[]")).json();
    assert.equal(
      JSON.parse(malformed.content[0].text).code,
      "INVALID_TOOL_ARGUMENTS",
    );
    const args = {
      requestId: "fixture",
      segments: [{ type: "text", text: "Synthetic reply" }],
    };
    const result = await (await call("qq_send", JSON.stringify(args))).json();
    assert.deepEqual(JSON.parse(result.content[0].text), { ok: true });
    const fallback = await (
      await call("qq_send", JSON.stringify(args), "qq_tool_call")
    ).json();
    assert.deepEqual(JSON.parse(fallback.content[0].text), { ok: true });
    const unsupported = await (
      await call("qq_draft", "{}", "qq_tool_call")
    ).json();
    assert.equal(unsupported.isError, true);
    assert.equal(JSON.parse(unsupported.content[0].text).code, "TOOL_DISABLED");
    const nested = await (
      await call("qq_reply_call", "{}", "qq_tool_call")
    ).json();
    assert.equal(JSON.parse(nested.content[0].text).code, "TOOL_DISABLED");
    assert.deepEqual(fixture.calls, [
      { name: "qq_send", args },
      { name: "qq_send", args },
    ]);
  } finally {
    child.emitFrames(
      ...successfulFrames("00000000-0000-4000-8000-000000000238"),
    );
    child.closeWith(0);
    await run;
  }
});

test("ACP video entry validates requests and commits audio-only results without a native read", async (t) => {
  const fixture = setup(t, "success", temp(t), {
    fakeChild: true,
    cliProtocol: "acp",
  });
  const audioOnly = {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          pictureStatus: "no-video-in-range",
          frames: [],
        }),
      },
    ],
  };
  const frame = {
    content: [
      ...audioOnly.content,
      {
        type: "image",
        mimeType: "image/png",
        data: colorGrid(["blue", "red", "yellow", "green"]).toString("base64"),
      },
    ],
  };
  const committed = [];
  const { run, inputSubmitted } = startFakeTurn(fixture, {
    tools: toolSpecs(["board_read", "video_read"]),
    async callTool(name, args) {
      fixture.calls.push({ name, args });
      if (args.action === "transcript")
        return { content: [{ type: "text", text: "章节字幕" }] };
      if (args.startMs === 2200) return audioOnly;
      if (args.startMs === 100) return frame;
      throw Error("VIDEO_SOURCE_DENIED");
    },
    async finalizeToolOutput(result, { encode }) {
      const output = await encode(result);
      return {
        ...output,
        receipt:
          result === audioOnly
            ? "audio"
            : result === frame
              ? "frame"
              : undefined,
      };
    },
    commitToolOutput(receipt, text) {
      if (receipt) committed.push({ receipt, text });
    },
  });
  await inputSubmitted;
  const { child, options } = fixture.launches[0];
  await child.inputReady;
  const endpoint = options.env.QQ_AGY_ENDPOINT;
  const headers = {
    authorization: `Bearer ${options.env.QQ_AGY_TOKEN}`,
    "content-type": "application/json",
  };
  const call = (name, args) =>
    fetch(`${endpoint}/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name, arguments: args }),
    });
  try {
    const { tools } = await (
      await fetch(`${endpoint}/catalog`, { headers })
    ).json();
    assert.deepEqual(
      tools.map(({ name }) => name),
      ["board_read", "video_read", "qq_tool_call"],
    );
    assert.deepEqual(tools[1].inputSchema.properties.action.enum, [
      "overview",
      "rewatch",
      "transcript",
      "danmaku",
      "peaks",
      "slides",
    ]);
    assert.equal(tools[1].inputSchema.properties.query.type, "string");
    const args = {
      action: "rewatch",
      sourceId: "00000000-0000-4000-8000-000000000241",
      requestId: "00000000-0000-4000-8000-000000000242",
      startMs: 1000,
      endMs: 2000,
    };
    assert.equal((await call("qq_video_call", args)).status, 403);
    assert.equal(
      (await fetch(`${endpoint}/video-frames`, { method: "POST", headers }))
        .status,
      404,
    );
    const response = await (await call("video_read", args)).json();
    assert.equal(
      JSON.parse(response.content[0].text).code,
      "VIDEO_SOURCE_DENIED",
    );
    assert.deepEqual(fixture.calls, [{ name: "video_read", args }]);
    const sampled = await (
      await call("video_read", { ...args, startMs: 100 })
    ).json();
    assert.match(sampled.content[1].text, /native read_file/);
    assert.deepEqual(committed, []);
    const tail = await (
      await call("video_read", { ...args, startMs: 2200, endMs: 2900 })
    ).json();
    assert.deepEqual(tail, audioOnly);
    assert.deepEqual(committed, [
      { receipt: "audio", text: audioOnly.content[0].text },
    ]);
    const query = {
      sourceId: args.sourceId,
      action: "transcript",
      query: "章节",
    };
    const text = await (await call("video_read", query)).json();
    assert.equal(text.content[0].text, "章节字幕");
    assert.deepEqual(fixture.calls.at(-1), { name: "video_read", args: query });
  } finally {
    child.emitFrames(
      ...successfulFrames("00000000-0000-4000-8000-000000000240"),
    );
    child.closeWith(0);
    await run;
  }
});

test("ACP desktop exposes a strict action entry and a single-use current-turn image handoff", async (t) => {
  const fixture = setup(t, "success", temp(t), {
    fakeChild: true,
    cliProtocol: "acp",
  });
  const image = { type: "image", mimeType: "image/jpeg", data: "AQID" };
  const captures = [
    { type: "text", text: "Display 1" },
    image,
    { type: "text", text: "Display 2" },
    { ...image, data: "BAUG" },
  ];
  let leased = true;
  let captureBatch = false;
  let frameSubmitted = 0;
  const { run, inputSubmitted } = startFakeTurn(fixture, {
    desktop: true,
    conversation: "@desktop",
    tools: toolSpecs([
      "desktop_screen_view",
      "desktop_native_control",
      "desktop_browser_control",
      "desktop_room_decide",
    ]),
    async callTool(name, args) {
      fixture.calls.push({ name, args });
      return name === "desktop_screen_view"
        ? {
            [mediaLease]: () => leased,
            [mediaSubmitted]: () => frameSubmitted++,
            [desktopCaptureBatch]: captureBatch,
            content: captureBatch ? captures : [image],
          }
        : { ok: true };
    },
  });
  await inputSubmitted;
  const { child, options } = fixture.launches[0];
  await child.inputReady;
  const endpoint = options.env.QQ_AGY_ENDPOINT;
  const headers = {
    authorization: `Bearer ${options.env.QQ_AGY_TOKEN}`,
    "content-type": "application/json",
  };
  const catalog = () =>
    fetch(`${endpoint}/catalog`, { headers }).then((response) =>
      response.json(),
    );
  const call = (name, args) =>
    fetch(`${endpoint}/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name, arguments: args }),
    });
  try {
    const { tools } = await catalog();
    const entry = tools.find(({ name }) => name === "qq_desktop_call");
    assert.deepEqual(entry?.inputSchema.properties.name.enum, [
      "desktop_native_control",
      "desktop_browser_control",
    ]);
    assert.equal(
      tools.some(({ name }) => name === "desktop_native_control"),
      false,
    );
    assert.equal(
      (await call("qq_desktop_call", { name: "qq_send", argumentsJson: "{}" }))
        .status,
      403,
    );
    const args = { type: "observe" };
    const result = await (
      await call("qq_desktop_call", {
        name: "desktop_native_control",
        argumentsJson: JSON.stringify(args),
      })
    ).json();
    assert.equal(JSON.parse(result.content[0].text).ok, true);
    assert.deepEqual(fixture.calls, [{ name: "desktop_native_control", args }]);
    const take = () =>
      fetch(`${endpoint}/desktop-frame`, { method: "POST", headers }).then(
        (response) => response.json(),
      );
    assert.equal(
      (await fetch(`${endpoint}/desktop-frame`, { method: "POST" })).status,
      403,
    );
    assert.deepEqual(await take(), { image: null });
    const screenshot = await (await call("desktop_screen_view", {})).json();
    assert.equal(screenshot.content[0].type, "text");
    assert.match(screenshot.content[0].text, /继续.*模型请求/);
    assert.doesNotMatch(JSON.stringify(screenshot), /AQID/);
    assert.deepEqual((await catalog()).images, []);
    const early = await (await call("desktop_room_decide", {})).json();
    assert.match(early.content[0].text, /继续.*模型请求/);
    assert.deepEqual(
      fixture.calls.map(({ name }) => name),
      ["desktop_native_control", "desktop_screen_view"],
    );
    const frame = await take();
    assert.deepEqual(frame.image, image);
    assert.match(frame.receiptId, /^[a-f0-9]{32}$/);
    const ack = (receiptId, padding = "") =>
      fetch(`${endpoint}/desktop-frame-ack`, {
        method: "POST",
        headers,
        body: JSON.stringify({ receiptId }) + padding,
      });
    const wrong = "您好";
    const padding = " ".repeat(
      256 - Buffer.byteLength(JSON.stringify({ receiptId: wrong })),
    );
    assert.equal((await ack(wrong, padding)).status, 409);
    assert.equal((await ack(wrong, padding + " ")).status, 413);
    assert.equal(frameSubmitted, 0);
    assert.equal((await ack(frame.receiptId)).status, 200);
    assert.equal(frameSubmitted, 1);
    assert.equal((await ack(frame.receiptId)).status, 409);
    assert.deepEqual(await take(), { image: null });
    const completed = await (await call("desktop_room_decide", {})).json();
    assert.equal(JSON.parse(completed.content[0].text).ok, true);
    captureBatch = true;
    await call("desktop_screen_view", {});
    const batch = await take();
    assert.deepEqual(batch.content, captures);
    assert.equal((await ack(batch.receiptId)).status, 200);
    assert.equal(frameSubmitted, 2);
    await call("desktop_screen_view", {});
    const stale = await take();
    leased = false;
    assert.equal((await ack(stale.receiptId)).status, 200);
    assert.equal(frameSubmitted, 2);
    await call("desktop_screen_view", {});
    assert.deepEqual(await take(), { image: null });
  } finally {
    child.emitFrames(
      ...successfulFrames("00000000-0000-4000-8000-000000000239"),
    );
    child.closeWith(0);
    await run;
  }
});

test("Antigravity registers without changing existing backend defaults", async (t) => {
  const { backend, backendConfig, root } = setup(t);
  assert.equal(backendConfig.command, "agy");
  assert.equal(config().backends[0].command, "codex");
  const registered = new BackendRegistry().create(
    backendConfig,
    { id: "another" },
    { root },
  );
  t.after(() => registered.close());
  assert(registered instanceof AntigravityBackend);
  assert.deepEqual(backendCapabilities("antigravity"), {
    compaction: false,
    imageGeneration: false,
  });
  assert.deepEqual(await backend.models(), [
    { id: "fixture-model", name: "Fixture model" },
  ]);
  for (const extra of [
    { home: "custom" },
    { provider: "other" },
    { baseUrl: "http://127.0.0.1:9" },
    { effort: "invalid" },
    { env: { AGY_ACCOUNT: "EXAMPLE_ACCOUNT" } },
  ])
    assert.throws(() =>
      validateConfig({
        ...config(),
        backends: [{ ...backendConfig, ...extra }],
      }),
    );
});

test("Antigravity resumes only its bound conversation and keeps prompts off argv", async (t) => {
  const { backend, params, sessions, calls, launches } = setup(t);
  await backend.run(params);
  const session = sessions.at(-1);
  assert.equal(session.backend, "antigravity");
  await backend.run({ ...params, session, instructions: undefined });
  assert.equal(sessions.at(-1).id, session.id);
  assert.equal(calls.length, 2);
  assert(launches[1].args.includes(session.id));
  assert(launches.every((x) => !x.args.includes(params.prompt)));
  assert(!launches[0].args.includes("--continue"));
  assert(launches[0].args.includes("--disable-slash-commands"));
  assert(!launches[0].args.includes("--dangerously-skip-permissions"));
  assert.equal(
    fs
      .readFileSync(
        path.join(launches[1].options.cwd, ".agents", "agents", "qq-agents.md"),
        "utf8",
      )
      .includes(params.instructions),
    true,
  );
  await assert.rejects(
    backend.run({ ...params, conversation: "private:other", session }),
    /ANTIGRAVITY_SESSION_UNAVAILABLE/,
  );
  assert.equal(sessions.at(-1), null);
  assert.equal(launches.length, 2);
});

test("Antigravity keeps DONE+SUCCESS successful after a nonzero CLI exit and retires its session", async (t) => {
  const fixture = setup(t, "success-exit");
  const diagnostics = [];
  await fixture.backend.run({
    ...fixture.params,
    onDiagnostic: (event) => diagnostics.push(event),
  });

  assert(fixture.sessions[0]);
  assert.equal(fixture.sessions.at(-1), null);
  assert.equal(fixture.launches.length, 1);
  assert(
    diagnostics.some(
      (event) =>
        event.origin === "terminal" &&
        event.terminalStatus === "SUCCESS" &&
        event.trustedTerminal === true,
    ),
  );
  assert(
    diagnostics.some(
      (event) =>
        event.origin === "process-exit" &&
        event.exitCode === 7 &&
        event.trustedTerminal === true,
    ),
  );
  assert(
    diagnostics.some(
      (event) =>
        event.origin === "finalization" && event.backendOutcome === "success",
    ),
  );
  assert(
    diagnostics.some(
      (event) =>
        event.origin === "finalization" &&
        event.sessionDisposition === "retiring",
    ),
  );
  assert(
    diagnostics.some(
      (event) =>
        event.origin === "finalization" &&
        event.sessionDisposition === "retired",
    ),
  );
  assertSafeDiagnostics(diagnostics);
  assert(!JSON.stringify(diagnostics).includes("PRIVATE_SYNTHETIC_PROMPT"));
});

test("Antigravity rejects an explicit SUCCESS result with no completed response", async (t) => {
  const fixture = setup(t, "no-response");
  await assert.rejects(
    fixture.backend.run(fixture.params),
    /ANTIGRAVITY_PROTOCOL_ERROR/,
  );
  assert.equal(fixture.sessions.at(-1), null);
  assert.equal(fixture.launches.length, 1);
});

test("Antigravity keeps trusted success after stdin EPIPE and retires the session", async (t) => {
  const fixture = setup(t, "success", temp(t), { fakeChild: true });
  const diagnostics = [];
  const observed = [];
  const { run, inputSubmitted } = startFakeTurn(fixture, {
    onDiagnostic(event) {
      diagnostics.push(event);
      observed.push({ event, session: fixture.sessions.at(-1) });
    },
  });
  await inputSubmitted;
  const child = fixture.launches[0].child;
  await child.inputReady;
  const sessionId = "00000000-0000-4000-8000-000000000201";
  child.emitFrames(...successfulFrames(sessionId));
  child.breakStdin("EPIPE");
  child.closeWith(7);

  await run;
  assert.equal(fixture.sessions.at(-1), null);
  assert(diagnostics.some((event) => event.ioCode === "EPIPE"));
  assert(
    diagnostics.some(
      (event) => event.backendOutcome === "success" && event.trustedTerminal,
    ),
  );
  const retiring = observed.find(
    ({ event }) => event.sessionDisposition === "retiring",
  );
  const retired = observed.find(
    ({ event }) => event.sessionDisposition === "retired",
  );
  assert(retiring?.session);
  assert.equal(retired?.session, null);
  assertSafeDiagnostics(diagnostics);
});

test("Antigravity rejects stdin EPIPE before any terminal result", async (t) => {
  const fixture = setup(t, "success", temp(t), { fakeChild: true });
  const diagnostics = [];
  const { run, inputSubmitted } = startFakeTurn(fixture, {
    onDiagnostic: (event) => diagnostics.push(event),
  });
  const rejected = assert.rejects(run);
  await inputSubmitted;
  const child = fixture.launches[0].child;
  await child.inputReady;
  child.emitFrames({
    event: "init",
    conversation_id: "00000000-0000-4000-8000-000000000202",
    init: { agent: "qq-agents-fixture" },
  });
  child.breakStdin("EPIPE");

  await rejected;
  assert.equal(fixture.sessions.at(-1), null);
  assert(diagnostics.some((event) => event.ioCode === "EPIPE"));
  assert(diagnostics.some((event) => event.backendOutcome === "failed"));
  assert(!diagnostics.some((event) => event.backendOutcome === "success"));
  assertSafeDiagnostics(diagnostics);
});

for (const outcome of ["success", "failed", "cancelled"]) {
  test(`Antigravity settles a single-process terminal tool with ${outcome}`, async (t) => {
    const fixture = setup(t, "success", temp(t), { fakeChild: true });
    let enterTool;
    const toolEntered = new Promise((resolve) => {
      enterTool = resolve;
    });
    let settleTool;
    const toolGate = new Promise((resolve) => {
      settleTool = resolve;
    });
    let terminalSeen;
    const terminalObserved = new Promise((resolve) => {
      terminalSeen = resolve;
    });
    const diagnostics = [];
    const { run, inputSubmitted } = startFakeTurn(fixture, {
      async callTool() {
        enterTool();
        return toolGate;
      },
      onDiagnostic(event) {
        diagnostics.push(event);
        if (event.origin === "terminal") terminalSeen();
      },
    });
    await inputSubmitted;
    const child = fixture.launches[0].child;
    await child.inputReady;
    const sessionId = "00000000-0000-4000-8000-000000000203";
    child.emitFrames(successfulFrames(sessionId)[0]);
    const endpoint = fixture.launches[0].options.env.QQ_AGY_ENDPOINT;
    const headers = {
      authorization: `Bearer ${fixture.launches[0].options.env.QQ_AGY_TOKEN}`,
      "content-type": "application/json",
    };
    const payload = {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "probe", arguments: {} }),
    };
    const request = fetch(endpoint + "/call", payload).catch(() => null);
    await toolEntered;
    const denied = await fetch(endpoint + "/hook-denied", {
      method: "POST",
      headers: {
        ...headers,
        "x-qq-hook-reason": "ANTIGRAVITY_HOOK_TOOL_DENIED",
      },
    });
    assert.equal(denied.status, 200);
    await denied.arrayBuffer();
    child.emitFrames(...successfulFrames(sessionId).slice(1));
    await terminalObserved;
    child.closeWith(0);
    if (outcome === "cancelled") {
      fixture.controller.abort();
      await assert.rejects(run, /ABORTED/);
    } else {
      const late = await fetch(endpoint + "/call", payload);
      assert.equal(late.status, 410);
      await late.arrayBuffer();
    }

    settleTool({
      ...(outcome === "failed" && { isError: true }),
      content: [{ type: "text", text: "late fixture result" }],
    });
    if (outcome === "success") await run;
    if (outcome === "failed") await assert.rejects(run, { code: "PERMISSION" });
    const response = await request;
    if (outcome !== "cancelled") {
      assert.equal(response?.status, 410);
      await response.arrayBuffer();
    }
    assert.equal(
      fixture.sessions.at(-1),
      outcome === "success" ? fixture.sessions[0] : null,
    );
    assert(diagnostics.some((event) => event.backendOutcome === outcome));
    assertSafeDiagnostics(diagnostics);
  });
}

test("Antigravity keeps a bound session when per-turn preparation fails before input", async (t) => {
  const { backend, params, sessions, launches } = setup(t);
  await backend.run(params);
  const session = sessions.at(-1);
  assert(session);
  const bindingFile = path.join(launches[0].options.cwd, "session.json");
  const binding = fs.readFileSync(bindingFile, "utf8");
  const originalPrepare = backend.prepare;
  let inputSubmissions = 0;

  backend.prepare = () => {
    throw Error("SYNTHETIC_PREPARE_FAILURE");
  };
  try {
    await assert.rejects(
      backend.run({
        ...params,
        session,
        onInputSubmitted: () => inputSubmissions++,
      }),
      (error) => {
        assert(error instanceof SessionPreparationFailure);
        assert.equal(error.message, "SYNTHETIC_PREPARE_FAILURE");
        return true;
      },
    );
  } finally {
    backend.prepare = originalPrepare;
  }

  assert.equal(inputSubmissions, 0);
  assert.equal(launches.length, 1);
  assert.deepEqual(sessions.at(-1), session);
  assert.equal(fs.readFileSync(bindingFile, "utf8"), binding);

  await backend.run({
    ...params,
    session,
    onInputSubmitted: () => inputSubmissions++,
  });
  assert.equal(inputSubmissions, 1);
  assert.equal(launches.length, 2);
  assert(launches[1].args.includes(session.id));
  assert.equal(sessions.at(-1).id, session.id);
  assert.equal(JSON.parse(fs.readFileSync(bindingFile, "utf8")).id, session.id);
});

test("Antigravity keeps a per-turn session when the input callback throws before stdin", async (t) => {
  const { backend, params, sessions, calls, launches } = setup(t);
  await backend.run(params);
  const session = sessions.at(-1);
  assert(session);
  const bindingFile = path.join(launches[0].options.cwd, "session.json");
  const binding = fs.readFileSync(bindingFile, "utf8");
  const callCount = calls.length;
  let callbackCalls = 0;

  await assert.rejects(
    backend.run({
      ...params,
      session,
      beforeInputSubmitted() {
        callbackCalls++;
        throw Error("SYNTHETIC_INPUT_CALLBACK_FAILURE");
      },
    }),
    (error) =>
      error instanceof SessionPreparationFailure &&
      error.message === "SYNTHETIC_INPUT_CALLBACK_FAILURE",
  );

  assert.equal(callbackCalls, 1);
  assert.equal(launches.length, 2);
  assert.equal(calls.length, callCount);
  assert.equal(sessions.at(-1).id, session.id);
  assert.equal(fs.readFileSync(bindingFile, "utf8"), binding);

  await backend.run({ ...params, session });
  assert.equal(launches.length, 3);
  assert.equal(calls.length, callCount + 1);
  assert.equal(sessions.at(-1).id, session.id);
  assert.equal(JSON.parse(fs.readFileSync(bindingFile, "utf8")).id, session.id);
});

test("Antigravity makes only allowed parameter schemas visible before the first call", async (t) => {
  const { backend, params, launches } = setup(t, "usage");
  const tools = toolSpecs(["qq_send", "qq_mark_read"]);
  await backend.run({ ...params, tools });
  const instructions = fs.readFileSync(
    path.join(launches[0].options.cwd, ".agents", "agents", "qq-agents.md"),
    "utf8",
  );
  for (const { name, inputSchema } of tools) {
    assert(
      instructions.includes(
        `${JSON.stringify(name)}:${JSON.stringify(antigravitySchemaContract(inputSchema))}`,
      ),
    );
  }
  assert(!instructions.includes('"qq_send_burst":'));
  assert(!instructions.includes(launches[0].options.env.QQ_AGY_TOKEN));
});

test("Antigravity returns the called tool schema after argument validation fails", async (t) => {
  const { backend, params } = setup(t, "schema-error");
  const spec = { ...toolSpecs(["qq_send"])[0], name: "probe" };
  await backend.run({
    ...params,
    tools: [spec],
    callTool: async () => {
      registry.qq_send.schema.parse({
        text: "PRIVATE_ARGUMENT",
        chatId: "PRIVATE_ARGUMENT",
      });
    },
  });
});

test("Antigravity occupancy uses the last response and includes cached input, not cumulative or checkpoint usage", async (t) => {
  const { backend, params } = setup(t, "usage"),
    reports = [];
  await backend.run({ ...params, onUsage: (u) => reports.push(u) });
  assert.equal(reports.length, 1);
  assert.equal(reports[0].source, "measured");
  assert.equal(reports[0].contextTokens, 23100);
  assert.equal(reports[0].capacityTokens, undefined);
});

test("Antigravity falls back when the latest response has invalid usage", async (t) => {
  const { backend, params } = setup(t, "invalid-usage"),
    reports = [];
  await backend.run({ ...params, onUsage: (u) => reports.push(u) });
  assert.equal(reports.length, 0);
});

test("the runtime keeps a default-capacity Antigravity session with the complete tool catalogue", async (t) => {
  const { backend } = setup(t, "usage");
  const cfg = config(1);
  cfg.agents[0].tools = toolSpecs().map((s) => s.name);
  const f = runtimeFixture(t, { cfg });
  f.runtime.backends.set("agent-0", backend);
  const mem = f.store.bind("agent-0"),
    scope = "private:30000";
  await f.runtime.wake("agent-0", scope);
  const first = mem.state(scope);
  assert(first.session);
  assert.equal(first.usage.contextTokens, 23100);
  assert.equal(cfg.agents[0].contextPolicy.capacityTokens, 32768);
  assert(
    mem.identity.get("model_turns", first.lastTurnId).estimatedTextChars >
      32768,
  );
  await f.runtime.wake("agent-0", scope);
  assert.equal(mem.state(scope).session.id, first.session.id);
  assert.equal(
    mem.identity.get("model_turns", mem.state(scope).lastTurnId).initialSession,
    false,
  );
  // A deliberately smaller administrator limit still triggers the hard guard.
  f.runtime.config.agents[0].contextPolicy.capacityTokens = 24000;
  await f.runtime.wake("agent-0", scope);
  assert.equal(mem.state(scope).session, null);
  assert.equal(mem.state(scope).lifecycle.reason, "capacity-guard");
});

for (const mode of ["acp", "headless", "reuse"]) {
  const reuse = mode === "reuse";
  const cliProtocol = reuse ? "headless" : mode;
  for (const scenario of [
    "silent",
    "denied",
    "invalid",
    "read",
    "read-output-failed",
    "confirmed",
    "burst-failed",
    "burst-partial",
    "draft-prepared",
  ]) {
    test(`Antigravity ${mode} settles runtime turns with ${scenario}`, async (t) => {
      const { backend, launches } = setup(t, "success", temp(t), {
        fakeChild: true,
        cliProtocol,
        reuse,
      });
      const cfg = config(1);
      cfg.agents[0].tools.push("qq_send_burst");
      const { runtime, store } = runtimeFixture(t, { cfg });
      runtime.backends.set("agent-0", backend);
      const outputFailed = scenario === "read-output-failed";
      if (outputFailed)
        t.mock.method(runtime, "finalizeToolOutput", (_ctx, result) => {
          assert(Array.isArray(result.items), "memory_search completed");
          throw Error("TOOL_OUTPUT_INCOMPLETE");
        });
      const scope = "private:30000";
      const mem = store.bind("agent-0");
      const gateway = runtime.transports.get("qq-0");
      const send = gateway.send.bind(gateway);
      let gatewayAttempts = 0;
      gateway.send = async (...args) => {
        gatewayAttempts++;
        if (
          scenario === "burst-failed" ||
          (scenario === "burst-partial" && gatewayAttempts === 2)
        )
          throw Error("ONEBOT_REJECTED");
        return send(...args);
      };
      mem.append({
        dedupe: "fixture-input",
        conversation: scope,
        kind: "message.received",
        direction: "in",
        senderId: "30000",
        body: "Synthetic input",
      });
      const run = backend.run.bind(backend);
      let markSubmitted;
      const submitted = new Promise((resolve) => {
        markSubmitted = resolve;
      });
      backend.run = (params) =>
        run({
          ...params,
          onInputSubmitted() {
            params.onInputSubmitted();
            markSubmitted();
          },
          async callTool(name, args) {
            const value = await params.callTool(name, args);
            // The gateway receipt remains valid even if MCP cannot return it.
            return scenario === "confirmed"
              ? {
                  isError: true,
                  content: [{ type: "text", text: "Synthetic error" }],
                }
              : value;
          },
        });
      const turn = runtime.wake("agent-0", scope);
      await submitted;
      const { child, options } = launches[0];
      const worker = [...backend.workers.values()][0];
      const epoch = worker?.turn.epoch;
      const endpoint = options.env.QQ_AGY_ENDPOINT;
      const id = "00000000-0000-4000-8000-000000000238";
      const headers = {
        authorization: `Bearer ${options.env.QQ_AGY_TOKEN}`,
        "content-type": "application/json",
      };
      try {
        if (reuse) child.emitFrames(successfulFrames(id)[0]);
        if (cliProtocol === "headless") {
          const configFile = path.join(
            options.cwd,
            ".agents",
            "mcp_config.json",
          );
          const { mcpServers } = JSON.parse(
            fs.readFileSync(configFile, "utf8"),
          );
          assert.equal(mcpServers["qq-agents"].timeoutSeconds, 660);
          assert(
            mcpServers["qq-agents"].enabledTools.includes(
              reuse ? "qq_turn_call" : "qq_send",
            ),
          );
          assert.equal(mcpServers["qq-agents"].tools, undefined);
        }
        const burst =
          scenario.startsWith("burst-") || scenario === "draft-prepared";
        const read = scenario === "read" || outputFailed;
        if (burst || read || ["invalid", "confirmed"].includes(scenario)) {
          const name = burst
            ? "qq_send_burst"
            : read
              ? "memory_search"
              : "qq_send";
          const args = burst
            ? {
                requestId: "fixture-burst",
                messages: ["Synthetic first", "Synthetic second"],
                gapMs: 0,
                ...(scenario === "draft-prepared" && {
                  inputReview: { token: "0".repeat(64), decision: "continue" },
                }),
              }
            : read
              ? { query: "synthetic" }
              : scenario === "confirmed"
                ? {
                    requestId: "fixture-message",
                    segments: [{ type: "text", text: "Synthetic reply" }],
                  }
                : {};
          const route = reuse
            ? {
                name: "qq_turn_call",
                arguments: { epoch, name, arguments: args },
              }
            : burst && cliProtocol === "acp"
              ? {
                  name: "qq_reply_call",
                  arguments: { name, argumentsJson: JSON.stringify(args) },
                }
              : { name, arguments: args };
          const response = await fetch(endpoint + "/call", {
            method: "POST",
            headers,
            body: JSON.stringify(route),
          });
          assert.equal(response.status, 200);
          const wire = await response.json();
          assert.equal(
            Boolean(wire.isError),
            outputFailed || ["invalid", "confirmed"].includes(scenario),
          );
          if (outputFailed) {
            assert.equal(
              JSON.parse(wire.content[0].text).code,
              "TOOL_OUTPUT_INCOMPLETE",
            );
            assert.equal(gatewayAttempts, 0);
          }
          if (burst) {
            const result = JSON.parse(wire.content[0].text);
            assert.equal(result.status, "stopped");
            if (scenario === "draft-prepared") {
              assert.equal(result.actionResult, "not_sent");
              assert.equal(result.preparation.state, "ready");
            } else {
              assert.equal(
                result.actionResult,
                scenario === "burst-partial" ? "partially_sent" : "failed",
              );
              assert.equal(result.error, "DELIVERY_FAILED");
              assert.equal(
                result.receipts.length,
                scenario === "burst-partial" ? 1 : 0,
              );
              assert.deepEqual(
                result.draft.items.map(({ status }) => status),
                scenario === "burst-partial"
                  ? ["sent", "failed"]
                  : ["failed", "unsubmitted"],
              );
            }
          }
        }
        if (scenario !== "silent") {
          const response = await fetch(
            endpoint + "/hook-denied" + (reuse ? "?epoch=" + epoch : ""),
            {
              method: "POST",
              headers: {
                ...headers,
                "x-qq-hook-reason": "ANTIGRAVITY_HOOK_TOOL_DENIED",
              },
            },
          );
          assert.equal(response.status, 200);
          await response.arrayBuffer();
        }
      } finally {
        child.emitFrames(...successfulFrames(id).slice(reuse ? 1 : 0));
        child.closeWith(0);
      }
      const failed =
        outputFailed ||
        ["denied", "invalid", "burst-failed"].includes(scenario);
      const confirmations = ["confirmed", "burst-partial"].includes(scenario)
        ? 1
        : 0;
      const status = failed
        ? "failed"
        : confirmations
          ? "sent"
          : "completed-no-send";
      const outcome = await turn;
      const record = mem.identity.get(
        "model_turns",
        mem.state(scope).lastTurnId,
      );
      assert.deepEqual(
        [outcome.status, record.status, record.backendOutcome],
        [status, status, failed ? "failed" : "success"],
      );
      assert.equal(
        runtime.faults.get("agent-0"),
        failed ? "ANTIGRAVITY_PERMISSION" : undefined,
      );
      if (failed) {
        assert.equal(record.backendFailures[0].category, "permission");
        assert.equal(record.backendFailures[0].code, "PERMISSION");
      }
      assert.equal(gateway.sent.length, confirmations);
      if (scenario === "burst-failed" || scenario === "burst-partial") {
        assert.equal(gatewayAttempts, confirmations + 1);
      }
    });
  }
}

test("Antigravity rejects polluted profiles before spawning", async (t) => {
  const { backend, params, launches } = setup(t);
  fs.mkdirSync(path.join(backend.profile, "config"), { recursive: true });
  fs.writeFileSync(path.join(backend.profile, "config", "hooks.json"), "{}");
  await assert.rejects(backend.run(params), /ANTIGRAVITY_PROFILE_UNSAFE/);
  assert.equal(launches.length, 0);
});

test("Antigravity guards exact server/tool names and drops inherited credentials", () => {
  const call = (server, name) => ({
    name: "call_mcp_tool",
    args: { ServerName: server, ToolName: name },
  });
  assert.equal(
    antigravityToolAllowed(call("qq-agents", "probe"), ["probe"]),
    true,
  );
  assert.equal(
    antigravityToolAllowed(call("other", "probe"), ["probe"]),
    false,
  );
  assert.equal(
    antigravityToolAllowed(call("qq-agents", "unknown"), ["probe"]),
    false,
  );
  assert.equal(
    antigravityToolAllowed(call("qq-agents_2b0213ce", "qq_send"), ["qq_send"]),
    false,
  );
  assert.equal(
    antigravityToolAllowed(
      { name: "mcp_qq-agents_2b0213ce_qq_send", args: {} },
      ["qq_send"],
      [],
      undefined,
      true,
    ),
    false,
  );
  for (const name of [
    "run_command",
    "view_file",
    "schedule",
    "invoke_subagent",
    "manage_task",
    "call_mcp_tool",
  ])
    assert.equal(antigravityToolAllowed({ name }, ["probe"]), false);
  assert.equal(antigravityToolAllowed({ name: "finish" }, []), true);
  const env = buildChildEnv(
    "antigravity",
    {},
    {
      parent: {
        PATH: "fixture",
        HOME: "fixture-home",
        AGY_ACCOUNT: "private",
        GEMINI_API_KEY: "private",
        QQ_UNIFIED_TOKEN: "private",
        ANTIGRAVITY_GEMINI_DIR: "other",
      },
    },
  );
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "PATH"]);
});

test("Antigravity hook quoting handles Unix apostrophes and rejects Windows expansion", () => {
  assert.equal(antigravityShellQuote("a'b", "darwin"), "'a'\\''b'");
  assert.equal(
    antigravityShellQuote("C:\\Program Files\\node.exe", "win32"),
    '"C:\\Program Files\\node.exe"',
  );
  assert.throws(
    () => antigravityShellQuote("C:\\%PATH%\\node.exe", "win32"),
    /ANTIGRAVITY_COMMAND_UNSAFE/,
  );
});

test(
  "Antigravity Windows hook resolves its relative batch through CLI PATH outside the workspace",
  { skip: process.platform !== "win32" },
  async (t) => {
    const temporary = temp(t);
    const root = path.join(temporary, "Windows hook path with spaces");
    const { backend, params, launches } = setup(t, "success", root);
    let releaseTool;
    const toolGate = new Promise((resolve) => {
      releaseTool = resolve;
    });
    let enteredTool;
    const toolEntered = new Promise((resolve) => {
      enteredTool = resolve;
    });
    const run = backend.run({
      ...params,
      callTool: async (name, args) => {
        enteredTool({ name, args });
        await toolGate;
        return { ok: true };
      },
    });
    const runResult = run.then(
      () => ({ ok: true }),
      (error) => ({ ok: false, error }),
    );

    try {
      const called = await Promise.race([
        toolEntered,
        runResult.then((result) => {
          if (!result.ok) throw result.error;
          throw Error("Fixture completed before the held tool call");
        }),
      ]);
      assert.equal(called.name, "probe");
      assert.match(launches[0].options.cwd, / /);

      const workspace = launches[0].options.cwd;
      const hooksFile = path.join(workspace, ".agents", "hooks.json");
      const hooks = JSON.parse(fs.readFileSync(hooksFile, "utf8"));
      const command = hooks["qq-agents"].PreToolUse[0].hooks[0].command;
      assert.equal(command, "qq-agents-hook.cmd");
      assert.equal(command.includes('"'), false);

      const batchFile = path.join(workspace, command);
      const batch = fs.readFileSync(batchFile, "utf8");
      const guard = fileURLToPath(
        new URL("../src/backends/antigravity-guard.mjs", import.meta.url),
      );
      assert.ok(batch.startsWith("@echo off\r\nchcp 65001 >nul\r\n"));
      assert.ok(batch.includes(`"${process.execPath}" "${guard}"\r\n`));
      assert.ok(batch.endsWith("\r\nexit /b %errorlevel%\r\n"));

      const launchEnv = launches[0].options.env;
      const launchPath = launchEnv.PATH;
      assert.equal(typeof launchPath, "string");
      const pathEntries = launchPath.split(path.delimiter);
      assert.equal(
        path.resolve(pathEntries[0]).toLowerCase(),
        path.resolve(workspace).toLowerCase(),
      );
      const outside = path.join(temporary, "outside cli working directory");
      fs.mkdirSync(outside, { recursive: true });

      async function invoke(input, env = launchEnv) {
        const child = spawn("cmd.exe", ["/d", "/c", command], {
          cwd: outside,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
        let output = "",
          diagnostic = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          output += chunk;
        });
        child.stderr.on("data", (chunk) => {
          diagnostic += chunk;
        });
        const closed = new Promise((resolve, reject) => {
          child.once("error", reject);
          child.once("close", (code) => resolve({ code, diagnostic }));
        });
        child.stdin.end(JSON.stringify(input));
        const { code, diagnostic: stderr } = await closed;
        assert.equal(code, 0, stderr);
        return JSON.parse(output);
      }

      const legacyPath = pathEntries
        .slice(1)
        .filter(
          (entry) =>
            path.resolve(entry).toLowerCase() !==
            path.resolve(workspace).toLowerCase(),
        )
        .join(path.delimiter);
      const legacyCode = await new Promise((resolve, reject) => {
        const child = spawn("cmd.exe", ["/d", "/c", command], {
          cwd: outside,
          env: { ...launchEnv, PATH: legacyPath },
          stdio: "ignore",
          windowsHide: true,
        });
        child.once("error", reject);
        child.once("close", resolve);
      });
      assert.notEqual(
        legacyCode,
        0,
        "legacy PATH must not find the workspace hook",
      );

      assert.deepEqual(
        await invoke({
          toolCall: {
            name: "call_mcp_tool",
            args: { ServerName: "qq-agents", ToolName: "probe" },
          },
        }),
        { decision: "auto_approve", reason: "QQ_AGENTS_TOOL_ALLOWED" },
      );
      assert.deepEqual(
        await invoke({ toolCall: { name: "run_command", args: {} } }),
        { decision: "deny", reason: "ANTIGRAVITY_HOOK_TOOL_DENIED" },
      );
    } finally {
      releaseTool();
    }

    const result = await runResult;
    assert.equal(result.ok, true, result.ok ? "" : result.error.message);
  },
);

for (const mode of ["malformed", "wrong-result", "duplicate-result", "quota"])
  test(`Antigravity retires ${mode} sessions without replay`, async (t) => {
    const { backend, params, sessions, launches } = setup(t, mode);
    await assert.rejects(backend.run(params), (error) => {
      assert(!error.message.includes("fixture-private"));
      if (mode === "quota") {
        assert.equal(error.category, "quota");
        assert.equal(error.recoverable, false);
        assert.equal(error.sessionReusable, false);
      }
      return true;
    });
    assert.equal(sessions.at(-1), null);
    assert.equal(launches.length, 1);
  });

test("Antigravity cancellation revokes tools and cannot revive a session with late success", async (t) => {
  const { backend, params, sessions, controller, launches } = setup(
    t,
    "cancel",
  );
  let calls = 0;
  const run = backend.run({
    ...params,
    callTool: async () => {
      calls++;
      setImmediate(() => controller.abort());
      await new Promise((resolve) =>
        controller.signal.addEventListener("abort", resolve, { once: true }),
      );
      throw Error("ABORTED");
    },
  });
  await assert.rejects(run, /ABORTED/);
  assert.equal(calls, 1);
  assert.equal(sessions.at(-1), null);
  assert.equal(backend.active.size, 0);
  const url = launches[0].options.env.QQ_AGY_ENDPOINT;
  await assert.rejects(fetch(url + "/catalog"));
});

test("Antigravity close also terminates an in-flight model probe", async (t) => {
  const { backend } = setup(t, "probe-wait");
  const pending = backend.models();
  const rejected = assert.rejects(pending, /ANTIGRAVITY_PROBE_FAILED/);
  await backend.close();
  await rejected;
  assert.equal(backend.active.size, 0);
});

test(
  "POSIX cancellation kills descendants after the CLI group leader exits",
  { skip: process.platform === "win32" },
  async (t) => {
    const { backend, params, controller, sessions, launches } = setup(
      t,
      "orphan",
    );
    let deadline;
    const run = backend.run({
      ...params,
      callTool: async () => {
        setImmediate(() => controller.abort());
        await new Promise((resolve) =>
          controller.signal.addEventListener("abort", resolve, { once: true }),
        );
        throw Error("ABORTED");
      },
    });
    try {
      await Promise.race([
        assert.rejects(run, /ABORTED/),
        new Promise((_, reject) => {
          deadline = setTimeout(
            () => reject(Error("ORPHAN_NOT_TERMINATED")),
            8000,
          );
        }),
      ]);
      assert.equal(sessions.at(-1), null);
      assert.equal(backend.active.size, 0);
    } finally {
      clearTimeout(deadline);
      for (const launch of backend.active.size ? launches : []) {
        try {
          process.kill(-launch.pid, "SIGKILL");
        } catch {
          /* No test descendant survives a failed assertion. */
        }
      }
      await run.catch(() => {});
    }
  },
);

test("Antigravity failure classification never exposes provider diagnostics", () => {
  const error = antigravityFailure("UNAUTHENTICATED private-provider-detail");
  assert.equal(error.category, "authentication");
  assert.equal(error.message, "ANTIGRAVITY_TURN_FAILED");
  assert.equal(error.sessionReusable, false);
});

test("Antigravity hook process denies invalid, expired and unavailable policies", async (t) => {
  let active = true,
    leased = true,
    scope = {};
  const media = new AntigravityMedia();
  t.after(() => media.close());
  await media.fromTool(
    {
      [mediaLease]: () => leased,
      content: [
        {
          type: "image",
          mimeType: "image/png",
          data: colorGrid(["red", "blue", "green", "yellow"]).toString(
            "base64",
          ),
        },
      ],
    },
    AbortSignal.timeout(5000),
  );
  const imageCall = {
    name: "view_file",
    args: { AbsolutePath: media.catalog()[0].path },
  };
  const server = http.createServer((req, res) => {
    const valid = active && req.headers.authorization === "Bearer synthetic";
    res.writeHead(valid ? 200 : 403, { "content-type": "application/json" });
    res.end(
      JSON.stringify({ tools: [tool], images: media.catalog(), ...scope }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const hook = fileURLToPath(
    new URL("../src/backends/antigravity-guard.mjs", import.meta.url),
  );
  async function guard(input, token = "synthetic", metadata = {}) {
    const child = spawn(process.execPath, [hook], {
      env: {
        ...buildChildEnv("antigravity"),
        QQ_AGY_ENDPOINT: endpoint,
        QQ_AGY_TOKEN: token,
      },
    });
    let output = "";
    child.stdout.on("data", (data) => {
      output += data;
    });
    const done = new Promise((resolve) => child.once("close", resolve));
    child.stdin.end(
      typeof input === "string"
        ? input
        : JSON.stringify({ ...metadata, toolCall: input }),
    );
    assert.equal(await done, 0);
    return JSON.parse(output).decision;
  }
  const call = {
    name: "call_mcp_tool",
    args: { ServerName: "qq-agents", ToolName: "probe" },
  };
  assert.equal(await guard(call), "auto_approve");
  assert.equal(await guard(imageCall), "auto_approve");
  const nativeImageCall = {
    name: "read_file",
    args: { Path: imageCall.args.AbsolutePath },
  };
  assert.equal(await guard(nativeImageCall), "auto_approve");
  for (const [name, key] of [
    ["read_file", "Path"],
    ["view_file", "AbsolutePath"],
  ]) {
    assert.equal(
      await guard({
        name,
        args: { [key]: imageCall.args.AbsolutePath, StartLine: 1 },
      }),
      "auto_approve",
    );
    assert.equal(await guard({ name, args: { [key]: hook } }), "deny");
    assert.equal(
      await guard({
        name,
        args: {
          [key === "Path" ? "AbsolutePath" : "Path"]:
            imageCall.args.AbsolutePath,
        },
      }),
      "deny",
    );
  }
  scope = {
    turnEpoch: "synthetic-current-epoch",
    conversationId: "synthetic-conversation",
    minimumStep: 4,
  };
  const currentStep = { conversationId: "synthetic-conversation", stepIdx: 5 };
  assert.equal(
    await guard(nativeImageCall, "synthetic", currentStep),
    "auto_approve",
  );
  assert.equal(
    await guard(imageCall, "synthetic", currentStep),
    "auto_approve",
  );
  for (const metadata of [
    { ...currentStep, stepIdx: 4 },
    { ...currentStep, conversationId: "previous-conversation" },
  ]) {
    assert.equal(await guard(nativeImageCall, "synthetic", metadata), "deny");
    assert.equal(await guard(imageCall, "synthetic", metadata), "deny");
  }
  const originalImage = fs.readFileSync(imageCall.args.AbsolutePath);
  const changedImage = Buffer.from(originalImage);
  changedImage[changedImage.length - 1] ^= 1;
  fs.chmodSync(imageCall.args.AbsolutePath, 0o600);
  fs.writeFileSync(imageCall.args.AbsolutePath, changedImage);
  assert.equal(await guard(nativeImageCall), "deny");
  scope = {};
  leased = false;
  assert.equal(await guard(nativeImageCall), "deny");
  assert.equal(await guard(imageCall), "deny");
  assert.equal(media.catalog().length, 0);
  assert.equal(
    await guard({ name: "view_file", args: { AbsolutePath: hook } }),
    "deny",
  );
  assert.equal(await guard({ name: "run_command" }), "deny");
  assert.equal(await guard("invalid json"), "deny");
  assert.equal(await guard(call, "invalid"), "deny");
  active = false;
  assert.equal(await guard(imageCall), "deny");
  assert.equal(await guard(call), "deny");
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await guard(call), "deny");
});

test("Antigravity refuses session contract changes before launching", async (t) => {
  const { backend, params, sessions, launches } = setup(t);
  await backend.run(params);
  await assert.rejects(
    backend.run({ ...params, session: sessions.at(-1), tools: [] }),
    /SESSION_REQUIRES_HANDOFF/,
  );
  assert.equal(launches.length, 1);
});

test("Antigravity creates Git boundaries even when data sits inside another repository", async (t) => {
  const { backend, root, params, launches } = setup(t);
  execFileSync("git", ["init", "--quiet", "--template=", root]);
  await backend.run(params);
  const launch = launches[0];
  for (const directory of [backend.root, launch.options.cwd]) {
    const actual = execFileSync(
      "git",
      ["-C", directory, "rev-parse", "--show-toplevel"],
      { encoding: "utf8" },
    ).trim();
    const expected = fs.statSync(directory, { bigint: true });
    const resolved = fs.statSync(actual, { bigint: true });
    assert.equal(resolved.dev, expected.dev);
    assert.equal(resolved.ino, expected.ino);
  }
  assert.equal(launch.options.env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(
    launch.options.env.GIT_CONFIG_GLOBAL,
    process.platform === "win32" ? "NUL" : "/dev/null",
  );
});

test("Antigravity rejects an invalid Git boundary before CLI startup", async (t) => {
  const { backend, params, launches } = setup(t);
  fs.writeFileSync(path.join(backend.root, ".git"), "gitdir: unrelated");
  await assert.rejects(backend.run(params), /ANTIGRAVITY_WORKSPACE_UNSAFE/);
  assert.equal(launches.length, 0);
});

test("Antigravity rejects Git configuration redirecting its working tree to an ancestor", async (t) => {
  const { backend, root, params, launches } = setup(t);
  backend.checkProfile();
  execFileSync("git", ["-C", backend.root, "config", "core.worktree", root]);
  await assert.rejects(backend.run(params), /ANTIGRAVITY_WORKSPACE_UNSAFE/);
  assert.equal(launches.length, 0);
});

test("Antigravity registers exact image bytes through its real MCP subprocess", async (t) => {
  const { backend, params, launches } = setup(t, "media");
  const content = [
    { type: "text", text: "frame 0" },
    {
      type: "image",
      mimeType: "image/png",
      data: colorGrid(["red", "green", "blue", "yellow"]).toString("base64"),
    },
    { type: "text", text: "frame 1" },
    {
      type: "image",
      mimeType: "image/png",
      data: colorGrid(["blue", "yellow", "red", "green"]).toString("base64"),
    },
  ];
  await backend.run({ ...params, callTool: async () => ({ content }) });
  const result = JSON.parse(
    fs.readFileSync(
      path.join(launches[0].options.cwd, "media-result.json"),
      "utf8",
    ),
  );
  assert.equal(result.content.filter((c) => c.type === "image").length, 0);
  assert.equal(result.content[0].text, "frame 0");
  assert.match(result.content[1].text, /Image 1:.*read_file with Path=/);
  assert.match(result.content[1].text, /legacy view_file with AbsolutePath=/);
  assert.equal(result.content[2].text, "frame 1");
  assert.match(result.content[3].text, /Image 2:.*read_file with Path=/);
  assert.deepEqual(result.nativeImageApprovals, [
    ["auto_approve", "auto_approve"],
    ["auto_approve", "auto_approve"],
  ]);
  assert.deepEqual(result.observedImages, [content[1].data, content[3].data]);
  const target = JSON.parse(
    /Path=(".*?") to inspect/.exec(result.content[1].text)[1],
  );
  assert(!fs.existsSync(target));
});

test("Antigravity native adapter delivers only current registered pixels through MCP and native hooks", async (t) => {
  const { backend, params, launches } = setup(t, "media");
  const image = {
    type: "image",
    mimeType: "image/png",
    data: colorGrid(["red", "green", "blue", "yellow"]).toString("base64"),
  };
  await backend.run({
    ...params,
    callTool: async () => ({ content: [image] }),
  });
  const workspace = launches[0].options.cwd;
  const result = JSON.parse(
    fs.readFileSync(path.join(workspace, "media-result.json"), "utf8"),
  );
  assert.deepEqual(result.nativeImageApprovals, [
    ["auto_approve", "auto_approve"],
  ]);
  assert.deepEqual(result.observedImages, [image.data]);
  const target = JSON.parse(
    /Path=(".*?") to inspect/.exec(result.content[0].text)[1],
  );
  assert(!fs.existsSync(target));
  assert.equal(
    antigravityToolAllowed(
      { name: "read_file", args: { Path: target } },
      [],
      [],
    ),
    false,
  );
  assert.equal(
    antigravityToolAllowed(
      { name: "view_file", args: { AbsolutePath: target } },
      [],
      [],
    ),
    false,
  );
  const settings = JSON.parse(
    fs.readFileSync(path.join(workspace, "settings.json"), "utf8"),
  );
  assert.equal(settings.permissions.allow.length, 2);
  assert.equal(settings.permissions.allow[0], "mcp(qq-agents/probe)");
  assert.equal(
    settings.permissions.allow[1],
    `read_file(${path.dirname(target).replaceAll("\\", "/")}/*)`,
  );
});

test("Antigravity pressure handoff keeps original source evidence without acknowledging replay", async (t) => {
  const { backend } = setup(t, "usage");
  const cfg = config(1);
  const f = runtimeFixture(t, { cfg });
  f.runtime.backends.set("agent-0", backend);
  const mem = f.store.bind("agent-0"),
    scope = "private:30000";
  const incoming = mem.append({
    dedupe: "continuity-proof",
    conversation: scope,
    kind: "message.received",
    direction: "in",
    senderId: "30000",
    body: "SYNTHETIC_ORIGINAL_SOURCE_7F31",
  });
  await f.runtime.wake("agent-0", scope);
  const first = mem.state(scope).session.id;
  f.runtime.config.agents[0].contextPolicy.capacityTokens = 24000;
  await f.runtime.wake("agent-0", scope);
  const retired = mem.state(scope);
  assert.equal(retired.session, null);
  assert.equal(retired.lifecycle.reason, "capacity-guard");
  f.runtime.config.agents[0].contextPolicy.capacityTokens = 32768;
  let prompt;
  const run = backend.run.bind(backend);
  backend.run = (params) => {
    prompt = params.prompt;
    return run(params);
  };
  await f.runtime.wake("agent-0", scope);
  const restored = mem.state(scope);
  assert.notEqual(restored.session.id, first);
  assert(prompt.includes(incoming.id));
  assert(prompt.includes("SYNTHETIC_ORIGINAL_SOURCE_7F31"));
  assert.equal(restored.readThroughSeq, retired.readThroughSeq);
  assert.equal(
    mem.db.prepare("SELECT COUNT(*) AS n FROM deliveries").get().n,
    0,
  );
});

test("compact parameter guides retain a description argument and all structural validation", () => {
  const schema = {
    type: "object",
    description: "documentation",
    properties: {
      description: { type: "string", description: "field prose", minLength: 3 },
      options: {
        anyOf: [
          { type: "string", enum: ["a", "b"], description: "choice" },
          { type: "null" },
        ],
      },
    },
    required: ["description"],
    additionalProperties: false,
  };
  const compact = antigravitySchemaContract(schema);
  assert.deepEqual(compact, {
    type: "object",
    properties: {
      description: { type: "string", minLength: 3 },
      options: {
        anyOf: [{ type: "string", enum: ["a", "b"] }, { type: "null" }],
      },
    },
    required: ["description"],
    additionalProperties: false,
  });
  assert.equal(schema.description, "documentation");
  assert.equal(schema.properties.description.description, "field prose");
});

test("a failed spawn preserves the completed native session and its scope binding", async (t) => {
  const f = setup(t);
  await f.backend.run(f.params);
  const session = f.sessions.at(-1),
    spawn = f.backend.spawn;
  f.backend.spawn = () => {
    throw Error("SYNTHETIC_SPAWN_FAILURE");
  };
  await assert.rejects(
    f.backend.run({ ...f.params, session, instructions: undefined }),
    /SYNTHETIC_SPAWN_FAILURE/,
  );
  assert.equal(f.sessions.at(-1).id, session.id);
  f.backend.spawn = spawn;
  await f.backend.run({ ...f.params, session, instructions: undefined });
  assert.equal(f.sessions.at(-1).id, session.id);
  assert.equal(f.launches.length, 2);
});

test("Antigravity resumes a proven compatible binding and refreshes optional argument guidance", async (t) => {
  const { backend, params, sessions, launches } = setup(t, "usage");
  const tools = [
    {
      name: "probe",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  ];
  await backend.run({ ...params, tools });
  const original = sessions.at(-1),
    next = structuredClone(tools);
  next[0].inputSchema.properties.optional = { type: "string" };
  const binding = JSON.parse(
    fs.readFileSync(path.join(launches[0].options.cwd, "session.json"), "utf8"),
  );
  assert.equal(backend.acceptsSession(original, next, binding.contract), true);
  const migrated = { ...original, signature: backend.sessionSignature(next) };
  await backend.run({
    ...params,
    tools: next,
    session: migrated,
    instructions: undefined,
  });
  assert.equal(sessions.at(-1).id, original.id);
  const guide = fs.readFileSync(
    path.join(launches[1].options.cwd, ".agents", "agents", "qq-agents.md"),
    "utf8",
  );
  assert(guide.includes(params.instructions));
  assert(guide.includes('"optional":{"type":"string"}'));
  const changed = structuredClone(next);
  changed[0].inputSchema.required = ["optional"];
  await assert.rejects(
    backend.run({
      ...params,
      tools: changed,
      session: { ...original, signature: backend.sessionSignature(changed) },
    }),
    /ANTIGRAVITY_SESSION_UNAVAILABLE/,
  );
  assert.equal(launches.length, 2);
});

test("Antigravity refreshes legacy image guidance without replacing its native session", async (t) => {
  const { backend, params, sessions, launches } = setup(t, "usage");
  await backend.run(params);
  const session = sessions.at(-1),
    signature = backend.sessionSignature(params.tools);
  const agentFile = path.join(
    launches[0].options.cwd,
    ".agents",
    "agents",
    "qq-agents.md",
  );
  const old = fs
    .readFileSync(agentFile, "utf8")
    .replace("  - view_file\n", "  - read_file\n  - view_file\n")
    .replace(
      "Only native read_file (Path) or legacy view_file (AbsolutePath)",
      "Only native view_file",
    )
    .replace("Always call the native image reader", "Always call view_file");
  fs.writeFileSync(agentFile, old);
  for (let turn = 0; turn < 3; turn++) {
    if (turn === 2)
      fs.writeFileSync(
        agentFile,
        old.replace("  - read_file\n  - view_file\n", ""),
      );
    await backend.run({ ...params, session, instructions: undefined });
    const guide = fs.readFileSync(agentFile, "utf8");
    assert.equal(sessions.at(-1).id, session.id);
    assert.equal(backend.sessionSignature(params.tools), signature);
    assert.doesNotMatch(guide, /^ {2}- read_file$/m);
    assert.equal((guide.match(/ {2}- view_file\n/g) || []).length, 1);
    assert.match(
      guide,
      /Only native read_file \(Path\) or legacy view_file \(AbsolutePath\)/,
    );
    assert(guide.includes(params.instructions));
  }
});

test("Antigravity consumes a verified legacy binding after compatible request settings change", async (t) => {
  const { backend, params, sessions, launches } = setup(t, "usage");
  await backend.run(params);
  const { legacySessionSignature } =
    await import("../src/backends/session-contract.mjs");
  const { upgradeSessionReference, sessionReference } =
    await import("../src/core/session-records.mjs");
  const old = {
    ...sessions.at(-1),
    signature: legacySessionSignature(backend, params.tools),
  };
  fs.writeFileSync(
    path.join(launches[0].options.cwd, "session.json"),
    JSON.stringify({ id: old.id, signature: old.signature }),
  );
  assert(backend.acceptsSession(old, params.tools));
  const migrated = sessionReference(
    upgradeSessionReference(old, backend.sessionSignature(params.tools)),
  );
  backend.config.effort = "high";
  assert(backend.acceptsSession(migrated, params.tools));
  await backend.run({ ...params, session: migrated, instructions: undefined });
  assert.equal(sessions.at(-1).id, old.id);
  assert.equal(sessions.at(-1).nativeSignature, undefined);
  assert.equal(
    JSON.parse(
      fs.readFileSync(path.join(launches[1].options.cwd, "session.json")),
    ).signature,
    backend.sessionSignature(params.tools),
  );
});

for (const cliProtocol of ["headless", null]) {
  test(`Antigravity ${cliProtocol ?? "default ACP"} refreshes a desktop catalogue on the original provider conversation`, async (t) => {
    const { backend, params, sessions, calls, launches } = setup(
      t,
      "catalogue-refresh",
      temp(t),
      { cliProtocol },
    );
    const desktop = {
      ...params,
      conversation: "@desktop",
      desktop: true,
      desktopUnified: true,
    };
    await backend.run(desktop);
    const original = sessions.at(-1);
    const workspace = launches[0].options.cwd;
    const agentFile = path.join(workspace, ".agents", "agents", "qq-agents.md");
    const adjacent = path.join(path.dirname(agentFile), "notes.md");
    fs.writeFileSync(adjacent, "Synthetic user notes.");
    const openingGuide = fs.readFileSync(agentFile, "utf8");
    assert.match(
      openingGuide,
      cliProtocol
        ? /ToolName equal to an allowed name/
        : /mcp_qq-agents_video_read/,
    );
    fs.writeFileSync(
      agentFile,
      openingGuide.replace(
        /Use the qq-agents MCP tools for actions\. .+?(?=Allowed tool argument schemas)/s,
        "Use the qq-agents MCP tools for actions. Obsolete bridge guidance.\n\n",
      ),
    );
    const bindingFile = path.join(workspace, "session.json");
    const binding = JSON.parse(fs.readFileSync(bindingFile, "utf8"));
    const newTool = { ...tool, name: "probe_new" };
    const tools = [tool, newTool];
    assert.equal(
      backend.acceptsSession(original, tools, binding.contract),
      false,
    );

    const migrated = sessionReference(
      backend.upgradeDesktopSession(original, tools, binding.contract),
    );
    assert.equal(migrated.id, original.id);
    assert.equal(migrated.nativeSignature, original.signature);
    assert.equal(
      backend.upgradeDesktopSession(original, tools, {
        ...binding.contract,
        tools: [],
      }),
      undefined,
    );
    const model = backend.config.model;
    backend.config.model = "another-model";
    assert.equal(
      backend.upgradeDesktopSession(original, tools, binding.contract),
      undefined,
    );
    backend.config.model = model;

    const request = {
      ...desktop,
      tools,
      session: migrated,
      instructions: undefined,
    };
    fs.writeFileSync(
      bindingFile,
      JSON.stringify({
        ...binding,
        contract: { ...binding.contract, tools: [] },
      }),
    );
    await assert.rejects(backend.run(request), SessionPreparationFailure);
    assert.deepEqual(sessions, [original]);
    assert.equal(launches.length, 1);
    fs.writeFileSync(bindingFile, JSON.stringify(binding));

    await backend.run(request);
    const resumed = sessions.at(-1);
    assert.equal(resumed.id, original.id);
    assert.equal(resumed.nativeSignature, undefined);
    assert.equal(resumed.signature, backend.sessionSignature(tools));
    assert.equal(launches[1].options.cwd, workspace);
    if (!cliProtocol)
      assert.equal(JSON.parse(launches[1].args[1]).session, original.id);
    else {
      const resumeFlag = launches[1].args.indexOf("--conversation");
      assert(resumeFlag >= 0);
      assert.equal(launches[1].args[resumeFlag + 1], original.id);
    }
    assert.deepEqual(
      calls.map(({ name }) => name),
      ["probe", "probe_new"],
    );
    const observed = JSON.parse(
      fs.readFileSync(path.join(workspace, "catalogue-result.json"), "utf8"),
    );
    assert.deepEqual(
      observed.tools.map(({ name }) => name),
      !cliProtocol
        ? ["probe", "probe_new", "qq_tool_call"]
        : ["probe", "probe_new"],
    );
    assert.equal(
      JSON.parse(fs.readFileSync(bindingFile, "utf8")).signature,
      resumed.signature,
    );
    const guide = fs.readFileSync(agentFile, "utf8");
    assert.doesNotMatch(guide, /Obsolete bridge guidance/);
    assert.match(guide, /Synthetic role\./);
    assert.match(guide, /"probe_new":/);
    assert.equal(fs.readFileSync(adjacent, "utf8"), "Synthetic user notes.");

    await backend.run({ ...request, session: resumed });
    assert.equal(fs.readFileSync(agentFile, "utf8"), guide);
    assert.equal(sessions.at(-1).id, original.id);
    assert.equal(calls.at(-1).name, "probe_new");
    assert(sessions.every((session) => session.id === original.id));
  });
}

test("Antigravity rechecks an empty config/plugins directory on every launch", async (t) => {
  const { backend, params, launches } = setup(t);
  await backend.health();
  const plugins = path.join(backend.profile, "config", "plugins");
  fs.mkdirSync(plugins);
  await backend.health();
  assert.deepEqual(fs.readdirSync(plugins), []);
  fs.writeFileSync(path.join(plugins, ".hidden"), "{}");
  await assert.rejects(backend.run(params), /ANTIGRAVITY_PROFILE_UNSAFE/);
  assert.equal(launches.length, 2);
});

test("Antigravity rejects a file or directory link at config/plugins", async (t) => {
  const { backend, root, launches } = setup(t);
  backend.checkProfile();
  const plugins = path.join(backend.profile, "config", "plugins");
  fs.writeFileSync(plugins, "");
  await assert.rejects(backend.health(), /ANTIGRAVITY_PROFILE_UNSAFE/);
  fs.unlinkSync(plugins);
  const outside = path.join(root, "empty");
  fs.mkdirSync(outside);
  fs.symlinkSync(
    outside,
    plugins,
    process.platform === "win32" ? "junction" : "dir",
  );
  await assert.rejects(backend.health(), /ANTIGRAVITY_PROFILE_UNSAFE/);
  assert.equal(launches.length, 0);
});

test("Antigravity pins the auto-created swarm plugin off and rejects modified profile settings", (t) => {
  const { backend } = setup(t);
  backend.checkProfile();
  const file = path.join(backend.profile, "config", "config.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
    plugins: { swarm: { enabled: false } },
  });
  backend.checkProfile();
  for (const value of [
    { plugins: { swarm: { enabled: true } } },
    { plugins: { swarm: { enabled: false } }, permissions: "all" },
    {},
  ]) {
    fs.writeFileSync(file, JSON.stringify(value));
    assert.throws(() => backend.checkProfile(), /ANTIGRAVITY_PROFILE_UNSAFE/);
  }
});

test("a failed submitted-input observer retires the already-used native session", async (t) => {
  const { backend, params, sessions } = setup(t);
  await backend.run(params);
  const session = sessions.at(-1);
  await assert.rejects(
    backend.run({
      ...params,
      session,
      onInputSubmitted() {
        throw Error("SYNTHETIC_SUBMITTED_OBSERVER_FAILURE");
      },
    }),
    (error) =>
      error.message === "SYNTHETIC_SUBMITTED_OBSERVER_FAILURE" &&
      !(error instanceof SessionPreparationFailure),
  );
  assert.equal(sessions.at(-1), null);
  assert.equal(backend.active.size, 0);
});

function setUpOrdinaryHistory(f) {
  const directory = path.join(f.backend.profile, "cli", "conversations");
  fs.mkdirSync(directory, { recursive: true });
  const session = path.join(directory, "ordinary.db");
  fs.writeFileSync(session, "ordinary session preserved");
  const workspace = path.join(f.backend.root, "workspaces", "ordinary");
  fs.mkdirSync(workspace, { recursive: true });
  const file = path.join(workspace, "keep");
  fs.writeFileSync(file, "ordinary workspace preserved");
  return [session, file];
}

function assertPrivateMailReclaimed(f, [session, file]) {
  assert.equal(fs.readFileSync(session, "utf8"), "ordinary session preserved");
  assert.equal(fs.readFileSync(file, "utf8"), "ordinary workspace preserved");
  assert.deepEqual(fs.readdirSync(path.dirname(session)), ["ordinary.db"]);
  assert.deepEqual(fs.readdirSync(path.dirname(path.dirname(file))), [
    "ordinary",
  ]);
  assert.ok(
    !fs
      .readdirSync(f.backend.root)
      .some((name) => name.startsWith("private-mail-")),
  );
  assert.deepEqual(f.sessions, []);
  assert.equal(f.backend.active.size, 0);
}

function privateProfile(f, protocol) {
  const probe = f.launches[0];
  assert.deepEqual(probe.args.slice(-2), ["conversations", "list"]);
  assert.equal(probe.options.stdio[0], "ignore");
  const checked = probe.args[probe.args.indexOf("--gemini_dir") + 1];
  assert.notEqual(checked, f.backend.profile);
  assert.ok(path.relative(f.backend.root, checked).startsWith("private-mail-"));
  const request = f.launches[1];
  if (request) {
    const sent =
      protocol === "acp"
        ? JSON.parse(request.args[1]).profile
        : request.args[request.args.indexOf("--gemini_dir") + 1];
    assert.equal(checked, sent);
    const temporary = request.options.env.TMPDIR;
    assert.ok(
      path.relative(f.backend.root, temporary).startsWith("private-mail-"),
    );
    assert.equal(temporary, request.options.env.TEMP);
  }
  return checked;
}

for (const protocol of ["headless", "acp"]) {
  test(`Antigravity private mail (${protocol}) isolates and reclaims its native history after success`, async (t) => {
    const f = setup(
      t,
      "success",
      temp(t),
      protocol === "acp" ? { cliProtocol: "acp" } : {},
    );
    const ordinary = setUpOrdinaryHistory(f);
    await f.backend.run({ ...f.params, privateMail: true });
    assert.equal(f.calls[0]?.name, "probe");
    assert.equal(fs.existsSync(privateProfile(f, protocol)), false);
    assertPrivateMailReclaimed(f, ordinary);
  });
}

test("Antigravity private mail reclaims an early native write even when init never arrives", async (t) => {
  const f = setup(t, "private-exit-before-init");
  const ordinary = setUpOrdinaryHistory(f);
  await assert.rejects(f.backend.run({ ...f.params, privateMail: true }));
  assert.equal(f.launches.length, 2);
  assert.equal(fs.existsSync(privateProfile(f, "headless")), false);
  assertPrivateMailReclaimed(f, ordinary);
});

test("Antigravity private mail cancellation waits for native exit and reclaims the private profile", async (t) => {
  const f = setup(t, "private-wait-before-init");
  const ordinary = setUpOrdinaryHistory(f);
  const result = assert.rejects(
    f.backend.run({ ...f.params, privateMail: true }),
    /ABORTED/,
  );
  const deadline = Date.now() + 3000;
  let profile;
  while (Date.now() < deadline) {
    if (f.launches.length === 2) {
      profile = privateProfile(f, "headless");
      if (
        fs.existsSync(
          path.join(profile, "cli", "conversations", "private-write-ready"),
        )
      )
        break;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(profile);
  const databaseDirectory = path.join(profile, "cli", "conversations");
  const wal = fs
    .readdirSync(databaseDirectory)
    .find((name) => name.endsWith(".db-wal"));
  assert.ok(wal);
  assert.match(
    fs.readFileSync(path.join(databaseDirectory, wal), "utf8"),
    /PRIVATE_SYNTHETIC_PROMPT/,
  );
  await f.backend.cancel();
  await result;
  assert.equal(fs.existsSync(profile), false);
  assertPrivateMailReclaimed(f, ordinary);
});

test("Antigravity private mail refuses unsupported profile flags before offering any prompt", async (t) => {
  const f = setup(t, "private-unsupported");
  const ordinary = setUpOrdinaryHistory(f);
  let offered = false;
  await assert.rejects(
    f.backend.run({
      ...f.params,
      privateMail: true,
      appendPrompt() {
        offered = true;
        return "must not leave";
      },
    }),
    (error) =>
      error instanceof SessionPreparationFailure &&
      error.message === "GAIA_WORLD_PRIVATE_UNAVAILABLE",
  );
  assert.equal(offered, false);
  assert.equal(f.launches.length, 1);
  assert.equal(fs.existsSync(privateProfile(f, "headless")), false);
  assertPrivateMailReclaimed(f, ordinary);
});

test("Antigravity offers a focused Gaia schema after an invalid action", async (t) => {
  const { backend, params } = setup(t, "gaia-schema");
  await backend.run({
    ...params,
    tools: toolSpecs(["gaia_act"], { worldTurn: true }),
    callTool: async (name, args) => registry.gaia_act.schema.parse(args),
  });
});
