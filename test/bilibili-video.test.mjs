import assert from "node:assert/strict";
import dns from "node:dns";
import https from "node:https";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("Bilibili accepts a one-hour part and tries a smaller video track within its byte budget", async (t) => {
  t.mock.method(dns.promises, "lookup", async () => [
    { address: "93.184.216.34", family: 4 },
  ]);
  const { fetchBilibiliVideo, fetchBilibiliSubtitles } =
    await import("../src/multimodal/bilibili-video-source.mjs");
  const MiB = 1024 * 1024;
  const calls = [];
  let smallBytes = 160 * MiB;
  let subtitleBody;
  let failTracks = false;
  t.mock.method(https, "get", (url, options, onResponse) => {
    calls.push(url.pathname);
    const response = new PassThrough();
    response.statusCode = 200;
    response.headers = {};
    let data = "synthetic dash track";
    switch (url.pathname) {
      case "/x/player/pagelist":
        data = JSON.stringify({
          code: 0,
          data: [
            { page: 1, cid: 10000, duration: 3600 },
            { page: 2, cid: 10001, duration: 3601 },
          ],
        });
        break;
      case "/x/player/playurl":
        assert.equal(url.searchParams.get("cid"), "10000");
        data = JSON.stringify({
          code: 0,
          data: {
            dash: {
              video: [
                {
                  width: 360,
                  height: 640,
                  bandwidth: 220000,
                  codecs: "hvc1.1.6",
                  baseUrl: "https://fixture.example/small",
                },
                {
                  width: 480,
                  height: 852,
                  bandwidth: 320000,
                  codecs: "av01.0.04M",
                  baseUrl: "https://fixture.example/large",
                },
              ],
              audio: [
                {
                  bandwidth: 128_000,
                  codecs: "mp4a.40.2",
                  baseUrl: "https://fixture.example/audio-high",
                },
                {
                  bandwidth: 64_000,
                  codecs: "mp4a.40.2",
                  baseUrl: "https://fixture.example/audio-low",
                },
              ],
            },
          },
        });
        break;
      case "/large":
      case "/small":
        if (failTracks) response.statusCode = 503;
        else
          response.headers["content-length"] = String(
            url.pathname === "/large" ? 192 * MiB + 1 : smallBytes,
          );
        break;
      case "/x/player/wbi/v2":
        data = JSON.stringify({
          code: 0,
          data: {
            subtitle: {
              subtitles: [
                {
                  lan: "zh-CN",
                  subtitle_url:
                    "https://i0.hdslb.com/bfs/subtitle/generated.json",
                },
              ],
            },
          },
        });
        break;
      case "/bfs/subtitle/generated.json":
        if (!subtitleBody) response.statusCode = 503;
        data = JSON.stringify({ body: subtitleBody });
        break;
      case "/audio-low":
        data = "audio from the same part";
        break;
      default:
        assert.fail("Unexpected request: " + url.pathname);
    }
    queueMicrotask(() => {
      onResponse(response);
      if (!response.destroyed) response.end(data);
    });
    return new EventEmitter();
  });
  const dir = await mkdtemp(path.join(os.tmpdir(), "qq-bilibili-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const video = "https://www.bilibili.com/video/BV1xx411x7mD";
  const file = path.join(dir, "video.mp4");
  const signal = new AbortController().signal;
  const fetch = (url) => fetchBilibiliVideo(url, file, signal, () => {});
  const selected = await fetch(video);
  assert.deepEqual(selected.part, {
    bvid: "BV1xx411x7mD",
    cid: 10000,
  });
  assert.equal(await readFile(file, "utf8"), "synthetic dash track");
  const audio = path.join(dir, "audio.m4a");
  await selected.fetchAudio(audio, signal, () => {});
  assert.equal(await readFile(audio, "utf8"), "audio from the same part");
  assert.deepEqual(calls.splice(0), [
    "/x/player/pagelist",
    "/x/player/playurl",
    "/large",
    "/small",
    "/audio-low",
  ]);
  await assert.rejects(fetch(video + "?p=2"), { message: "VIDEO_LIMIT" });
  assert.deepEqual(calls.splice(0), ["/x/player/pagelist"]);
  smallBytes = 192 * MiB + 1;
  await assert.rejects(fetch(video), { message: "VIDEO_LIMIT" });
  assert.deepEqual(calls, [
    "/x/player/pagelist",
    "/x/player/playurl",
    "/large",
    "/small",
  ]);
  failTracks = true;
  const causedByDownload = (error, message) =>
    error.message === message &&
    error.cause?.message === "FILE_DOWNLOAD_HTTP_ERROR";
  await assert.rejects(fetch(video), (error) =>
    causedByDownload(error, "VIDEO_SOURCE_UNAVAILABLE"),
  );
  const subtitles = () =>
    fetchBilibiliSubtitles(selected.part, 5000, signal, () => {});
  await assert.rejects(subtitles(), (error) =>
    causedByDownload(error, "VIDEO_SUBTITLE_UNAVAILABLE"),
  );
  subtitleBody = [{ from: 0, to: 2, content: "读取成功" }];
  assert.deepEqual(await subtitles(), [
    { fromMs: 0, toMs: 2000, text: "读取成功" },
  ]);
  subtitleBody = [];
  assert.deepEqual(await subtitles(), []);
});
test("portrait source order uses coded short edge, codec, bitrate and transfer budget", async () => {
  const { bilibiliVideoStreams } =
    await import("../src/multimodal/bilibili-video-source.mjs");
  const landscape = {
    width: 640,
    height: 360,
    bandwidth: 300_000,
    codecs: "avc1.64001f",
  };
  const portrait = {
    width: 360,
    height: 640,
    bandwidth: 200_000,
    codecs: "hev1.1.6",
  };
  const preferred = {
    width: 480,
    height: 852,
    bandwidth: 400_000,
    codecs: "hvc1.1.6",
  };
  const av1 = { ...preferred, bandwidth: 500_000, codecs: "av01.0.04M" };
  assert.deepEqual(
    bilibiliVideoStreams(
      [
        landscape,
        portrait,
        preferred,
        av1,
        { ...preferred, width: 540 },
        { ...preferred, codecs: "other" },
      ],
      60,
    ),
    [preferred, av1, portrait, landscape],
  );
  assert.deepEqual(
    bilibiliVideoStreams([landscape, portrait, preferred, av1], 3600),
    [preferred, portrait, landscape, av1],
  );
});
