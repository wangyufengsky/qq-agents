// @ts-check
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { mediaLease, mediaOriginal } from "../tools/media-lease.mjs";
import {
  animationFormat,
  imageDimensions,
} from "../multimodal/image-format.mjs";
import { imageAsset, fitImage } from "../multimodal/image.mjs";
import { imagePart } from "../multimodal/contract.mjs";
import { mediaLimits, imagePreviewLimits } from "../multimodal/limits.mjs";

const extensions = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
]);

/** @typedef {import("../multimodal/contract.mjs").MediaAsset<"image">} Image */
/** @typedef {{path: string, bytes: number, dev: number, ino: number, ctimeMs: number, mtimeMs: number}} Grant */

export class AntigravityMedia {
  /** @param {string} [root] @param {boolean} [direct] */
  constructor(root, direct = false) {
    this.root = root;
    /** @type {import("../multimodal/contract.mjs").BackendMediaCapabilities} */
    this.capabilities = {
      toolImages: direct ? "inline-and-scoped-native" : "scoped-native",
    };
    /** @type {string | null} */
    this.directory = null;
    /** @type {Map<string, Grant>} */
    this.files = new Map();
    /** @type {Map<string, (() => boolean)[]>} */
    this.leases = new Map();
    /** @type {Set<string>} */
    this.unrestricted = new Set();
    this.bytes = 0;
    this.closed = false;
  }
  get direct() {
    return this.capabilities.toolImages === "inline-and-scoped-native";
  }
  prepare() {
    this.directory ??= fs.realpathSync(
      fs.mkdtempSync(path.join(this.root || os.tmpdir(), "qq-agy-media-")),
    );
    fs.chmodSync(this.directory, 0o700);
    return this.directory;
  }
  /** @param {any} result @returns {{part: any, asset: Image}[]} */
  #images(result) {
    const images = result.content.filter(
      (/** @type {any} */ part) => part.type === "image",
    );
    if (images.length > imagePreviewLimits.frames)
      throw Error("ANTIGRAVITY_MEDIA_LIMIT");
    let bytes = 0;
    return images.map((/** @type {any} */ part) => {
      if (
        typeof part.data !== "string" ||
        part.data.length > Math.ceil(mediaLimits.imageBytes / 3) * 4
      )
        throw Error("ANTIGRAVITY_MEDIA_LIMIT");
      const buffer = Buffer.from(part.data, "base64");
      bytes += buffer.length;
      if (
        buffer.length > mediaLimits.imageBytes ||
        bytes > mediaLimits.animationBytes
      )
        throw Error("ANTIGRAVITY_MEDIA_LIMIT");
      try {
        return { part, asset: imageAsset(buffer, part.mimeType) };
      } catch {
        throw Error("ANTIGRAVITY_MEDIA_FORMAT");
      }
    });
  }
  /** @param {any} result @param {AbortSignal} signal */
  async fromTool(result, signal) {
    if (this.closed || signal.aborted) throw Error("ANTIGRAVITY_TURN_INACTIVE");
    if (result.isError) return result;
    const images = this.#images(result);
    if (!images.length) return result;
    const cap = Math.floor(imagePreviewLimits.acpInlineBytes / images.length);
    const maxEdge = Math.min(
      imagePreviewLimits.acpInlineEdge,
      Math.floor(4 * Math.sqrt(cap)),
    );
    const prepared = [];
    for (const { part, asset: original } of images) {
      if (animationFormat(original.bytes, original.mimeType))
        throw Error("ANTIGRAVITY_MEDIA_FORMAT");
      let inline = part;
      const originalRequested = result[mediaOriginal] === true;
      let native = !this.direct || originalRequested;
      if (originalRequested) inline = null;
      else if (this.direct) {
        const { width, height } = imageDimensions(
          original.bytes,
          original.mimeType,
        );
        if (original.bytes.length > cap || Math.max(width, height) > maxEdge) {
          native = true;
          try {
            inline = imagePart(
              await fitImage(original, { signal, maxBytes: cap, maxEdge }),
            );
          } catch (error) {
            if (
              !(error instanceof Error) ||
              error.message !== "IMAGE_OUTPUT_LIMIT"
            )
              throw error;
            inline = null;
          }
        }
      }
      prepared.push({ original, inline, native });
    }
    if (this.closed || signal.aborted) throw Error("ANTIGRAVITY_TURN_INACTIVE");
    return this.#project(result, prepared);
  }
  /** @param {any} result @param {{original: Image, inline: any, native: boolean}[]} images */
  #project(result, images) {
    if (typeof result[mediaLease] === "function" && !result[mediaLease]())
      throw Error("ANTIGRAVITY_TURN_INACTIVE");
    const prepared = images.map(({ original, inline, native }) => ({
      data: original.bytes,
      extension: extensions.get(original.mimeType),
      key: createHash("sha256").update(original.bytes).digest("hex"),
      inline,
      native,
    }));
    const unique = new Map(prepared.map((item) => [item.key, item]));
    const added = [...unique.values()].filter(
      (item) =>
        !this.files.has(item.key) ||
        (item.native && !this.files.get(item.key)?.path),
    );
    const newItems = added.filter((item) => !this.files.has(item.key));
    if (
      this.files.size + newItems.length > 32 ||
      this.bytes + newItems.reduce((n, item) => n + item.data.length, 0) >
        64 * 1024 * 1024
    )
      throw Error("ANTIGRAVITY_MEDIA_LIMIT");
    const created = [];
    const paths = [];
    try {
      for (const item of added) {
        const file = item.native
          ? path.join(this.prepare(), `${item.key}.${item.extension}`)
          : "";
        if (file) {
          const fd = fs.openSync(file, "wx", 0o400);
          paths.push(file);
          try {
            fs.writeFileSync(fd, item.data);
          } finally {
            fs.closeSync(fd);
          }
        }
        const { dev, ino, ctimeMs, mtimeMs } = file
          ? fs.statSync(file)
          : { dev: 0, ino: 0, ctimeMs: 0, mtimeMs: 0 };
        created.push({
          key: item.key,
          path: file,
          bytes: item.data.length,
          dev,
          ino,
          ctimeMs,
          mtimeMs,
        });
      }
    } catch {
      for (const file of paths) fs.rmSync(file, { force: true });
      throw Error("ANTIGRAVITY_MEDIA_FAILED");
    }
    for (const { key, ...file } of created) {
      if (!this.files.has(key)) this.bytes += file.bytes;
      this.files.set(key, file);
    }
    for (const item of prepared.filter((item) => item.native))
      if (typeof result[mediaLease] === "function")
        this.leases.set(item.key, [
          ...(this.leases.get(item.key) || []),
          result[mediaLease],
        ]);
      else this.unrestricted.add(item.key);
    let index = 0;
    return {
      ...result,
      content: result.content.flatMap((/** @type {any} */ part) => {
        if (part.type !== "image") return [part];
        const item = prepared[index++];
        if (!item.native) return [item.inline];
        const file = this.files.get(item.key);
        const instruction = this.direct
          ? `Image ${index}: read the exact original using native read_file with Path=${JSON.stringify(file?.path)}. Only this turn authorizes that image.`
          : `Image ${index}: pixels are not yet visible. Call native read_file with Path=${JSON.stringify(file?.path)} to inspect this exact image before describing it; legacy view_file with AbsolutePath=${JSON.stringify(file?.path)} is also supported. This path is authorized only for this turn. Preserve the original frame timing and sampled/complete metadata; do not infer unseen frames.`;
        return [
          ...(this.direct && item.inline ? [item.inline] : []),
          { type: "text", text: instruction },
        ];
      }),
    };
  }
  catalog() {
    for (const [key, leases] of this.leases) {
      if (!this.unrestricted.has(key) && !leases.some((lease) => lease())) {
        const file = this.files.get(key);
        if (file) {
          fs.rmSync(file.path, { force: true });
          this.bytes -= file.bytes;
        }
        this.files.delete(key);
        this.leases.delete(key);
      }
    }
    return [...this.files.values()].filter((file) => file.path);
  }
  close() {
    this.closed = true;
    this.files.clear();
    this.leases.clear();
    this.unrestricted.clear();
    if (this.directory)
      fs.rmSync(this.directory, { recursive: true, force: true });
  }
}
