import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { AntigravityMedia } from "../src/backends/antigravity-media.mjs";
import { antigravityToolAllowed } from "../src/backends/antigravity-guard.mjs";
import { colorGrid } from "../scripts/fixtures/antigravity-media.mjs";
import http from "node:http";
import { once } from "node:events";
import { ExternalTools } from "../src/backends/external.mjs";
import { MediaAssetStore } from "../src/multimodal/asset-store.mjs";
import { VoiceStore } from "../src/tools/voice.mjs";
import {
  externalResult,
  externalArguments,
} from "../src/tools/external-media.mjs";
import { mcpResult, toolSpecs } from "../src/tools/index.mjs";
import { temp, fixture, config } from "./helpers.mjs";
import { wav } from "./audio-fixture.mjs";
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC1lEQVR42mP8/x8AAwMCAO+a/pkAAAAASUVORK5CYII=";
test("HTTP MCP redirects do not forward custom credentials to another origin", async (t) => {
  const leaked = [];
  const destination = http.createServer((req, res) => {
    leaked.push(req.headers);
    res.end("{}");
  });
  destination.listen(0, "127.0.0.1");
  await once(destination, "listening");
  const source = http.createServer((req, res) => {
    res.writeHead(307, {
      location: `http://127.0.0.1:${destination.address().port}/mcp`,
    });
    res.end();
  });
  source.listen(0, "127.0.0.1");
  await once(source, "listening");
  process.env.QQ_MCP_TEST_HEADER = "fixture-credential";
  const external = new ExternalTools([
    {
      id: "redirect",
      transport: "http",
      url: `http://127.0.0.1:${source.address().port}/mcp`,
      headers: { "X-API-Key": "QQ_MCP_TEST_HEADER" },
      allowedTools: ["read"],
    },
  ]);
  t.after(async () => {
    await external.close();
    source.closeAllConnections();
    destination.closeAllConnections();
    await Promise.all([
      new Promise((r) => source.close(r)),
      new Promise((r) => destination.close(r)),
    ]);
    delete process.env.QQ_MCP_TEST_HEADER;
  });
  await assert.rejects(external.connect("redirect"));
  assert.deepEqual(leaked, []);
});
test("MCP discovery returns only actual allowlisted names and schemas, rejects unknown server/tool", async (t) => {
  const e = new ExternalTools([
    {
      id: "fixture",
      command: process.execPath,
      args: [path.resolve("test/image-mcp-fixture.mjs")],
      allowedTools: ["image_generate", "missing"],
    },
  ]);
  t.after(() => e.close());
  const r = await e.list("fixture");
  assert.deepEqual(
    r.servers[0].tools.map((t) => t.name),
    ["image_generate"],
  );
  assert.equal(r.servers[0].tools[0].inputSchema.type, "object");
  assert.deepEqual(r.servers[0].unavailable, ["missing"]);
  await assert.rejects(e.call("fixture", "missing", {}), /UNAVAILABLE/);
  await assert.rejects(e.call("fixture", "shell", {}), /DISABLED/);
});
test("external media detects MIME mismatch, handles embedded blobs and does not register error payloads", async (t) => {
  const root = temp(t),
    media = new MediaAssetStore(path.join(root, "media")),
    runtime = { media, memory: fixture(t).store, assertActive() {} },
    ctx = {
      agentId: "agent-a",
      conversation: "group:20000",
      controller: new AbortController(),
    },
    args = { serverId: "fixture", tool: "generate" };
  await assert.rejects(
    externalResult(runtime, ctx, args, {
      content: [{ type: "image", data: png, mimeType: "image/jpeg" }],
    }),
    /MIME_MISMATCH/,
  );
  const r = await externalResult(runtime, ctx, args, {
    content: [
      {
        type: "resource",
        resource: { uri: "test:artifact", mimeType: "image/png", blob: png },
      },
    ],
    structuredContent: { status: "generated" },
  });
  const id = JSON.parse(
    r.content.find((c) => c.text?.includes("generatedMedia")).text,
  ).generatedMedia.id;
  assert.equal(media.metadata("agent-a", id).generatedBy, "fixture:generate");
  assert.throws(() => media.read("agent-b", id), /NOT_FOUND/);
  const err = await externalResult(runtime, ctx, args, {
    isError: true,
    content: [
      { type: "image", data: png, mimeType: "image/png" },
      { type: "text", text: "failure" },
    ],
  });
  assert.deepEqual(err, {
    isError: true,
    content: [{ type: "text", text: "failure" }],
  });
});
test("external images retain separate native grants after the first source is withdrawn", async (t) => {
  const { runtime, root } = fixture(t);
  runtime.media = new MediaAssetStore(path.join(root, "media"));
  const ctx = runtime.makeContext("agent-0", "group:20000");
  const media = new AntigravityMedia(root);
  t.after(() => media.close());
  const parts = [
    ["red", "green", "blue", "yellow"],
    ["blue", "yellow", "red", "green"],
  ].map((colors) => ({
    type: "image",
    mimeType: "image/png",
    data: colorGrid(colors).toString("base64"),
  }));
  const result = await externalResult(
    runtime,
    ctx,
    { serverId: "fixture", tool: "generate" },
    { content: parts },
  );
  await media.fromTool(result, ctx.controller.signal);
  const [first, second] = media.catalog();
  const [a, b] = result.content
    .filter((part) => part.text?.includes("generatedMedia"))
    .map((part) => JSON.parse(part.text).generatedMedia.id);
  assert.notEqual(a, b);
  fs.rmSync(path.join(runtime.media.dir(ctx.agentId), a + ".json"));
  const denied = mcpResult(result);
  assert.equal(denied.isError, true);
  assert.equal(JSON.parse(denied.content[0].text).code, "MEDIA_NOT_FOUND");
  const permitted = media.catalog();
  const read = (grant) => ({ name: "read_file", args: { Path: grant.path } });
  assert.equal(antigravityToolAllowed(read(first), [], permitted), false);
  assert.equal(antigravityToolAllowed(read(second), [], permitted), true);
  assert.equal(fs.existsSync(first.path), false);
  assert.equal(fs.readFileSync(second.path).toString("base64"), parts[1].data);
});

test("owned audio input binds bytes only after independent external disclosure checks", async (t) => {
  const { runtime } = fixture(t);
  runtime.voices = new VoiceStore(path.join(runtime.root || temp(t), "voices"));
  const a = runtime.agent("agent-0"),
    ctx = runtime.makeContext(a.id, "group:20000");
  const m = await runtime.voices.put(a.id, wav(), a.voice, {
    conversation: "private:30000",
  });
  assert.throws(
    () =>
      externalArguments(runtime, ctx, {
        arguments: {},
        audioInput: { audioId: m.id, dataArgument: "audio" },
      }),
    /AUTONOMOUS_NETWORK_REQUIRED/,
  );
  const protectedAudio = await runtime.voices.put(a.id, wav(), a.voice, {
    conversation: "@work:fixture",
    protectedOperations: true,
  });
  assert.throws(
    () =>
      externalArguments(runtime, ctx, {
        arguments: {},
        audioInput: { audioId: protectedAudio.id, dataArgument: "audio" },
      }),
    /EXTERNAL_CALL_BLOCKED/,
  );
  assert.throws(
    () =>
      externalArguments(runtime, ctx, {
        arguments: { audio: "x" },
        audioInput: { audioId: m.id, dataArgument: "audio" },
      }),
    /COLLISION/,
  );
  const other = runtime.makeContext("agent-1", "private:30000");
  assert.throws(
    () =>
      externalArguments(runtime, other, {
        arguments: {},
        audioInput: { audioId: m.id, dataArgument: "audio" },
      }),
    /NOT_FOUND/,
  );
});
test("local TTS disabled by default and capability schemas stay explicit", async (t) => {
  const cfg = config();
  cfg.agents[0].tools.push("voice_synthesize");
  const { runtime } = fixture(t, { cfg });
  const ctx = runtime.makeContext("agent-0", "group:20000");
  await assert.rejects(
    runtime.callTool(ctx, "voice_synthesize", { text: "合成验收" }),
    /TTS_DISABLED/,
  );
  const names = toolSpecs().map((s) => s.name);
  for (const name of [
    "memory_related",
    "external_tools",
    "voice_synthesize",
    "social_status",
  ])
    assert.ok(names.includes(name));
});

test("enabled TTS rejects credential-shaped text before invoking a speech process", async (t) => {
  const cfg = config();
  cfg.agents[0].tools.push("voice_synthesize");
  cfg.agents[0].voice.tts.enabled = true;
  const { runtime } = fixture(t, { cfg }),
    ctx = runtime.makeContext("agent-0", "group:20000");
  // No voice store is installed: filtering must finish before generation.
  for (const text of [
    "sk-" + "x".repeat(24),
    "ghp_" + "g".repeat(24),
    "Bearer " + "b".repeat(24),
  ])
    await assert.rejects(
      runtime.callTool(ctx, "voice_synthesize", { text }),
      /SENSITIVE_OUTPUT_BLOCKED/,
    );
  assert.equal(runtime.transports.get("qq-0").sent.length, 0);
});

test("TTS origin and protected operations survive voice persistence and later tool access", async (t) => {
  const root = temp(t),
    store = new VoiceStore(path.join(root, "voice")),
    policy = config(1).agents[0].voice;
  const m = await store.put("agent-a", wav(), policy, {
    generatedBy: "macos-say",
    spokenText: "合成验收",
    conversation: "private:30000",
    protectedOperations: true,
  });
  const reopened = new VoiceStore(path.join(root, "voice")),
    r = reopened.metadata("agent-a", m.id);
  assert.equal(r.generatedBy, "macos-say");
  assert.equal(r.textSource, "tts-input-not-asr");
  assert.equal(r.protectedOperations, true);
  await reopened.put("agent-a", wav(), policy, { conversation: "group:20000" });
  assert.equal(reopened.metadata("agent-a", m.id).protectedOperations, true);
});

test("safe tool failures never reflect raw provider secrets or arbitrary validation values", async () => {
  const { safeToolFailure } = await import("../src/tools/errors.mjs");
  const { z } = await import("zod");
  const result = safeToolFailure(
    Error("provider rejected secret-content and local/path"),
  );
  assert.equal(result.code, "TOOL_FAILED");
  assert.ok(!JSON.stringify(result).includes("secret-content"));
  const err = z
    .object({ requestId: z.string() })
    .safeParse({ requestId: { sensitive: "private" } }).error;
  assert.ok(!JSON.stringify(safeToolFailure(err)).includes("private"));
});

test("multi-megabyte external media validates without regex stack overflow and rejects malformed padding", async (t) => {
  const root = temp(t),
    media = new MediaAssetStore(path.join(root, "media")),
    voices = new VoiceStore(path.join(root, "voice")),
    policy = config(1).agents[0].voice,
    runtime = {
      memory: fixture(t).store,
      media,
      voices,
      assertActive() {},
      agent: () => ({ voice: policy }),
    },
    ctx = {
      agentId: "agent-a",
      conversation: "group:20000",
      controller: new AbortController(),
    },
    args = { serverId: "fixture", tool: "generate" },
    largeImage = Buffer.concat([
      Buffer.from(png, "base64"),
      Buffer.alloc(6 * 1024 * 1024),
    ]),
    audio = wav(290);
  const result = await externalResult(runtime, ctx, args, {
    content: [
      {
        type: "image",
        data: largeImage.toString("base64"),
        mimeType: "image/png",
      },
      { type: "audio", data: audio.toString("base64"), mimeType: "audio/wav" },
    ],
  });
  assert.equal(
    Buffer.from(result.content.find((x) => x.type === "image").data, "base64")
      .length,
    largeImage.length,
  );
  assert.equal(
    Buffer.from(result.content.find((x) => x.type === "audio").data, "base64")
      .length,
    audio.length,
  );
  for (const data of [
    "A===",
    "=AAA",
    "AA=A",
    "AAAA=",
    "AAA!",
    "A".repeat(8 * 1024 * 1024) + "=AAA",
  ])
    await assert.rejects(
      externalResult(runtime, ctx, args, {
        content: [{ type: "image", data, mimeType: "image/png" }],
      }),
      /INVALID_EXTERNAL_MEDIA/,
    );
});

test("external generated image and audio retain protected provenance across deduplication and later sends", async (t) => {
  const { runtime, root } = fixture(t);
  runtime.media = new MediaAssetStore(path.join(root, "media"));
  runtime.voices = new VoiceStore(path.join(root, "voice"));
  const ctx = runtime.makeContext("agent-0", "group:20000"),
    args = { serverId: "fixture", tool: "transform" },
    content = [
      { type: "image", data: png, mimeType: "image/png" },
      { type: "audio", data: wav().toString("base64"), mimeType: "audio/wav" },
    ];
  ctx.privateRead.add("operations:fixture-source");
  ctx.grants.add("operations:fixture-source");
  const imageId = runtime.media.put(
    "agent-0",
    Buffer.from(png, "base64"),
    "image/png",
    { protectedOperations: true },
  ).id;
  const audioId = (
    await runtime.voices.put("agent-0", wav(), runtime.agent("agent-0").voice, {
      protectedOperations: true,
    })
  ).id;
  const fresh = runtime.makeContext("agent-0", "private:30000");
  await assert.rejects(
    externalResult(runtime, fresh, args, { content }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.equal(
    new MediaAssetStore(path.join(root, "media")).metadata("agent-0", imageId)
      .protectedOperations,
    true,
  );
  assert.equal(
    new VoiceStore(path.join(root, "voice")).metadata("agent-0", audioId)
      .protectedOperations,
    true,
  );
  await assert.rejects(
    runtime.send(fresh, { requestId: "protected-image", mediaId: imageId }),
    /RECALL_SOURCE_NOT_ALLOWED|REQUIRES_DISCLOSURE_GRANT/,
  );
  runtime.agent("agent-0").tools.push("qq_send_voice");
  await assert.rejects(
    runtime.callTool(fresh, "qq_send_voice", {
      requestId: "protected-audio",
      audioId,
    }),
    /RECALL_SOURCE_NOT_ALLOWED|REQUIRES_DISCLOSURE_GRANT/,
  );
});

test("SSE startup has a total deadline and shutdown cancels pending discovery", async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": keepalive\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const configs = [
    {
      id: "stalled",
      transport: "sse",
      url: `http://127.0.0.1:${server.address().port}/sse`,
      allowedTools: ["fixture"],
    },
  ];
  const expired = new ExternalTools(configs, { connectTimeoutMs: 50 });
  t.after(() => expired.close());
  await assert.rejects(
    expired.connect("stalled"),
    /EXTERNAL_CONNECTION_CANCELLED/,
  );
  assert.equal(expired.clients.size, 0);
  assert.equal(expired.starting.size, 0);
  const closing = new ExternalTools(configs);
  t.after(() => closing.close());
  const started = once(server, "request");
  const pending = assert.rejects(
    closing.connect("stalled"),
    /EXTERNAL_CONNECTION_CANCELLED/,
  );
  await started;
  await closing.close();
  await pending;
  assert.equal(closing.starting.size, 0);
  assert.equal(closing.clients.size, 0);
});
