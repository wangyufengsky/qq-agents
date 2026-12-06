import { randomUUID } from "node:crypto";
import { extname, join } from "node:path";
import { mkdtemp, rm, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  MAX_DESKTOP_VIDEO_BYTES,
  probeVideo,
  VIDEO_EXTENSIONS,
} from "../video/frames.mjs";
import { z } from "zod";
import { supportsMessageImages } from "../backends/capabilities.mjs";
import { videoVision } from "../video/policy.mjs";
import { containsCredential } from "../core/secrets.mjs";
import { recallBoundary } from "../core/recall-boundary.mjs";
import { prepareImage, imageAsset, imageTiming } from "../multimodal/image.mjs";
import { imagePart } from "../multimodal/contract.mjs";
import { mediaLimits } from "../multimodal/limits.mjs";
import {
  desktopRoleToolsEnabled,
  desktopToolAvailable,
} from "../tools/desktop-policy.mjs";

const MAX_SOURCE_BYTES = mediaLimits.imageBytes;
const MAX_TEXT_BYTES = 12 * 1024;
const MAX_CACHED = 8;
const VIDEO_TTL = 10 * 60_000;
const videoFormats = new Map([
  ["mp4", "video/mp4"],
  ["mov", "video/quicktime"],
  ["webm", "video/webm"],
  ["mkv", "video/x-matroska"],
]);
const videoUploadSchema = z
  .object({
    client: z.string().uuid(),
    roomEpoch: z.string().uuid(),
    requestId: z.uuid().optional(),
    name: z.string().min(1).max(120),
  })
  .strict();

export function parseDesktopVideo(headers) {
  if (
    typeof headers["x-video-name"] !== "string" ||
    headers["x-video-name"].length > 1440
  )
    throw Error("DESKTOP_ATTACHMENT_INVALID");
  let name;
  try {
    name = decodeURIComponent(headers["x-video-name"]);
  } catch {
    throw Error("DESKTOP_ATTACHMENT_INVALID");
  }
  const data = videoUploadSchema.safeParse({
    client: headers["x-desktop-client"],
    roomEpoch: headers["x-desktop-room-epoch"],
    requestId: headers["x-desktop-request-id"],
    name,
  });
  const extension = extname(name).slice(1).toLowerCase();
  const bytes = Number(headers["content-length"]);
  if (
    !data.success ||
    !VIDEO_EXTENSIONS.includes(extension) ||
    /[/\\\p{Cc}\p{Cf}]/u.test(name) ||
    containsCredential(name) ||
    !Number.isSafeInteger(bytes) ||
    bytes < 1 ||
    bytes > MAX_DESKTOP_VIDEO_BYTES ||
    headers["content-type"] !== "application/octet-stream"
  )
    throw Error("DESKTOP_ATTACHMENT_INVALID");
  return { ...data.data, mimeType: videoFormats.get(extension), bytes };
}

export async function spoolDesktopVideo(upload, request, check) {
  const signal = AbortSignal.timeout(120_000);
  const abort = () => request.destroy();
  signal.addEventListener("abort", abort, { once: true });
  const dir = await mkdtemp(join(tmpdir(), "qq-desktop-video-"));
  const drop = () =>
    rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  const file = join(dir, "video");
  let kept = false;
  try {
    const out = await open(file, "wx", 0o600);
    let length = 0;
    try {
      for await (const chunk of request) {
        signal.throwIfAborted();
        check();
        length += chunk.length;
        if (length > upload.bytes) throw Error("DESKTOP_ATTACHMENT_INVALID");
        await out.writeFile(chunk);
      }
    } finally {
      await out.close();
    }
    if (length !== upload.bytes) throw Error("DESKTOP_ATTACHMENT_INVALID");
    check();
    const duration = await probeVideo(file, AbortSignal.timeout(10_000));
    check();
    kept = true;
    return {
      meta: Object.freeze({
        id: randomUUID(),
        name: upload.name,
        mimeType: upload.mimeType,
        bytes: length,
      }),
      video: { file, duration, drop },
    };
  } finally {
    signal.removeEventListener("abort", abort);
    if (!kept) await drop();
  }
}
export const MAX_DESKTOP_ATTACHMENT_BODY =
  Math.ceil(MAX_SOURCE_BYTES / 3) * 4 + 512;

const formats = new Map([
  [".txt", "text/plain"],
  [".md", "text/markdown"],
  [".csv", "text/csv"],
  [".json", "application/json"],
  [".png", "image/png"],
  [".apng", "image/png"],
  [".gif", "image/gif"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
]);
const uploadSchema = z
  .object({
    client: z.string().uuid(),
    roomEpoch: z.string().uuid(),
    requestId: z.uuid().optional(),
    name: z.string().min(1).max(120),
    data: z
      .string()
      .min(4)
      .max(Math.ceil(MAX_SOURCE_BYTES / 3) * 4),
  })
  .strict();

export function parseDesktopAttachment(input) {
  const parsed = uploadSchema.safeParse(input);
  if (!parsed.success) throw Error("DESKTOP_ATTACHMENT_INVALID");
  const { client, roomEpoch, requestId, name, data } = parsed.data;
  const mimeType = formats.get(extname(name).toLowerCase());
  if (!mimeType || /[/\\\p{Cc}\p{Cf}]/u.test(name) || containsCredential(name))
    throw Error("DESKTOP_ATTACHMENT_INVALID");
  const source = Buffer.from(data, "base64");
  if (
    !source.length ||
    source.length > MAX_SOURCE_BYTES ||
    source.toString("base64") !== data
  )
    throw Error("DESKTOP_ATTACHMENT_INVALID");
  return { client, roomEpoch, requestId, name, mimeType, source };
}

export class DesktopAttachments {
  #entries = new Map();
  busy = false;

  constructor({ unified = false } = {}) {
    this.unified = unified;
  }

  canReceive(config, agent, kind) {
    if (!agent || (!this.unified && !desktopRoleToolsEnabled(config, agent)))
      return false;
    if (kind === "video")
      return this.unified
        ? agent.tools.includes("video_read") && videoVision(agent, config)
        : desktopToolAvailable(agent, "video_read", config);
    if (kind === "text")
      return agent.files?.enabled === true && agent.files.receive === true;
    const backend = config.backends.find(({ id }) => id === agent.backendId);
    return (
      agent.behavior.imageInput.enabled &&
      backend &&
      supportsMessageImages(backend)
    );
  }

  availability(config, roles) {
    const agents = config.agents.filter(({ id }) =>
      roles.some((role) => role.id === id),
    );
    return {
      text: agents.some((agent) => this.canReceive(config, agent, "text")),
      image: agents.some((agent) => this.canReceive(config, agent, "image")),
      ...(agents.some((agent) => this.canReceive(config, agent, "video")) && {
        video: true,
      }),
    };
  }

  async prepare(upload, config, roles) {
    const { name, mimeType, source } = upload;
    const meta = Object.freeze({
      id: randomUUID(),
      name,
      mimeType,
      bytes: source.length,
    });
    if (!mimeType.startsWith("image/")) {
      if (!this.availability(config, roles).text)
        throw Error("DESKTOP_ATTACHMENT_UNAVAILABLE");
      if (source.length > MAX_TEXT_BYTES)
        throw Error("DESKTOP_ATTACHMENT_INVALID");
      let text;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(source);
      } catch {
        throw Error("DESKTOP_ATTACHMENT_INVALID");
      }
      if (
        !text.trim() ||
        /\p{Cc}/u.test(text.replace(/[\t\r\n]/g, "")) ||
        containsCredential(text)
      )
        throw Error("DESKTOP_ATTACHMENT_INVALID");
      return { meta, text };
    }
    const recipients = config.agents.filter(
      (agent) =>
        roles.some(({ id }) => id === agent.id) &&
        this.canReceive(config, agent, "image"),
    );
    if (!recipients.length) throw Error("DESKTOP_ATTACHMENT_UNAVAILABLE");
    const policies = recipients.map((agent) => agent.behavior.imageInput);
    const maxEdge = Math.min(...policies.map((policy) => policy.maxEdge));
    try {
      const view = await prepareImage(imageAsset(source, mimeType), {
        maxEdge,
        maxBytes: Math.min(...policies.map((policy) => policy.maxBytes)),
        animation: {
          limit: Math.min(
            ...policies.map((policy) =>
              Math.min(policy.maxImages, policy.animationFrames),
            ),
          ),
        },
        signal: AbortSignal.timeout(
          Math.min(...policies.map((policy) => policy.timeoutMs)),
        ),
      });
      return {
        meta,
        images: view.images,
        timing: imageTiming(view),
        maxEdge,
      };
    } catch (error) {
      if (
        [
          "IMAGE_DECODER_UNAVAILABLE",
          "IMAGE_PREVIEW_TIMEOUT",
          "ANIMATION_DECODER_UNAVAILABLE",
          "ANIMATION_DECODE_TIMEOUT",
        ].includes(error.message)
      )
        throw error;
      throw Error("DESKTOP_ATTACHMENT_INVALID", { cause: error });
    }
  }

  publish(entry, config, visits, send) {
    const kind = entry.video ? "video" : entry.images ? "image" : "text";
    const imageBytes = entry.images?.[0].bytes.length || 0;
    const recipients = new Map(
      config.agents
        .filter((agent) => {
          if (!visits.has(agent.id) || !this.canReceive(config, agent, kind))
            return false;
          const policy = agent.behavior.imageInput;
          return (
            !imageBytes ||
            (imageBytes <= policy.maxBytes && entry.maxEdge <= policy.maxEdge)
          );
        })
        .map((agent) => [agent.id, visits.get(agent.id)]),
    );
    if (!recipients.size) throw Error("DESKTOP_ATTACHMENT_UNAVAILABLE");
    this.#entries.set(entry.meta.id, { ...entry, recipients });
    try {
      // The room can prepare a model turn synchronously during publication.
      if (!send(entry.meta)) throw Error("DESKTOP_ATTACHMENT_UNAVAILABLE");
    } catch (error) {
      this.#entries.delete(entry.meta.id);
      throw error;
    }
    if (entry.video)
      this.#entries.get(entry.meta.id).timer = setTimeout(
        () => this.discard(entry.meta.id),
        VIDEO_TTL,
      ).unref();
    if (this.#entries.size > MAX_CACHED)
      this.discard(this.#entries.keys().next().value);
  }

  discard(id) {
    const entry = this.#entries.get(id);
    this.#entries.delete(id);
    clearTimeout(entry?.timer);
    void entry?.video?.drop();
  }

  clear() {
    for (const id of this.#entries.keys()) this.discard(id);
  }

  rememberVideo(id, agent, visit) {
    const entry = this.#entries.get(id);
    if (visit && entry?.video && entry.recipients.get(agent) === visit)
      (entry.viewed ??= new Set()).add(agent);
  }

  recentVideo(config, agent, visit) {
    if (!visit || !this.canReceive(config, agent, "video")) return;
    const entry = [...this.#entries.values()].findLast(
      (item) =>
        item.viewed?.has(agent.id) && item.recipients.get(agent.id) === visit,
    );
    if (entry)
      return {
        sourceId: entry.meta.id,
        name: entry.meta.name,
        durationMs: entry.video.duration,
      };
  }

  videoFor(id, agent, visit) {
    const entry = this.#entries.get(id);
    return visit && entry?.recipients.get(agent) === visit
      ? entry.video
      : undefined;
  }

  project(messages, config, agent, visit) {
    const imageInput = agent.behavior.imageInput;
    const images = [];
    const videoIds = new Set();
    let textBytes = 0;
    let imageBytes = 0;
    let imageEdge = 0;
    const prepared = messages.map((message) => {
      if (!message.attachments?.length) return message;
      const attachments = message.attachments.map((metadata) => {
        const entry = this.#entries.get(metadata.id);
        // A history lookup or a later visit carries only the public descriptor.
        if (!visit || entry?.recipients.get(agent.id) !== visit)
          return { ...metadata, contentUnavailable: true };
        if (entry.video && this.canReceive(config, agent, "video")) {
          videoIds.add(metadata.id);
          return {
            ...metadata,
            durationMs: entry.video.duration,
            videoAvailable: true,
          };
        }
        if (entry.text && this.canReceive(config, agent, "text")) {
          const length = Buffer.byteLength(entry.text);
          if (textBytes + length <= MAX_TEXT_BYTES) {
            textBytes += length;
            return { ...metadata, text: entry.text };
          }
        }
        if (
          entry.images &&
          entry.maxEdge <= imageInput.maxEdge &&
          this.canReceive(config, agent, "image")
        ) {
          let attached = 0;
          for (const [index, image] of entry.images.entries()) {
            if (
              images.length >= imageInput.maxImages ||
              imageBytes + image.bytes.length > imageInput.maxBytes ||
              (entry.timing && index >= imageInput.animationFrames)
            )
              break;
            imageBytes += image.bytes.length;
            imageEdge = Math.max(imageEdge, entry.maxEdge);
            const timing = entry.timing?.frames[index];
            images.push({
              ...imagePart(image),
              eventId: metadata.id,
              index,
              label: `管理员发送的图片附件（资料）：${metadata.name}${timing ? `，动图第 ${timing.index + 1}/${entry.timing.frameCount} 帧（${timing.timeMs} ms）` : ""}`,
            });
            attached++;
          }
          if (attached) return { ...metadata, includedAsImage: true };
        }
        return { ...metadata, contentUnavailable: true };
      });
      return { ...message, attachments };
    });
    return {
      messages: prepared,
      images,
      videoIds,
      assertCurrent: (currentConfig, currentAgent, currentVisit) => {
        const policy = currentAgent.behavior.imageInput;
        if (
          ((textBytes || images.length) && currentVisit !== visit) ||
          (textBytes &&
            !this.canReceive(currentConfig, currentAgent, "text")) ||
          (images.length &&
            (!this.canReceive(currentConfig, currentAgent, "image") ||
              images.length > policy.maxImages ||
              imageBytes > policy.maxBytes ||
              imageEdge > policy.maxEdge))
        )
          throw Error("DESKTOP_ATTACHMENT_UNAVAILABLE");
      },
    };
  }
}

export function gardenSnapshotAttachment(runtime, ctx, mediaId) {
  if (!mediaId) return [];
  const media = runtime.media.metadata(ctx.agentId, mediaId);
  if (
    media?.kind !== "garden-snapshot" ||
    media.mimeType !== "image/png" ||
    media.bytes > mediaLimits.imageBytes ||
    !media.sources?.some(
      ({ conversation }) => conversation === ctx.conversation,
    )
  )
    throw Error("DESKTOP_ATTACHMENT_UNAVAILABLE");
  recallBoundary(runtime, ctx, { publicOnly: true }).assert(media);
  return [
    {
      id: media.id,
      name: media.title + ".png",
      mimeType: media.mimeType,
      bytes: media.bytes,
      kind: "garden-snapshot",
    },
  ];
}
