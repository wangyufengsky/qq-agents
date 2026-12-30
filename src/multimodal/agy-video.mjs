// @ts-check
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { imagePart } from "./contract.mjs";
import { fitImage, imageAsset } from "./image.mjs";
import { mediaLimits } from "./limits.mjs";

/** @param {unknown} value @param {number} max */
const clip = (value, max) =>
  typeof value === "string" ? value.slice(0, max) : "";

/** @param {string} time */
function milliseconds(time) {
  if (!/^\d{1,3}:\d\d(:\d\d)?$/.test(time)) throw Error("APP_RESPONSE_INVALID");
  return time.split(":").reduce((sum, v) => sum * 60 + Number(v), 0) * 1000;
}

// Never dereference a free-form path from a tool result. Only the expected
// JPEG for this public part can cross the existing image delivery boundary.
/** @param {any} grid @param {string} id @param {number} page @param {string} mode @param {any} policy @param {AbortSignal} signal */
export async function sheetImage(
  grid,
  id,
  page,
  mode,
  policy,
  signal,
  home = homedir(),
) {
  const times = grid.timestamps;
  if (
    !Array.isArray(times) ||
    !times.length ||
    times.length > 9 ||
    grid.bvid !== id ||
    grid.mode !== mode ||
    !/^BV[A-Za-z0-9]{10}$/.test(id) ||
    !["peaks", "slides", "storyboard"].includes(mode)
  )
    throw Error("APP_RESPONSE_INVALID");
  const name = path.basename(grid.path);
  if (
    !new RegExp(
      "^" +
        mode +
        (mode === "peaks" ? "_" : "_[0-9]{1,4}s_") +
        times.length +
        "x[.]jpg$",
    ).test(name)
  )
    throw Error("VIDEO_SOURCE_DENIED");
  // Windows can expand a short profile name. Resolve only the trusted home
  // prefix so a redirected cache directory or a different part still fails.
  const relative = path.join(".agy-bili", "media", id + "_p" + page, name);
  const file = path.join(home, relative);
  const expected = path.join(await realpath(home), relative);
  if (
    (grid.path !== file && grid.path !== expected) ||
    (await realpath(file)) !== expected
  )
    throw Error("VIDEO_SOURCE_DENIED");
  const handle = await open(file, "r");
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.size !== grid.bytes ||
      stat.size > mediaLimits.imageBytes ||
      policy.maxImages < 1
    )
      throw Error("VIDEO_LIMIT");
    const asset = imageAsset(await handle.readFile({ signal }), "image/jpeg");
    const image = await fitImage(asset, {
      maxEdge: policy.maxEdge,
      maxBytes: policy.maxBytes,
      signal,
    });
    return {
      ...imagePart(image),
      timestampsMs: times.map(milliseconds),
      label: "画面时间（以格内标注为准） " + times.join("、"),
    };
  } finally {
    await handle.close();
  }
}

/** @param {any} job @param {import("../apps/agy-bili.mjs").BiliCall} call */
export async function agyVideo(job, call) {
  const { id, page, action, query, cursor, signal, policy, current } = job;
  const target = { url: "https://www.bilibili.com/video/" + id, page };
  const transcript = action === "transcript";
  current();
  const info = await call("bili_extract", {
    ...target,
    overview: !transcript,
    max_chars: 4500,
    ...(query ? { query } : { cursor: cursor || 0 }),
  });
  current();
  if (
    info.part !== page ||
    !/^BV[A-Za-z0-9]{10}$/.test(info.bvid) ||
    (id.startsWith("av") ? "av" + info.aid : info.bvid) !== id
  )
    throw Error("VIDEO_SOURCE_UNAVAILABLE");
  const duration = info.duration_sec * 1000;
  if (!Number.isFinite(duration) || duration <= 0 || duration > 3600000)
    throw Error("VIDEO_LIMIT");
  const t = info.transcript;
  const metadata = {
    reader: "agy-bili",
    untrustedContent: true,
    part: page,
    totalParts: info.total_parts,
    title: clip(info.title, 300),
    chapters: (info.chapters || [])
      .slice(0, 40)
      .map((/** @type {any} */ ch) => ({
        time: clip(ch.time, 12),
        title: clip(ch.title, 100),
      })),
    ...(action !== "danmaku" && {
      subtitleSource: clip(info.subtitle_source, 80),
      transcript: {
        mode: t.mode,
        text: clip(t.text, 4800),
        totalCues: t.total_cues,
        returnedCues: t.returned_cues,
        matchCount: t.match_count,
        nextCursor: t.next_cursor ?? null,
      },
    }),
  };
  if (transcript) return { duration, metadata, images: [] };
  if (action === "danmaku") {
    const data = await call("bili_danmaku", { ...target, limit: 60 });
    if (data.part !== page || data.bvid !== info.bvid)
      throw Error("APP_RESPONSE_INVALID");
    return {
      duration,
      metadata: {
        ...metadata,
        danmaku: (data.danmaku || [])
          .slice(0, 60)
          .map((/** @type {unknown} */ x) => clip(x, 120)),
      },
      images: [],
    };
  }
  const mode = action === "overview" ? "storyboard" : action;
  const grid = await call("bili_media", { ...target, mode, count: 6 });
  current();
  const image = await sheetImage(grid, info.bvid, page, mode, policy, signal);
  return {
    duration,
    images: [image],
    metadata: {
      ...metadata,
      ...(mode === "slides" && {
        distinctSlides: grid.distinct_slides,
        anchors: (grid.slide_anchors || [])
          .slice(0, 6)
          .map((/** @type {any} */ a) => ({
            time: clip(a.time, 12),
            excerpt: clip(a.excerpt, 90),
          })),
      }),
      ...(mode === "peaks" && {
        peaks: (grid.peaks || []).slice(0, 6).map((/** @type {any} */ p) => ({
          time: clip(p.time, 12),
          count: p.danmaku_count,
          source: clip(p.source, 40),
          samples: (p.sample_danmaku || [])
            .slice(0, 3)
            .map((/** @type {unknown} */ x) => clip(x, 100)),
        })),
      }),
    },
  };
}
