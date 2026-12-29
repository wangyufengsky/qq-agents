import { refreshImage } from "../transport/operations.mjs";
import { mediaUrl, resourceTransport } from "../core/qq-resources.mjs";
import { mergeProtection } from "../memory/protection.mjs";
import { imageAsset, resolveImage } from "../multimodal/image.mjs";
import { mediaLimits } from "../multimodal/limits.mjs";
import { imageDownloadError } from "../multimodal/image-download.mjs";
import { attachmentName } from "../transport/attachments.mjs";
import { allowed } from "../core/config.mjs";
import { recordedInput } from "../core/live-input.mjs";
import { recallBoundary, prepared } from "../core/recall-boundary.mjs";
import { hasRecallNotice } from "../memory/recalls.mjs";
import { isLogicalImportInput } from "../memory/input-state.mjs";
import { mediaAccess, mediaLease, mediaOriginal } from "./media-lease.mjs";

export function assertImageSource(runtime, ctx, value, eventId) {
  runtime.assertActive(ctx);
  if (!value) throw Error("MEDIA_NOT_FOUND");
  const memory = runtime.memory.bind(ctx.agentId);
  const boundary = recallBoundary(runtime, ctx);
  boundary.assert(value);
  const sources = value.sources?.length
    ? value.sources
    : [
        {
          eventId: value.sourceEventId || value.eventId,
          type: value.sourceType,
          index: value.sourceIndex,
        },
      ];
  const attachments = new Set(
    sources
      .filter(
        ({ type, index }) =>
          ["image", "file"].includes(type) &&
          Number.isInteger(index) &&
          index >= 0,
      )
      .map((source) => source.eventId || source.sourceEventId),
  );
  const ids = new Set(
    [
      value.type === "message.received" || value.type === "message.sent"
        ? value.id
        : null,
      value.type === "forward.node" ? value.payload?.rootEventId : null,
      value.eventId,
      value.sourceEventId,
      eventId,
      ...sources.flatMap((source) => [source.eventId, source.sourceEventId]),
    ].filter(Boolean),
  );
  const recalled = new Set();
  const parents = new Map();
  let independent = false;
  for (const id of ids) {
    boundary.assertId(id);
    const row = prepared(
      memory.db,
      "SELECT * FROM events WHERE agent_id=? AND id=?",
    ).get(ctx.agentId, id);
    if (!row) continue;
    const source = memory.transportEvent(row, ctx.conversation);
    boundary.assert(source);
    if (source.type === "forward.node" && source.payload?.rootEventId) {
      parents.set(id, source.payload.rootEventId);
      ids.add(source.payload.rootEventId);
    }
    if (
      row.status === "recalled" ||
      memory.recallAnnotation(id).recalled ||
      (row.kind === "message.received" &&
        row.message_id &&
        hasRecallNotice(memory.db, row))
    )
      recalled.add(id);
    else if (
      attachments.has(id) &&
      ["message.received", "message.sent"].includes(row.kind)
    )
      independent = true;
  }
  for (const [node, parent] of parents)
    if (recalled.has(parent)) recalled.add(node);
  // Recall withdraws one attachment receipt, while protected provenance
  // applies to the complete record above.
  if (
    eventId
      ? recalled.has(eventId) ||
        (value.type === "forward.node" &&
          recalled.has(value.payload?.rootEventId))
      : recalled.size && !independent
  )
    throw Error("IMAGE_SOURCE_RECALLED");
}

export async function viewImage(
  runtime,
  ctx,
  id,
  { animation, asset, original, eventId, onAuthorized, localSticker } = {},
) {
  const check = () => {
    const meta = runtime.media.metadata(ctx.agentId, id);
    assertImageSource(runtime, ctx, meta, eventId);
    return meta;
  };
  const meta = check();
  onAuthorized?.(meta);
  asset ??= runtime.media.asset(ctx.agentId, id);
  const { animated, ...result } = await runtime.media.view(
    ctx.agentId,
    id,
    animation,
    ctx.controller.signal,
    asset,
    localSticker,
  );
  check();
  if (original) result[mediaOriginal] = { asset, frames: animated };
  result[mediaAccess] = check;
  for (const part of result.content)
    if (part.type === "image") part[mediaAccess] = check;
  result[mediaLease] = () => {
    try {
      check();
      return true;
    } catch {
      return false;
    }
  };
  return result;
}

export async function readEventImage(
  runtime,
  ctx,
  event,
  { source, index = 0, onAsset },
  signal = ctx.controller.signal,
) {
  const authorize = (value) => assertImageSource(runtime, ctx, value, event.id);
  const segments = event.payload?.segments || [];
  source ||= segments.some((s) => s.type === "image") ? "image" : "file";
  if (source === "image") {
    const a = runtime.assertActive(ctx),
      connection = runtime.connection(a.connectionId);
    // Only a transport-observed image ID on this account may enter the native
    // stream. Never accept a URL, local path or model-supplied download target.
    const eligible = () =>
      connection.gateway === "napcat" &&
      allowed(runtime.agent(a.id), event.conversation, runtime.config) &&
      recordedInput(runtime, a.id, event.conversation, event.id) &&
      !isLogicalImportInput(runtime.memory.db, event.id);
    return runtime.media.fromMessage(ctx.agentId, event, index, {
      signal,
      authorize,
      onAsset,
      assertActive: () => runtime.assertActive(ctx),
      fallback: async (data, urlError) => {
        authorize(event);
        if (data.resource_id) {
          const url = await mediaUrl(runtime, a.id, event, data, signal);
          authorize(event);
          const asset = await resolveImage(
            { kind: "image", url },
            { signal, fetchBuffer: runtime.media.fetchBuffer },
          );
          authorize(event);
          return asset.bytes;
        }
        const file = data.file;
        if (
          !eligible() ||
          typeof file !== "string" ||
          !/^(?:[a-f0-9]{32}|\{[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\})\.(?:jpe?g|png|apng|gif|webp)$/i.test(
            file,
          )
        )
          throw urlError;
        const transport = resourceTransport(runtime, a.id, event);
        if (!transport?.connected) throw Error("QQ_NOT_CONNECTED");
        let result;
        try {
          result = await transport.downloadImage(file, {
            // QQ sometimes labels GIF bytes as .jpg; cap by bytes, not extension.
            maxBytes: mediaLimits.animationBytes,
            signal,
          });
        } catch (error) {
          const nativeFailure = imageDownloadError(error, signal);
          authorize(event);
          if (
            nativeFailure.message !== "IMAGE_DOWNLOAD_FAILED" &&
            nativeFailure.message !== "IMAGE_DOWNLOAD_HTTP_ERROR"
          )
            throw nativeFailure;
          let refreshed;
          try {
            refreshed = await refreshImage(transport, file, signal);
          } catch {
            if (signal?.aborted) throw Error("ABORTED");
            throw nativeFailure;
          }
          authorize(event);
          if (
            !eligible() ||
            typeof refreshed?.url !== "string" ||
            !/^https?:\/\//i.test(refreshed.url) ||
            refreshed.url === data.url
          )
            throw nativeFailure;
          const asset = await resolveImage(
            { kind: "image", url: refreshed.url },
            {
              signal,
              fetchBuffer: runtime.media.fetchBuffer,
            },
          );
          result = asset.bytes;
        }
        authorize(event);
        if (!eligible()) throw urlError;
        return result;
      },
    });
  }
  authorize(event);
  const attachment = segments.filter((s) => s.type === "file")[index]?.data;
  if (!attachment) throw Error("IMAGE_NOT_FOUND");
  if (!/\.(gif|apng|png|jpe?g|webp)$/i.test(attachmentName(attachment)))
    throw Error("IMAGE_ATTACHMENT_REQUIRED");
  if (
    Number(attachment.file_size || attachment.size) > mediaLimits.animationBytes
  )
    throw Error("IMAGE_TOO_LARGE");
  // Enter through the public tool gate: receive permission, source ownership,
  // connection allowlist, URL refresh and file quotas must all still apply.
  let file;
  try {
    file = await runtime.callTool(ctx, "file_download", {
      eventId: event.id,
      index,
    });
  } catch (error) {
    if (
      /^FILE_(TOO_LARGE|DOWNLOAD_|URL_DENIED|REDIRECT_)/.test(error.message) ||
      error.name === "TimeoutError"
    )
      throw imageDownloadError(error, signal);
    throw error;
  }
  const agent = runtime.assertActive(ctx);
  authorize(event);
  if (file.bytes > mediaLimits.animationBytes) throw Error("IMAGE_TOO_LARGE");
  const { buffer, meta } = runtime.files.read(
    ctx.agentId,
    file.fileId,
    Math.min(agent.files.maxBytes, mediaLimits.animationBytes),
  );
  authorize(meta);
  const asset = imageAsset(buffer);
  const media = runtime.media.putAsset(ctx.agentId, asset, {
    fileId: file.fileId,
    sourceEventId: event.id,
    sourceType: "file",
    sourceIndex: index,
    conversation: event.conversation,
    ...mergeProtection(event, meta),
    protectedOperations:
      event.protectedOperations === true || meta.protectedOperations,
    sources: meta.sources,
  });
  authorize(runtime.media.metadata(ctx.agentId, media.id));
  onAsset?.(asset);
  return media;
}
