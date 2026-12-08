import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough, Readable, Writable } from "node:stream";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { antigravityHookAllowed } from "../src/backends/antigravity-guard.mjs";
import { runAcp } from "../src/backends/antigravity-acp.mjs";
import { AntigravityBackend } from "../src/backends/antigravity.mjs";
import { config, fixture, temp } from "./helpers.mjs";
import { SessionPreparationFailure } from "../src/backends/turn-failure.mjs";
import { AntigravityMedia } from "../src/backends/antigravity-media.mjs";
import { validateConfig } from "../src/core/config.mjs";
import { mediaLease, videoOriginal } from "../src/tools/media-lease.mjs";
import { mediaLimits } from "../src/multimodal/limits.mjs";
import { colorGrid } from "../scripts/fixtures/antigravity-media.mjs";
const id = "11111111-1111-4111-8111-111111111111";
const options = {
  command: "synthetic",
  settings: "settings.json",
  workspace: process.cwd(),
  profile: "profile",
  model: "synthetic",
  effort: "low",
};
function fake(overrides = {}, updates = []) {
  const calls = [],
    replies = [];
  let killed = false;
  const launch = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      killed = true;
      return true;
    };
    child.stdin = new Writable({
      write(data, encoding, callback) {
        const msg = JSON.parse(String(data));
        if (!msg.method) {
          replies.push(msg);
          callback();
          return;
        }
        calls.push(msg);
        const defaults = {
          initialize: {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true },
            },
          },
          "session/new": { sessionId: id },
          "session/load": {},
          "session/set_model": {},
          "session/set_config_option": {},
          "session/prompt": {
            stopReason: "end_turn",
            usage: { inputTokens: 999999 },
          },
        };
        const override = overrides[msg.method];
        const result = Object.hasOwn(overrides, msg.method)
          ? typeof override === "function"
            ? override(msg, calls)
            : override
          : defaults[msg.method];
        queueMicrotask(() => {
          if (msg.method === "session/prompt") {
            child.stdout.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: "permission",
                method: "session/request_permission",
                params: {
                  options: [{ optionId: "allow", kind: "allow_once" }],
                },
              }) + "\n",
            );
            child.stdout.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: "file",
                method: "fs/read_text_file",
                params: { path: "private" },
              }) + "\n",
            );
          }
          for (const { phase, sessionId = id, update } of updates) {
            if (msg.method !== phase) continue;
            child.stdout.write(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: { sessionId, update },
              }) + "\n",
            );
          }
          child.stdout.write(
            typeof result === "string"
              ? result + "\n"
              : JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  ...(result.error ? result : { result }),
                }) + "\n",
          );
        });
        callback();
      },
    });
    return child;
  };
  return { launch, calls, replies, killed: () => killed };
}
function assertSessionMcpServers({ mcpServers }) {
  assert.deepEqual(mcpServers, [
    {
      name: "qq-agents",
      command: process.execPath,
      args: [
        fileURLToPath(
          new URL("../src/backends/antigravity-mcp.mjs", import.meta.url),
        ),
      ],
      env: ["QQ_AGY_ENDPOINT", "QQ_AGY_TOKEN"].map((name) => ({
        name,
        value: process.env[name] || "",
      })),
      _meta: { antigravity: { forceAllToolsEager: true } },
    },
  ]);
}
test("ACP preserves the terminal contract, refuses client capabilities, and avoids cumulative occupancy", async () => {
  const f = fake(),
    events = [];
  await runAcp(options, "synthetic prompt", (e) => events.push(e), f.launch);
  assert.equal(f.calls[1].method, "session/new");
  assertSessionMcpServers(f.calls[1].params);
  assert.equal(events[0].conversation_id, id);
  assert.equal(events.at(-1).result.status, "SUCCESS");
  assert.equal(events[1].step_update.usage, undefined);
  assert.deepEqual(f.calls.at(-1).params.prompt, [
    { type: "text", text: "synthetic prompt" },
  ]);
  assert.deepEqual(f.replies[0].result, { outcome: { outcome: "cancelled" } });
  assert.equal(f.replies[1].error.code, -32601);
  assert(f.killed());
});
test("ACP resumes only the supplied session and sets the configured model and effort", async () => {
  const f = fake();
  await runAcp({ ...options, session: id }, "next", () => {}, f.launch);
  assert.equal(f.calls[1].method, "session/load");
  assert.equal(f.calls[1].params.sessionId, id);
  assertSessionMcpServers(f.calls[1].params);
  assert.equal(f.calls[2].params.modelId, "synthetic");
  assert.equal(f.calls[3].params.value, "low");
});
test("ACP reports only completed native video reads in the active prompt", async () => {
  const file = "generated.mp4";
  const update = (toolCallId, status, input, path = file) => ({
    sessionUpdate: input ? "tool_call" : "tool_call_update",
    toolCallId,
    status,
    ...(input && { kind: "read", rawInput: { Path: path } }),
  });
  const f = fake({}, [
    { phase: "session/load", update: update("loaded", "completed", true) },
    {
      phase: "session/prompt",
      sessionId: "other-session",
      update: update("foreign", "completed", true),
    },
    { phase: "session/prompt", update: update("loaded", "completed") },
    { phase: "session/prompt", update: update("failed", "in_progress", true) },
    { phase: "session/prompt", update: update("failed", "failed") },
    { phase: "session/prompt", update: update("failed", "completed") },
    {
      phase: "session/prompt",
      update: update("completed", "in_progress", true),
    },
    { phase: "session/prompt", update: update("completed", "completed") },
    {
      phase: "session/prompt",
      update: update("sample", "completed", true, "sample.jpg"),
    },
  ]);
  const events = [];
  await runAcp(
    { ...options, session: id, videoRead: true },
    "current",
    (event) => events.push(event),
    f.launch,
  );
  assert.deepEqual(
    events.filter(({ event }) => event === "media_read_completed"),
    [
      { event: "media_read_completed", conversation_id: id, path: file },
      {
        event: "media_read_completed",
        conversation_id: id,
        path: "sample.jpg",
      },
    ],
  );
});

test("ACP group turns specify registered routes even if native read and send names are absent", async () => {
  for (const session of [undefined, id]) {
    const f = fake();
    await runAcp(
      {
        ...options,
        session,
        bridgeTools: true,
        groupToolNames: ["conversation_read", "qq_send", "qq_draft"],
      },
      "Current group input with readGap.",
      () => {},
      f.launch,
    );
    const text = f.calls.at(-1).params.prompt[0].text;
    assert.match(
      text,
      /mcp_qq-agents_qq_tool_call with name="conversation_read"/,
    );
    assert.match(
      text,
      /mcp_qq-agents_qq_reply_call with name set to qq_send or qq_draft/,
    );
    assert.match(text, /argumentsJson/);
    assert.match(text, /readGap/);
    assert.match(text, /before reporting.*unavailable/);
    assert.doesNotMatch(text, /qq_reply_call if listed|qq_send_burst/);
    assert.match(text, /Current group input with readGap\./);
    if (session) assert.equal(f.calls[1].params.sessionId, session);
  }
});

test("ACP group turn with only read access gives no reply route", async () => {
  const f = fake();
  await runAcp(
    {
      ...options,
      session: id,
      bridgeTools: true,
      groupToolNames: ["conversation_read"],
    },
    "Current group input.",
    () => {},
    f.launch,
  );
  const text = f.calls.at(-1).params.prompt[0].text;
  assert.match(
    text,
    /mcp_qq-agents_qq_tool_call with name="conversation_read"/,
  );
  assert.doesNotMatch(text, /qq_reply_call|qq_send/);
});

test("ACP submits all desktop JPEGs as native input in the same bridge turn", async () => {
  const f = fake();
  const events = [];
  const image = { type: "image", mimeType: "image/jpeg", data: "AQID" };
  const second = { type: "image", mimeType: "image/jpeg", data: "BAUG" };
  const content = [image, { type: "text", text: "Second display" }, second];
  let takes = 0;
  await runAcp(
    { ...options, desktop: true, desktopScreen: true },
    "capture the fixture",
    (event) => events.push(event),
    f.launch,
    [],
    async () => {
      takes++;
      if (takes === 2) return null;
      assert.equal(
        f.calls.filter(({ method }) => method === "session/prompt").length,
        1,
      );
      return { content, receiptId: "a".repeat(32) };
    },
    async (receiptId) => {
      assert.equal(receiptId, "a".repeat(32));
    },
  );
  const prompts = f.calls.filter(({ method }) => method === "session/prompt");
  assert.equal(takes, 2);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].params.sessionId, prompts[1].params.sessionId);
  assert.deepEqual(prompts[1].params.prompt.slice(1), content);
  assert.equal(events.filter(({ event }) => event === "result").length, 1);
});
test("ACP never acknowledges an image when its native prompt fails", async () => {
  let acknowledgements = 0;
  const f = fake({
    "session/prompt": (_msg, calls) => ({
      stopReason:
        calls.filter(({ method }) => method === "session/prompt").length === 1
          ? "end_turn"
          : "cancelled",
    }),
  });
  await assert.rejects(
    runAcp(
      { ...options, desktop: true, desktopScreen: true },
      "capture",
      () => {},
      f.launch,
      [],
      async () => ({
        content: [{ type: "image", mimeType: "image/jpeg", data: "AQID" }],
        receiptId: "a".repeat(32),
      }),
      async () => {
        acknowledgements++;
      },
    ),
    /ANTIGRAVITY_ACP_CANCELLED/,
  );
  assert.equal(acknowledgements, 0);
});
test("ACP ignores a mismatched native prompt response for the captured frame", async () => {
  let acknowledgements = 0;
  const f = fake({
    "session/prompt": (_msg, calls) =>
      calls.filter(({ method }) => method === "session/prompt").length === 1
        ? { stopReason: "end_turn" }
        : JSON.stringify({
            jsonrpc: "2.0",
            id: 999,
            result: { stopReason: "end_turn" },
          }),
  });
  await assert.rejects(
    runAcp(
      { ...options, desktop: true, desktopScreen: true },
      "capture",
      () => {},
      f.launch,
      [],
      async () => ({
        content: [{ type: "image", mimeType: "image/jpeg", data: "AQID" }],
        receiptId: "a".repeat(32),
      }),
      async () => {
        acknowledgements++;
      },
    ),
    /ANTIGRAVITY_PROTOCOL_ERROR/,
  );
  assert.equal(acknowledgements, 0);
});
test("ACP video uses the direct tool with a single native prompt", async () => {
  const f = fake();
  await runAcp({ ...options, videoRead: true }, "watch", () => {}, f.launch);
  const prompts = f.calls.filter(({ method }) => method === "session/prompt");
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].params.prompt[0].text, /mcp_qq-agents_video_read/);
  assert.match(prompts[0].params.prompt[0].text, /read_file with Path/);
});

test("ACP resumes with a current tool route when a native alias is unavailable", async () => {
  const f = fake();
  await runAcp(
    { ...options, session: id, bridgeTools: true },
    "send with qq_send",
    () => {},
    f.launch,
  );
  const [{ text }] = f.calls.at(-1).params.prompt;
  assert.match(text, /if it is listed for this turn/i);
  assert.match(text, /unknown tool.*before execution/i);
  assert.match(
    text,
    /mcp_qq-agents_qq_tool_call.*name.*logical.*argumentsJson/i,
  );
  assert.doesNotMatch(text, /call_mcp_tool/);
  assert.match(text, /same requestId/);
  assert.match(text, /tool errors from earlier turns do not determine/i);
  assert(text.endsWith("\n\nsend with qq_send"));
});
for (const [name, overrides] of Object.entries({
  missingVision: { initialize: { protocolVersion: 1, agentCapabilities: {} } },
  malformed: { "session/prompt": "not json" },
  missingResult: { "session/prompt": '{"jsonrpc":"2.0","id":5,"result":null}' },
  cancelled: { "session/prompt": { stopReason: "cancelled" } },
  refusedModel: {
    "session/set_model": {
      error: { code: -1, message: "private provider detail" },
    },
  },
}))
  test(`ACP fails closed for ${name} without a success terminal`, async () => {
    const f = fake(overrides),
      events = [];
    await assert.rejects(
      runAcp(options, "prompt", (e) => events.push(e), f.launch),
      new RegExp(
        name === "cancelled"
          ? "^Error: ANTIGRAVITY_ACP_CANCELLED$"
          : "^Error: ANTIGRAVITY_PROTOCOL_ERROR$",
      ),
    );
    assert(!events.some((e) => e.event === "result"));
    assert(f.killed());
  });
test("ACP returns a scoped native path and preserves frame metadata", async (t) => {
  const media = new AntigravityMedia(undefined, true);
  t.after(() => media.close());
  const content = [
    { type: "text", text: '{"sampled":true,"frame":2}' },
    {
      type: "image",
      mimeType: "image/png",
      data: colorGrid(["blue", "red", "yellow", "green"]).toString("base64"),
    },
  ];
  const project = (value) => media.fromTool(value, AbortSignal.timeout(5000));
  const result = await project({ content });
  assert.deepEqual(result.content[0], content[0]);
  const [grant] = media.catalog();
  assert.match(result.content[1].text, /native read_file with Path=/);
  assert(result.content[1].text.includes(JSON.stringify(grant.path)));
  assert.equal(fs.readFileSync(grant.path).toString("base64"), content[1].data);
  await assert.rejects(
    () => project({ content, [mediaLease]: () => false }),
    /ANTIGRAVITY_TURN_INACTIVE/,
  );
  await assert.rejects(
    () => project({ content: [...Array(13)].map(() => content[1]) }),
    /ANTIGRAVITY_MEDIA_LIMIT/,
  );
  await assert.rejects(
    () => project({ content: [{ ...content[1], mimeType: "image/jpeg" }] }),
    /ANTIGRAVITY_MEDIA_FORMAT/,
  );
  media.close();
  await assert.rejects(() => project({ content }), /ANTIGRAVITY_TURN_INACTIVE/);
});
function nativeVideoFixture(size, open) {
  return {
    content: [{ type: "text", text: "generated video" }],
    [videoOriginal]: {
      kind: "video",
      mimeType: "video/mp4",
      identity: Symbol(),
      size,
      open,
      dispose() {},
    },
  };
}

test("an interrupted native copy releases budget without reusing a published image name", async (t) => {
  const media = new AntigravityMedia(temp(t), true);
  t.after(() => media.close());
  const controller = new AbortController();
  const stream = new PassThrough();
  const interrupted = assert.rejects(
    media.fromTool(
      nativeVideoFixture(1024, () => stream),
      controller.signal,
    ),
    { name: "AbortError" },
  );
  const bytes = colorGrid(["blue", "red", "yellow", "green"]);
  const png = {
    content: [
      { type: "image", mimeType: "image/png", data: bytes.toString("base64") },
    ],
  };
  const signal = AbortSignal.timeout(10_000);
  await media.fromTool(png, signal);
  assert.equal(path.basename(media.catalog()[0].path), "image-2.png");
  assert.equal(media.bytes, 1024 + bytes.length);

  controller.abort();
  await interrupted;
  assert.equal(media.delivered, 1);
  assert.equal(media.bytes, bytes.length);
  assert.deepEqual(fs.readdirSync(media.directory), ["image-2.png"]);

  await media.fromTool(png, signal);
  assert.deepEqual(
    media.catalog().map(({ path: file }) => path.basename(file)),
    ["image-2.png", "image-3.png"],
  );
  assert.equal(media.delivered, 2);
  assert.equal(media.bytes, 2 * bytes.length);
});

test("ACP can register two 35 MiB videos while retaining turn and per-video limits", async (t) => {
  const media = new AntigravityMedia(temp(t), true);
  t.after(() => media.close());
  const MiB = 1024 * 1024;
  const chunk = Buffer.alloc(64 * 1024);
  const clipBytes = 35 * MiB;
  const clip = () =>
    nativeVideoFixture(clipBytes, () =>
      Readable.from(
        (function* () {
          for (let i = 0; i < clipBytes / chunk.length; i++) yield chunk;
        })(),
      ),
    );
  const signal = AbortSignal.timeout(20_000);
  await Promise.all([
    media.fromTool(clip(), signal),
    media.fromTool(clip(), signal),
  ]);
  assert.deepEqual(
    media.catalog().map(({ bytes }) => bytes),
    [clipBytes, clipBytes],
  );
  assert.equal(media.bytes, 2 * clipBytes);
  const unopened = () => assert.fail("A rejected asset must not open a stream");
  await assert.rejects(
    media.fromTool(
      nativeVideoFixture(mediaLimits.nativeVideoBytes + 1, unopened),
      signal,
    ),
    /ANTIGRAVITY_MEDIA_LIMIT/,
  );

  const controller = new AbortController();
  const pending = assert.rejects(
    media.fromTool(
      nativeVideoFixture(mediaLimits.nativeVideoBytes, () => new PassThrough()),
      controller.signal,
    ),
    { name: "AbortError" },
  );
  assert.equal(media.bytes, 120 * MiB);
  await assert.rejects(
    media.fromTool(
      nativeVideoFixture(
        mediaLimits.antigravityTurnBytes - media.bytes + 1,
        unopened,
      ),
      signal,
    ),
    /ANTIGRAVITY_MEDIA_LIMIT/,
  );
  controller.abort();
  await pending;
  assert.equal(media.bytes, 2 * clipBytes);
  assert.equal(media.delivered, 2);
});

test("ACP is the Antigravity default and preserves explicit protocol choices", () => {
  const config = {
    version: 1,
    mode: "isolated",
    agents: [],
    connections: [],
    backends: [{ id: "probe", type: "antigravity", label: "Probe" }],
  };
  assert.equal(validateConfig(config).backends[0].cliProtocol, "acp");
  assert.equal(
    validateConfig({
      ...config,
      backends: [{ ...config.backends[0], cliProtocol: "headless" }],
    }).backends[0].cliProtocol,
    "headless",
  );
  assert.equal(
    validateConfig({
      ...config,
      backends: [{ ...config.backends[0], cliProtocol: "acp" }],
    }).backends[0].cliProtocol,
    "acp",
  );
  assert.throws(() =>
    validateConfig({
      ...config,
      backends: [{ ...config.backends[0], type: "codex", cliProtocol: "acp" }],
    }),
  );
});

test("ACP classifies provider rejection without copying provider diagnostics", async () => {
  for (const [method, error, expected] of [
    [
      "session/prompt",
      { code: -32603, data: { status: 401 }, message: "invalid session token" },
      "AUTHENTICATION",
    ],
    [
      "session/prompt",
      { code: -32603, data: { status: 413 }, message: "private details" },
      "PAYLOAD_TOO_LARGE",
    ],
    [
      "session/prompt",
      { code: -32603, data: { status: 429 }, message: "private details" },
      "RATE_LIMIT",
    ],
    [
      "session/load",
      { code: -32602, message: "unknown session id private details" },
      "SESSION_UNAVAILABLE",
    ],
  ]) {
    const launch = fake({ [method]: { error } }).launch;
    await assert.rejects(
      runAcp({ ...options, session: id }, "synthetic test", () => {}, launch),
      { message: "ANTIGRAVITY_ACP_" + expected },
    );
  }
});

test("ACP resumes after a local pre-input rejection and clears a missing or invalid native session", async (t) => {
  const backend = new AntigravityBackend(
    {
      type: "antigravity",
      id: "probe",
      model: "synthetic",
      cliProtocol: "acp",
    },
    { id: "probe" },
    {
      root: temp(t),
      spawn: (_command, _args, options) =>
        spawn(
          process.execPath,
          [
            "-e",
            `process.stdin.resume();
        process.stdin.on("end", () => {
          if (${JSON.stringify(code)}) {
            process.stderr.write(${JSON.stringify(code)} + "\\n");
            process.exitCode = 1;
            return;
          }
          for (const row of ${JSON.stringify([
            { event: "init", conversation_id: id },
            {
              event: "step_update",
              step_update: {
                conversation_id: id,
                step_type: "agent_response",
                step_index: 0,
                state: "DONE",
              },
            },
            {
              event: "result",
              result: { conversation_id: id, status: "SUCCESS" },
            },
          ])}) console.log(JSON.stringify(row));
        });`,
          ],
          options,
        ),
    },
  );
  t.after(() => backend.close());
  let code, session;
  const params = {
    conversation: "private:10000",
    prompt: "synthetic",
    tools: [],
    callTool: () => {
      throw Error("UNEXPECTED_TOOL");
    },
    signal: AbortSignal.timeout(5000),
    saveSession: (value) => {
      session = value;
    },
  };
  await backend.run(params);
  assert.equal(session.id, id);
  const conversations = path.join(backend.profile, "cli", "conversations");
  fs.mkdirSync(conversations, { recursive: true });
  fs.writeFileSync(path.join(conversations, id + ".db"), "");
  const saved = session;
  const refusal = Error("SUBMISSION_FENCE_REJECTED");
  await assert.rejects(
    backend.run({
      ...params,
      session: saved,
      beforeInputSubmitted: async () => {
        throw refusal;
      },
    }),
    (error) =>
      error instanceof SessionPreparationFailure && error.cause === refusal,
  );
  assert.equal(session, saved);
  await backend.run({ ...params, session });
  assert.equal(session.id, id);

  code = "ANTIGRAVITY_ACP_RATE_LIMIT";
  await assert.rejects(backend.run({ ...params, session }), {
    code,
    category: "rate-limit",
    sessionReusable: true,
  });
  assert.equal(session.id, id);
  code = "ANTIGRAVITY_ACP_SESSION_UNAVAILABLE";
  await assert.rejects(backend.run({ ...params, session }), { message: code });
  assert.equal(session, null);

  code = undefined;
  await backend.run(params);
  assert.equal(session.id, id);
  code = "ANTIGRAVITY_PROTOCOL_ERROR";
  await assert.rejects(backend.run({ ...params, session }), (error) => {
    assert.equal(error.message, code);
    assert.equal(error.code, undefined);
    return true;
  });
  assert.equal(session, null);
});

test("Runtime.wake preserves an unsubmitted ACP turn and resumes the persisted session", async (t) => {
  const cfg = config(1);
  cfg.agents[0].contextPolicy.capacityTokens = 131072;
  cfg.backends = [
    {
      id: "fixture",
      label: "Synthetic",
      type: "antigravity",
      model: "synthetic",
      cliProtocol: "acp",
    },
  ];
  const f = fixture(t, { cfg });
  const trace = path.join(f.root, "acp-inputs.ndjson");
  const bridge = new URL(
    "../src/backends/antigravity-acp.mjs",
    import.meta.url,
  );
  const nativeFixture = String.raw`
    import fs from "node:fs";
    import path from "node:path";
    import { EventEmitter } from "node:events";
    import { PassThrough, Readable, Writable } from "node:stream";
    import { runAcp } from ${JSON.stringify(bridge.href)};
    const id = ${JSON.stringify(id)};
    const options = JSON.parse(process.argv[1]);
    const fake = ${fake.toString()};
    const provider = fake({
      "session/new": () => {
        const folder = path.join(options.profile, "cli", "conversations");
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(path.join(folder, id + ".db"), "");
        return { sessionId: id };
      },
    });
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    const {message} = JSON.parse(input);
    await runAcp(options, message.content,
      (event) => console.log(JSON.stringify(event)), provider.launch, message.inputImages);
    const calls = provider.calls
      .filter(({ method }) => ["session/new", "session/load", "session/prompt"].includes(method))
      .map(({ method, params }) => ({ method, sessionId: params.sessionId }));
    fs.appendFileSync(process.argv[2], JSON.stringify(calls) + "\n");
  `;
  const backend = new AntigravityBackend(
    {
      id: "fixture",
      type: "antigravity",
      model: "synthetic",
      cliProtocol: "acp",
    },
    { id: "agent-0" },
    {
      root: temp(t),
      spawn: (node, args, options) =>
        spawn(
          node,
          ["--input-type=module", "-e", nativeFixture, args[1], trace],
          options,
        ),
    },
  );
  f.runtime.backends.set("agent-0", backend);
  const mem = f.store.bind("agent-0");
  const chat = "private:30000";
  const wake = () => f.runtime.wake("agent-0", chat);
  const nativeInputs = () =>
    fs.readFileSync(trace, "utf8").trim().split("\n").map(JSON.parse);
  const first = await wake();
  const firstState = mem.state(chat);
  const saved = firstState.session;
  assert.equal(
    saved?.id,
    id,
    JSON.stringify({ status: first.status, lifecycle: firstState.lifecycle }),
  );
  assert.deepEqual(nativeInputs(), [
    [{ method: "session/new" }, { method: "session/prompt", sessionId: id }],
  ]);

  const run = backend.run.bind(backend);
  const refusal = Error("SYNTHETIC_PRE_SUBMISSION_FAILURE");
  let observedFailure,
    bound,
    submitted = false;
  const replacement = t.mock.method(backend, "run", async (params) => {
    bound = params.session;
    try {
      return await run({
        ...params,
        beforeInputSubmitted() {
          throw refusal;
        },
        onInputSubmitted() {
          submitted = true;
          params.onInputSubmitted?.();
        },
      });
    } catch (error) {
      observedFailure = error;
      throw error;
    }
  });
  assert.equal((await wake()).status, "failed");
  replacement.mock.restore();
  assert.deepEqual(bound, saved);
  const failed = mem.state(chat);
  assert.deepEqual(failed.session, saved);
  assert(observedFailure instanceof SessionPreparationFailure);
  assert.equal(observedFailure.cause, refusal);
  assert.equal(submitted, false);
  assert.equal(
    mem.identity.get("model_turns", failed.lastTurnId).inputStage,
    "not-submitted",
  );
  assert.equal(nativeInputs().length, 1);

  await wake();
  assert.deepEqual(nativeInputs()[1], [
    { method: "session/load", sessionId: id },
    { method: "session/prompt", sessionId: id },
  ]);
  assert.equal(mem.state(chat).session.id, saved.id);
});

test("ACP pre-registers permitted reply and video tools in the native catalogue", async (t) => {
  const root = temp(t);
  const backend = new AntigravityBackend(
    { type: "antigravity", cliProtocol: "acp", toolServers: [] },
    { id: "probe" },
    { root },
  );
  t.after(() => backend.close());
  const media = new AntigravityMedia(undefined, true);
  const custom = path.join(root, ".agents");
  const agents = path.join(custom, "agents");
  fs.mkdirSync(agents, { recursive: true });
  const params = {
    tools: [
      "qq_send",
      "qq_draft",
      "qq_delivery_status",
      "board_read",
      "video_read",
    ].map((name) => ({ name, inputSchema: { type: "object" } })),
  };
  const workspace = { workspace: root, custom, agents };
  const check = () => {
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(custom, "mcp_config.json"), "utf8")),
      { mcpServers: {} },
    );
    const guide = fs.readFileSync(path.join(agents, "qq-agents.md"), "utf8");
    assert.match(
      guide,
      /use the native MCP tool if it is listed for this turn/i,
    );
    assert.match(guide, /qq_reply_call.*argumentsJson/);
    assert.match(guide, /For video_read, use mcp_qq-agents_video_read/);
    assert.match(guide, /mcp_qq-agents_qq_tool_call/);
    assert.equal(
      guide.match(/call native read_file \(Path\) separately/g)?.length,
      1,
    );
    assert.doesNotMatch(guide, /call_mcp_tool/);
  };
  const putLegacyMcp = () =>
    fs.writeFileSync(
      path.join(custom, "mcp_config.json"),
      JSON.stringify({ mcpServers: { "qq-agents": { command: "synthetic" } } }),
    );
  putLegacyMcp();
  backend.configure(params, workspace, media);
  check();
  putLegacyMcp();
  backend.configure({ ...params, session: { id } }, workspace, media);
  check();
});

test("ACP native MCP aliases require exact server, tool and active catalogue", () => {
  const input = { toolCall: { name: "mcp_qq-agents_probe_image", args: {} } };
  const catalogue = {
    tools: [{ name: "probe_image" }],
    images: [],
    nativeMcp: true,
  };
  assert.equal(antigravityHookAllowed(input, catalogue), true);
  for (const denied of [
    { ...catalogue, nativeMcp: false },
    { ...catalogue, tools: [] },
  ])
    assert.equal(antigravityHookAllowed(input, denied), false);
  for (const name of [
    "mcp_other_probe_image",
    "mcp_qq-agents_probe_image_extra",
    "read_file",
    "run_command",
  ])
    assert.equal(
      antigravityHookAllowed({ toolCall: { name, args: {} } }, catalogue),
      false,
    );
});

test("ACP prompt includes labelled images directly without filesystem reads", async () => {
  const f = fake();
  await runAcp(options, "look", () => {}, f.launch, [
    {
      eventId: "fixture",
      index: 0,
      label: "picture",
      mimeType: "image/png",
      data: "cGl4ZWxz",
    },
  ]);
  assert.deepEqual(f.calls.at(-1).params.prompt, [
    { type: "text", text: "look" },
    { type: "text", text: "picture" },
    { type: "image", mimeType: "image/png", data: "cGl4ZWxz" },
  ]);
});
