// @ts-check
/** @typedef {"image" | "video" | "audio" | "file"} MediaKind */
/** @template {MediaKind} K
 * @typedef {{kind: K, bytes: Buffer, mimeType?: string} | {kind: K, url: string}} MediaSource
 * Sources are supplied by the caller that owns authorization and provenance.
 */
/** @template {MediaKind} K
 * @typedef {{kind: K, bytes: Buffer, mimeType: string}} MediaAsset
 */
/** @template {MediaKind} K, P, O
 * @typedef {(asset: MediaAsset<K>, options: O) => Promise<P>} ModalityHandler
 */
/** @typedef {{toolImages: "inline" | "scoped-native" | "inline-and-scoped-native"}} BackendMediaCapabilities
 * Backend adapters own all host paths and grants.
 */

/** @param {MediaAsset<"image">} asset */
export function imagePart(asset) {
  return {
    type: "image",
    mimeType: asset.mimeType,
    data: asset.bytes.toString("base64"),
  };
}
