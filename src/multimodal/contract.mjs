// @ts-check
/** @typedef {"image" | "video" | "audio" | "file"} MediaKind */
/** @template {MediaKind} K
 * @typedef {{kind: K, url: string}} MediaSource
 * Sources are supplied by the caller that owns authorization and provenance.
 */
/** @template {MediaKind} K
 * @typedef {{kind: K, mimeType: string} & (K extends "image"
 * ? {bytes: Buffer}
 * : ({bytes: Buffer} | {size: number, open: () => import("node:stream").Readable}))} MediaAsset
 * A streaming reference opens a fresh reader and never exposes a host path.
 */

/** @param {MediaAsset<"image">} asset */
export function imagePart(asset) {
  return {
    type: "image",
    mimeType: asset.mimeType,
    data: asset.bytes.toString("base64"),
  };
}
