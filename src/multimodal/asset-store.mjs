import { mergeProtection } from "../memory/protection.mjs";
import {
  isWorldMedia,
  mergeMediaRecords,
  syncMediaPath,
  WORLD_MEDIA_DIR,
} from "../core/media-record.mjs";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { atomicJSON } from "../core/config.mjs";
import { decodeAnimation } from "./animation.mjs";
import {
  imageAsset,
  imageTiming,
  prepareImage,
  resolveImage,
} from "./image.mjs";
import { downloadImage } from "./image-download.mjs";
import { imagePart } from "./contract.mjs";
import { mediaLimits } from "./limits.mjs";

const SOURCE_INDEX_TTL_MS = 60_000;

function imageSources(meta) {
  return meta.sources?.length
    ? meta.sources
    : [
        {
          eventId: meta.sourceEventId || meta.eventId,
          type: meta.sourceType,
          index: meta.sourceIndex,
        },
      ];
}

function sourceKey(eventId, index) {
  return JSON.stringify([eventId, index]);
}

export class MediaAssetStore {
  #sourceIndexes = new Map();

  constructor(
    root,
    {
      fetchBuffer = downloadImage,
      decode = decodeAnimation,
      worldRoot = path.join(path.dirname(root), WORLD_MEDIA_DIR),
    } = {},
  ) {
    this.root = root;
    this.worldRoot = worldRoot;
    this.fetchBuffer = fetchBuffer;
    this.decode = decode;
    this.activeAnimations = 0;
    this.activeDownloads = 0;
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  }
  dir(agentId, root = this.root) {
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(agentId)) throw Error("INVALID_AGENT");
    return path.join(root, agentId);
  }
  #location(agentId, id) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw Error("INVALID_MEDIA_ID");
    const world = this.dir(agentId, this.worldRoot);
    if (
      [".json", ".bin"].some((ext) => fs.existsSync(path.join(world, id + ext)))
    )
      return world;
    return this.dir(agentId);
  }
  #ids(agentId) {
    const roots = [this.root, this.worldRoot];
    const ids = new Set();
    for (const root of roots) {
      const dir = this.dir(agentId, root);
      if (!fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir))
        if (/^[a-f0-9]{64}\.json$/.test(file)) ids.add(file.slice(0, -5));
    }
    return [...ids];
  }
  put(agentId, buffer, mimeType, meta = {}) {
    return this.putAsset(agentId, imageAsset(buffer, mimeType), meta);
  }
  putAsset(agentId, { bytes: buffer, mimeType }, meta) {
    const id = createHash("sha256").update(buffer).digest("hex");
    const location = this.#location(agentId, id);
    const world = this.dir(agentId, this.worldRoot);
    const existing = this.#metadataAt(location, id);
    if (location !== world && isWorldMedia(existing))
      throw Error("MEDIA_NOT_FOUND");
    // A partial world record must not fall back to a less restricted channel
    // copy or be replaced with ordinary metadata.
    if (location === world && !existing) throw Error("MEDIA_NOT_FOUND");
    const record = {
      ...mergeMediaRecords(existing, meta),
      id,
      mimeType,
      bytes: buffer.length,
    };
    const dir = location === world || isWorldMedia(record) ? world : location;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, id + ".bin"), buffer, { mode: 0o600 });
    atomicJSON(path.join(dir, id + ".json"), record);
    if (dir === world && location !== world && existing) {
      for (const ext of [".bin", ".json"])
        syncMediaPath(path.join(dir, id + ext));
      for (const folder of [dir, this.worldRoot, path.dirname(this.worldRoot)])
        syncMediaPath(folder, true);
      fs.rmSync(path.join(location, id + ".json"), { force: true });
      fs.rmSync(path.join(location, id + ".bin"), { force: true });
      syncMediaPath(location, true);
    }
    const index = this.#sourceIndexes.get(agentId);
    if (index) this.#indexRecord(index, record);
    return { id, mimeType, bytes: buffer.length };
  }
  metadata(agentId, id) {
    const dir = this.#location(agentId, id);
    const record = this.#metadataAt(dir, id);
    return dir !== this.dir(agentId, this.worldRoot) && isWorldMedia(record)
      ? null
      : record;
  }
  #metadataAt(dir, id) {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, id + ".json"), "utf8"));
    } catch {
      return null;
    }
  }
  asset(agentId, id) {
    const meta = this.metadata(agentId, id);
    if (!meta) throw Error("MEDIA_NOT_FOUND");
    const bytes = fs.readFileSync(
      path.join(this.#location(agentId, id), id + ".bin"),
    );
    return { kind: "image", bytes, mimeType: meta.mimeType };
  }
  read(agentId, id) {
    return imagePart(this.asset(agentId, id));
  }
  async prepare(asset, options) {
    const decode = async (...args) => {
      if (this.activeAnimations >= 2) throw Error("ANIMATION_DECODER_BUSY");
      this.activeAnimations++;
      try {
        return await this.decode(...args);
      } finally {
        this.activeAnimations--;
      }
    };
    return prepareImage(asset, { ...options, decode });
  }
  async view(agentId, id, animation, signal, asset = this.asset(agentId, id)) {
    const prepared = await this.prepare(asset, { animation, signal });
    const timing = imageTiming(prepared, id, animation);
    const media = { id, mimeType: asset.mimeType, bytes: asset.bytes.length };
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ...media,
            animated: Boolean(timing),
            ...(timing && {
              animation: timing,
              hint: "以下图片来自同一张动图。complete=false 时未展示全部帧，可用 sticker_read(mediaId, animation) 按 next 分页或细看指定时段。收藏与发送沿用原始 mediaId。",
            }),
          }),
        },
        ...prepared.images.flatMap((image, i) => [
          ...(timing
            ? [
                {
                  type: "text",
                  text: `动图帧 ${timing.frames[i].index}，时间 ${timing.frames[i].timeMs} ms，持续 ${timing.frames[i].durationMs} ms`,
                },
              ]
            : []),
          imagePart(image),
        ]),
      ],
    };
  }
  segment(agentId, id) {
    return {
      type: "image",
      data: {
        file: "base64://" + this.asset(agentId, id).bytes.toString("base64"),
      },
    };
  }
  #indexRecord(index, meta) {
    for (const { eventId, type, index: offset } of imageSources(meta))
      if (eventId && type === "image" && Number.isInteger(offset))
        index.ids.set(sourceKey(eventId, offset), meta.id);
  }
  cachedSource(agentId, eventId, index, authorize) {
    if (!eventId) return null;
    let sources = this.#sourceIndexes.get(agentId);
    if (!sources || Date.now() >= sources.expiresAt) {
      sources = { ids: new Map(), expiresAt: Date.now() + SOURCE_INDEX_TTL_MS };
      for (const id of this.#ids(agentId)) {
        const meta = this.metadata(agentId, id);
        if (meta) this.#indexRecord(sources, meta);
      }
      this.#sourceIndexes.set(agentId, sources);
    }
    const key = sourceKey(eventId, index);
    const id = sources.ids.get(key);
    if (!id) return null;
    const meta = this.metadata(agentId, id);
    // Re-read provenance before checking bytes or revealing a cached hit.
    if (
      !meta ||
      !imageSources(meta).some(
        (source) =>
          source.eventId === eventId &&
          source.type === "image" &&
          source.index === index,
      )
    )
      return null;
    authorize?.(meta);
    if (!fs.existsSync(path.join(this.#location(agentId, id), id + ".bin")))
      return null;
    return { id, mimeType: meta.mimeType, bytes: meta.bytes };
  }
  async fromMessage(
    agentId,
    event,
    index = 0,
    { signal, assertActive, authorize, fallback, onAsset } = {},
  ) {
    const active = () => {
      if (signal?.aborted) throw Error("ABORTED");
      assertActive?.();
    };
    active();
    const segments = event.payload?.segments || [],
      images = segments.filter((s) => s.type === "image");
    if (!Number.isInteger(index) || index < 0 || index >= images.length)
      throw Error("IMAGE_NOT_FOUND");
    authorize?.(event);
    const cached = this.cachedSource(agentId, event.id, index, authorize);
    if (cached) {
      if (onAsset) onAsset(this.asset(agentId, cached.id));
      return cached;
    }
    const data = images[index].data || {};
    if (Number(data.file_size || data.size) > mediaLimits.animationBytes)
      throw Error("IMAGE_TOO_LARGE");
    const url = data.url;
    if (!url && !fallback) throw Error("IMAGE_URL_UNAVAILABLE");
    if (this.activeDownloads >= 2) throw Error("IMAGE_DOWNLOAD_BUSY");
    this.activeDownloads++;
    try {
      let result;
      try {
        if (!url) throw Error("IMAGE_URL_UNAVAILABLE");
        result = await resolveImage(
          { kind: "image", url },
          {
            signal,
            fetchBuffer: this.fetchBuffer,
          },
        );
      } catch (error) {
        active();
        if (
          !fallback ||
          ![
            "IMAGE_DOWNLOAD_HTTP_ERROR",
            "IMAGE_DOWNLOAD_FAILED",
            "IMAGE_URL_UNAVAILABLE",
          ].includes(error.message)
        )
          throw error;
        try {
          const raw = await fallback(data, error);
          result = imageAsset(Buffer.isBuffer(raw) ? raw : raw.buffer);
        } catch (nativeError) {
          // Retain only a known code, never provider text or a signed URL.
          if (nativeError !== error) nativeError.cause = Error(error.message);
          throw nativeError;
        }
      }
      active();
      authorize?.(event);
      const stored = this.putAsset(agentId, result, {
        sourceEventId: event.id,
        sourceType: "image",
        sourceIndex: index,
        conversation: event.conversation,
        ...mergeProtection(event),
        protectedOperations: event.protectedOperations === true,
      });
      authorize?.(this.metadata(agentId, stored.id));
      onAsset?.(result);
      return stored;
    } finally {
      this.activeDownloads--;
    }
  }
  collect(agentId, id, { title, tags = [] }) {
    const meta = this.metadata(agentId, id);
    if (!meta) throw Error("MEDIA_NOT_FOUND");
    if (
      typeof title !== "string" ||
      title.length > 300 ||
      !Array.isArray(tags) ||
      tags.some((s) => typeof s !== "string" || s.length > 80)
    )
      throw Error("INVALID_STICKER");
    atomicJSON(path.join(this.#location(agentId, id), id + ".json"), {
      ...meta,
      sticker: true,
      title,
      tags,
    });
    return { id, title, tags };
  }
  list(agentId, query = "") {
    return this.#ids(agentId)
      .map((id) => this.metadata(agentId, id))
      .filter(
        (x) => x?.sticker && JSON.stringify([x.title, x.tags]).includes(query),
      )
      .slice(0, 30);
  }
  saved(agentId, { query = "", offset = 0, limit = 10 } = {}) {
    const rows = this.#ids(agentId)
      .map((id) => this.metadata(agentId, id))
      .filter(
        (x) =>
          x &&
          (x.saved || x.generatedBy || x.appRecordId) &&
          String(x.title || "生成图").includes(query),
      )
      .sort(
        (a, b) =>
          String(b.createdAt || "").localeCompare(String(a.createdAt || "")) ||
          a.id.localeCompare(b.id),
      );
    return {
      items: rows.slice(offset, offset + limit),
      nextOffset: offset + limit < rows.length ? offset + limit : null,
    };
  }
}
