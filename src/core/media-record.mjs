// @ts-check
import fs from "node:fs";
import { mergeProtection } from "../memory/protection.mjs";

export const WORLD_MEDIA_DIR = "world-media";

/** @param {any} record */
export function isWorldMedia(record) {
  return Boolean(
    record &&
    (record.homeScene !== undefined ||
      record.gardenSnapshot === true ||
      ["room-scene", "garden-snapshot"].includes(record.kind)),
  );
}

/** @param {any} existing @param {any} incoming */
export function mergeMediaRecords(existing, incoming) {
  /** @param {any} record */
  function sources(record) {
    return record?.conversation
      ? [
          {
            conversation: record.conversation,
            eventId: record.sourceEventId || null,
            type: record.sourceType,
            index: record.sourceIndex,
          },
        ]
      : [];
  }
  const provenance = [
    ...(existing?.sources || sources(existing)),
    ...(incoming.sources || []),
    ...sources(incoming),
  ];
  const homeScene = incoming.homeScene ?? existing?.homeScene;
  return {
    ...existing,
    ...incoming,
    ...mergeProtection(existing, incoming),
    ...(homeScene !== undefined && { homeScene }),
    ...(existing?.gardenSnapshot === true || incoming.gardenSnapshot === true
      ? { gardenSnapshot: true }
      : {}),
    protectedOperations:
      existing?.protectedOperations || incoming.protectedOperations || false,
    protectedRepositories: [
      ...new Set([
        ...(existing?.protectedRepositories || []),
        ...(incoming.protectedRepositories || []),
      ]),
    ],
    sources: provenance.filter(
      (x, i, all) =>
        all.findIndex(
          (y) =>
            y.conversation === x.conversation &&
            y.eventId === x.eventId &&
            y.type === x.type &&
            y.index === x.index,
        ) === i,
    ),
  };
}

/** @param {string} file */
export function syncMediaPath(file, directory = false) {
  let fd;
  try {
    fd = fs.openSync(file, directory ? "r" : "r+");
    fs.fsyncSync(fd);
  } catch (error) {
    if (!(
      directory &&
      process.platform === "win32" &&
      ["EPERM", "EACCES", "EINVAL", "EISDIR"].includes(
        String(
          error && typeof error === "object" && "code" in error
            ? error.code
            : "",
        ),
      )
    ))
      throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
