import { randomUUID } from "node:crypto";
import { Runtime } from "../src/core/runtime.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { createDesktopRoomHost } from "../src/home/desktop-host.mjs";
import { PORCH } from "../src/gaia/resident-signals.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  OpenAIBackend,
  FALLBACK_CONTEXT_WINDOW,
} from "../src/backends/openai.mjs";
import {
  BackendRegistry,
  backendCapabilities,
} from "../src/backends/index.mjs";
import {
  BackendTurnFailure,
  runWithRecovery,
} from "../src/backends/turn-failure.mjs";
import { mediaLease, privateTurnResult } from "../src/tools/media-lease.mjs";
import { ConfigStore, validateConfig } from "../src/core/config.mjs";
import {
  FakeTransport,
  fixture,
  config,
  raw,
  settle,
  temp,
} from "./helpers.mjs";

const reply = (
  message,
  usage = { prompt_tokens: 100, completion_tokens: 20 },
) =>
  new Response(JSON.stringify({ choices: [{ message }], usage }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const status = (code, body = {}) =>
  new Response(JSON.stringify(body), { status: code });
const call = (id, name, args) => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});
// A scripted Chat Completions server; each entry answers one request.
function scripted(responses) {
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({
      url,
      init,
      body: init.body ? JSON.parse(init.body) : undefined,
    });
    const next = responses.shift();
    if (!next) throw Error("unexpected request");
    return typeof next === "function" ? next(init) : next;
  };
  return { fetch, requests };
}
const backendConfig = (extra = {}) => ({
  id: "api",
  type: "openai",
  label: "API",
  baseUrl: "https://api.example.test/v1/",
  apiKeyEnv: "QQ_TEST_OPENAI_KEY",
  model: "fixture-model",
  effort: "high",
  contextWindow: 128000,
  toolServers: [],
  ...extra,
});
const tools = [
  {
    name: "qq_send",
    description: "send",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
  },
];
function params(overrides = {}) {
  const saved = [];
  return {
    saved,
    value: {
      prompt: "新消息",
      instructions: "你是角色 A",
      signal: new AbortController().signal,
      tools,
      callTool: async () => ({ ok: true }),
      session: null,
      saveSession: (s) => saved.push(s),
      ...overrides,
    },
  };
}

for (const outcome of ["accepted", "malformed", "revoked"]) {
  test(`OpenAI tool output evidence follows the submitted text when completion is ${outcome}`, async (t) => {
    process.env.QQ_TEST_OPENAI_KEY = "fixture-key-value-0000";
    t.after(() => delete process.env.QQ_TEST_OPENAI_KEY);
    const commits = [];
    let lease = true;
    const payload = { input: '甲 "乙"' };
    const server = scripted([
      reply({
        content: null,
        tool_calls: [
          call("read", "qq_send", { text: "read" }),
          ...(outcome === "revoked"
            ? [call("revoke", "qq_send", { text: "revoke" })]
            : []),
        ],
      }),
      (init) => {
        assert.deepEqual(commits, []);
        const body = JSON.parse(init.body);
        const sent = body.messages.find((m) => m.tool_call_id === "read");
        if (outcome === "revoked") {
          assert.match(sent.content, /授权或版本已失效/);
          assert.doesNotMatch(sent.content, /甲/);
        } else {
          assert.deepEqual(JSON.parse(sent.content), payload);
        }
        return outcome === "malformed"
          ? status(200, { choices: [{ message: {} }] })
          : reply({ content: "完成" });
      },
    ]);
    const backend = new OpenAIBackend(
      backendConfig(),
      { id: "agent-a" },
      {
        root: temp(t),
        fetch: server.fetch,
      },
    );
    const p = params({
      callTool: async (_name, args) => {
        if (args.text === "revoke") {
          lease = false;
          return { revoked: true };
        }
        return { ...payload, [mediaLease]: () => lease };
      },
      finalizeToolOutput: async (original, { encode, maxBytes }) => {
        assert.equal(maxBytes, 65536);
        const { wire, text } = await encode(original);
        assert.equal(text, wire.tool.content);
        return { wire, ...(original.input ? { receipt: "proof" } : {}) };
      },
      commitToolOutput: (receipt, text) => commits.push({ receipt, text }),
    });
    if (outcome === "malformed") await assert.rejects(backend.run(p.value));
    else await backend.run(p.value);
    const sent = server.requests[1].body.messages.find(
      (m) => m.tool_call_id === "read",
    );
    assert.deepEqual(
      commits,
      outcome === "accepted" ? [{ receipt: "proof", text: sent.content }] : [],
    );
  });
}

test("OpenAI-compatible backend runs the tool loop in process and keeps history locally", async (t) => {
  process.env.QQ_TEST_OPENAI_KEY = "fixture-key-value-0000";
  t.after(() => delete process.env.QQ_TEST_OPENAI_KEY);
  const root = temp(t);
  const server = scripted([
    reply({
      content: null,
      tool_calls: [call("c1", "qq_send", { text: "你好" })],
    }),
    reply({ content: "完成" }),
  ]);
  const backend = new OpenAIBackend(
    backendConfig(),
    { id: "agent-a" },
    {
      root,
      fetch: server.fetch,
    },
  );
  const toolCalls = [],
    usage = [],
    turns = [];
  const p = params({
    callTool: async (name, args) => {
      toolCalls.push({ name, args });
      return { delivered: true };
    },
    onUsage: (u) => usage.push(u),
    onBackendTurn: (r) => turns.push(r),
  });
  await backend.run(p.value);

  assert.deepEqual(toolCalls, [{ name: "qq_send", args: { text: "你好" } }]);
  assert.equal(server.requests.length, 2);
  const first = server.requests[0];
  assert.equal(first.url, "https://api.example.test/v1/chat/completions");
  assert.equal(
    first.init.headers.authorization,
    "Bearer fixture-key-value-0000",
  );
  assert.equal(first.init.redirect, "error");
  assert.equal(first.body.model, "fixture-model");
  assert.equal(first.body.reasoning_effort, undefined);
  assert.deepEqual(
    first.body.tools[0].function.parameters,
    tools[0].inputSchema,
  );
  assert.equal(first.body.messages[0].role, "system");
  assert.match(first.body.messages[0].content, /你是角色 A/);
  assert.deepEqual(first.body.messages[1], { role: "user", content: "新消息" });
  const second = server.requests[1].body.messages;
  assert.deepEqual(second.at(-1), {
    role: "tool",
    tool_call_id: "c1",
    content: JSON.stringify({ delivered: true }),
  });

  assert.equal(p.saved.length, 1);
  const session = p.saved[0];
  assert.equal(session.backend, "openai");
  assert.equal(session.signature, backend.sessionSignature(tools));
  const file = path.join(
    root,
    "openai",
    "agent-a",
    "sessions",
    session.id + ".json",
  );
  // Windows has no POSIX permission bits to check.
  if (process.platform !== "win32")
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(
    stored.messages.map((m) => m.role),
    ["system", "user", "assistant", "tool", "assistant"],
  );
  assert.ok(!fs.readFileSync(file, "utf8").includes("fixture-key-value"));
  assert.equal(turns.length, 1);
  assert.equal(usage.at(-1).source, "measured");
  assert.equal(usage.at(-1).contextTokens, 120);
  assert.equal(usage.at(-1).capacityTokens, 128000);

  // The next turn continues the same local history without a new system prompt.
  server.requests.length = 0;
  const later = scripted([reply({ content: "收到" })]);
  backend.fetch = later.fetch;
  const q = params({ session, prompt: "第二条" });
  await backend.run(q.value);
  assert.equal(q.saved.length, 0);
  const messages = later.requests[0].body.messages;
  assert.equal(messages.filter((m) => m.role === "system").length, 1);
  assert.deepEqual(messages.at(-1), { role: "user", content: "第二条" });
});

test("tool results degrade images and audio unless the model accepts images", async (t) => {
  const image = {
    content: [
      { type: "text", text: "图片元数据" },
      { type: "image", mimeType: "image/png", data: "AAAA" },
      { type: "audio", mimeType: "audio/wav", data: "BBBB" },
    ],
  };
  for (const vision of [false, true]) {
    const server = scripted([
      reply({ content: null, tool_calls: [call("c1", "sticker_read", {})] }),
      reply({ content: "看完了" }),
    ]);
    const backend = new OpenAIBackend(
      backendConfig({ apiKeyEnv: undefined, vision }),
      { id: "agent-a" },
      { root: temp(t), fetch: server.fetch },
    );
    await backend.run(params({ callTool: async () => image }).value);
    const messages = server.requests[1].body.messages;
    const tool = messages.find((m) => m.role === "tool");
    assert.match(tool.content, /图片元数据/);
    assert.match(tool.content, /没有转录/);
    assert.equal(server.requests[0].init.headers.authorization, undefined);
    if (vision) {
      const last = messages.at(-1);
      assert.equal(last.role, "user");
      assert.equal(last.content[1].image_url.url, "data:image/png;base64,AAAA");
    } else {
      assert.match(tool.content, /没有看到画面/);
      assert.equal(messages.at(-1).role, "tool");
    }
  }
});

test("images from several tool calls follow every tool response", async (t) => {
  const server = scripted([
    reply({
      content: null,
      tool_calls: [
        call("a", "sticker_read", { n: 1 }),
        call("b", "sticker_read", { n: 2 }),
      ],
    }),
    reply({ content: "看完了" }),
  ]);
  const backend = new OpenAIBackend(
    backendConfig({ apiKeyEnv: undefined, vision: true }),
    { id: "agent-a" },
    { root: temp(t), fetch: server.fetch },
  );
  await backend.run(
    params({
      callTool: async (name, args) => ({
        content: [
          { type: "image", mimeType: "image/png", data: "IMG" + args.n },
        ],
      }),
    }).value,
  );
  const messages = server.requests[1].body.messages.slice(2);
  // Every pending call is answered before any user message.
  assert.deepEqual(
    messages.map((m) => m.role + (m.tool_call_id ? ":" + m.tool_call_id : "")),
    ["assistant", "tool:a", "tool:b", "user"],
  );
  assert.deepEqual(
    messages[3].content
      .filter((c) => c.type === "image_url")
      .map((c) => c.image_url.url),
    ["data:image/png;base64,IMG1", "data:image/png;base64,IMG2"],
  );
});

test("an image is sent once, then the history keeps only a note", async (t) => {
  const server = scripted([
    reply({ content: null, tool_calls: [call("a", "sticker_read", {})] }),
    reply({ content: null, tool_calls: [call("b", "qq_send", {})] }),
    reply({ content: "看完了" }),
  ]);
  const root = temp(t);
  const backend = new OpenAIBackend(
    backendConfig({ apiKeyEnv: undefined, vision: true }),
    { id: "agent-a" },
    { root, fetch: server.fetch },
  );
  const p = params({
    callTool: async (name) =>
      name === "sticker_read"
        ? { content: [{ type: "image", mimeType: "image/png", data: "IMG1" }] }
        : { ok: true },
  });
  await backend.run(p.value);
  const sent = (i) => JSON.stringify(server.requests[i].body.messages);
  assert.equal(sent(0).includes("IMG1"), false);
  assert.equal(sent(1).includes("data:image/png;base64,IMG1"), true);
  assert.equal(sent(2).includes("IMG1"), false, "not resent");
  assert.match(sent(2), /图片已在本会话中看过/);
  const file = path.join(
    root,
    "openai",
    "agent-a",
    "sessions",
    p.saved[0].id + ".json",
  );
  assert.equal(fs.readFileSync(file, "utf8").includes("IMG1"), false);
});

test("a private desktop result reaches only this inference, and its reply cannot publish or resume", async (t) => {
  const publish = call("say", "gaia_say", { text: "花开了" });
  let published = 0;
  const server = scripted([
    reply({
      tool_calls: [publish, call("observe", "desktop_screen_view", {})],
    }),
    reply({
      content: "derived-window-text",
      tool_calls: [call("send", "gaia_say", { text: "derived-window-text" })],
    }),
    ({ body }) => {
      const previous = JSON.parse(body).messages.at(-2);
      return previous.role === "assistant" && !previous.tool_calls
        ? reply({ content: "继续在花园生活" })
        : reply({ tool_calls: [publish] });
    },
    reply({ content: "完成" }),
  ]);
  const backend = new OpenAIBackend(
    backendConfig({ apiKeyEnv: undefined, vision: true }),
    { id: "resident" },
    { root: temp(t), fetch: server.fetch },
  );
  const p = params({
    callTool: async (name) => {
      if (name === "gaia_say") return { published: ++published };
      assert.equal(name, "desktop_screen_view");
      return {
        [privateTurnResult]: true,
        [mediaLease]: () => true,
        content: [
          { type: "text", text: "restricted-window-title" },
          { type: "image", mimeType: "image/png", data: "SCREENFRAME" },
        ],
      };
    },
  });
  await backend.run(p.value);
  assert.match(JSON.stringify(server.requests[1].body.messages), /SCREENFRAME/);
  assert.equal(server.requests[1].body.tools, undefined);
  const history = fs.readFileSync(backend.file(p.saved[0].id), "utf8");
  assert.doesNotMatch(history, /SCREENFRAME|restricted-window|derived-window/);
  await backend.run({
    ...p.value,
    session: p.saved[0],
    prompt: "在花园听到一句话",
  });
  assert.equal(published, 1);
  const resumed = server.requests[2].body.messages;
  assert.deepEqual(
    resumed.map((m) => m.role),
    ["system", "user", "assistant", "tool", "assistant", "user"],
  );
  assert.deepEqual(resumed[2].tool_calls, [publish]);
  assert.equal(resumed[3].tool_call_id, publish.id);
  assert.match(resumed[3].content, /"published":1/);
  assert.doesNotMatch(
    JSON.stringify(resumed),
    /SCREENFRAME|restricted-window|derived-window/,
  );
});

test("private mail uses an unretained OpenAI inference and leaves the public session byte-identical", async (t) => {
  const server = scripted([
    reply({ content: "public history" }),
    reply({
      tool_calls: [
        call("mail", "desktop_role_mail_send", {
          action: "send",
          requestId: "private",
          text: "private reply body",
        }),
      ],
    }),
    reply({ content: "private draft response" }),
    reply({ content: "ordinary later" }),
  ]);
  const backend = new OpenAIBackend(
    backendConfig({ apiKeyEnv: undefined }),
    { id: "resident" },
    { root: temp(t), fetch: server.fetch },
  );
  const ordinary = params();
  await backend.run(ordinary.value);
  const [session] = ordinary.saved;
  const contents = () => fs.readFileSync(backend.file(session.id), "utf8");
  const before = contents();
  const sent = [];
  const mail = params({
    privateMail: true,
    prompt: "private incoming body",
    tools: [
      { name: "desktop_role_mail_send", inputSchema: { type: "object" } },
    ],
    callTool: async (name, args) => {
      sent.push({ name, args });
      return { status: "queued" };
    },
  });
  await backend.run(mail.value);
  assert.deepEqual(mail.saved, []);
  assert.deepEqual(sent, [
    {
      name: "desktop_role_mail_send",
      args: {
        action: "send",
        requestId: "private",
        text: "private reply body",
      },
    },
  ]);
  assert.equal(contents(), before);
  assert.equal(
    fs.readdirSync(path.dirname(backend.file(session.id))).length,
    1,
  );
  for (const request of server.requests.slice(1, 3))
    assert.equal(request.body.store, false);
  assert.doesNotMatch(
    JSON.stringify(server.requests[1].body.messages),
    /public history/,
  );
  await backend.run({
    ...ordinary.value,
    session,
    prompt: "continue ordinary",
  });
  assert.match(
    JSON.stringify(server.requests[3].body.messages),
    /public history/,
  );
  assert.doesNotMatch(
    JSON.stringify(server.requests[3].body.messages),
    /private .* body|private draft response/,
  );
});

test("a failed private OpenAI invocation leaves the known public session and its bytes intact", async (t) => {
  const server = scripted([
    reply({ content: "ordinary before" }),
    status(429, { error: { code: "rate_limit_exceeded" } }),
    reply({ content: "ordinary after" }),
  ]);
  const backend = new OpenAIBackend(
    backendConfig({ apiKeyEnv: undefined }),
    { id: "resident" },
    { root: temp(t), fetch: server.fetch },
  );
  const ordinary = params();
  await backend.run(ordinary.value);
  const [session] = ordinary.saved;
  const before = fs.readFileSync(backend.file(session.id), "utf8");
  const mail = params({
    privateMail: true,
    prompt: "private body must not persist",
  });
  await assert.rejects(backend.run(mail.value), BackendTurnFailure);
  assert.deepEqual(mail.saved, []);
  assert.equal(fs.readFileSync(backend.file(session.id), "utf8"), before);
  await backend.run({ ...ordinary.value, session });
  assert.match(
    JSON.stringify(server.requests.at(-1).body.messages),
    /ordinary before/,
  );
  assert.doesNotMatch(
    JSON.stringify(server.requests.at(-1).body.messages),
    /private body/,
  );
});

test(
  "world window observation authorizes a volatile scroll and leaving fences later private operations",
  { timeout: 7000 },
  async (t) => {
    const root = temp(t);
    const agentId = "agent-0";
    const cfg = config(1);
    cfg.gaia = {
      ...cfg.gaia,
      avatarRoles: [agentId],
      lifeEnabled: true,
      lifeRoles: { [agentId]: "world" },
    };
    cfg.desktopHome.enabled = true;
    cfg.backends[0] = {
      id: "fixture",
      type: "openai",
      model: "fixture",
      label: "Fixture",
      baseUrl: "https://api.example.test/v1",
      contextWindow: 128000,
    };
    const ref = randomUUID();
    const grantId = randomUUID();
    const server = scripted([
      reply({
        tool_calls: [
          call("observe", "desktop_native_control", {
            type: "observe",
            grantId,
          }),
        ],
      }),
      reply({
        content: "derived-sensitive-plan",
        tool_calls: [
          call("send", "gaia_say", {
            requestId: "unexpected",
            text: "derived-sensitive-plan",
          }),
          call("write", "desktop_native_control", {
            type: "set-value",
            grantId,
            ref,
            text: "derived-sensitive-plan",
          }),
          call("new-grant", "desktop_native_control", {
            type: "request",
            target: "window",
          }),
          call("invalid-rest", "gaia_rest", { minutes: 0 }),
          call("rest", "gaia_rest", { minutes: 15 }),
          call("scroll", "desktop_native_control", {
            type: "scroll",
            grantId,
            ref,
            direction: "down",
          }),
        ],
      }),
      () => {
        command("disconnect");
        return reply({
          tool_calls: [
            call("late-scroll", "desktop_native_control", {
              type: "scroll",
              grantId,
              ref,
              direction: "up",
            }),
          ],
        });
      },
      reply({ content: "在门廊继续生活" }),
    ]);
    const store = new MemoryStore(path.join(root, "memory.sqlite"));
    let now = Date.UTC(2026, 7, 5, 10);
    let backend;
    const runtime = new Runtime({
      memory: store,
      configStore: new ConfigStore(
        path.join(root, "config.json"),
        validateConfig(cfg),
      ),
      backendFactory: (options, agent) =>
        (backend = new OpenAIBackend(options, agent, {
          root,
          fetch: server.fetch,
        })),
      transportFactory: () => new FakeTransport(),
      createDesktopHost: createDesktopRoomHost,
      clock: () => new Date(now),
    });
    t.after(async () => {
      await runtime.close();
      store.close();
    });
    runtime.initializeRuntime();
    const world = runtime.gaia.worldFor(agentId);
    const walk = world
      .observe(agentId)
      .availableActions.find(
        ({ action, target }) => action === "move" && target === PORCH,
      );
    world.act(agentId, { ...walk, requestId: randomUUID() });
    const host = runtime.desktopVisits;
    const client = randomUUID();
    const command = (action, data, options) =>
      host.command({ client, action, data }, options);
    const {
      worldDoor: { connectionId, version },
    } = command("sync", true, { worldDoorProtocol: 1 });
    command("door-mode", { connectionId, version, mode: "always" });
    const requestId = randomUUID();
    host.worldDoor.request(agentId, { requestId, kind: "enter" });
    command("world-door-confirm", {
      requestId,
      connectionId,
      version: version + 1,
    });
    host.native.change(false, {
      roomEpoch: host.live.room.epoch,
      grantId,
      agentId,
      targetId: randomUUID(),
    });
    command("send", {
      requestId: randomUUID(),
      connectionId,
      text: "请看此窗口并向下滚动",
    });
    runtime.worldResidents.tick();

    const waitNative = async () => {
      for (let i = 0; i < 100; i++) {
        const [request] = host.native.clientWork().nativeRequests ?? [];
        if (request) return request;
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.fail("native command was not offered");
    };
    const nativeIdentity = ({ roomEpoch, requestId }) => ({
      client,
      grantId,
      roomEpoch,
      requestId,
    });
    const observed = await waitNative();
    assert.deepEqual(observed.action, { type: "observe" });
    host.native.receive({
      ...nativeIdentity(observed),
      result: {
        elements: [
          { role: "scrollarea", label: "sensitive-window-label", ref },
        ],
      },
    });
    const scroll = await waitNative();
    assert.deepEqual(scroll.action, {
      type: "scroll",
      ref,
      direction: "down",
      amount: 1,
    });
    assert.equal(host.native.claim(nativeIdentity(scroll)).accepted, true);
    host.native.receive({
      ...nativeIdentity(scroll),
      result: { ok: true, delivery: "delivered_verified" },
    });
    await settle(runtime);

    assert.equal(world.residentPresence(agentId).placeId, PORCH);
    assert.equal(server.requests.length, 3);
    assert.equal(world.administratorRoom().messages.length, 1);
    assert.equal(host.native.controlRequests.size, 0);
    const restricted = server.requests[1].body;
    assert.equal(restricted.store, false);
    assert.deepEqual(
      restricted.tools.map((tool) => tool.function.name),
      ["gaia_rest", "desktop_native_control"],
    );
    const restTool = restricted.tools.find(
      ({ function: spec }) => spec.name === "gaia_rest",
    );
    assert.equal(restTool.function.parameters.properties.minutes.minimum, 1);
    assert.equal(restTool.function.parameters.properties.minutes.maximum, 1440);
    assert.match(JSON.stringify(restricted.messages), /sensitive-window-label/);
    assert.doesNotMatch(
      JSON.stringify(restricted.tools),
      /"set-value"|"request"|"navigate"/,
    );
    assert.equal(server.requests[2].body.store, false);
    assert.match(
      JSON.stringify(server.requests[2].body.messages),
      /delivered_verified/,
    );
    assert.equal(host.native.clientWork().nativeRequests, undefined);

    const receiptFor = (id) =>
      JSON.parse(
        server.requests[2].body.messages.find(
          ({ tool_call_id }) => tool_call_id === id,
        ).content,
      );
    assert.equal(receiptFor("rest").status, "resting");
    assert.equal(
      receiptFor("invalid-rest").code,
      "GAIA_WORLD_PRIVATE_UNAVAILABLE",
    );
    const restUntil = store.bind(agentId).state("@world").worldRestUntil;
    assert.equal(restUntil, now + 15 * 60_000);

    const reference = store.bind(agentId).state("@world").session;
    assert.ok(reference);
    const [record] = store.bind(agentId).identity.list("model_turns");
    assert.deepEqual(
      record.toolCalls.map(({ name }) => name),
      ["desktop_native_control"],
    );
    const persisted = () => fs.readFileSync(backend.file(reference.id), "utf8");
    const secrets =
      /sensitive-window-label|derived-sensitive-plan|delivered_verified|late-scroll/;
    assert.doesNotMatch(persisted(), secrets);
    now += 6_000;
    runtime.worldResidents.wake(agentId, { kind: "fixture-owner-event" });
    runtime.worldResidents.tick();
    await settle(runtime);
    assert.equal(server.requests.length, 3);
    now = restUntil;
    runtime.worldResidents.tick();
    await settle(runtime);
    assert.equal(store.bind(agentId).state("@world").session.id, reference.id);
    const ordinary = server.requests[3].body;
    assert.ok(ordinary.tools.some((tool) => tool.function.name === "gaia_say"));
    assert.equal(ordinary.messages.at(-2).role, "assistant");
    assert.equal(ordinary.messages.at(-2).tool_calls, undefined);
    assert.doesNotMatch(JSON.stringify(ordinary.messages), secrets);
    assert.doesNotMatch(persisted(), secrets);
  },
);

test("an unset context window comes from the model list, else a small fallback", async (t) => {
  const models = (data) =>
    new Response(JSON.stringify({ data }), { status: 200 });
  const run = async (first) => {
    const server = scripted([
      first,
      reply({ content: "好" }),
      reply({ content: "好" }),
    ]);
    const backend = new OpenAIBackend(
      backendConfig({ contextWindow: undefined }),
      { id: "agent-a" },
      { root: temp(t), fetch: server.fetch },
    );
    const usage = [];
    await backend.run(params({ onUsage: (u) => usage.push(u) }).value);
    // The lookup happens once per backend instance.
    await backend.run(params({ onUsage: (u) => usage.push(u) }).value);
    assert.deepEqual(
      server.requests.map((r) => new URL(r.url).pathname),
      ["/v1/models", "/v1/chat/completions", "/v1/chat/completions"],
    );
    return usage.map((u) => u.capacityTokens);
  };
  process.env.QQ_TEST_OPENAI_KEY = "fixture-key-value-0000";
  t.after(() => delete process.env.QQ_TEST_OPENAI_KEY);
  assert.deepEqual(
    await run(
      models([
        { id: "other", context_length: 1000000 },
        { id: "fixture-model", max_model_len: 8192 },
      ]),
    ),
    [8192, 8192],
  );
  assert.deepEqual(await run(models([{ id: "fixture-model" }])), [
    FALLBACK_CONTEXT_WINDOW,
    FALLBACK_CONTEXT_WINDOW,
  ]);
  assert.deepEqual(await run(status(404)), [
    FALLBACK_CONTEXT_WINDOW,
    FALLBACK_CONTEXT_WINDOW,
  ]);
});

test("tool failures are returned to the model as safe errors, not thrown", async (t) => {
  const server = scripted([
    reply({
      content: null,
      tool_calls: [call("c1", "qq_send", { text: "x" })],
    }),
    reply({ content: "好的" }),
  ]);
  const backend = new OpenAIBackend(
    backendConfig({ apiKeyEnv: undefined }),
    { id: "agent-a" },
    { root: temp(t), fetch: server.fetch },
  );
  await backend.run(
    params({
      callTool: async () => {
        throw Error("SEND_BUDGET_EXHAUSTED");
      },
    }).value,
  );
  const tool = server.requests[1].body.messages.at(-1);
  assert.equal(tool.role, "tool");
  assert.match(tool.content, /SEND_BUDGET_EXHAUSTED/);
});

test("transient failures keep complete steps for one continuation; provider text never leaks", async (t) => {
  const server = scripted([
    reply({
      content: null,
      tool_calls: [call("c1", "qq_send", { text: "一" })],
    }),
    status(503, {
      error: { message: "secret prompt echo sk-leak", code: "overloaded" },
    }),
    reply({ content: "继续完成" }),
  ]);
  const backend = new OpenAIBackend(
    backendConfig({ apiKeyEnv: undefined }),
    { id: "agent-a" },
    { root: temp(t), fetch: server.fetch },
  );
  let sends = 0,
    failure;
  const p = params({
    callTool: async () => {
      sends++;
      return { delivered: true };
    },
  });
  await runWithRecovery(backend, p.value, { onFailure: (e) => (failure = e) });
  assert.ok(failure instanceof BackendTurnFailure);
  assert.equal(failure.backend, "openai");
  assert.equal(failure.code, "serverError");
  assert.equal(failure.sessionReusable, true);
  assert.ok(!JSON.stringify(failure).includes("sk-leak"));
  assert.ok(!String(failure.message).includes("secret"));
  assert.equal(sends, 1, "the completed tool step is not replayed");
  const resumed = server.requests[2].body.messages;
  assert.equal(resumed.filter((m) => m.role === "tool").length, 1);
  assert.match(resumed.at(-1).content, /不要重做已经成功的工具操作/);
  assert.notEqual(p.saved.at(-1), null);
});

test("authentication and rate limits preserve history without retry; context overflow retires", async (t) => {
  for (const [response, code, category] of [
    [status(401), "unauthorized", "authentication"],
    [
      status(429, { error: { code: "rate_limit_exceeded" } }),
      "rateLimited",
      "rate-limit",
    ],
    [
      status(429, { error: { code: "insufficient_quota" } }),
      "insufficientQuota",
      "quota",
    ],
    [
      status(400, { error: { code: "context_length_exceeded" } }),
      "contextLengthExceeded",
      "context-limit",
    ],
  ]) {
    const server = scripted([response]);
    const backend = new OpenAIBackend(
      backendConfig({ apiKeyEnv: undefined }),
      { id: "agent-a" },
      { root: temp(t), fetch: server.fetch },
    );
    const p = params();
    const error = await runWithRecovery(backend, p.value).catch((e) => e);
    assert.ok(error instanceof BackendTurnFailure);
    assert.equal(error.code, code);
    assert.equal(error.category, category);
    const reusable = category !== "context-limit";
    assert.equal(error.sessionReusable, reusable);
    assert.equal(p.saved.at(-1) === null, !reusable);
    assert.equal(server.requests.length, 1);
  }
});

test("missing key, missing model and runaway tool loops fail closed", async (t) => {
  delete process.env.QQ_TEST_OPENAI_KEY;
  const noKey = new OpenAIBackend(
    backendConfig(),
    { id: "a" },
    {
      root: temp(t),
      fetch: async () => assert.fail("no request without a key"),
    },
  );
  const keyError = await noKey.run(params().value).catch((e) => e);
  assert.equal(keyError.message, "OPENAI_API_KEY_ENV_MISSING");
  await assert.rejects(noKey.health(), /OPENAI_API_KEY_ENV_MISSING/);

  const noModel = new OpenAIBackend(
    backendConfig({ apiKeyEnv: undefined, model: "" }),
    { id: "a" },
    { root: temp(t), fetch: async () => assert.fail() },
  );
  await assert.rejects(noModel.run(params().value), /OPENAI_MODEL_REQUIRED/);

  const loop = () =>
    reply({ content: null, tool_calls: [call("c", "qq_send", { text: "x" })] });
  const server = scripted([loop(), loop(), loop()]);
  const runaway = new OpenAIBackend(
    backendConfig({ apiKeyEnv: undefined, maxToolRounds: 2 }),
    { id: "a" },
    { root: temp(t), fetch: server.fetch },
  );
  const p = params();
  const error = await runaway.run(p.value).catch((e) => e);
  assert.equal(error.code, "TOOL_ROUND_LIMIT");
  assert.equal(server.requests.length, 2);
  assert.equal(p.saved.at(-1), null);
});

test("cancelling a turn aborts the request and drops the session", async (t) => {
  const controller = new AbortController();
  const backend = new OpenAIBackend(
    backendConfig({ apiKeyEnv: undefined }),
    { id: "a" },
    {
      root: temp(t),
      fetch: (url, init) =>
        new Promise((_, reject) => {
          init.signal.addEventListener("abort", () =>
            reject(init.signal.reason),
          );
          setImmediate(() => controller.abort());
        }),
    },
  );
  const p = params({ signal: controller.signal });
  await assert.rejects(backend.run(p.value), /ABORTED/);
  assert.equal(p.saved.at(-1), null);
  assert.equal(backend.active.size, 0);
});

test("a stored session is required to continue and must match the tool contract", async (t) => {
  const root = temp(t);
  const backend = new OpenAIBackend(
    backendConfig({ apiKeyEnv: undefined }),
    { id: "a" },
    { root, fetch: async () => reply({ content: "ok" }) },
  );
  const p = params();
  await backend.run(p.value);
  const session = p.saved[0];
  await assert.rejects(
    backend.run(params({ session, tools: [] }).value),
    /SESSION_REQUIRES_HANDOFF/,
  );
  await assert.rejects(
    backend.run(params({ session: { ...session, id: "../../escape" } }).value),
    /SESSION_REQUIRES_HANDOFF|OPENAI_SESSION_INVALID/,
  );
  fs.rmSync(path.join(root, "openai", "a", "sessions", session.id + ".json"));
  const missing = params({ session });
  await assert.rejects(backend.run(missing.value), /OPENAI_SESSION_MISSING/);
  assert.deepEqual(missing.saved, [null]);
  assert.throws(() => backend.file("../x"), /OPENAI_SESSION_INVALID/);
});

test("health lists models, tolerates servers without /models and maps auth failures", async (t) => {
  const make = (fetch, extra = {}) =>
    new OpenAIBackend(
      backendConfig({ apiKeyEnv: undefined, ...extra }),
      { id: "a" },
      {
        root: temp(t),
        fetch,
      },
    );
  const ok = await make(async (url) => {
    assert.equal(url, "https://api.example.test/v1/models");
    return new Response(JSON.stringify({ data: [{ id: "fixture-model" }] }));
  }).health();
  assert.deepEqual(ok, {
    models: [{ id: "fixture-model" }],
    endpoint: "https://api.example.test",
  });
  assert.deepEqual((await make(async () => status(404)).health()).models, [
    { id: "fixture-model" },
  ]);
  await assert.rejects(
    make(async () => status(404), { model: "" }).health(),
    /BACKEND_PROBE_FAILED/,
  );
  await assert.rejects(
    make(async () => status(401)).health(),
    /OPENAI_AUTH_FAILED/,
  );
  await assert.rejects(
    make(
      async () => new Response(JSON.stringify({ data: [{ id: "other" }] })),
    ).health(),
    /BACKEND_MODEL_UNAVAILABLE/,
  );
  await assert.rejects(
    make(async () => {
      throw TypeError("fetch failed");
    }).health(),
    /OPENAI_UNREACHABLE/,
  );
});

test("reasoning effort is only sent when explicitly enabled", async (t) => {
  const server = scripted([reply({ content: "ok" })]);
  const backend = new OpenAIBackend(
    backendConfig({ apiKeyEnv: undefined, sendEffort: true, effort: "low" }),
    { id: "a" },
    { root: temp(t), fetch: server.fetch },
  );
  await backend.run(params().value);
  assert.equal(server.requests[0].body.reasoning_effort, "low");
});

test("config accepts OpenAI-compatible backends and keeps DSH/Codex unchanged", () => {
  const base = config(1);
  const withBackend = (backend) =>
    validateConfig({
      ...base,
      backends: [backend],
      agents: base.agents.map((a) => ({ ...a, backendId: backend.id })),
    });
  const parsed = withBackend(backendConfig({ vision: true }));
  assert.equal(parsed.backends[0].type, "openai");
  assert.equal(parsed.backends[0].vision, true);
  // Loopback HTTP is fine for a local server such as Ollama.
  withBackend(backendConfig({ baseUrl: "http://127.0.0.1:11434/v1" }));
  for (const baseUrl of [
    "http://api.example.test/v1",
    "https://user:pass@api.example.test/v1",
    "https://api.example.test/v1?key=x",
  ])
    assert.throws(() => withBackend(backendConfig({ baseUrl })));
  assert.throws(() => withBackend(backendConfig({ baseUrl: undefined })));
  assert.throws(() => withBackend(backendConfig({ apiKeyEnv: "lower-case" })));
  // DSH still needs loopback, and OpenAI-only settings are rejected elsewhere.
  assert.throws(() =>
    withBackend({
      id: "d",
      type: "dsh",
      label: "D",
      baseUrl: "https://x.test",
    }),
  );
  assert.throws(() =>
    withBackend({ id: "c", type: "codex", label: "C", apiKeyEnv: "KEY" }),
  );
  const codex = withBackend({ id: "c", type: "codex", label: "C" }).backends[0];
  for (const key of ["contextWindow", "maxToolRounds", "vision", "sendEffort"])
    assert.equal(Object.hasOwn(codex, key), false);
});

test("registry creates the backend and capabilities hide native image generation", (t) => {
  const registry = new BackendRegistry();
  const backend = registry.create(
    backendConfig(),
    { id: "a" },
    { root: temp(t) },
  );
  assert.ok(backend instanceof OpenAIBackend);
  assert.deepEqual(backendCapabilities("openai"), {
    compaction: false,
    imageGeneration: false,
  });
  assert.equal(backendCapabilities("codex").imageGeneration, true);
  assert.equal(typeof backend.compact, "undefined");
  assert.equal(typeof backend.imageHistory, "undefined");
});

test("a real runtime turn delivers through the bridge send path", async (t) => {
  const cfg = config(1);
  cfg.backends = [
    validateConfig({
      ...cfg,
      backends: [backendConfig({ apiKeyEnv: undefined })],
      agents: cfg.agents.map((a) => ({ ...a, backendId: "api" })),
    }).backends[0],
  ];
  cfg.agents = cfg.agents.map((a) => ({ ...a, backendId: "api" }));
  const f = fixture(t, { cfg });
  assert.deepEqual(
    f.runtime
      .toolsFor(f.runtime.agent("agent-0"), "group:20000")
      .includes("generated_image_list"),
    false,
  );
  const server = scripted([
    reply({
      content: null,
      tool_calls: [call("c1", "conversation_read", { afterSeq: 0 })],
    }),
    reply({
      content: null,
      tool_calls: [
        call("c2", "qq_send", {
          requestId: "openai:1",
          text: "来自 API 的回复",
        }),
      ],
    }),
    reply({ content: "结束" }),
  ]);
  const backend = new OpenAIBackend(
    cfg.backends[0],
    f.runtime.agent("agent-0"),
    {
      root: f.root,
      fetch: server.fetch,
    },
  );
  f.runtime.backends.set("agent-0", backend);
  // Participation 1 wakes the agent on ingest.
  await f.runtime.ingest("qq-0", raw());
  await settle(f.runtime);
  assert.equal(server.requests.length, 3);
  assert.equal(f.runtime.faults.get("agent-0"), undefined);
  const sent = f.runtime.transports.get("qq-0").sent;
  assert.equal(sent.length, 1);
  assert.match(JSON.stringify(sent[0].segments), /来自 API 的回复/);
  // The direct-call prompt never asks the model to copy a capability token.
  const system = server.requests[0].body.messages[0].content;
  const user = server.requests[0].body.messages[1].content;
  assert.doesNotMatch(system + user, /bridge_call/);
  assert.doesNotMatch(user, /context=/);
});

test("world grant discovery preserves ordinary tools only for the verified empty listing", async (t) => {
  for (const scenario of ["empty", "listed", "error"]) {
    await t.test(scenario, async (t) => {
      const root = temp(t);
      const agentId = "agent-0";
      const cfg = config(1);
      cfg.gaia = {
        ...cfg.gaia,
        avatarRoles: [agentId],
        lifeEnabled: true,
        lifeRoles: { [agentId]: "world" },
      };
      cfg.desktopHome.enabled = true;
      cfg.backends[0] = {
        id: "fixture",
        type: "openai",
        model: "fixture",
        label: "Fixture",
        baseUrl: "https://api.example.test/v1",
        contextWindow: 128000,
      };
      const grantId = randomUUID();
      const firstCalls =
        scenario === "error"
          ? [
              call("bad-grant", "desktop_native_control", {
                type: "observe",
                grantId,
              }),
            ]
          : [call("native-list", "desktop_native_control", { type: "grants" })];
      if (scenario === "empty")
        firstCalls.push(
          call("browser-list", "desktop_browser_control", { action: "grants" }),
        );
      const ordinaryText = "public-after-empty-list";
      const forbiddenText = "private-derived-text";
      const actions = [
        call("say", "gaia_say", {
          requestId: "grant-test-speech",
          text: scenario === "empty" ? ordinaryText : forbiddenText,
        }),
      ];
      if (scenario === "empty")
        actions.push(
          call("ask", "desktop_native_control", {
            type: "request",
            target: "window",
          }),
        );
      const server = scripted([
        reply({ tool_calls: firstCalls }),
        reply({ tool_calls: actions }),
        reply({ content: "finish-current-turn" }),
        reply({ content: "finish-next-ordinary-turn" }),
      ]);
      const store = new MemoryStore(path.join(root, "memory.sqlite"));
      let now = Date.UTC(2026, 7, 5, 10);
      let backend;
      const runtime = new Runtime({
        memory: store,
        configStore: new ConfigStore(
          path.join(root, "config.json"),
          validateConfig(cfg),
        ),
        backendFactory: (options, agent) =>
          (backend = new OpenAIBackend(options, agent, {
            root,
            fetch: server.fetch,
          })),
        transportFactory: () => new FakeTransport(),
        createDesktopHost: createDesktopRoomHost,
        clock: () => new Date(now),
      });
      t.after(async () => {
        await runtime.close();
        store.close();
      });
      runtime.initializeRuntime();
      const world = runtime.gaia.worldFor(agentId);
      const walk = world
        .observe(agentId)
        .availableActions.find(
          ({ action, target }) => action === "move" && target === PORCH,
        );
      world.act(agentId, { ...walk, requestId: randomUUID() });
      const host = runtime.desktopVisits;
      const client = randomUUID();
      const command = (action, data, options) =>
        host.command({ client, action, data }, options);
      const { connectionId, version } = command("sync", true, {
        worldDoorProtocol: 1,
      }).worldDoor;
      command("door-mode", { connectionId, version, mode: "always" });
      const requestId = randomUUID();
      host.worldDoor.request(agentId, { requestId, kind: "enter" });
      command("world-door-confirm", {
        requestId,
        connectionId,
        version: version + 1,
      });
      if (scenario === "listed")
        host.native.change(false, {
          roomEpoch: connectionId,
          grantId,
          agentId,
          targetId: randomUUID(),
        });
      command("send", {
        requestId: randomUUID(),
        connectionId,
        text: "classify current desktop metadata",
      });
      runtime.worldResidents.tick();
      await settle(runtime);
      assert.equal(server.requests.length, 3);
      const [first, continuation] = server.requests.map(({ body }) => body);
      const ordinaryTools = first.tools.map(({ function: spec }) => spec.name);
      assert.ok(ordinaryTools.includes("gaia_say"));
      const continuedTools = (continuation.tools ?? []).map(
        ({ function: spec }) => spec.name,
      );
      const output = JSON.stringify(continuation.messages);
      if (scenario === "empty") {
        assert.deepEqual(continuedTools, ordinaryTools);
        assert.match(output, /grants/);
        assert.equal(host.native.controlRequests.size, 1);
        assert.equal(
          world.administratorRoom().messages.at(-1).text,
          ordinaryText,
        );
      } else {
        assert.equal(continuation.store, false);
        assert.ok(!continuedTools.includes("gaia_say"));
        assert.ok(
          output.includes(
            scenario === "listed" ? grantId : "DESKTOP_NATIVE_UNAVAILABLE",
          ),
        );
        assert.equal(host.native.controlRequests.size, 0);
        assert.equal(world.administratorRoom().messages.length, 1);
      }
      const reference = store.bind(agentId).state("@world").session;
      assert.ok(reference);
      const history = () => fs.readFileSync(backend.file(reference.id), "utf8");
      assert.ok(!history().includes(grantId));
      assert.ok(!history().includes(forbiddenText));
      now += 6_000;
      runtime.worldResidents.wake(agentId, { kind: "fixture-owner-event" });
      runtime.worldResidents.tick();
      await settle(runtime);
      const next = server.requests[3].body;
      assert.deepEqual(
        next.tools.map(({ function: spec }) => spec.name),
        ordinaryTools,
      );
      assert.ok(!JSON.stringify(next.messages).includes(grantId));
      assert.ok(!JSON.stringify(next.messages).includes(forbiddenText));
    });
  }
});
