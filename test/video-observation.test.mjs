import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import https from "node:https";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createReadStream } from "node:fs";
import { copyFile, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AppBrowsing } from "../src/apps/service.mjs";
import { inputScope } from "../src/memory/input-state.mjs";
import {
  prepareVideoAsset,
  VideoAssets,
} from "../src/multimodal/video-assets.mjs";
import {
  linkedVideoAvailable,
  videoBackend,
  videoPlan,
} from "../src/multimodal/video-policy.mjs";
import { mediaLimits } from "../src/multimodal/limits.mjs";
import { FileStore } from "../src/tools/files.mjs";
import { downloadFileStream } from "../src/transport/file-stream.mjs";
import { mediaAccess, videoOriginal } from "../src/tools/media-lease.mjs";
import { AntigravityMedia } from "../src/backends/antigravity-media.mjs";
import { antigravityToolAllowed } from "../src/backends/antigravity-guard.mjs";
import { runNativeDesktop } from "../src/backends/native-desktop.mjs";
import { desktopToken } from "../src/home/desktop-auth.mjs";
import { createServer } from "../src/server.mjs";
import { videoLinks } from "../src/multimodal/bilibili-video-source.mjs";
import {
  embeddedVideoSubtitles,
  probeVideo,
  videoOverview,
  videoDetails,
} from "../src/multimodal/video-frames.mjs";
import {
  bilibiliCues,
  overviewCaptions,
  segmentCaptions,
  srtCues,
} from "../src/multimodal/video-subtitles.mjs";
import { transcribeVideoSegment } from "../src/multimodal/video-transcription.mjs";
import {
  observedVideoMessage,
  qqVideoSource,
} from "../src/multimodal/qq-video-source.mjs";
import {
  config,
  deliverFixtureToolOutput,
  fixture,
  raw,
  relayEnvironment,
  settle,
} from "./helpers.mjs";

const url = "https://www.bilibili.com/video/BV1xx411c7mD?p=2";
const text = (text) => ({ type: "text", data: { text } });
function currentVideoRequest(runtime, ctx, sourceId, linkIndex) {
  const row = observedVideoMessage(runtime, ctx, sourceId);
  return row && qqVideoSource(row, { linkIndex }) ? row : null;
}
const card = (url) => ({
  type: "json",
  data: {
    data: JSON.stringify({
      app: "com.tencent.miniapp_01",
      meta: {
        detail_1: {
          appid: "fixture",
          url: "pages/video/index?scene=share",
          qqdocurl: url,
        },
      },
    }),
  },
});

test("timed subtitles align to page-local tile numbers and use absolute clip boundaries", () => {
  const cues = bilibiliCues(
    {
      body: [
        { from: 65, to: 70, content: "第二页字幕" },
        null,
        { from: 1, to: 3, content: " 第一行\n第二行 " },
        { from: -1, to: 2, content: "越界" },
        { from: null, to: 2, content: "无时间" },
      ],
    },
    120000,
  );
  assert.deepEqual(
    overviewCaptions(
      [{ timestampsMs: [999, 1250, 3000] }, { timestampsMs: [67000] }],
      cues,
    ),
    [
      [
        {
          tile: 2,
          atMs: 1250,
          fromMs: 1000,
          toMs: 3000,
          text: "第一行 第二行",
        },
      ],
      [
        {
          tile: 1,
          atMs: 67000,
          fromMs: 65000,
          toMs: 70000,
          text: "第二页字幕",
        },
      ],
    ],
  );
  assert.deepEqual(segmentCaptions(cues, 2000, 66000), [
    { fromMs: 2000, toMs: 3000, text: "第一行 第二行" },
    { fromMs: 65000, toMs: 66000, text: "第二页字幕" },
  ]);
  assert.deepEqual(
    srtCues("1\r\n00:00:01,000 --> 00:00:10,000\r\n片段对白\r\n", 30000, 24000),
    [{ fromMs: 25000, toMs: 30000, text: "片段对白" }],
  );
});

test("an unconfigured recognizer never fetches audio", async () => {
  const previous = process.env.QQ_VIDEO_WHISPER_MODEL;
  delete process.env.QQ_VIDEO_WHISPER_MODEL;
  try {
    assert.deepEqual(
      await transcribeVideoSegment(
        () => {
          throw Error("fixture must not fetch audio");
        },
        1000,
        2000,
        new AbortController().signal,
      ),
      { status: "transcription-unconfigured" },
    );
  } finally {
    if (previous !== undefined) process.env.QQ_VIDEO_WHISPER_MODEL = previous;
  }
});

test("Bilibili sources preserve the selected part and remove tracking without permitting arbitrary URLs", () => {
  const payload = {
    segments: [
      text(url + "&share_source=qq"),
      card("https://b23.tv/sample?p=2&share_session_id=example"),
      card("https://local.bilibili.com/video/BV1xx411c7mD"),
      card("https://www.bilibili.com/video/BV1xx411c7mD?access_token=example"),
      card("https://www.bilibili.com/opus/10000"),
    ],
  };
  assert.deepEqual(videoLinks({ payload: JSON.stringify(payload) }), [
    url,
    "https://b23.tv/sample?p=2",
  ]);
});

test("QQ video tool sees only current human links and cards, and recall revokes access", async (t) => {
  const cfg = config(1);
  cfg.agents[0].tools.push("video_read");
  cfg.agents[0].behavior.imageInput.enabled = true;
  cfg.agents[0].apps.enabled = true;
  cfg.agents[0].apps.platforms = ["bilibili"];
  const found = [];
  const { runtime } = fixture(t, {
    cfg,
    async run({ prompt }) {
      const ctx = runtime.running.get("agent-0|private:30000");
      const mem = runtime.memory.bind("agent-0");
      const row = mem.db
        .prepare(
          "SELECT id, message_id FROM events WHERE kind='message.received' ORDER BY seq DESC LIMIT 1",
        )
        .get();
      assert.match(prompt, new RegExp(row.id));
      assert.equal(currentVideoRequest(runtime, ctx, row.id, 0)?.id, row.id);
      assert.equal(currentVideoRequest(runtime, ctx, randomUUID(), 0), null);
      assert.equal(currentVideoRequest(runtime, ctx, row.id, 1), null);
      const first = mem.db
        .prepare(
          "SELECT id FROM events WHERE kind='message.received' ORDER BY seq LIMIT 1",
        )
        .get();
      if (first.id !== row.id)
        assert.equal(currentVideoRequest(runtime, ctx, first.id, 0), null);
      await runtime.ingest("qq-0", {
        post_type: "notice",
        notice_type: "friend_recall",
        self_id: 10000,
        user_id: 30000,
        message_id: Number(row.message_id),
        time: 1800000000,
      });
      assert.equal(currentVideoRequest(runtime, ctx, row.id, 0), null);
      found.push(row.message_id);
    },
  });
  for (const [i, message] of [[text(url)], [card(url)]].entries()) {
    await runtime.ingest(
      "qq-0",
      raw(905 + i, { message_type: "private", group_id: undefined, message }),
    );
    await settle(runtime);
  }
  assert.deepEqual(found, ["905", "906"]);
});

async function cacheBilibili(runtime, ctx, id, url, file, captions = []) {
  const asset = await prepareVideoAsset(
    (target) => copyFile(file, target),
    ctx.controller.signal,
  );
  asset.captions = captions;
  runtime.videoAssets.put(
    JSON.stringify([
      ctx.conversation === "@subject"
        ? JSON.stringify([ctx.agentId, ctx.conversation])
        : inputScope(runtime, ctx),
      id,
      "bilibili",
      url,
    ]),
    asset,
  );
}

function makeSample(file, subtitles) {
  execFileSync(process.env.FFMPEG_PATH || "ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=160x90:r=2",
    ...(subtitles ? ["-i", subtitles, "-c:s", "mov_text"] : []),
    "-t",
    "61",
    "-c:v",
    "mpeg4",
    file,
  ]);
}

test("subject video accepts its own Bilibili browsing records and revokes an outstanding result", async (t) => {
  const cfg = config(2);
  for (const role of cfg.agents) {
    role.tools.push("video_read", "app_browse");
    role.behavior.imageInput.enabled = true;
    role.network.autonomous = true;
    role.apps.enabled = true;
    role.apps.platforms = ["bilibili"];
    role.apps.hours = { start: "00:00", end: "00:00", timezone: "UTC" };
    role.subject.enabled = true;
    role.subject.maxToolCallsPerTurn = 20;
  }
  const { runtime, root } = fixture(t, { cfg });
  runtime.apps = new AppBrowsing(runtime, {
    adapter: { perform: async () => ({ items: [{ url, title: "fixture" }] }) },
  });
  const role = runtime.agent("agent-0");
  assert(!runtime.toolsFor(role, "@subject").includes("video_read"));
  assert(runtime.toolsFor(role, "private:30000").includes("video_read"));
  role.subject.readTools.push("video_read");
  assert(runtime.toolsFor(role, "@subject").includes("video_read"));
  assert(
    !runtime
      .toolsFor(runtime.agent("agent-1"), "@subject")
      .includes("video_read"),
  );

  const browse = async (ctx) => {
    const result = await runtime.callTool(ctx, "app_browse", {
      platform: "bilibili",
      entry: "hot",
    });
    return result.items[0];
  };
  const qqRecord = await runtime.withContext(
    "agent-0",
    "private:30000",
    browse,
  );
  const peerRecord = await runtime.withContext("agent-1", "@subject", browse);
  const unbound = structuredClone(runtime.config);
  delete unbound.agents[0].connectionId;
  await runtime.changeConfig(unbound, runtime.configStore.revision);
  assert(!runtime.agent("agent-0").connectionId);
  await runtime.withContext("agent-0", "@subject", async (ctx) => {
    const record = await browse(ctx);
    const overview = { sourceId: record.recordId, action: "overview" };
    const read = (args) => runtime.callTool(ctx, "video_read", args);
    for (const foreign of [qqRecord, peerRecord]) {
      await assert.rejects(
        read({ ...overview, sourceId: foreign.recordId }),
        /APP_RECORD_NOT_FOUND/,
      );
    }
    const card = runtime.apps.record(ctx, {
      ok: true,
      origin: "qq-card",
      platform: "bilibili",
      kind: "video-metadata",
      url,
    });
    await assert.rejects(
      read({ ...overview, sourceId: card.recordId }),
      /VIDEO_SOURCE_DENIED/,
    );
    await assert.rejects(
      read({ ...overview, linkIndex: 1 }),
      /VIDEO_SOURCE_DENIED/,
    );

    const file = path.join(root, "subject-video.mp4");
    makeSample(file);
    // Reuse a local sample at the download boundary so the tool runs offline.
    await cacheBilibili(runtime, ctx, record.recordId, record.url, file);
    const viewed = await read(overview);
    assert(viewed.content.some(({ type }) => type === "image"));
    const detail = await runtime.callTool(
      ctx,
      "video_read",
      { ...overview, action: "rewatch", startMs: 1000, endMs: 8000 },
      { deferInput: true },
    );
    assert(detail.content.some(({ type }) => type === "image"));
    assert.doesNotThrow(detail[mediaAccess]);
    runtime.agent("agent-0").network.autonomous = false;
    assert.throws(detail[mediaAccess]);
    await assert.rejects(read(overview), /TOOL_DISABLED/);
  });
});

test("DSH relay delivers a video above the text frame budget and remembers only its full result", async (t) => {
  const cfg = config(1);
  cfg.agents[0].tools.push("video_read", "qq_read_share_card");
  cfg.agents[0].behavior.imageInput.enabled = true;
  cfg.agents[0].apps.enabled = true;
  cfg.agents[0].apps.platforms = ["bilibili"];
  const { runtime, root } = fixture(t, {
    cfg,
    async run(params) {
      try {
        const ctx = runtime.running.get("agent-0|private:30000");
        const { id: sourceId } = runtime.memory
          .bind(ctx.agentId)
          .db.prepare("SELECT id FROM events WHERE kind='message.received'")
          .get();
        await cacheBilibili(runtime, ctx, sourceId, url, file);
        const invoke = (args) =>
          client.callTool({
            name: "bridge_call",
            arguments: {
              context: ctx.token,
              name: "video_read",
              arguments: { sourceId, ...args },
            },
          });
        const receipt = await client.callTool({
          name: "bridge_call",
          arguments: {
            context: ctx.token,
            name: "qq_read_share_card",
            arguments: { eventId: sourceId },
          },
        });
        assert(!receipt.isError, receipt.content[0]?.text);
        const { videoOverviews } = JSON.parse(receipt.content[0].text);
        assert.deepEqual(videoOverviews, [
          { sourceId, action: "overview", linkIndex: 0 },
        ]);
        const overview = await invoke(videoOverviews[0]);
        assert(!overview.isError, overview.content[0]?.text);
        assert(overview.content.some(({ type }) => type === "image"));
        assert(Buffer.byteLength(JSON.stringify(overview)) > 65536);
        const rewatch = await invoke({
          action: "rewatch",
          startMs: 1000,
          endMs: 8000,
        });
        assert(!rewatch.isError);
        assert.equal(
          rewatch.content.filter(({ type }) => type === "image").length,
          4,
        );
        for (const startMs of [2000, 3000]) {
          const repeat = await invoke({
            action: "rewatch",
            startMs,
            endMs: 8000,
          });
          assert(!repeat.isError, repeat.content[0]?.text);
        }
        const duplicate = await invoke({
          action: "rewatch",
          startMs: 1000,
          endMs: 8000,
        });
        assert.equal(
          JSON.parse(duplicate.content[0].text).code,
          "VIDEO_TURN_LIMIT",
        );
        result.resolve();
      } catch (error) {
        result.reject(error);
      }
    },
  });
  const result = Promise.withResolvers();
  const token = "synthetic-video-admin";
  const app = createServer({ runtime, token });
  const port = await app.listen();
  const client = new Client({ name: "video-fixture", version: "1" });
  t.after(async () => {
    await client.close();
    await app.close();
  });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["src/mcp.mjs"],
      env: {
        PATH: process.env.PATH,
        QQ_UNIFIED_URL: `http://127.0.0.1:${port}`,
        ...relayEnvironment(root, token),
      },
      stderr: "pipe",
    }),
  );
  const file = path.join(root, "detailed.mp4");
  execFileSync(process.env.FFMPEG_PATH || "ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=640x360:r=1,noise=alls=25:allf=u:all_seed=73",
    "-t",
    "61",
    "-c:v",
    "mpeg4",
    file,
  ]);
  await runtime.ingest(
    "qq-0",
    raw(909, {
      message_type: "private",
      group_id: undefined,
      message: [card(url)],
    }),
  );
  await result.promise;
  await settle(runtime);
});

test("QQ follows the last observed video even when its source message is older", async (t) => {
  const cfg = config(1);
  const role = cfg.agents[0];
  role.wake.participation = 0;
  role.behavior.optionalGroupBacklog = true;
  role.tools.push("video_read");
  role.behavior.imageInput.enabled = true;
  role.apps.enabled = true;
  role.apps.platforms = ["bilibili"];

  const conversation = "group:20000";
  let source, newer, request, followup, run;
  const { runtime, root, store } = fixture(t, {
    cfg,
    run(params) {
      run = readVideo(params);
      return run;
    },
  });

  async function readVideo(params) {
    const ctx = runtime.running.get("agent-0|" + conversation);
    if (followup) {
      const recent = params.prompt
        .split("\n")
        .find((line) => line.includes("近期已提供的视频"));
      assert(recent?.includes(source.id));
      assert(!recent.includes(newer.id));
      const rewatch = {
        action: "rewatch",
        sourceId: source.id,
        requestId: followup.id,
        startMs: 1000,
        endMs: 4000,
      };
      assert(
        (await params.callTool("video_read", rewatch)).content.some(
          ({ type }) => type === "image",
        ),
      );
      await runtime.ingest("qq-0", {
        post_type: "notice",
        notice_type: "group_recall",
        self_id: 10000,
        group_id: 20000,
        user_id: 30000,
        message_id: 920,
        time: 1800000000,
      });
      await assert.rejects(
        params.callTool("video_read", rewatch),
        /VIDEO_SOURCE_DENIED/,
      );
      return;
    }
    const around = await params.callTool("conversation_read", {
      aroundId: request.id,
      contextSeconds: 120,
    });
    assert.equal(around.markReadEligible, false);
    assert(around.items.some(({ id }) => id === source.id));
    assert.equal(
      currentVideoRequest(runtime, ctx, source.id, 0)?.id,
      source.id,
    );
    const overview = {
      action: "overview",
      sourceId: source.id,
      requestId: request.id,
    };
    await assert.rejects(
      params.callTool("video_read", { ...overview, linkIndex: 1 }),
      /VIDEO_SOURCE_DENIED/,
    );
    assert.equal(
      store.bind("agent-0").state(conversation).readThroughSeq || 0,
      0,
    );
    await cacheBilibili(runtime, ctx, source.id, url, file);
    await cacheBilibili(runtime, ctx, newer.id, url, file);
    const viewedA = await params.callTool("video_read", {
      ...overview,
      sourceId: newer.id,
    });
    assert(viewedA.content.some(({ type }) => type === "image"));
    const viewedB = await params.callTool("video_read", {
      action: "rewatch",
      sourceId: source.id,
      startMs: 1000,
      endMs: 4000,
    });
    assert(viewedB.content.some(({ type }) => type === "image"));
  }
  const file = path.join(root, "sample.mp4");
  makeSample(file);
  await runtime.ingest("qq-0", raw(920, { message: [card(url)] }));
  await runtime.ingest("qq-0", raw(921, { message: [card(url)] }));
  await runtime.ingest("qq-0", raw(922, { message: [text("看看两个视频")] }));
  [source, newer, request] = store.db
    .prepare(
      "SELECT id,seq FROM events WHERE kind='message.received' ORDER BY seq",
    )
    .all();
  await runtime.wake("agent-0", conversation, {
    reasons: [{ reason: "message", seq: request.seq }],
  });
  assert(run);
  await run;
  await runtime.ingest(
    "qq-0",
    raw(923, { message: [text("最后看的视频再看第一段")] }),
  );
  followup = store.db
    .prepare("SELECT id,seq FROM events WHERE message_id='923'")
    .get();
  await runtime.wake("agent-0", conversation, {
    reasons: [{ reason: "message", seq: followup.seq }],
  });
  await run;
});

test("QQ follow-up accepts a first delivered rewatch, a fresh human request, and an unrevoked source", async (t) => {
  const cfg = config(1);
  cfg.agents[0].tools.push("video_read");
  cfg.agents[0].behavior.imageInput.enabled = true;
  cfg.agents[0].apps.enabled = true;
  cfg.agents[0].apps.platforms = ["bilibili"];
  const stages = [];
  let testError;
  let originalId, requestId;
  let acks = 0;
  const { runtime, root } = fixture(t, {
    cfg,
    async run(params) {
      try {
        const ctx = runtime.running.get("agent-0|private:30000");
        const row = runtime.memory
          .bind("agent-0")
          .db.prepare(
            "SELECT id,message_id FROM events WHERE kind='message.received' ORDER BY seq DESC LIMIT 1",
          )
          .get();
        const rewatch = {
          action: "rewatch",
          sourceId: originalId,
          startMs: 1000,
          endMs: 8000,
        };
        const seed = (sourceId) =>
          cacheBilibili(runtime, ctx, sourceId, url, file, [
            { fromMs: 2000, toMs: 6000, text: "已交付字幕" },
          ]);
        const overview = { action: "overview", sourceId: row.id };
        if (row.message_id === "910") {
          originalId = row.id;
          await seed(originalId);
          const rawOverview = await runtime.callTool(
            ctx,
            "video_read",
            overview,
            { deferInput: true },
          );
          assert.equal(
            rawOverview.content.filter(({ type }) => type === "image").length,
            1,
          );
        } else if (row.message_id === "911") {
          assert.doesNotMatch(params.prompt, /近期已提供的视频/);
          await assert.rejects(
            params.callTool("video_read", { ...rewatch, requestId: row.id }),
            /VIDEO_SOURCE_DENIED/,
          );
          originalId = row.id;
          await seed(originalId);
          const rawOverview = await runtime.callTool(
            ctx,
            "video_read",
            overview,
            { deferInput: true },
          );
          await assert.rejects(
            params.finalizeToolOutput(rawOverview, {
              encode: (value) => ({ wire: value, text: value.content[0].text }),
              maxBytes: 1,
            }),
            /TOOL_OUTPUT_INCOMPLETE/,
          );
          const retry = await runtime.callTool(
            ctx,
            "video_read",
            {
              ...rewatch,
              sourceId: row.id,
            },
            { deferInput: true },
          );
          const output = await deliverFixtureToolOutput(
            {
              ...params,
              commitToolOutput(receipt, text) {
                acks += Number(params.commitToolOutput(receipt, text));
              },
            },
            retry,
          );
          assert(output.content.some(({ type }) => type === "image"));
        } else if (row.message_id === "912") {
          assert.match(params.prompt, /近期已提供的视频/);
          requestId = row.id;
        } else {
          assert.match(params.prompt, new RegExp(originalId));
          await assert.rejects(
            params.callTool("video_read", { ...rewatch, requestId }),
            /VIDEO_SOURCE_DENIED/,
          );
          await assert.rejects(
            params.callTool("video_read", {
              ...rewatch,
              requestId: row.id,
              linkIndex: 1,
            }),
            /VIDEO_SOURCE_DENIED/,
          );
          const other = runtime.makeContext("agent-0", "group:20000");
          try {
            await assert.rejects(
              runtime.callTool(other, "video_read", {
                ...rewatch,
                requestId: row.id,
              }),
              /VIDEO_SOURCE_DENIED/,
            );
          } finally {
            runtime.capabilities.delete(other.token);
          }
          const valid = { ...rewatch, requestId: row.id };
          const details = await runtime.callTool(ctx, "video_read", valid, {
            deferInput: true,
          });
          assert.equal(
            details.content.filter(({ type }) => type === "image").length,
            4,
          );
          assert.doesNotThrow(details[mediaAccess]);
          assert.equal(
            JSON.parse(details.content[0].text).speechStatus,
            "source-subtitles",
          );
          assert(
            details.content.some(({ text }) =>
              text?.includes("00:02–00:06 已交付字幕"),
            ),
          );
          await deliverFixtureToolOutput(params, details);
          await runtime.ingest("qq-0", {
            post_type: "notice",
            notice_type: "friend_recall",
            self_id: 10000,
            user_id: 30000,
            message_id: 911,
            time: 1800000000,
          });
          assert.throws(details[mediaAccess], /VIDEO_SOURCE_DENIED/);
          await assert.rejects(
            params.callTool("video_read", valid),
            /VIDEO_SOURCE_DENIED/,
          );
        }
        stages.push(row.message_id);
      } catch (error) {
        testError ??= error;
      }
    },
  });
  const file = path.join(root, "sample.mp4");
  makeSample(file);
  for (const [i, message] of [
    [text(url)],
    [card(url)],
    [text("先聊点别的")],
    [text("刚才的视频，回看第一段")],
  ].entries()) {
    await runtime.ingest(
      "qq-0",
      raw(910 + i, { message_type: "private", group_id: undefined, message }),
    );
    await settle(runtime);
  }
  if (testError) throw testError;
  assert.deepEqual(stages, ["910", "911", "912", "913"]);
  assert.equal(acks, 1);
});

test("QQ native video ignores file receive settings while attachments enforce them before NapCat recovery", async (t) => {
  const cfg = config(1);
  const role = cfg.agents[0];
  role.tools.push("video_read", "file_read");
  role.behavior.imageInput.enabled = false;
  role.files.enabled = true;
  role.files.receive = false;
  const ids = [];
  const outputs = [];
  const fixtureErrors = [];
  const { runtime, root, store } = fixture(t, {
    cfg,
    async run(params) {
      try {
        const row = store.db
          .prepare(
            "SELECT id,body,message_id FROM events WHERE kind='message.received' ORDER BY seq DESC LIMIT 1",
          )
          .get();
        const read = (args = {}) =>
          params.callTool("video_read", {
            sourceId: row.id,
            action: "overview",
            ...args,
          });
        const files = runtime.agent(role.id).files;
        if (row.message_id === "940")
          await assert.rejects(
            read({ linkIndex: 0 }),
            /APP_PERMISSION_DISABLED/,
          );
        if (row.message_id === "941") {
          await assert.rejects(read(), /FILE_PERMISSION_DISABLED/);
          files.receive = true;
          const maxBytes = files.maxBytes;
          files.maxBytes = 1024;
          await assert.rejects(read(), /VIDEO_LIMIT/);
          files.maxBytes = maxBytes;
        }
        const result = await read(
          row.message_id === "942" ? { sourceId: stored.fileId } : {},
        );
        outputs.push({ row, result });
        if (row.message_id === "941") {
          files.receive = false;
          await assert.rejects(read(), /FILE_PERMISSION_DISABLED/);
          files.receive = true;
          const maxBytes = files.maxBytes;
          files.maxBytes = 1024;
          await assert.rejects(read(), /VIDEO_LIMIT/);
          files.maxBytes = maxBytes;
        }
      } catch (error) {
        fixtureErrors.push(error);
      }
    },
  });
  const file = path.join(root, "portrait.mp4");
  execFileSync(process.env.FFMPEG_PATH || "ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=180x320:r=12",
    "-t",
    "7",
    "-c:v",
    "mpeg4",
    file,
  ]);
  const sample = await readFile(file);
  runtime.files = new FileStore(path.join(root, "files"));
  const stored = runtime.files.put(role.id, sample, "portrait.mp4", role.files);
  t.mock.method(runtime.files, "read", () =>
    assert.fail("Expected a streamed FileStore read"),
  );
  let expiredRequests = 0;
  t.mock.method(https, "get", (url, _options, reply) => {
    expiredRequests++;
    const response = new PassThrough();
    response.statusCode = 302;
    response.headers =
      url.pathname === "/redirect-loop"
        ? { location: "https://93.184.216.34/redirect-loop" }
        : {};
    queueMicrotask(() => reply(response));
    return new EventEmitter();
  });
  const transport = runtime.transports.get("qq-0");
  transport.config = cfg.connections[0];
  transport.headers = () => ({});
  transport.fetch = async (rawUrl, { body }) => {
    assert.equal(new URL(rawUrl).pathname, "/download_file_stream");
    const { file_id } = JSON.parse(body);
    ids.push(file_id);
    const packet = (data) =>
      JSON.stringify({ status: "ok", retcode: 0, data }) + "\n";
    const stream = ReadableStream.from(
      (function* () {
        yield packet({
          type: "stream",
          data_type: "file_info",
          file_size: sample.length,
        });
        let index = 0;
        for (let offset = 0; offset < sample.length; offset += 65536) {
          const data = sample.subarray(offset, offset + 65536);
          yield packet({
            type: "stream",
            data_type: "file_chunk",
            index: index++,
            data: data.toString("base64"),
            size: data.length,
          });
        }
        yield packet({
          type: "response",
          data_type: "file_complete",
          total_bytes: sample.length,
          total_chunks: index,
        });
      })(),
    );
    // Fetch bodies expose bytes to the NapCat parser regardless of fragmentation.
    return new Response(stream.pipeThrough(new TextEncoderStream()));
  };
  transport.downloadFile = (id, options) => {
    assert.equal(typeof options.destination, "string");
    return downloadFileStream(transport, id, options);
  };
  for (const [index, message] of [
    [
      text(url),
      {
        type: "video",
        data: {
          file_id: "native-video",
          url: "https://93.184.216.34/expired",
        },
      },
    ],
    [
      {
        type: "file",
        data: {
          file_id: "file-video",
          file: "portrait.mp4",
          url: "https://93.184.216.34/redirect-loop",
        },
      },
    ],
    [text("看看库里的视频")],
  ].entries()) {
    await runtime.ingest(
      "qq-0",
      raw(940 + index, {
        message_type: "private",
        group_id: undefined,
        message,
      }),
    );
    await settle(runtime);
  }
  assert.deepEqual(fixtureErrors, []);
  assert(expiredRequests > 2);
  assert.deepEqual(ids, ["native-video", "file-video", "file-video"]);
  assert.equal(outputs.length, 3);
  assert.match(outputs[0].row.body, /视频附件/);
  for (const { result } of outputs) {
    const meta = JSON.parse(result.content[0].text);
    assert.equal(meta.durationMs, 7000);
    assert.equal(
      meta.frames.flatMap(({ timestampsMs }) => timestampsMs).length,
      6,
    );
  }
});

test("QQ recall revokes file-store video before initial, cached, and native path reads", async (t) => {
  const cfg = config(1);
  const role = cfg.agents[0];
  cfg.backends[0] = {
    ...cfg.backends[0],
    type: "antigravity",
    cliProtocol: "acp",
  };
  role.tools.push("file_read", "video_read");
  role.files.enabled = true;
  role.behavior.imageInput.enabled = false;
  const { runtime, root, store } = fixture(t, { cfg });
  runtime.files = new FileStore(path.join(root, "files"));
  const file = path.join(root, "sample.mp4");
  makeSample(file);
  await runtime.ingest(
    "qq-0",
    raw(960, {
      group_id: undefined,
      message_type: "private",
      message: [
        { type: "file", data: { file_id: "fixture-file", file: "sample.mp4" } },
      ],
    }),
  );
  await settle(runtime);
  const event = store.db
    .prepare(
      "SELECT id FROM events WHERE kind='message.received' AND message_id='960'",
    )
    .get();
  const source = {
    kind: "qq-attachment",
    conversation: "private:30000",
    eventId: event.id,
  };
  const bytes = await readFile(file);
  const first = runtime.files.put(
    role.id,
    bytes,
    "sample.mp4",
    role.files,
    source,
  );
  const second = runtime.files.put(
    role.id,
    Buffer.concat([bytes, Buffer.from("fixture")]),
    "other.mp4",
    role.files,
    source,
  );
  await runtime.withContext(role.id, "private:30000", async (ctx) => {
    const read = (entry, args = {}) =>
      runtime.callTool(
        ctx,
        "video_read",
        {
          action: "overview",
          sourceId: entry.fileId,
          ...args,
        },
        { deferInput: true },
      );
    const media = new AntigravityMedia(root, true);
    t.after(() => media.close());
    const raw = await read(first);
    assert(raw[videoOriginal]);
    const imageInput = runtime.agent(role.id).behavior.imageInput;
    imageInput.maxImages = 1;
    imageInput.maxEdge = 64;
    imageInput.maxBytes = 1024;
    assert.doesNotThrow(raw[mediaAccess]);
    await media.fromTool(raw, new AbortController().signal);
    const [grant] = media.catalog();
    assert.equal(grant.kind, "video");
    const permitted = () =>
      antigravityToolAllowed(
        { name: "read_file", args: { Path: grant.path } },
        [],
        media.catalog(),
        undefined,
        true,
      );
    assert(permitted());
    const retry = await media.fromTool(
      await read(first),
      new AbortController().signal,
    );
    assert(retry.content.at(-1).text.includes(JSON.stringify(grant.path)));
    assert.deepEqual(media.catalog(), [grant]);
    const pending = await read(first);
    assert(pending[videoOriginal]);
    await runtime.ingest("qq-0", {
      post_type: "notice",
      notice_type: "friend_recall",
      self_id: 10000,
      user_id: 30000,
      message_id: 960,
      time: 1800000000,
    });
    assert(!store.bind(role.id).recallAnnotation(event.id).recalled);
    assert(!permitted());
    assert.deepEqual(media.catalog(), []);
    await assert.rejects(stat(grant.path), { code: "ENOENT" });
    assert.throws(() => pending[videoOriginal].open(), /VIDEO_SOURCE_DENIED/);
    await assert.rejects(read(first), /VIDEO_SOURCE_DENIED/);
    await assert.rejects(read(second), /VIDEO_SOURCE_DENIED/);
  });
});

test("real FFmpeg preserves an audio-only tail and transcribes only ranges without subtitles", async (t) => {
  const cfg = config(1);
  const role = cfg.agents[0];
  role.files.enabled = true;
  role.tools.push("video_read", "file_read");
  const { runtime, root } = fixture(t, { cfg });
  runtime.files = new FileStore(path.join(root, "files"));
  const subtitles = path.join(root, "early.srt");
  const file = path.join(root, "tail.mp4");
  await writeFile(
    subtitles,
    "1\n00:00:00,000 --> 00:00:00,800\nEarly caption\n",
  );
  execFileSync(process.env.FFMPEG_PATH || "ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=160x90:r=12:d=1",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=500:duration=3",
    "-i",
    subtitles,
    "-c:v",
    "mpeg4",
    "-c:a",
    "aac",
    "-c:s",
    "mov_text",
    file,
  ]);
  const signal = AbortSignal.timeout(10_000);
  const info = await probeVideo(file, signal);
  assert.equal(info.duration, 3000);
  assert.equal(info.videoEnd, 1000);
  const { fileId } = runtime.files.put(
    role.id,
    await readFile(file),
    "tail.mp4",
    role.files,
  );
  await runtime.withContext(role.id, "private:30000", async (ctx) => {
    const read = (args) =>
      runtime.callTool(ctx, "video_read", { sourceId: fileId, ...args });
    const metadata = (result) => JSON.parse(result.content[0].text);
    const overview = metadata(await read({ action: "overview" }));
    assert.equal(overview.pictureStatus, "sampled");
    assert.equal(overview.speechStatus, "source-subtitles");
    assert(
      overview.frames
        .flatMap((page) => page.timestampsMs)
        .every((ms) => ms < 1000),
    );
    const early = metadata(
      await read({ action: "rewatch", startMs: 0, endMs: 900 }),
    );
    assert.equal(early.pictureStatus, "sampled");
    assert.equal(early.speechStatus, "source-subtitles");
    const tail = metadata(
      await read({ action: "rewatch", startMs: 1500, endMs: 70_000 }),
    );
    assert.equal(tail.endMs, 3000);
    assert.equal(tail.pictureStatus, "no-video-in-range");
    assert.equal(tail.speechStatus, "transcription-unconfigured");
    assert.deepEqual(tail.frames, []);
    await assert.rejects(
      read({ action: "rewatch", startMs: 3000, endMs: 3100 }),
      /VIDEO_RANGE_INVALID/,
    );
  });
});

for (const [format, codecs] of [
  ["mkv", ["-c:v", "mpeg4", "-c:a", "pcm_s16le"]],
  ["webm", ["-c:v", "libvpx", "-deadline", "realtime", "-c:a", "libopus"]],
]) {
  test(`real FFmpeg uses the delayed video end timestamp in ${format}`, async (t) => {
    const file = path.join(fixture(t).root, `delayed.${format}`);
    execFileSync(process.env.FFMPEG_PATH || "ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=500:duration=3",
      "-itsoffset",
      "1",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=160x90:r=12:d=1",
      "-map",
      "1:v",
      "-map",
      "0:a",
      ...codecs,
      file,
    ]);
    const { format: container } = JSON.parse(
      execFileSync(
        process.env.FFPROBE_PATH || "ffprobe",
        [
          "-v",
          "error",
          "-show_entries",
          "format=start_time",
          "-of",
          "json",
          file,
        ],
        { encoding: "utf8" },
      ),
    );
    // Opus priming can move the container origin before the generated audio.
    const origin = Number(container.start_time);
    assert(Number.isFinite(origin));
    const expectedStart = Math.round((1 - origin) * 1000);
    const expectedEnd = Math.round((2 - origin) * 1000);
    const signal = AbortSignal.timeout(15_000);
    const info = await probeVideo(file, signal);
    assert.equal(info.videoStart, expectedStart);
    assert.equal(info.videoEnd, expectedEnd);
    assert(info.duration >= 3000 && info.audio);
    const policy = config(1).agents[0].behavior.imageInput;
    const overview = await videoOverview(file, info, policy, signal);
    assert(overview.length > 0);
    const times = overview.flatMap(({ timestampsMs }) => timestampsMs);
    assert(
      times.length >= 6 &&
        times.every((ms) => ms >= expectedStart && ms < expectedEnd),
    );
    const tail = await videoDetails(
      file,
      info,
      2200,
      info.duration,
      policy,
      signal,
    );
    assert.deepEqual(tail, []);
  });
}

test("one turn can view multiple sources while delayed receipts reserve only three rewatches per source", async (t) => {
  const cfg = config(1);
  const role = cfg.agents[0];
  role.files.enabled = true;
  role.tools.push("video_read", "file_read");
  const { runtime, root } = fixture(t, { cfg });
  runtime.files = new FileStore(path.join(root, "files"));
  const file = path.join(root, "sample.mp4");
  makeSample(file);
  const bytes = await readFile(file);
  const first = runtime.files.put(role.id, bytes, "sample.mp4", role.files);
  const second = runtime.files.put(
    role.id,
    Buffer.concat([bytes, Buffer.from("fixture")]),
    "second.mp4",
    role.files,
  );
  await runtime.withContext(role.id, "private:30000", async (ctx) => {
    const read = (entry, args = {}, deferInput = false) =>
      runtime.callTool(
        ctx,
        "video_read",
        {
          action: "overview",
          sourceId: entry.fileId,
          ...args,
        },
        { deferInput },
      );
    assert((await read(first)).content.some(({ type }) => type === "image"));
    assert(
      (await read(first, { frames: true })).content.some(
        ({ type }) => type === "image",
      ),
    );
    assert((await read(second)).content.some(({ type }) => type === "image"));
    const rewatch = { action: "rewatch", startMs: 1000, endMs: 2200 };
    const pending = [];
    for (let index = 0; index < 4; index++)
      pending.push(await read(first, rewatch, true));
    const encode = (wire) => ({ wire, text: wire.content[0].text });
    const staged = await Promise.allSettled(
      pending.map((result) =>
        runtime.finalizeToolOutput(ctx, result, { encode }),
      ),
    );
    assert.equal(
      staged.filter(
        ({ status, value }) => status === "fulfilled" && value.receipt,
      ).length,
      3,
    );
    assert.match(
      staged.find(({ status }) => status === "rejected").reason.message,
      /VIDEO_TURN_LIMIT/,
    );
    assert(
      (await read(second, rewatch)).content.some(
        ({ type }) => type === "image",
      ),
    );
  });
});

test("actual FFmpeg rotation and dimensions drive the portrait grid and detail frames", async (t) => {
  const { root } = fixture(t);
  const landscape = path.join(root, "landscape.mp4");
  const rotated = path.join(root, "rotated.mp4");
  const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
  execFileSync(ffmpeg, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x180:r=4",
    "-t",
    "8",
    "-c:v",
    "mpeg4",
    landscape,
  ]);
  execFileSync(ffmpeg, [
    "-v",
    "error",
    "-display_rotation",
    "90",
    "-i",
    landscape,
    "-c",
    "copy",
    rotated,
  ]);
  const signal = AbortSignal.timeout(15_000);
  const info = await probeVideo(rotated, signal);
  assert.equal(info.duration, 8000);
  assert.equal(info.aspect, 180 / 320);
  const policy = { maxImages: 2, maxEdge: 512 };
  const [grid] = await videoOverview(rotated, info, policy, signal);
  assert.equal(grid.timestampsMs.length, 6);
  const dimensions = (image) =>
    execFileSync(
      process.env.FFPROBE_PATH || "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height",
        "-of",
        "csv=p=0",
        "pipe:0",
      ],
      { input: Buffer.from(image.data, "base64"), encoding: "utf8" },
    )
      .trim()
      .split(",")
      .map(Number);
  const [width, height] = dimensions(grid);
  const [, cols, rows] = /(\d+) 列、(\d+) 行/.exec(grid.label).map(Number);
  assert(Math.abs(width / cols / (height / rows) - info.aspect) < 0.02);
  const [detail] = await videoDetails(
    rotated,
    info,
    1000,
    2000,
    policy,
    signal,
  );
  assert.deepEqual(dimensions(detail), [288, 512]);
});

test("the effective ACP role supports MP4 up to the shared native byte limit", () => {
  const backend = {
    id: "test-video",
    type: "antigravity",
    cliProtocol: "acp",
    model: "gemini-4-neon-low",
  };
  const clip = {
    size: mediaLimits.nativeVideoBytes,
    info: { mp4: true, codec: "h264", duration: 76_000 },
  };
  for (const [global, role] of [
    ["gemini-4-neon-low", "another-model"],
    ["another-model", "gemini-4-neon-low"],
  ]) {
    const effective = videoBackend(
      { backendId: backend.id, model: role },
      { backends: [{ ...backend, model: global }] },
    );
    assert.equal(effective.model, role);
    assert.equal(videoPlan(effective, clip, { action: "overview" }), "native");
  }
  for (const [candidate, asset, args] of [
    [{ ...backend, cliProtocol: "headless" }, clip, {}],
    [{ type: "codex" }, clip, {}],
    [{ type: "dsh" }, clip, {}],
    [backend, { ...clip, size: clip.size + 1 }, {}],
    [
      backend,
      {
        ...clip,
        info: { ...clip.info, duration: mediaLimits.nativeVideoMs + 1 },
      },
      {},
    ],
    [backend, { ...clip, info: { ...clip.info, mp4: false } }, {}],
    [backend, { ...clip, source: { fetchAudio() {} } }, {}],
    [backend, clip, { frames: true }],
    [backend, clip, { action: "rewatch" }],
  ])
    assert.equal(
      videoPlan(candidate, asset, { action: "overview", ...args }),
      "frames",
    );
});

test("chat video tool visibility needs a grant and video delivery capability", () => {
  const cfg = config(1);
  const role = cfg.agents[0];
  role.behavior.imageInput.enabled = false;
  assert.equal(linkedVideoAvailable(role, "private:30000", cfg), false);
  role.tools.push("video_read");
  assert.equal(linkedVideoAvailable(role, "private:30000", cfg), true);
  cfg.backends[0] = {
    ...cfg.backends[0],
    type: "antigravity",
    cliProtocol: "acp",
  };
  assert.equal(linkedVideoAvailable(role, "private:30000", cfg), true);
  cfg.backends[0].cliProtocol = "headless";
  assert.equal(linkedVideoAvailable(role, "private:30000", cfg), false);
  assert.equal(linkedVideoAvailable(role, "@subject", cfg), false);
});

test("replacing an indexed video defers cleanup until its active reader closes", async (t) => {
  const { root } = fixture(t);
  const file = path.join(root, "sample.mp4");
  makeSample(file);
  const signal = AbortSignal.timeout(15_000);
  const prepare = () =>
    prepareVideoAsset((target) => copyFile(file, target), signal);
  const cache = new VideoAssets();
  t.after(() => cache.close());
  const first = await prepare();
  cache.put("role/scene/source", first);
  const cleanups = new Set();
  let authorized = true;
  const check = () => {
    if (!authorized) throw Error("VIDEO_SOURCE_DENIED");
  };
  const pending = first.reference(check, signal, cleanups);
  const revoked = first.reference(check, signal, cleanups);
  const aborted = new AbortController();
  first.reference(check, aborted.signal, cleanups);
  const second = await prepare();
  cache.put("role/scene/source", second);
  assert.equal(cache.get("role/scene/source"), second);
  assert.throws(() => first.acquire(), /VIDEO_SOURCE_UNAVAILABLE/);
  assert.equal((await stat(first.file)).size, first.size);
  aborted.abort();
  authorized = false;
  assert.throws(() => revoked.open(), /VIDEO_SOURCE_DENIED/);
  authorized = true;
  const stream = pending.open();
  let size = 0;
  for await (const chunk of stream) size += chunk.length;
  assert.equal(size, first.size);
  assert.equal(cleanups.size, 0);
  await first.drop();
  await assert.rejects(stat(first.file), { code: "ENOENT" });
});

test("a selected desktop file supports detail before overview and across turns without QQ", async (t) => {
  const cfg = config(1);
  cfg.connections = [];
  delete cfg.agents[0].connectionId;
  cfg.desktopHome = {
    ...cfg.desktopHome,
    enabled: true,
    toolRoles: ["agent-0"],
  };
  cfg.agents[0].behavior.imageInput.enabled = true;
  cfg.agents[0].tools.push("video_read");
  const { runtime, root } = fixture(t, { cfg });
  const file = path.join(root, "sample.mp4");
  const subtitles = path.join(root, "sample.srt");
  await writeFile(
    subtitles,
    [
      "1",
      "00:00:03,100 --> 00:00:05,900",
      "视频回看对白",
      "",
      "2",
      "00:00:11,000 --> 00:00:12,900",
      "概览字幕证据",
      "",
    ].join("\n"),
  );
  makeSample(file, subtitles);
  const signal = AbortSignal.timeout(12000);
  const info = await probeVideo(file, signal);
  const { duration } = info;
  assert.equal(duration, 61000);
  assert.equal(
    srtCues(await embeddedVideoSubtitles(file, signal), duration).length,
    2,
  );
  const overview = await videoOverview(
    file,
    info,
    cfg.agents[0].behavior.imageInput,
    signal,
  );
  assert.equal(overview.length, 1);
  assert.equal(overview[0].timestampsMs.length, 8);
  const host = runtime.desktopVisits;
  const token = randomBytes(32).toString("hex");
  const server = createServer({ runtime, token, allowLive: true });
  t.after(() => server.close());
  const base =
    "http://127.0.0.1:" + (await server.listen()) + "/api/desktop-home/";
  const client = randomUUID();
  const sync = await fetch(base + "client", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-desktop-home-token": desktopToken(token),
    },
    body: JSON.stringify({ client, action: "sync" }),
  }).then((r) => r.json());
  const { roomEpoch } = sync.room;
  const live = host.live;
  const role = live.room.roles[0];
  const backend = runtime.backendConnections.adapter(runtime.agent(role.id));
  backend.runDesktop = (params) =>
    runNativeDesktop(backend, params, async () => {});
  const examined = Promise.withResolvers();
  const followed = Promise.withResolvers();
  let previousId;
  backend.run = async (params) => {
    try {
      await params.beforeInputSubmitted();
      params.onInputSubmitted?.();
      const sourceId =
        previousId ?? live.room.messages.at(-1).attachments[0].id;
      const rewatch = {
        action: "rewatch",
        sourceId,
        startMs: 1000,
        endMs: 8000,
      };
      if (previousId) {
        assert.match(params.prompt, /最近已提供的视频/);
        const detail = await params.callTool("video_read", rewatch);
        assert.equal(
          detail.content.filter(({ type }) => type === "image").length,
          4,
        );
        await params.callTool("desktop_room_decide", { action: "silent" });
        followed.resolve();
        return;
      }
      assert.match(params.prompt, /videoAvailable/);
      const detail = await params.callTool("video_read", rewatch);
      assert.equal(
        detail.content.filter(({ type }) => type === "image").length,
        4,
      );
      const open = await params.callTool("video_read", {
        action: "overview",
        sourceId,
      });
      assert.equal(open.content.filter((x) => x.type === "image").length, 1);
      assert.deepEqual(
        JSON.parse(open.content[0].text).speechStatus,
        "source-subtitles",
      );
      assert(
        open.content.some(({ text }) =>
          text?.includes("第 2 格 · 00:11–00:12 概览字幕证据"),
        ),
      );
      const detailed = await params.callTool("video_read", rewatch);
      assert.equal(
        detailed.content.filter((x) => x.type === "image").length,
        4,
      );
      assert(
        detailed.content.some(({ text }) =>
          text?.includes("00:03–00:05 视频回看对白"),
        ),
      );
      assert.equal(JSON.parse(detailed.content[0].text).audioRead, false);
      await deliverFixtureToolOutput(params, detailed);
      assert(
        !runtime
          .toolsForContext(
            cfg.agents[0],
            runtime.running.get("agent-0|@desktop"),
          )
          .includes("web_fetch"),
      );
      await params.callTool("desktop_room_decide", { action: "silent" });
      examined.resolve(sourceId);
    } catch (error) {
      (previousId ? followed : examined).reject(error);
      throw error;
    }
  };
  const bytes = (await stat(file)).size;
  const upload = (key) =>
    fetch(base + "video", {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(bytes),
        "x-desktop-home-token": key,
        "x-desktop-client": client,
        "x-desktop-room-epoch": roomEpoch,
        "x-video-name": "sample.mp4",
      },
      body: createReadStream(file),
      duplex: "half",
    });
  assert.equal((await upload(token)).status, 401);
  live.room.members[role.id] = "invited";
  live.admit(role);
  const response = await upload(desktopToken(token));
  assert.equal(response.status, 200);
  const sourceId = await examined.promise;
  previousId = sourceId;
  live.send("刚才那个附件，再看第一段");
  await followed.promise;
  const visit = live.visits.get(role.id);
  assert(host.attachments.videoFor(sourceId, role.id, visit));
  live.leave(role);
  assert.equal(
    host.attachments.videoFor(sourceId, role.id, live.visits.get(role.id)),
    undefined,
  );
});
