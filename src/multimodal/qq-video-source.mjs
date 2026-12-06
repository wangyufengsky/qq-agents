import { extname } from "node:path";
import {
  currentHumanRequest,
  presentedHumanInput,
} from "../core/input-progress.mjs";
import { semanticInputVersion } from "../memory/input-state.mjs";
import { hasRecallNotice } from "../memory/recalls.mjs";
import { prepared, recallBoundary } from "../core/recall-boundary.mjs";
import { attachmentName } from "../transport/attachments.mjs";
import { videoLinks } from "./bilibili-video-source.mjs";
import { downloadFile } from "./download.mjs";
import { mediaLimits, videoFormats } from "./limits.mjs";

export function videoFilename(name) {
  return videoFormats.has(extname(name).slice(1).toLowerCase());
}

export function qqVideoSource(row, { linkIndex, attachmentIndex } = {}) {
  const { segments } = JSON.parse(row.payload);
  const attachments = (segments ?? []).filter(
    ({ type, data }) =>
      type === "video" ||
      (type === "file" && videoFilename(attachmentName(data))),
  );
  if (linkIndex === undefined && attachments[attachmentIndex ?? 0]) {
    const index = attachmentIndex ?? 0;
    const { type, data } = attachments[index];
    return {
      kind: "qq",
      key: `${index}:${semanticInputVersion(row)}`,
      selector: { attachmentIndex: index },
      type,
      data,
    };
  }
  if (attachmentIndex !== undefined) return null;
  const index = linkIndex ?? 0;
  const url = videoLinks(row)[index];
  return url
    ? { kind: "bilibili", key: url, url, selector: { linkIndex: index } }
    : null;
}

export function observedVideoMessage(runtime, ctx, id) {
  return (
    currentHumanRequest(runtime, ctx, id) ||
    presentedHumanInput(runtime, ctx, id)
  );
}

export function assertVideoFileSource(runtime, ctx, meta) {
  const memory = runtime.memory.bind(ctx.agentId);
  const boundary = recallBoundary(runtime, ctx);
  boundary.assert(meta);
  for (const { eventId } of meta.sources) {
    if (!eventId) continue;
    if (memory.recallAnnotation(eventId).recalled)
      throw Error("VIDEO_SOURCE_DENIED");
    const row = prepared(
      memory.db,
      "SELECT * FROM events WHERE agent_id=? AND id=?",
    ).get(ctx.agentId, eventId);
    if (!row) continue;
    boundary.assert(memory.transportEvent(row, ctx.conversation));
    if (
      row.status === "recalled" ||
      (row.kind === "message.received" &&
        row.message_id &&
        hasRecallNotice(memory.db, row))
    )
      throw Error("VIDEO_SOURCE_DENIED");
  }
}

export async function downloadQqVideo(
  runtime,
  ctx,
  source,
  row,
  destination,
  signal,
  check,
) {
  const { type, data } = source;
  const { connectionId, files } = runtime.agent(ctx.agentId);
  const maxBytes =
    type === "file"
      ? Math.min(files.maxBytes, mediaLimits.videoBytes)
      : mediaLimits.videoBytes;
  if (!data || Number(data.file_size || data.size) > maxBytes)
    throw Error("VIDEO_LIMIT");
  const options = { maxBytes, signal, destination };
  try {
    if (data.url) {
      try {
        await downloadFile(data.url, options);
        return;
      } catch (error) {
        signal.throwIfAborted();
        if (
          ![
            "FILE_DOWNLOAD_HTTP_ERROR",
            "FILE_DOWNLOAD_FAILED",
            "FILE_URL_DENIED",
            "FILE_REDIRECT_INVALID",
            "FILE_REDIRECT_LIMIT",
          ].includes(error.message)
        )
          throw error;
      }
    }
    check();
    const id = data.file_id || data.id || (type === "video" ? data.file : null);
    if (
      typeof id !== "string" ||
      !id ||
      id.length > 1024 ||
      /^[./]|[\\:\p{Cc}]/u.test(id) ||
      id.split("/").some((part) => part === "." || part === "..")
    )
      throw Error("VIDEO_SOURCE_UNAVAILABLE");
    const transport = runtime.transports.get(connectionId);
    if (!transport?.connected) throw Error("QQ_NOT_CONNECTED");
    // NapCat streams video/file data using the opaque identifier from the same
    // gateway. Legacy file uploads can also expose only the URL refresh API.
    try {
      await transport.downloadFile(id, {
        ...options,
        sizeHintOnly: type === "video",
      });
      return;
    } catch (error) {
      signal.throwIfAborted();
      if (
        type !== "file" ||
        !["FILE_DOWNLOAD_HTTP_ERROR", "FILE_DOWNLOAD_FAILED"].includes(
          error.message,
        )
      )
        throw error;
    }
    check();
    const group = row.conversation.startsWith("group:");
    const refreshed = await transport.call(
      group ? "get_group_file_url" : "get_private_file_url",
      {
        file_id: id,
        ...(group && {
          group_id: row.conversation.split(":")[1],
          busid: data.busid ?? 102,
        }),
      },
      10_000,
      { signal },
    );
    check();
    if (!refreshed?.url) throw Error("VIDEO_SOURCE_UNAVAILABLE");
    await downloadFile(refreshed.url, options);
  } catch (error) {
    signal.throwIfAborted();
    if (error.message === "FILE_TOO_LARGE")
      throw Error("VIDEO_LIMIT", { cause: error });
    throw error;
  }
}
