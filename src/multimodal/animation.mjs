import { ffmpegSingleThread, runMediaProcess } from "./process.mjs";
import {
  PNG_SIGNATURE,
  imageMime,
  imageChunks,
  imageDimensions,
  animationFormat,
} from "./image-format.mjs";
import { mediaLimits, imagePreviewLimits } from "./limits.mjs";

// Inspect the GIF block structure before invoking a decoder. Compositing,
// transparency and disposal are left to FFmpeg, not reconstructed from patches.
export function inspectGif(data) {
  try {
    if (imageMime(data) !== "image/gif") throw Error();
  } catch {
    throw Error("INVALID_GIF");
  }
  const width = data.readUInt16LE(6),
    height = data.readUInt16LE(8);
  if (!width || !height || width * height > mediaLimits.imagePixels)
    throw Error("ANIMATION_PIXEL_LIMIT");
  let pos = 13,
    delayMs = 100,
    durationMs = 0;
  const frames = [];
  const skip = (size) => {
    if (pos + size > data.length) throw Error("INVALID_GIF");
    pos += size;
  };
  const blocks = () => {
    while (true) {
      if (pos >= data.length) throw Error("INVALID_GIF");
      const size = data[pos++];
      if (!size) break;
      skip(size);
    }
  };
  if (data[10] & 128) skip(3 * 2 ** ((data[10] & 7) + 1));
  while (pos < data.length) {
    const block = data[pos++];
    if (block === 0x3b) {
      if (!frames.length) throw Error("INVALID_GIF");
      return { width, height, durationMs, frames, format: "gif" };
    }
    if (block === 0x21) {
      if (pos >= data.length) throw Error("INVALID_GIF");
      const label = data[pos++];
      if (label === 0xf9) {
        if (pos + 6 > data.length || data[pos] !== 4 || data[pos + 5] !== 0)
          throw Error("INVALID_GIF");
        const delay = data.readUInt16LE(pos + 2);
        // Preserve nonzero GIF delays. A missing/zero delay uses 100 ms.
        delayMs = delay === 0 ? 100 : delay * 10;
        pos += 6;
      } else {
        blocks();
      }
    } else if (block === 0x2c) {
      if (pos + 9 > data.length) throw Error("INVALID_GIF");
      const left = data.readUInt16LE(pos),
        top = data.readUInt16LE(pos + 2);
      const w = data.readUInt16LE(pos + 4),
        h = data.readUInt16LE(pos + 6);
      const packed = data[pos + 8];
      if (!w || !h || left + w > width || top + h > height)
        throw Error("INVALID_GIF");
      skip(9);
      if (packed & 128) skip(3 * 2 ** ((packed & 7) + 1));
      if (pos >= data.length || data[pos] < 2 || data[pos] > 8)
        throw Error("INVALID_GIF");
      skip(1);
      blocks();
      frames.push({
        index: frames.length,
        timeMs: durationMs,
        durationMs: delayMs,
      });
      durationMs += delayMs;
      delayMs = 100;
      if (
        frames.length > mediaLimits.animationFrames ||
        durationMs > mediaLimits.animationDurationMs
      )
        throw Error("ANIMATION_LENGTH_LIMIT");
      if (frames.length * width * height > mediaLimits.animationPixels)
        throw Error("ANIMATION_PIXEL_LIMIT");
    } else {
      throw Error("INVALID_GIF");
    }
  }
  throw Error("INVALID_GIF");
}

export function selectFrames(info, options = {}) {
  const {
    mode = "overview",
    limit = 10,
    offset = 0,
    startMs = 0,
    endMs = info.durationMs,
  } = options;
  if (
    !["overview", "frames"].includes(mode) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > imagePreviewLimits.frames ||
    !Number.isInteger(offset) ||
    offset < 0 ||
    offset > mediaLimits.animationFrames ||
    !Number.isInteger(startMs) ||
    startMs < 0 ||
    !Number.isInteger(endMs) ||
    endMs > info.durationMs ||
    endMs <= startMs ||
    (mode === "overview" && offset !== 0)
  )
    throw Error("INVALID_ANIMATION_RANGE");
  const candidates = info.frames.filter(
    (f) => f.timeMs < endMs && f.timeMs + f.durationMs > startMs,
  );
  let selected;
  if (mode === "frames") {
    selected = candidates.filter((f) => f.index >= offset).slice(0, limit);
  } else if (candidates.length <= limit) {
    selected = candidates;
  } else {
    // Sample time rather than frame number: GIF delays can vary by frame.
    const indices = new Set();
    for (let i = 0; i < limit; i++) {
      const time =
        startMs + ((endMs - startMs - 1) * i) / Math.max(1, limit - 1);
      indices.add(candidates.find((f) => f.timeMs + f.durationMs > time).index);
    }
    // Long holds may select the same frame repeatedly; fill the remaining
    // budget with spatially distributed frame indices without dropping time samples.
    for (let i = 0; i < limit && indices.size < limit; i++)
      indices.add(
        candidates[Math.round(((candidates.length - 1) * i) / (limit - 1))]
          .index,
      );
    selected = candidates.filter((f) => indices.has(f.index));
  }
  if (!selected.length) throw Error("ANIMATION_FRAME_NOT_FOUND");
  const last = selected.at(-1).index;
  const nextFrameOffset =
    mode === "frames"
      ? (candidates.find((f) => f.index > last)?.index ?? null)
      : null;
  return {
    mode,
    startMs,
    endMs,
    selected,
    nextFrameOffset,
    complete: selected.length === info.frames.length,
    sampled: mode === "overview" && selected.length < candidates.length,
  };
}

/** @returns {import("./contract.mjs").MediaAsset<"image">[]} */
function splitPngs(data, count) {
  const images = [];
  let pos = 0;
  while (pos < data.length) {
    const start = pos;
    if (!data.subarray(pos, pos + 8).equals(PNG_SIGNATURE))
      throw Error("ANIMATION_DECODE_FAILED");
    pos += 8;
    while (true) {
      if (pos + 12 > data.length) throw Error("ANIMATION_DECODE_FAILED");
      const length = data.readUInt32BE(pos),
        type = data.toString("ascii", pos + 4, pos + 8);
      pos += length + 12;
      if (pos > data.length) throw Error("ANIMATION_DECODE_FAILED");
      if (type === "IEND") break;
    }
    images.push({
      kind: "image",
      mimeType: "image/png",
      bytes: data.subarray(start, pos),
    });
  }
  if (images.length !== count) throw Error("ANIMATION_DECODE_FAILED");
  return images;
}

function frameBudget(frames, dimensions, durationMs) {
  if (
    frames > mediaLimits.animationFrames ||
    durationMs > mediaLimits.animationDurationMs
  )
    throw Error("ANIMATION_LENGTH_LIMIT");
  if (
    frames * dimensions.width * dimensions.height >
    mediaLimits.animationPixels
  )
    throw Error("ANIMATION_PIXEL_LIMIT");
}

export function inspectAnimation(bytes, mimeType) {
  const format = animationFormat(bytes, mimeType);
  if (!format) return null;
  if (format === "gif") return inspectGif(bytes);
  const dimensions = imageDimensions(bytes, mimeType);
  if (
    !dimensions.width ||
    !dimensions.height ||
    dimensions.width * dimensions.height > mediaLimits.imagePixels
  )
    throw Error("ANIMATION_PIXEL_LIMIT");
  const frames = [];
  let durationMs = 0,
    frameCount,
    background;
  for (const { type, data } of imageChunks(bytes, mimeType)) {
    if (type === "acTL" && data.length === 8) frameCount = data.readUInt32BE(0);
    if (type === "ANIM" && data.length === 6)
      background = [data[2], data[1], data[0], data[3]];
    if (type !== "fcTL" && type !== "ANMF") continue;
    let duration, patch;
    if (type === "fcTL") {
      if (data.length !== 26) throw Error("INVALID_ANIMATION");
      duration = Math.max(
        1,
        Math.round(
          (data.readUInt16BE(20) * 1000) / (data.readUInt16BE(22) || 100),
        ),
      );
    } else {
      if (data.length < 24 || !background) throw Error("INVALID_ANIMATION");
      const x = data.readUIntLE(0, 3) * 2,
        y = data.readUIntLE(3, 3) * 2;
      const width = data.readUIntLE(6, 3) + 1,
        height = data.readUIntLE(9, 3) + 1;
      if (
        x + width > dimensions.width ||
        y + height > dimensions.height ||
        data[15] & 0xfc
      )
        throw Error("INVALID_ANIMATION");
      duration = data.readUIntLE(12, 3) || 100;
      patch = {
        x,
        y,
        width,
        height,
        dispose: Boolean(data[15] & 1),
        replace: Boolean(data[15] & 2),
        data: data.subarray(16),
      };
    }
    frames.push({
      index: frames.length,
      timeMs: durationMs,
      durationMs: duration,
      patch,
    });
    durationMs += duration;
    frameBudget(frames.length, dimensions, durationMs);
  }
  if (!frames.length || (format === "apng" && frameCount !== frames.length))
    throw Error("INVALID_ANIMATION");
  return { ...dimensions, format, frames, durationMs, background };
}

const errors = {
  failed: "ANIMATION_DECODE_FAILED",
  unavailable: "ANIMATION_DECODER_UNAVAILABLE",
  timeout: "ANIMATION_DECODE_TIMEOUT",
  limit: "ANIMATION_OUTPUT_LIMIT",
};

const decode = (args, input, options) =>
  runMediaProcess(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      ...ffmpegSingleThread,
      "-protocol_whitelist",
      "pipe",
      ...args,
    ],
    { ...options, input, errors },
  );

function webpStill(patch) {
  const header = Buffer.from("RIFF\0\0\0\0WEBP", "ascii");
  if (patch.data.toString("ascii", 0, 4) !== "ALPH") {
    header.writeUInt32LE(patch.data.length + 4, 4);
    return Buffer.concat([header, patch.data]);
  }
  // Lossy frame alpha needs the extended header when a frame stands alone.
  const extended = Buffer.alloc(18);
  extended.write("VP8X");
  extended.writeUInt32LE(10, 4);
  extended[8] = 0x10;
  extended.writeUIntLE(patch.width - 1, 12, 3);
  extended.writeUIntLE(patch.height - 1, 15, 3);
  header.writeUInt32LE(4 + extended.length + patch.data.length, 4);
  return Buffer.concat([header, extended, patch.data]);
}

function compose(canvas, patch, pixels, width) {
  for (let y = 0; y < patch.height; y++) {
    let i = y * patch.width * 4;
    let j = ((patch.y + y) * width + patch.x) * 4;
    if (patch.replace) {
      pixels.copy(canvas, j, i, i + patch.width * 4);
      continue;
    }
    for (const end = i + patch.width * 4; i < end; i += 4, j += 4) {
      const alpha = pixels[i + 3];
      if (!alpha) continue;
      const under = (canvas[j + 3] * (255 - alpha)) / 255;
      const total = alpha + under;
      for (let c = 0; c < 3; c++)
        canvas[j + c] = Math.round(
          (pixels[i + c] * alpha + canvas[j + c] * under) / total,
        );
      canvas[j + 3] = Math.round(total);
    }
  }
}

async function decodeWebp(info, frames, target, options) {
  // Packaged FFmpeg versions can decode still WebP but lack animation support.
  // Decode the RIFF frame payloads and preserve canvas blend/disposal here.
  const bg = Buffer.from(info.background);
  const canvas = Buffer.alloc(info.width * info.height * 4, bg);
  const selected = new Set(frames.map((frame) => frame.index));
  const output = [];
  let remaining = options.maxBytes;
  for (const frame of info.frames.slice(0, frames.at(-1).index + 1)) {
    const patch = frame.patch;
    const expected = patch.width * patch.height * 4;
    const pixels = await decode(
      [
        "-f",
        "webp_pipe",
        "-max_pixels",
        String(mediaLimits.imagePixels),
        "-i",
        "pipe:0",
        "-frames:v",
        "1",
        "-threads",
        "1",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgba",
        "pipe:1",
      ],
      webpStill(patch),
      { ...options, maxBytes: expected },
    );
    if (pixels.length !== expected) throw Error(errors.failed);
    compose(canvas, patch, pixels, info.width);
    if (selected.has(frame.index)) {
      const png = await decode(
        [
          "-f",
          "rawvideo",
          "-pixel_format",
          "rgba",
          "-video_size",
          `${info.width}x${info.height}`,
          "-i",
          "pipe:0",
          "-vf",
          `scale=${target}`,
          "-frames:v",
          "1",
          "-threads",
          "1",
          "-c:v",
          "png",
          "-f",
          "image2pipe",
          "pipe:1",
        ],
        canvas,
        { ...options, maxBytes: remaining },
      );
      remaining -= png.length;
      output.push(...splitPngs(png, 1));
    }
    if (patch.dispose)
      for (let y = 0; y < patch.height; y++) {
        const start = ((patch.y + y) * info.width + patch.x) * 4;
        canvas.fill(bg, start, start + patch.width * 4);
      }
  }
  return output;
}

/** @param {Buffer} data @param {any} info @param {any[]} frames
 * @param {{command?: string, signal?: AbortSignal, timeoutMs?: number, maxOutputBytes?: number, maxEdge?: number}} [options] */
export async function decodeAnimation(
  data,
  info,
  frames,
  {
    command,
    signal,
    timeoutMs = 15000,
    maxOutputBytes = imagePreviewLimits.resultBytes,
    maxEdge = imagePreviewLimits.animationEdge,
  } = {},
) {
  const ratio = Math.min(1, maxEdge / Math.max(info.width, info.height));
  const target = `${Math.max(1, Math.round(info.width * ratio))}:${Math.max(1, Math.round(info.height * ratio))}`;
  const timeout = AbortSignal.timeout(timeoutMs);
  const options = {
    command,
    maxBytes: maxOutputBytes,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  };
  try {
    if (info.format === "webp")
      return await decodeWebp(info, frames, target, options);
    const select = frames.map((frame) => `eq(n\\,${frame.index})`).join("+");
    const output = await decode(
      [
        "-f",
        info.format,
        ...(info.format === "gif"
          ? ["-ignore_loop", "1", "-min_delay", "0", "-default_delay", "10"]
          : ["-ignore_loop", "1"]),
        "-max_pixels",
        String(mediaLimits.imagePixels),
        "-i",
        "pipe:0",
        "-an",
        "-vf",
        `select=${select},scale=${target}`,
        "-fps_mode",
        "passthrough",
        "-frames:v",
        String(frames.length),
        "-threads",
        "1",
        "-c:v",
        "png",
        "-f",
        "image2pipe",
        "pipe:1",
      ],
      data,
      options,
    );
    return splitPngs(output, frames.length);
  } catch (error) {
    if (timeout.aborted && !signal?.aborted)
      throw Error(errors.timeout, { cause: error });
    throw error;
  }
}
