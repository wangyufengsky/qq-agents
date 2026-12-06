import {
  decodeAnimation,
  inspectAnimation,
  selectFrames,
} from "./animation.mjs";
import { imageDimensions, imageMime } from "./image-format.mjs";
import { imagePreviewLimits, mediaLimits } from "./limits.mjs";
import { ffmpegSingleThread, runMediaProcess } from "./process.mjs";
import { downloadImage } from "./image-download.mjs";

/** @param {import("./contract.mjs").MediaSource<"image">} source */
export async function resolveImage(
  source,
  { signal, fetchBuffer = downloadImage } = {},
) {
  const result =
    "url" in source
      ? await fetchBuffer(source.url, mediaLimits.animationBytes, { signal })
      : source.bytes;
  return imageAsset(
    Buffer.isBuffer(result) ? result : result.buffer,
    "mimeType" in source ? source.mimeType : undefined,
  );
}

/** @returns {import("./contract.mjs").MediaAsset<"image">} */
export function imageAsset(bytes, declaredMime) {
  const mimeType = imageMime(bytes);
  if (declaredMime && mimeType !== declaredMime)
    throw Error("IMAGE_MIME_MISMATCH");
  if (
    bytes.length > mediaLimits.animationBytes ||
    (bytes.length > mediaLimits.imageBytes &&
      !inspectAnimation(bytes, mimeType))
  )
    throw Error("IMAGE_TOO_LARGE");
  return { kind: "image", mimeType, bytes };
}

/** @param {import("./contract.mjs").MediaAsset<"image">} asset
 * @param {{maxEdge?: number, maxBytes?: number, signal?: AbortSignal, command?: string}} [options]
 * @returns {Promise<import("./contract.mjs").MediaAsset<"image">>} */
export async function fitImage(
  asset,
  {
    maxEdge = Infinity,
    maxBytes = mediaLimits.imageBytes,
    signal,
    command,
  } = {},
) {
  if (signal?.aborted) throw Error("ABORTED");
  const { width, height } = imageDimensions(asset.bytes, asset.mimeType);
  if (!width || !height || width * height > mediaLimits.imagePixels)
    throw Error("IMAGE_PIXEL_LIMIT");
  if (Math.max(width, height) <= maxEdge && asset.bytes.length <= maxBytes)
    return asset;
  const edge = Math.min(maxEdge, Math.max(width, height));
  const inputCodec = {
    "image/png": "png",
    "image/jpeg": "mjpeg",
    "image/webp": "webp",
  }[asset.mimeType];
  const bytes = await runMediaProcess(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      ...ffmpegSingleThread,
      "-protocol_whitelist",
      "pipe",
      "-f",
      "image2pipe",
      "-c:v",
      inputCodec,
      "-max_pixels",
      String(mediaLimits.imagePixels),
      "-i",
      "pipe:0",
      "-an",
      "-vf",
      `scale=w='min(${edge},iw)':h='min(${edge},ih)':force_original_aspect_ratio=decrease`,
      "-frames:v",
      "1",
      "-threads",
      "1",
      "-c:v",
      "mjpeg",
      "-q:v",
      "3",
      "-f",
      "image2pipe",
      "pipe:1",
    ],
    {
      command,
      signal,
      input: asset.bytes,
      timeoutMs: 6000,
      maxBytes,
      errors: {
        failed: "IMAGE_PREVIEW_FAILED",
        unavailable: "IMAGE_DECODER_UNAVAILABLE",
        timeout: "IMAGE_PREVIEW_TIMEOUT",
        limit: "IMAGE_OUTPUT_LIMIT",
      },
    },
  );
  if (bytes.length < 12) throw Error("IMAGE_PREVIEW_FAILED");
  return { kind: "image", bytes, mimeType: "image/jpeg" };
}

/** @param {import("./contract.mjs").MediaAsset<"image">} asset
 * @param {{animation?: object, maxEdge?: number, maxBytes?: number, signal?: AbortSignal, command?: string, decode?: typeof decodeAnimation}} [options] */
export async function prepareImage(
  asset,
  {
    animation,
    maxEdge,
    maxBytes,
    signal,
    command,
    decode = decodeAnimation,
  } = {},
) {
  const info = inspectAnimation(asset.bytes, asset.mimeType);
  if (!info)
    return {
      images: [await fitImage(asset, { maxEdge, maxBytes, signal, command })],
    };
  const selection =
    info.frames.length > 1 ? selectFrames(info, animation) : null;
  const frames = selection?.selected ?? info.frames;
  const images = await decode(asset.bytes, info, frames, {
    command,
    signal,
    ...(maxBytes && { maxOutputBytes: maxBytes }),
    maxEdge: selection
      ? Math.min(maxEdge ?? Infinity, imagePreviewLimits.animationEdge)
      : (maxEdge ?? Infinity),
  });
  return { images, info, selection };
}

export function imageTiming(prepared, mediaId, animation) {
  const { info, selection } = prepared;
  if (!selection) return null;
  const { format, frames, durationMs, width, height } = info;
  const { selected, nextFrameOffset, ...meta } = selection;
  return {
    format,
    frameCount: frames.length,
    durationMs,
    width,
    height,
    timing: "one cycle; missing/zero GIF and WebP delays use 100 ms",
    ...meta,
    frames: selected.map(({ index, timeMs, durationMs }) => ({
      index,
      timeMs,
      durationMs,
    })),
    nextFrameOffset,
    next:
      nextFrameOffset === null
        ? null
        : {
            mediaId,
            animation: {
              mode: "frames",
              offset: nextFrameOffset,
              limit: animation?.limit ?? 10,
              startMs: selection.startMs,
              endMs: selection.endMs,
            },
          },
  };
}
