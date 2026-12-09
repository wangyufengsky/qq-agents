// @ts-check
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  mediaAccess,
  mediaLease,
  mediaOriginal,
  mediaSubmitted,
  videoOriginal,
} from "../tools/media-lease.mjs";
import { animationFormat } from "../multimodal/image-format.mjs";
import { imageAsset } from "../multimodal/image.mjs";
import { mediaLimits, imagePreviewLimits } from "../multimodal/limits.mjs";
import { writeMediaStream } from "../multimodal/download.mjs";

const extensions = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
]);

/** @typedef {import("../multimodal/contract.mjs").MediaAsset<"image">} Image */
/** @typedef {{path: string, bytes: number, dev: number, ino: number, mtimeMs: number, kind?: "video"}} Grant */

export class AntigravityMedia {
  /** @param {string} [root] @param {boolean} [acp] */
  constructor(root, acp = false) {
    this.root = root;
    this.acp = acp;
    /** @type {string | null} */
    this.directory = null;
    /** @type {{grant: Grant, check: (() => void) | null, submitted?: () => void, identity?: symbol}[]} */
    this.files = [];
    this.delivered = 0;
    this.fileSequence = 0;
    this.bytes = 0;
    this.closed = false;
  }
  prepare() {
    if (!this.directory) {
      this.directory = fs.realpathSync(
        fs.mkdtempSync(path.join(this.root || os.tmpdir(), "qq-agy-media-")),
      );
      fs.chmodSync(this.directory, 0o700);
    }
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
      result[mediaAccess] ??
      (typeof result[mediaLease] === "function"
        ? () => {
            if (!result[mediaLease]()) throw Error("ANTIGRAVITY_TURN_INACTIVE");
          }
        : null);
    if (this.acp && result[videoOriginal]) {
      /** @type {import("../multimodal/contract.mjs").MediaAsset<"video"> & {identity: symbol, dispose: () => void}} */
      const asset = result[videoOriginal];
      try {
        access?.();
        const existing = this.files.find(
          ({ identity }) => identity === asset.identity,
        );
        if (existing) {
          existing.check = access;
          existing.submitted = result[mediaSubmitted];
          return this.#videoPath(result, existing.grant.path);
        }
        if (
          asset.size > mediaLimits.nativeVideoBytes ||
          this.delivered >= 32 ||
          this.bytes + asset.size > mediaLimits.antigravityTurnBytes
        )
          throw Error("ANTIGRAVITY_MEDIA_LIMIT");
        const file = path.join(this.prepare(), `video-${randomUUID()}.mp4`);
        this.fileSequence++;
        this.delivered++;
        this.bytes += asset.size;
        try {
          const { bytes } = await writeMediaStream(asset.open(), file, {
            signal,
            maxBytes: asset.size,
          });
          if (bytes !== asset.size) throw Error("ANTIGRAVITY_MEDIA_FAILED");
          if (this.closed || signal.aborted)
            throw Error("ANTIGRAVITY_TURN_INACTIVE");
          access?.();
          fs.chmodSync(file, 0o400);
          const { dev, ino, mtimeMs } = fs.statSync(file);
          this.files.push({
            grant: { kind: "video", path: file, bytes, dev, ino, mtimeMs },
            check: access,
            submitted: result[mediaSubmitted],
            identity: asset.identity,
          });
        } catch (error) {
          this.delivered--;
          this.bytes -= asset.size;
          fs.rmSync(file, { force: true });
          throw error;
        }
        return this.#videoPath(result, file);
      } finally {
        asset.dispose();
      }
    }
    access?.();

    /** @type {{asset: Image, frames: boolean} | undefined} */
    const original = this.acp ? result[mediaOriginal] : undefined;
    const content =
      original && !original.frames
        ? result.content.filter(
            (/** @type {any} */ part) => part.type !== "image",
          )
        : result.content;
    const images = this.#images({ content }).map(({ part, asset }) => ({
      asset,
      check: part[mediaAccess] ?? access,
    }));
    const items = original
      ? [{ asset: original.asset, check: access }, ...images]
      : images;
    if (!items.length) return result;
    const bytes = items.reduce(
      (total, item) => total + item.asset.bytes.length,
      0,
    );
    if (
      this.delivered + items.length > 32 ||
      this.bytes + bytes > mediaLimits.antigravityTurnBytes
    )
      throw Error("ANTIGRAVITY_MEDIA_LIMIT");

    /** @type {string[]} */
    const paths = [];
    /** @type {typeof this.files} */
    const created = [];
    try {
      for (const { asset, check } of items) {
        const extension = extensions.get(asset.mimeType);
        const file = path.join(
          this.prepare(),
          `image-${++this.fileSequence}.${extension}`,
        );
        const fd = fs.openSync(file, "wx", 0o400);
        paths.push(file);
        try {
          fs.writeFileSync(fd, asset.bytes);
        } finally {
          fs.closeSync(fd);
        }
        const { dev, ino, mtimeMs } = fs.statSync(file);
        created.push({
          grant: { path: file, bytes: asset.bytes.length, dev, ino, mtimeMs },
          check,
          submitted:
            this.acp && result[mediaAccess]
              ? result[mediaSubmitted]
              : undefined,
        });
      }
    } catch (error) {
      for (const file of paths) fs.rmSync(file, { force: true });
      throw Error("ANTIGRAVITY_MEDIA_FAILED", { cause: error });
    }
    this.files.push(...created);
    this.delivered += items.length;
    this.bytes += bytes;

    let index = 0;
    const text = original
      ? [
          {
            type: "text",
            text: `Exact original (${original.asset.mimeType}): call native read_file with Path=${JSON.stringify(paths[index++])}.${original.frames ? " The frame entries below are separate sampled previews." : ""}`,
          },
        ]
      : [];
    return {
      ...result,
      content: [
        ...text,
        ...content.map((/** @type {any} */ part) => {
          if (part.type !== "image") return part;
          const label = original ? "Sampled frame" : "Image";
          const number = index + (original ? 0 : 1);
          const file = JSON.stringify(paths[index++]);
          const alternate = this.acp
            ? ""
            : ` You can also call legacy view_file with AbsolutePath=${file}.`;
          return {
            type: "text",
            text: `${label} ${number}: pixels are not yet visible. Call native read_file with Path=${file} to inspect this image.${alternate} This path is authorized only for this turn.`,
          };
        }),
      ],
    };
  }
  /** @param {any} result @param {string} file */
  #videoPath(result, file) {
    return {
      ...result,
      content: [
        ...result.content,
        {
          type: "text",
          text: `Call native read_file with Path=${JSON.stringify(file)} in this turn to inspect this video. The path and metadata contain no video evidence.`,
        },
      ],
    };
  }
  /** @param {string} path */
  completeRead(path) {
    const file = this.files.find(({ grant }) => grant.path === path);
    if (!file?.submitted) return;
    const submitted = file.submitted;
    file.submitted = undefined;
    submitted();
  }
  catalog() {
    this.files = this.files.filter(({ grant, check }) => {
      try {
        check?.();
        return true;
      } catch {
        fs.rmSync(grant.path, { force: true });
        return false;
      }
    });
    return this.files.map(({ grant }) => grant);
  }
  close() {
    this.closed = true;
    this.files.length = 0;
    if (this.directory)
      fs.rmSync(this.directory, { recursive: true, force: true });
  }
}
