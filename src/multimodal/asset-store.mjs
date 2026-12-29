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
import { imagePreviewLimits, mediaLimits } from "./limits.mjs";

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
    if (index) this.#indexRecord(index.writes ?? index.ids, record);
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
  async view(
    agentId,
    id,
    animation,
    signal,
    asset = this.asset(agentId, id),
    localSticker,
  ) {
    const prepared = await this.prepare(asset, { animation, signal });
    const timing = imageTiming(prepared);
    if (timing) {
      const { nextFrameOffset, startMs, endMs } = prepared.selection;
      timing.nextFrameOffset = nextFrameOffset;
      timing.next =
        nextFrameOffset === null
          ? null
          : {
              mediaId: id,
              animation: {
                mode: "frames",
                offset: nextFrameOffset,
                limit: animation?.limit ?? imagePreviewLimits.overviewFrames,
                startMs,
                endMs,
              },
            };
    }
    const media = { id, mimeType: asset.mimeType, bytes: asset.bytes.length };
    return {
      animated: Boolean(timing),
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ...media,
            ...localSticker,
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
    for (const source of imageSources(meta)) {
      const eventId = source.eventId || source.sourceEventId;
      if (eventId && source.type === "image" && Number.isInteger(source.index))
        index.set(sourceKey(eventId, source.index), meta.id);
    }
  }
  async #rebuild(agentId, index) {
    const dirs = [this.root, this.worldRoot].map((root) =>
      this.dir(agentId, root),
    );
    const records = await Promise.all(
      dirs.map(async (dir) => {
        try {
          return (await fs.promises.readdir(dir))
            .filter((file) => /^[a-f0-9]{64}\.json$/.test(file))
            .map((file) => path.join(dir, file));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          return [];
        }
      }),
    );
    const files = records.flat();
    for (let offset = 0; offset < files.length; offset += 32) {
      const batch = await Promise.all(
        files.slice(offset, offset + 32).map(async (file) => {
          try {
            return JSON.parse(await fs.promises.readFile(file, "utf8"));
          } catch {
            return null;
          }
        }),
      );
      for (const meta of batch) if (meta) this.#indexRecord(index.ids, meta);
    }
    // Merge observations published while disk reads were outstanding.
    for (const [key, id] of index.writes) index.ids.set(key, id);
    index.writes = null;
    index.expiresAt = Date.now() + SOURCE_INDEX_TTL_MS;
  }
  async cachedSource(agentId, eventId, index, authorize, signal) {
    if (signal?.aborted) throw Error("ABORTED");
    if (!eventId) return null;
    let sources = this.#sourceIndexes.get(agentId);
    if (!sources || (!sources.writes && Date.now() >= sources.expiresAt)) {
      sources = { ids: new Map(), writes: new Map(), expiresAt: 0 };
      this.#sourceIndexes.set(agentId, sources);
      sources.ready = this.#rebuild(agentId, sources).catch((error) => {
        this.#sourceIndexes.delete(agentId);
        throw error;
      });
    }
    if (signal) {
      const { promise, reject } = Promise.withResolvers();
      const abort = () => reject(Error("ABORTED"));
      signal.addEventListener("abort", abort, { once: true });
      try {
        await Promise.race([sources.ready, promise]);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    } else await sources.ready;
    if (signal?.aborted) throw Error("ABORTED");
    const key = sourceKey(eventId, index);
    const id = sources.ids.get(key);
    if (!id) return null;
    const meta = this.metadata(agentId, id);
    // Re-read provenance before checking bytes or revealing a cached hit.
    if (
      !meta ||
      !imageSources(meta).some(
        (source) =>
          (source.eventId || source.sourceEventId) === eventId &&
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
    const cached = await this.cachedSource(
      agentId,
      event.id,
      index,
      (meta) => {
        active();
        authorize?.(meta);
      },
      signal,
    );
    active();
    if (cached) {
      if (onAsset) onAsset(this.asset(agentId, cached.id));
      return cached;
    }
    authorize?.(event);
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
  collect(agentId, id, { title, tags }) {
    const meta = this.metadata(agentId, id);
    if (!meta) throw Error("MEDIA_NOT_FOUND");
    if (tags === undefined)
      tags =
        typeof meta.officialId === "string" &&
        meta.officialId.startsWith("official-")
          ? (meta.tags ?? [])
          : [];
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
