// @ts-check
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  imageAccess,
  mediaLease,
  mediaOriginal,
} from "../tools/media-lease.mjs";
import { animationFormat } from "../multimodal/image-format.mjs";
import { imageAsset } from "../multimodal/image.mjs";
import { mediaLimits, imagePreviewLimits } from "../multimodal/limits.mjs";

const extensions = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
]);

/** @typedef {import("../multimodal/contract.mjs").MediaAsset<"image">} Image */
/** @typedef {{path: string, bytes: number, dev: number, ino: number, mtimeMs: number}} Grant */

export class AntigravityMedia {
  /** @param {string} [root] @param {boolean} [direct] */
  constructor(root, direct = false) {
    this.root = root;
    this.direct = direct;
    /** @type {string | null} */
    this.directory = null;
    /** @type {Map<string, Grant>} */
    this.files = new Map();
    /** @type {Map<string, (() => void) | null>} */
    this.leases = new Map();
    /** @type {WeakMap<() => void, number>} */
    this.scopes = new WeakMap();
    this.nextScope = 0;
    /** @type {Set<string>} */
    this.seen = new Set();
    this.bytes = 0;
    this.closed = false;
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
      if (bytes > mediaLimits.animationBytes)
        throw Error("ANTIGRAVITY_MEDIA_LIMIT");
      try {
        const asset = imageAsset(buffer, part.mimeType);
        if (animationFormat(asset.bytes, asset.mimeType))
          throw Error("ANTIGRAVITY_MEDIA_FORMAT");
        return { part, asset };
      } catch (error) {
        if (error instanceof Error && error.message === "IMAGE_TOO_LARGE")
          throw Error("ANTIGRAVITY_MEDIA_LIMIT", { cause: error });
        throw Error("ANTIGRAVITY_MEDIA_FORMAT", { cause: error });
      }
    });
  }
  /** @param {any} result @param {AbortSignal} signal */
  async fromTool(result, signal) {
    if (this.closed || signal.aborted) throw Error("ANTIGRAVITY_TURN_INACTIVE");
    if (result.isError) return result;
    const access =
      result[imageAccess] ??
      (typeof result[mediaLease] === "function"
        ? () => {
            if (!result[mediaLease]()) throw Error("ANTIGRAVITY_TURN_INACTIVE");
          }
        : null);
    access?.();

    const images = this.#images(result);
    /** @type {Image | undefined} */
    const original = this.direct ? result[mediaOriginal] : undefined;
    const native = original
      ? [{ asset: original, check: access }]
      : this.direct
        ? []
        : images.map(({ part, asset }) => ({
            asset,
            check: part[imageAccess] ?? access,
          }));
    const accounted = [
      ...images.map(({ asset }) => asset),
      ...(original ? [original] : []),
    ];
    const keyed = new Map(
      accounted.map((asset) => [
        asset,
        createHash("sha256").update(asset.bytes).digest("hex"),
      ]),
    );
    const grants = native.map(({ asset, check }) => {
      let scope = 0;
      if (check) {
        scope = this.scopes.get(check) ?? ++this.nextScope;
        this.scopes.set(check, scope);
      }
      return { asset, check, key: `${keyed.get(asset)}-${scope}` };
    });
    const delivered =
      original || !this.direct
        ? grants.map(({ key, asset }) => ({ key, asset }))
        : images.map(({ asset }) => ({ key: keyed.get(asset) ?? "", asset }));
    if (original)
      for (const { asset } of images)
        delivered.push({ key: keyed.get(asset) ?? "", asset });
    const added = new Map(
      delivered
        .filter(({ key }) => !this.seen.has(key))
        .map(({ key, asset }) => [key, asset.bytes.length]),
    );
    if (
      this.seen.size + added.size > 32 ||
      this.bytes + [...added.values()].reduce((sum, size) => sum + size, 0) >
        64 * 1024 * 1024
    )
      throw Error("ANTIGRAVITY_MEDIA_LIMIT");

    const paths = [];
    /** @type {Map<string, Grant>} */
    const created = new Map();
    try {
      for (const { asset, key } of grants) {
        if (this.files.has(key) || created.has(key)) continue;
        const extension =
          asset.mimeType === "image/png" &&
          animationFormat(asset.bytes, asset.mimeType) === "apng"
            ? "apng"
            : extensions.get(asset.mimeType);
        const file = path.join(this.prepare(), `${key}.${extension}`);
        const fd = fs.openSync(file, "wx", 0o400);
        paths.push(file);
        try {
          fs.writeFileSync(fd, asset.bytes);
        } finally {
          fs.closeSync(fd);
        }
        const { dev, ino, mtimeMs } = fs.statSync(file);
        created.set(key, {
          path: file,
          bytes: asset.bytes.length,
          dev,
          ino,
          mtimeMs,
        });
      }
    } catch (error) {
      for (const file of paths) fs.rmSync(file, { force: true });
      throw Error("ANTIGRAVITY_MEDIA_FAILED", { cause: error });
    }
    for (const [key, bytes] of added) {
      this.seen.add(key);
      this.bytes += bytes;
    }
    for (const [key, file] of created) this.files.set(key, file);
    for (const { key, check } of grants) this.leases.set(key, check);

    if (original) {
      const file = this.files.get(grants[0].key);
      const animated = animationFormat(original.bytes, original.mimeType);
      const instruction = `Exact original (${original.mimeType}): use native read_file with Path=${JSON.stringify(file?.path)}. Only this turn authorizes that image.`;
      return {
        ...result,
        content: [
          {
            type: "text",
            text: animated
              ? instruction +
                " The image blocks below are sampled frames. Native reading of the container may show fewer frames."
              : instruction,
          },
          ...result.content.filter(
            (/** @type {any} */ part) => animated || part.type !== "image",
          ),
        ],
      };
    }
    if (this.direct || !grants.length) return result;
    let index = 0;
    return {
      ...result,
      content: result.content.map((/** @type {any} */ part) => {
        if (part.type !== "image") return part;
        const file = this.files.get(grants[index++].key);
        return {
          type: "text",
          text: `Image ${index}: pixels are not yet visible. Call native read_file with Path=${JSON.stringify(file?.path)} to inspect this exact image before describing it; legacy view_file with AbsolutePath=${JSON.stringify(file?.path)} is also supported. This path is authorized only for this turn. Preserve the original frame timing and sampled/complete metadata; do not infer unseen frames.`,
        };
      }),
    };
  }
  catalog() {
    for (const [key, check] of this.leases) {
      try {
        check?.();
      } catch {
        const file = this.files.get(key);
        if (file) fs.rmSync(file.path, { force: true });
        this.files.delete(key);
        this.leases.delete(key);
      }
    }
    return [...this.files.values()];
  }
  close() {
    this.closed = true;
    this.files.clear();
    this.leases.clear();
    this.seen.clear();
    if (this.directory)
      fs.rmSync(this.directory, { recursive: true, force: true });
  }
}
