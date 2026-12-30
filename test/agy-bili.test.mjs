import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { config, fixture, temp } from "./helpers.mjs";
import { AppAdapter } from "../src/apps/adapter.mjs";
import { AppBrowsing } from "../src/apps/service.mjs";
import { appsPolicySchema } from "../src/apps/policy.mjs";
import { agyVideo, sheetImage } from "../src/multimodal/agy-video.mjs";
import { mediaAccess } from "../src/tools/media-lease.mjs";
import { toolSpecs } from "../src/tools/index.mjs";
import { CodexBackend } from "../src/backends/codex.mjs";

const bvid = "BV1xx411x7mD";
const url = "https://www.bilibili.com/video/" + bvid;
const item = {
  bvid,
  title: "课程",
  uploader: "作者",
  pubdate: "2025-01-01",
  mid: 10000,
};
const reader = "agy-bili-account",
  platform = "bilibili";
const info = {
  ...item,
  part: 1,
  total_parts: 2,
  duration_sec: 120,
  subtitle_source: "zh",
  chapters: [{ time: "00:10", title: "第二章" }],
  transcript: {
    mode: "paged",
    text: "[00:10] 测试",
    total_cues: 20,
    returned_cues: 1,
    next_cursor: 1,
  },
};
function setup(t, call) {
  const cfg = config(2);
  for (const a of cfg.agents) {
    a.network.autonomous = true;
    Object.assign(a.apps, {
      enabled: true,
      platforms: [platform],
      bilibiliReader: reader,
      maxReadsPerTurn: 20,
      hours: { ...a.apps.hours, enabled: false },
    });
    a.tools.push(
      "app_capabilities",
      "app_browse",
      "app_search",
      "app_read",
      "app_comments",
      "video_read",
    );
    a.subject.readTools.push("video_read");
    a.subject.maxToolCallsPerTurn = 30;
    a.subject.enabled = true;
  }
  const { runtime } = fixture(t, { cfg });
  const adapter = new AppAdapter({
    plugin: (run) => run(call),
    run: () => assert.fail("unexpected browser call"),
  });
  runtime.apps = new AppBrowsing(runtime, {
    adapter,
    resolve: async () => ({ url, platform }),
  });
  return runtime;
}
test("discovery and active reader agree on optional account and video actions", () => {
  assert.equal(appsPolicySchema.parse({}).bilibiliReader, "opencli");
  const adapter = new AppAdapter();
  const site = (reader) =>
    adapter.capabilities(reader).find((p) => p.platform === platform);
  assert(!site().browse.history);
  assert(!site("agy-bili").browse.fav);
  assert(site(reader).browse.toview.pagination);
  assert(!site(reader).browse.history.pagination);
  assert(site(reader).browse.following.pagination);
  const [browse] = toolSpecs(["app_browse"]);
  assert.match(browse.description, /folders/);
  for (const entry of Object.keys(site(reader).browse))
    assert(browse.inputSchema.properties.entry.enum.includes(entry));
  const [video] = toolSpecs(["video_read"]);
  for (const action of site(reader).videoActions) {
    assert(video.inputSchema.properties.action.enum.includes(action));
    assert(video.description.includes(action));
  }
});

test("account lists require consent on the first page, cursor and return path", async (t) => {
  const calls = [];
  const runtime = setup(t, async (name, args) => {
    assert.equal(name, "bili_list");
    calls.push(args);
    if (args.source === "fav" && !args.target)
      return { folders: [{ media_id: 10000, title: "课程", media_count: 1 }] };
    if (args.source === "toview")
      runtime.agent("agent-0").apps.bilibiliReader = "opencli";
    return { videos: [item], total_count: 3 };
  });
  await runtime.withContext("agent-0", "@subject", async (ctx) => {
    const a = runtime.agent("agent-0");
    const browse = (entry, more = {}) =>
      runtime.callTool(ctx, "app_browse", {
        platform,
        entry,
        limit: 1,
        ...more,
      });
    a.apps.bilibiliReader = "agy-bili";
    await assert.rejects(browse("history"), /APP_PERMISSION_DISABLED/);
    assert.equal(calls.length, 0);
    a.apps.bilibiliReader = reader;
    const recent = await browse("history");
    assert.equal(recent.nextCursor, null);
    assert.equal(recent.items[0].author, "作者");
    assert.equal(recent.items[0].fixedPublicRead, undefined);
    assert.equal(recent.items[0].coverage, "watch-history");
    const folders = await browse("fav");
    assert.equal(folders.folders[0].board, "10000");
    const videos = await browse("fav", { board: folders.folders[0].board });
    assert.equal(calls.at(-1).target, "10000");
    assert(videos.nextCursor);
    a.apps.bilibiliReader = "agy-bili";
    await assert.rejects(
      browse("fav", { cursor: videos.nextCursor }),
      /APP_PERMISSION_DISABLED/,
    );
    a.apps.bilibiliReader = reader;
    await assert.rejects(browse("toview"), /APP_PERMISSION_DISABLED/);
    assert.equal(calls.length, 4);
    assert.equal(
      runtime.apps.history("agent-0").items.filter((x) => x.ok).length,
      2,
    );
  });
});

test("search and comments preserve provenance, continuation and a bounded projection", async (t) => {
  const runtime = setup(t, async (name, args) => {
    if (name === "bili_search") {
      assert.equal(args.sort, "views");
      return {
        results: [
          {
            ...item,
            bvid: args.page === 1 ? bvid : "BV1xx411x7mE",
            desc: "简介",
            private_field: "not-visible",
          },
        ],
        total_results: 2,
      };
    }
    if (name === "bili_extract") return { ...info, desc: "详情" };
    assert.equal(name, "bili_comments");
    assert.equal(args.sort, "latest");
    return {
      comments: [
        {
          rpid: 1,
          content: "内容",
          top_replies: [{ author: "甲", content: "回复" }],
        },
      ],
    };
  });
  await runtime.withContext("agent-0", "@subject", async (ctx) => {
    const query = { platform, query: "课程", limit: 1, sort: "views" };
    const result = await runtime.callTool(ctx, "app_search", query);
    assert(!JSON.stringify(result).includes("not-visible"));
    assert.equal(result.items[0].publishedAt, item.pubdate);
    assert.equal(result.items[0].uploaderId, "10000");
    const recordId = result.items[0].recordId;
    const page = { ...query, cursor: result.nextCursor };
    await assert.rejects(
      runtime.callTool(ctx, "app_search", { ...page, sort: "favorites" }),
      /APP_CURSOR_INVALID/,
    );
    const last = await runtime.callTool(ctx, "app_search", page);
    assert(!last.nextCursor);
    assert.equal(last.items[0].id, "BV1xx411x7mE");
    const detail = await runtime.callTool(ctx, "app_read", { recordId });
    assert.equal(detail.items[0].text, "详情");
    assert(!JSON.stringify(detail).includes("第二章"));
    const comments = await runtime.callTool(ctx, "app_comments", {
      recordId,
      sort: "latest",
    });
    assert.match(comments.items[0].text, /甲：回复/);
    assert.deepEqual(comments.items[0].evidence, [recordId]);
  });
});

test("subject transcript and danmaku honor the current source, revocation and read budget", async (t) => {
  const calls = [];
  const runtime = setup(t, async (name, args) => {
    calls.push([name, args]);
    if (name === "bili_list") return { videos: [item] };
    if (name === "bili_danmaku")
      return { bvid, part: 1, danmaku: ["[00:01] 测试"] };
    return info;
  });
  let sourceId;
  await runtime.withContext("agent-0", "@subject", async (ctx) => {
    const result = await runtime.callTool(ctx, "app_browse", {
      platform,
      entry: "hot",
    });
    sourceId = result.items[0].recordId;
    const read = (action, more = {}) =>
      runtime.callTool(
        ctx,
        "video_read",
        { sourceId, action, ...more },
        { deferInput: true },
      );
    const a = runtime.agent("agent-0");
    const first = await read("transcript");
    const data = JSON.parse(first.content[0].text);
    assert.equal(data.chapters[0].title, "第二章");
    assert.equal(data.transcript.nextCursor, 1);
    assert.equal(data.sampled, false);
    await read("transcript", { cursor: 1 });
    assert.equal(calls.at(-1)[1].cursor, 1);
    await read("transcript", { query: "测试" });
    assert.equal(calls.at(-1)[1].query, "测试");
    await assert.rejects(
      read("transcript", { query: "测试", cursor: 1 }),
      /VIDEO_RANGE_INVALID/,
    );
    const dm = await read("danmaku");
    assert.equal(JSON.parse(dm.content[0].text).danmaku.length, 1);
    assert.equal(ctx.appReads, 5);
    a.apps.maxReadsPerTurn = 5;
    await assert.rejects(read("slides"), /APP_READ_BUDGET/);
    a.apps.bilibiliReader = "opencli";
    assert.throws(first[mediaAccess], /VIDEO_SOURCE_DENIED/);
    await assert.rejects(read("peaks"), /APP_ENTRY_UNSUPPORTED/);
  });
  await runtime.withContext("agent-1", "@subject", async (ctx) => {
    await assert.rejects(
      runtime.callTool(ctx, "video_read", { sourceId, action: "transcript" }),
      /APP_RECORD_NOT_FOUND/,
    );
  });
});

test("invalid part, login errors and empty result pages are distinguished", async () => {
  const signal = new AbortController().signal;
  const job = { id: bvid, page: 2, action: "danmaku", signal, current() {} };
  await assert.rejects(
    agyVideo(job, async () => info),
    /VIDEO_SOURCE_UNAVAILABLE/,
  );
  await assert.rejects(
    agyVideo(job, async () => ({ ...info, part: 2, duration_sec: 3601 })),
    /VIDEO_LIMIT/,
  );
  const adapter = new AppAdapter({
    plugin: (run) =>
      run(async (name, args) => {
        if (name === "bili_login") {
          assert.deepEqual(args, { action: "status" });
          return { logged_in: true, remote_valid: true, uname: "not-visible" };
        }
        if (args.source === "history") throw Error("APP_LOGIN_REQUIRED");
        if (args.source === "toview") throw Error("raw local data");
        return { returned_count: 0 };
      }),
  });
  assert.deepEqual(
    await adapter.perform({ reader, platform, operation: "status" }),
    { loggedIn: true, status: "checked" },
  );
  const entry = (name) =>
    adapter.perform({ reader, platform, operation: "browse", entry: name });
  await assert.rejects(entry("history"), /^Error: APP_LOGIN_REQUIRED$/);
  await assert.rejects(entry("toview"), /^Error: APP_BACKEND_FAILED$/);
  assert.deepEqual((await entry("ranking")).items, []);
});

test("only a matching local contact sheet is delivered and its path stays inside the adapter", async (t) => {
  const base = temp(t);
  const home = path.join(base, "home");
  const alias = path.join(base, "alias");
  const link = process.platform === "win32" ? "junction" : "dir";
  mkdirSync(home);
  symlinkSync(home, alias, link);
  const root = path.join(alias, ".agy-bili", "media");
  const dir = path.join(root, bvid + "_p2");
  mkdirSync(dir, { recursive: true });
  const bytes = execFileSync(process.env.FFMPEG_PATH || "ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=blue:size=96x64",
    "-frames:v",
    "1",
    "-c:v",
    "mjpeg",
    "-f",
    "image2pipe",
    "pipe:1",
  ]);
  const grid = {
    path: path.join(dir, "slides_5s_2x.jpg"),
    mode: "slides",
    bvid,
    timestamps: ["00:05", "01:02"],
    bytes: bytes.length,
  };
  writeFileSync(grid.path, bytes);
  const read = (data, part = 2) =>
    sheetImage(
      data,
      bvid,
      part,
      "slides",
      { maxImages: 1, maxBytes: 50000, maxEdge: 80 },
      new AbortController().signal,
      alias,
    );
  const result = await read(grid);
  assert.equal(result.type, "image");
  assert.deepEqual(result.timestampsMs, [5000, 62000]);
  assert(!JSON.stringify(result).includes(root));
  await assert.rejects(read(grid, 1), /VIDEO_SOURCE_DENIED/);
  const other = path.join(root, bvid + "_p3");
  symlinkSync(dir, other, link);
  await assert.rejects(
    read({ ...grid, path: path.join(other, path.basename(grid.path)) }, 3),
    /VIDEO_SOURCE_DENIED/,
  );
  await assert.rejects(
    read({ ...grid, path: path.join(root, "arbitrary.jpg") }),
    /VIDEO_SOURCE_DENIED/,
  );
  await assert.rejects(read({ ...grid, bytes: 1 }), /VIDEO_LIMIT/);
});

test("Codex receives text-only video actions immediately without a frame continuation", async () => {
  const turn = {
    turnId: "turn",
    signal: new AbortController().signal,
    callTool: async () => ({ content: [{ type: "text", text: "字幕片段" }] }),
  };
  let result;
  const receiver = {
    active: new Map([["thread", turn]]),
    rpc: {
      respond(_id, value) {
        result = value;
      },
      reject() {
        assert.fail();
      },
    },
  };
  await CodexBackend.prototype.request.call(receiver, {
    id: 1,
    method: "item/tool/call",
    params: {
      threadId: "thread",
      turnId: "turn",
      tool: "video_read",
      arguments: JSON.stringify({ action: "transcript" }),
    },
  });
  assert.match(JSON.stringify(result), /字幕片段/);
  assert.equal(turn.videoFrames, undefined);
});
