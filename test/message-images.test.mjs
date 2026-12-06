import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { fixture, config, context, raw } from "./helpers.mjs";
import { prepareMessageImages } from "../src/core/message-images.mjs";
import { imageAsset, fitImage } from "../src/multimodal/image.mjs";
import { colorGrid } from "../scripts/fixtures/antigravity-media.mjs";
import { MediaAssetStore } from "../src/multimodal/asset-store.mjs";
import { gif } from "./gif-fixture.mjs";

async function setup(
  t,
  {
    count = 1,
    bytes = colorGrid(["red", "blue", "green", "yellow"]),
    enabled = true,
    maxImages = 4,
  } = {},
) {
  const cfg = config(1);
  cfg.agents[0].wake.participation = 0;
  cfg.agents[0].tools.push("qq_image_read");
  cfg.agents[0].behavior.imageInput = {
    ...cfg.agents[0].behavior.imageInput,
    enabled,
    maxImages,
  };
  const f = fixture(t, { cfg });
  f.runtime.media = new MediaAssetStore(f.root + "/media");
  let downloads = 0;
  f.runtime.media.fetchBuffer = async () => {
    downloads++;
    return bytes;
  };
  await f.runtime.ingest(
    "qq-0",
    raw(42, {
      message: Array.from({ length: count }, () => ({
        type: "image",
        data: { url: "https://example.com/synthetic.png" },
      })),
    }),
  );
  const row = f.store.db
    .prepare(
      "SELECT * FROM events WHERE agent_id='agent-0' AND kind='message.received'",
    )
    .get();
  const ctx = context(f.runtime);
  ctx.allowedTools = f.runtime.toolsFor(
    f.runtime.agent(ctx.agentId),
    ctx.conversation,
  );
  ctx.estimatedAdded = 1000;
  ctx.turnId = "synthetic-turn";
  f.store
    .bind(ctx.agentId)
    .identity.put("model_turns", { id: ctx.turnId, status: "running" });
  const prepared = {
    prompt: "synthetic",
    newMessages: [f.store.bind(ctx.agentId).event(row, ctx.conversation)],
  };
  return {
    ...f,
    ctx,
    prepared,
    row,
    downloads: () => downloads,
    prepare: () =>
      prepareMessageImages(f.runtime, ctx, { type: "codex" }, prepared),
  };
}

test("new live images carry preview pixels and source labels without model tool calls; submission deduplicates across session retirement", async (t) => {
  const f = await setup(t);
  const p = await f.prepare();
  assert.equal(p.images.length, 1);
  assert.equal(p.images[0].mimeType, "image/png");
  assert(p.images[0].data.length > 100);
  assert.match(p.images[0].label, new RegExp(f.row.id));
  assert.match(f.prepared.prompt, /不必再调用/);
  assert.equal(f.ctx.estimatedImageTokens, 1024);
  assert.deepEqual(f.ctx.toolCalls || [], []);
  p.beforeSubmit();
  p.submitted();
  assert.equal((await f.prepare()).images.length, 0);
  assert.equal(f.downloads(), 1);
  assert.equal(
    f.store.bind(f.ctx.agentId).state(f.ctx.conversation).readThroughSeq || 0,
    0,
  );
});

test("preview generation bounds dimensions and preserves the original cache", async (t) => {
  const f = await setup(t);
  const p = await f.prepare();
  const data = Buffer.from(p.images[0].data, "base64");
  const dimensions = JSON.parse(
    execFileSync(
      process.env.FFPROBE_PATH || "ffprobe",
      [
        "-v",
        "error",
        "-f",
        "image2pipe",
        "-show_entries",
        "stream=width,height",
        "-of",
        "json",
        "pipe:0",
      ],
      { input: data },
    ),
  );
  assert.equal(dimensions.streams[0].width, 320);
  assert.equal(
    f.runtime.media.read(f.ctx.agentId, p.images[0].mediaId).mimeType,
    "image/png",
  );
  const bigger = execFileSync(
    process.env.FFMPEG_PATH || "ffmpeg",
    [
      "-v",
      "error",
      "-f",
      "image2pipe",
      "-i",
      "pipe:0",
      "-vf",
      "scale=2400:800",
      "-frames:v",
      "1",
      "-f",
      "image2pipe",
      "-c:v",
      "png",
      "pipe:1",
    ],
    { input: data, maxBuffer: 4000000 },
  );
  const preview = await fitImage(imageAsset(bigger), {
    maxEdge: 1280,
    signal: new AbortController().signal,
  });
  const sized = JSON.parse(
    execFileSync(
      process.env.FFPROBE_PATH || "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "stream=width,height",
        "-of",
        "json",
        "pipe:0",
      ],
      { input: preview.bytes },
    ),
  );
  assert.equal(sized.streams[0].width, 1280);
  assert(sized.streams[0].height < 1280);
});

test("limits mark unpictured images and GIF preview remains sampled", async (t) => {
  const f = await setup(t, { count: 3, maxImages: 2 });
  const p = await f.prepare();
  assert.equal(p.images.filter((i) => i.data).length, 2);
  assert.match(p.images[2].label, /未附上.*预算/);
  assert.equal(f.downloads(), 2);
  const g = await setup(t, { bytes: gif([{}, { color: 1 }, { color: 2 }]) });
  const animated = await g.prepare();
  assert.equal(animated.images.length, 2);
  assert.match(animated.images[0].label, /"sampled":true/);
  assert.match(animated.images[0].label, /"complete":false/);
  assert(animated.images.every((i) => i.mimeType === "image/png"));
});

for (const deny of [
  "disabled",
  "tool",
  "historical",
  "foreign",
  "untrusted",
  "protected",
  "headless",
  "budget",
])
  test(`automatic input does not bypass ${deny}`, async (t) => {
    const f = await setup(t, { enabled: deny !== "disabled" });
    if (deny === "tool") f.ctx.allowedTools = [];
    if (deny === "historical")
      f.store
        .bind(f.ctx.agentId)
        .setState(f.ctx.conversation, { feedThroughSeq: f.row.seq });
    if (deny === "foreign") f.prepared.newMessages[0].id = "foreign";
    if (deny === "untrusted")
      f.store.db
        .prepare(
          "UPDATE events SET payload=json_set(payload,'$.trustedInput',0) WHERE id=?",
        )
        .run(f.row.id);
    if (deny === "protected")
      f.store.db
        .prepare(
          "UPDATE events SET payload=json_set(payload,'$.protectedOperations',json('true')) WHERE id=?",
        )
        .run(f.row.id);
    if (deny === "budget")
      f.store
        .bind(f.ctx.agentId)
        .setState(f.ctx.conversation, { usage: { contextTokens: 1000000 } });
    const p =
      deny === "headless"
        ? await prepareMessageImages(
            f.runtime,
            f.ctx,
            { type: "antigravity", cliProtocol: "headless" },
            f.prepared,
          )
        : await f.prepare();
    assert.equal(p.images.filter((i) => i.data).length, 0);
    assert.equal(f.downloads(), 0);
  });

test("failed image downloads leave a usable text turn without private errors", async (t) => {
  const f = await setup(t);
  f.runtime.media.fetchBuffer = async () => {
    throw Error("PRIVATE_URL_AND_CREDENTIAL");
  };
  const p = await f.prepare();
  assert.equal(p.images.filter((i) => i.data).length, 0);
  assert.match(p.images[0].label, /未附上/);
  assert(!JSON.stringify(p.images).includes("PRIVATE"));
});

test("preparation deadline cancels its IO without cancelling the text turn", async (t) => {
  const f = await setup(t);
  f.runtime.agent(f.ctx.agentId).behavior.imageInput.timeoutMs = 30;
  f.runtime.media.fetchBuffer = (_url, _limit, { signal }) =>
    new Promise((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(Error("ABORTED")), {
        once: true,
      }),
    );
  const p = await f.prepare();
  assert.match(p.images[0].label, /超时/);
  assert.equal(f.ctx.controller.signal.aborted, false);
  assert.equal(f.runtime.media.activeDownloads, 0);
});

test("automatic input honors its deadline while the shared source index is still building", async (t) => {
  const f = await setup(t);
  f.runtime.agent(f.ctx.agentId).behavior.imageInput.timeoutMs = 500;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const readdir = fs.promises.readdir;
  const dir = f.runtime.media.dir(f.ctx.agentId);
  t.mock.method(fs.promises, "readdir", async (file, ...args) => {
    if (file === dir) {
      entered.resolve();
      await release.promise;
    }
    return readdir(file, ...args);
  });
  const result = f.prepare();
  try {
    await entered.promise;
    assert.match((await result).images[0].label, /图片准备超时/);
    assert.equal(f.ctx.controller.signal.aborted, false);
    assert.equal(f.downloads(), 0);
  } finally {
    release.resolve();
  }
});

test("a fast image keeps its pixels when its concurrent download reaches the deadline", async (t) => {
  const f = await setup(t, { count: 2 });
  const bytes = colorGrid(["red", "green", "blue", "yellow"]);
  const pending = Promise.withResolvers();
  let slowSettled = false;
  const prepared = f.runtime.media.prepare.bind(f.runtime.media);
  const prepare = t.mock.method(
    f.runtime.media,
    "prepare",
    (asset, options) => {
      assert.equal(slowSettled, false);
      return prepared(asset, options);
    },
  );
  let count = 0;
  f.runtime.agent(f.ctx.agentId).behavior.imageInput.timeoutMs = 1000;
  f.runtime.media.fetchBuffer = async (_url, _limit, { signal }) => {
    if (++count === 1) return bytes;
    signal.addEventListener(
      "abort",
      () => {
        slowSettled = true;
        pending.reject(Error("ABORTED"));
      },
      { once: true },
    );
    return pending.promise;
  };
  const result = await f.prepare();
  assert.equal(prepare.mock.callCount(), 1);
  assert.deepEqual(Buffer.from(result.images[0].data, "base64"), bytes);
  assert.match(result.images[1].label, /第 2 张图.*图片准备超时/);
  assert.equal(result.images[1].data, undefined);
});

test("source order and byte budget exclude the second image from private read and taint", async (t) => {
  const f = await setup(t);
  const second = colorGrid(["blue", "red", "yellow", "green"]);
  const first = colorGrid(["red", "blue", "green", "yellow"]);
  const requested = Promise.withResolvers();
  f.runtime.agent(f.ctx.agentId).behavior.imageInput.maxBytes = Math.max(
    first.length,
    second.length,
  );
  f.runtime.media.fetchBuffer = async (url) => {
    if (url.endsWith("/second.png")) {
      requested.resolve();
      return second;
    }
    await requested.promise;
    return first;
  };
  await f.runtime.ingest(
    "qq-0",
    raw(43, {
      message: [
        { type: "image", data: { url: "https://example.com/second.png" } },
      ],
    }),
  );
  const row = f.store.db
    .prepare(
      "SELECT * FROM events WHERE agent_id='agent-0' AND message_id='43' AND kind='message.received'",
    )
    .get();
  f.prepared.newMessages.push(
    f.store.bind(f.ctx.agentId).event(row, f.ctx.conversation),
  );
  f.ctx.persistTaint = t.mock.fn();
  const result = await f.prepare();
  assert.deepEqual(Buffer.from(result.images[0].data, "base64"), first);
  assert.equal(result.images[0].eventId, f.row.id);
  assert.equal(result.images[1].eventId, row.id);
  assert.match(result.images[1].label, /图片总大小超限/);
  assert.equal(result.images[1].data, undefined);
  assert(f.ctx.privateRead.has(f.row.id));
  assert.equal(f.ctx.privateRead.has(row.id), false);
  assert.equal(f.ctx.persistTaint.mock.callCount(), 2);
});

for (const revoke of ["tool", "source", "switch"])
  test(`rechecks ${revoke} immediately before native submission`, async (t) => {
    const f = await setup(t);
    const p = await f.prepare();
    assert(p.images[0].data);
    if (revoke === "tool") f.runtime.agent(f.ctx.agentId).tools = [];
    if (revoke === "source")
      f.store.db
        .prepare("UPDATE events SET status='recalled' WHERE id=?")
        .run(f.row.id);
    if (revoke === "switch")
      f.runtime.agent(f.ctx.agentId).behavior.imageInput.enabled = false;
    p.beforeSubmit();
    assert.equal(p.images[0].data, undefined);
    assert.match(p.images[0].label, /来源或权限已变化/);
  });

test("cancellation stops preparation and never submits pixels", async (t) => {
  const f = await setup(t);
  f.runtime.media.fetchBuffer = async () => {
    f.ctx.controller.abort();
    return colorGrid(["red", "green", "blue", "yellow"]);
  };
  await assert.rejects(f.prepare(), /AGENT_PAUSED_OR_EXPIRED/);
});

test("ordinary Runtime turn attaches new images and the next turn omits history", async (t) => {
  const f = await setup(t);
  const inputs = [];
  f.runtime.backends.clear();
  const errors = [];
  f.runtime.diagnostics.report = (error) =>
    errors.push(error.cause?.stack || error.stack);
  f.runtime.backendFactory = () => ({
    run: async (params) => {
      await params.beforeInputSubmitted?.();
      params.onInputSubmitted?.();
      inputs.push(params);
    },
    close: async () => {},
  });
  await f.runtime.runTurn("agent-0", "group:20000");
  assert.equal(inputs.length, 1, JSON.stringify(errors));
  assert.equal(
    inputs[0].inputImages.filter((i) => i.data).length,
    1,
    JSON.stringify(inputs[0].inputImages),
  );
  assert.match(inputs[0].prompt, /本轮图片附件/);
  await f.runtime.runTurn("agent-0", "group:20000");
  assert.equal(inputs[1].inputImages.length, 0);
});

test("recoverable continuation never replays the submitted image payload", async () => {
  const { runWithRecovery, BackendTurnFailure } =
    await import("../src/backends/turn-failure.mjs");
  const calls = [];
  const backend = {
    run: async (params) => {
      calls.push(params);
      if (calls.length === 1) {
        const failure = new BackendTurnFailure(
          "codex",
          "stream",
          "response-stream",
          "one",
          true,
        );
        failure.sessionReusable = true;
        throw failure;
      }
    },
  };
  await runWithRecovery(backend, {
    prompt: "new",
    inputImages: [{ label: "pixel", data: "cGl4ZWxz" }],
    session: { backend: "codex", id: "one", signature: "fixture" },
    signal: new AbortController().signal,
    tools: [],
    callTool() {},
    saveSession() {},
  });
  assert.equal(calls[0].inputImages.length, 1);
  assert.deepEqual(calls[1].inputImages, []);
});

test("disabling automatic images cancels an admitted turn and preserves other policies", async (t) => {
  const f = await setup(t);
  let started;
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  f.runtime.backends.clear();
  f.runtime.backendFactory = () => ({
    run: ({ signal }) =>
      new Promise((resolve) => {
        started();
        signal.addEventListener("abort", resolve, { once: true });
      }),
    close: async () => {},
  });
  const job = f.runtime.runTurn("agent-0", "group:20000");
  await ready;
  const next = structuredClone(f.runtime.config);
  next.agents[0].behavior.imageInput.enabled = false;
  await f.runtime.changeConfig(next, f.configStore.revision);
  assert.equal((await job).status, "cancelled");
  assert.equal(
    f.runtime.config.agents[0].tools.includes("qq_image_read"),
    true,
  );
});

test("a large album has bounded omission labels and does not trigger excess downloads", async (t) => {
  const f = await setup(t, { count: 100, maxImages: 1 });
  const p = await f.prepare();
  assert.equal(p.images.length, 33);
  assert.equal(f.downloads(), 1);
  assert.match(p.images.at(-1).label, /33 至 100.*未附上/);
});

test("automatic and explicit image reads use the observed URL while record details mask it", async (t) => {
  for (const automatic of [true, false]) {
    const f = await setup(t);
    await f.runtime.changeConfig(
      { ...f.runtime.config, chatBlockedWords: ["example"] },
      f.configStore.revision,
    );
    const mem = f.store.bind(f.ctx.agentId);
    assert.equal(
      mem.readRecord({ id: f.row.id }).payload.segments[0].data.url,
      "https://****.com/synthetic.png",
    );
    const urls = [];
    f.runtime.media.fetchBuffer = async (url) => {
      urls.push(url);
      return colorGrid(["red", "blue", "green", "yellow"]);
    };
    if (automatic) assert.equal((await f.prepare()).images.length, 1);
    else {
      const result = await f.runtime.callTool(f.ctx, "qq_image_read", {
        id: f.row.id,
      });
      assert.ok(result.content.some((part) => part.type === "image"));
    }
    assert.deepEqual(urls, ["https://example.com/synthetic.png"]);
  }
});
