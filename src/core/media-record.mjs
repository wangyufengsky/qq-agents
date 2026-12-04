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

/** Merge callers validate each source again before using the content hash.
 * @param {any} scene */
export function homeSceneIslandSources(scene) {
  if (scene?.islandSources !== undefined && !Array.isArray(scene.islandSources))
    throw Error("HOME_SOURCE_DENIED");
  return [
    ...(scene?.islandSources ?? []),
    ...(["current", "study"].includes(scene?.placeType)
      ? [
          {
            worldId: scene.islandSource?.worldId,
            placeId: scene.islandSource?.placeId,
            identityGeneration: scene.identityGeneration,
          },
        ]
      : []),
  ];
}

/** @param {any} existing @param {any} incoming */
export function mergeMediaRecords(existing, incoming) {
  /** @param {any} record */
  function sources(record) {
    if (!record?.conversation && !record?.appRecordId && !record?.fileId)
      return [];
    return [
      {
        conversation: record.conversation,
        eventId: record.sourceEventId || null,
        type: record.sourceType,
        index: record.sourceIndex,
        ...(record.appRecordId ? { appRecordId: record.appRecordId } : {}),
        ...(record.fileId ? { fileId: record.fileId } : {}),
      },
    ];
  }
  const provenance = [
    ...(existing?.sources || sources(existing)),
    ...(incoming.sources || []),
    ...sources(incoming),
  ];
  // Accumulate and deduplicate all server-recorded App observation and file
  // references across content-addressed merges so a second save of identical
  // bytes never erases an earlier App or FileStore origin.
  const appRecordIds = [
    ...new Set(
      [
        ...(Array.isArray(existing?.appRecordIds) ? existing.appRecordIds : []),
        existing?.appRecordId,
        ...(Array.isArray(incoming.appRecordIds) ? incoming.appRecordIds : []),
        incoming.appRecordId,
      ].filter((id) => typeof id === "string" && id.length > 0),
    ),
  ];
  const fileIds = [
    ...new Set(
      [
        ...(Array.isArray(existing?.fileIds) ? existing.fileIds : []),
        existing?.fileId,
        ...(Array.isArray(incoming.fileIds) ? incoming.fileIds : []),
        incoming.fileId,
      ].filter((id) => typeof id === "string" && id.length > 0),
    ),
  ];
  const fileId = incoming.fileId ?? existing?.fileId;
  // Do not let a new sourceEventId inherit stale top-level sourceIndex/sourceType
  // from an earlier merge; each distinct source keeps its own fields in sources[].
  const sameSourceEvent =
    incoming.sourceEventId === undefined ||
    incoming.sourceEventId === existing?.sourceEventId;
  const sourceIndex = sameSourceEvent
    ? (incoming.sourceIndex ?? existing?.sourceIndex)
    : incoming.sourceIndex;
  const sourceType = sameSourceEvent
    ? (incoming.sourceType ?? existing?.sourceType)
    : incoming.sourceType;
  const {
    sourceIndex: _existingSourceIndex,
    sourceType: _existingSourceType,
    ...existingBase
  } = existing || {};
  // A second capture of identical bytes cannot clear a previously bound text source.
  const scene =
    existing?.homeScene?.tagline && !incoming.homeScene?.tagline
      ? existing.homeScene
      : (incoming.homeScene ?? existing?.homeScene);
  const islands = new Map(
    [
      ...homeSceneIslandSources(existing?.homeScene),
      ...homeSceneIslandSources(incoming.homeScene),
    ].map((source) => [
      JSON.stringify([
        source?.worldId,
        source?.placeId,
        source?.identityGeneration,
      ]),
      source,
    ]),
  );
  const homeScene = islands.size
    ? { ...scene, islandSources: [...islands.values()] }
    : scene;
  return {
    ...existingBase,
    ...incoming,
    ...mergeProtection(existing, incoming),
    ...(sourceIndex !== undefined ? { sourceIndex } : {}),
    ...(sourceType !== undefined ? { sourceType } : {}),
    ...(fileId !== undefined && { fileId }),
    ...(fileIds.length ? { fileIds } : {}),
    ...(appRecordIds.length ? { appRecordIds } : {}),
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
            y.index === x.index &&
            y.kind === x.kind &&
            y.appRecordId === x.appRecordId &&
            y.fileId === x.fileId,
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
