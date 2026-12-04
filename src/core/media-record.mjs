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
    if (!record?.conversation && !record?.appRecordId) return [];
    return [
      {
        conversation: record.conversation,
        eventId: record.sourceEventId || null,
        type: record.sourceType,
        index: record.sourceIndex,
        ...(record.appRecordId ? { appRecordId: record.appRecordId } : {}),
      },
    ];
  }
  const provenance = [
    ...(existing?.sources || sources(existing)),
    ...(incoming.sources || []),
    ...sources(incoming),
  ];
  // Accumulate and deduplicate all server-recorded App observation references
  // across content-addressed merges so a second save of identical bytes never
  // erases an earlier App origin.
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
  const fileId = incoming.fileId ?? existing?.fileId;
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
    ...existing,
    ...incoming,
    ...mergeProtection(existing, incoming),
    ...(fileId !== undefined && { fileId }),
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
            y.appRecordId === x.appRecordId,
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
