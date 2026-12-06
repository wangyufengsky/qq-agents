import { runMediaProcess } from "./process.mjs";
import { imageMime } from "./image-format.mjs";
import { imagePart } from "./contract.mjs";
import { MAX_VIDEO_DETAIL_FRAMES } from "./video-policy.mjs";
import { mediaLimits } from "./limits.mjs";

const localVideo = [
  "-protocol_whitelist",
  "file",
  "-format_whitelist",
  "mov,matroska,webm",
];
export async function readVideoProcess(
  command,
  args,
  signal,
  maxBuffer = 2 * 1024 * 1024,
) {
  signal.throwIfAborted();
  try {
    return await runMediaProcess(command, args, {
      signal,
      timeoutMs: 30_000,
      maxBytes: maxBuffer,
      errors: {
        failed: "VIDEO_DECODE_FAILED",
        unavailable: "VIDEO_DECODER_UNAVAILABLE",
        limit: "VIDEO_DECODE_FAILED",
        timeout: "VIDEO_DECODE_TIMEOUT",
      },
    });
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  }
}

export async function probeVideo(file, signal) {
  const result = await readVideoProcess(
    "ffprobe",
    [
      "-v",
      "error",
      "-max_pixels",
      String(mediaLimits.videoPixels),
      ...localVideo,
      "-show_entries",
      "stream=codec_type,codec_name,width,height,avg_frame_rate,sample_aspect_ratio,nb_frames,duration,start_time:stream_tags=DURATION:stream_disposition=attached_pic:stream_side_data=rotation:format=duration,start_time,format_name:format_tags=major_brand",
      "-of",
      "json",
      file,
    ],
    signal,
    32 * 1024,
  );
  const { format, streams } = JSON.parse(result.toString());
  const duration = Math.floor(Number(format?.duration) * 1000);
  const video = streams?.find(
    ({ codec_type, disposition }) =>
      codec_type === "video" && !disposition?.attached_pic,
  );
  const { width, height } = video ?? {};
  if (
    !Number.isFinite(duration) ||
    duration < 250 ||
    duration > mediaLimits.videoDurationMs ||
    !(width > 0 && height > 0 && width * height <= mediaLimits.videoPixels)
  )
    throw Error("VIDEO_LIMIT");
  const [sarWidth, sarHeight] = (video.sample_aspect_ratio || "")
    .split(":")
    .map(Number);
  const [rate, divisor] = (video.avg_frame_rate || "").split("/").map(Number);
  const fps = rate / divisor;
  const rotation =
    video.side_data_list?.find(({ rotation }) => rotation !== undefined)
      ?.rotation || 0;
  const aspect =
    (width / height) *
    (sarWidth > 0 && sarHeight > 0 ? sarWidth / sarHeight : 1);
  const containerStart = Number(format.start_time) || 0;
  const timestamp = Number(video.start_time);
  const videoStart = Number.isFinite(timestamp) ? timestamp : containerStart;
  const relativeStart = videoStart - containerStart;
  const start = Math.max(0, Math.round(relativeStart * 1000));
  const trackDuration = Number(video.duration);
  // Matroska's DURATION tag stores the end timestamp, not the track length.
  const trackEnd = (video.tags?.DURATION || "")
    .split(":")
    .reduce((time, part) => time * 60 + Number(part), 0);
  const end = Math.min(
    duration,
    trackDuration > 0
      ? Math.round((relativeStart + trackDuration) * 1000)
      : trackEnd > 0
        ? Math.round((trackEnd - containerStart) * 1000)
        : duration,
  );
  return {
    duration,
    videoStart: start,
    videoEnd: end,
    aspect: rotation % 180 === 0 ? aspect : 1 / aspect,
    fps: Number.isFinite(fps) && fps > 0 ? fps : null,
    frames: Number(video.nb_frames) || null,
    codec: video.codec_name,
    audio: streams.find(({ codec_type }) => codec_type === "audio")?.codec_name,
    mp4:
      format.format_name.split(",").includes("mp4") &&
      format.tags?.major_brand?.trim() !== "qt",
  };
}

const ffmpeg = (args, signal) =>
  readVideoProcess(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      "-filter_threads",
      "2",
      ...args,
      "-threads",
      "2",
      "-c:v",
      "mjpeg",
      "-q:v",
      "4",
      "-f",
      "image2pipe",
      "pipe:1",
    ],
    signal,
  );
const fit = (w, h) => `scale=${w}:${h},setsar=1`;

const image = (bytes) => {
  try {
    if (imageMime(bytes) === "image/jpeg")
      return imagePart({ kind: "image", bytes, mimeType: "image/jpeg" });
  } catch {
    // A child process can exit successfully without producing a complete frame.
  }
  throw Error("VIDEO_DECODE_FAILED");
};

export function videoTime(ms) {
  const whole = Math.floor(ms / 1000);
  return [Math.floor(whole / 60), whole % 60]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

function samples(start, end, count, { frames, fps }) {
  const frameMs = fps ? 1000 / fps : 0;
  count = Math.min(
    count,
    frames || Infinity,
    Math.max(1, Math.floor((end - start) / (frameMs || 1))),
  );
  return [
    ...new Set(
      Array.from({ length: count }, (_, i) =>
        Math.floor(start + ((i + 0.5) * (end - start)) / count),
      ),
    ),
  ];
}

function input(file, at) {
  return [
    "-threads",
    "2",
    "-max_pixels",
    String(mediaLimits.videoPixels),
    ...localVideo,
    "-ss",
    (at / 1000).toFixed(3),
    "-i",
    file,
  ];
}

function dimensions(aspect, width, height) {
  const even = (n) => Math.max(2, Math.floor(n / 2) * 2);
  return [
    even(Math.min(width, height * aspect)),
    even(Math.min(height, width / aspect)),
  ];
}

function seekSample(at, { videoStart, videoEnd, fps }) {
  if (!fps) return at;
  // Seek to the frame held at the sampled time. Seeking to an in-between
  // timestamp would pick the next frame, possibly past the end of the clip.
  const frameMs = 1000 / fps;
  return Math.max(
    videoStart,
    videoStart +
      Math.floor(
        Math.floor((Math.min(at, videoEnd - frameMs) - videoStart) / frameMs) *
          frameMs,
      ),
  );
}

async function sheet(file, times, info, maxEdge, signal) {
  const { aspect } = info;
  const cols = Math.min(
    times.length,
    Math.max(1, Math.round(Math.sqrt(times.length / aspect))),
  );
  const rows = Math.ceil(times.length / cols);
  const [width, height] = dimensions(aspect, maxEdge / cols, maxEdge / rows);
  const selectors = times
    .map((_, i) => `[${i}:V:0]${fit(width, height)}[v${i}]`)
    .join(";");
  const tracks = times.map((_, i) => `[v${i}]`).join("");
  const grid = times
    .map((_, i) => `${(i % cols) * width}_${Math.floor(i / cols) * height}`)
    .join("|");
  const args = times.flatMap((at) => input(file, seekSample(at, info)));
  const filter =
    times.length === 1
      ? "[0:V:0]" + fit(width, height) + "[grid]"
      : `${selectors};${tracks}xstack=inputs=${times.length}:layout=${grid}:fill=black[grid]`;
  const bytes = await ffmpeg(
    [
      ...args,
      "-filter_complex_threads",
      "2",
      "-filter_complex",
      filter,
      "-map",
      "[grid]",
      "-an",
      "-frames:v",
      "1",
    ],
    signal,
  );
  return {
    label: `第 1 至 ${times.length} 格由左到右、由上到下（${cols} 列、${rows} 行），原视频时间 ${times.map(videoTime).join("、")}`,
    timestampsMs: times,
    ...image(bytes),
  };
}

export async function videoOverview(file, info, policy, signal) {
  const { videoStart, videoEnd } = info;
  const duration = videoEnd - videoStart;
  if (duration <= 0) return [];
  const count = Math.min(
    policy.maxImages * 12,
    duration < 60_000
      ? 6 + Math.floor(duration / 30_000)
      : 8 + Math.floor((duration - 60_000) / 60_000),
  );
  const times = samples(videoStart, videoEnd, count, info);
  const images = [];
  for (let i = 0; i < times.length; i += 12)
    images.push(
      await sheet(file, times.slice(i, i + 12), info, policy.maxEdge, signal),
    );
  return images;
}

export async function videoDetails(file, info, start, end, policy, signal) {
  start = Math.max(start, info.videoStart);
  end = Math.min(end, info.videoEnd);
  if (end <= start) return [];
  const edge = Math.min(960, policy.maxEdge);
  const [width, height] = dimensions(info.aspect, edge, edge);
  const frames = [];
  for (const at of samples(
    start,
    end,
    Math.min(MAX_VIDEO_DETAIL_FRAMES, policy.maxImages),
    info,
  )) {
    const bytes = await ffmpeg(
      [
        ...input(file, seekSample(at, info)),
        "-map",
        "0:V:0",
        "-vf",
        fit(width, height),
        "-an",
        "-frames:v",
        "1",
      ],
      signal,
    );
    frames.push({
      ...image(bytes),
      label: `回看取样 ${videoTime(at)}（${at} 毫秒）`,
      timestampsMs: [at],
    });
  }
  return frames;
}

export async function embeddedVideoSubtitles(file, signal) {
  const result = await readVideoProcess(
    "ffprobe",
    [
      "-v",
      "error",
      ...localVideo,
      "-select_streams",
      "s",
      "-show_entries",
      "stream=index,codec_name:stream_tags=language",
      "-of",
      "json",
      file,
    ],
    signal,
    32 * 1024,
  );
  const streams = JSON.parse(result.toString()).streams || [];
  const textStreams = streams.filter(({ codec_name }) =>
    ["mov_text", "subrip", "ass", "ssa", "webvtt", "text"].includes(codec_name),
  );
  const stream =
    textStreams.find(({ tags }) =>
      /^(zh|chi|zho)(?:-|$)/i.test(tags?.language || ""),
    ) ?? textStreams[0];
  if (!stream) return "";
  const bytes = await readVideoProcess(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      ...localVideo,
      "-i",
      file,
      "-map",
      `0:${stream.index}`,
      "-c:s",
      "srt",
      "-f",
      "srt",
      "pipe:1",
    ],
    signal,
  );
  return bytes.toString("utf8");
}

export async function videoAudioClip(file, startMs, endMs, target, signal) {
  const length = (endMs - startMs) / 1000;
  if (length <= 0 || endMs - startMs > mediaLimits.videoSegmentMs)
    throw Error("VIDEO_RANGE_INVALID");
  await readVideoProcess(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      ...input(file, startMs),
      "-t",
      length.toFixed(3),
      "-map",
      "0:a:0",
      "-vn",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "pcm_s16le",
      "-n",
      target,
    ],
    signal,
    32 * 1024,
  );
}
