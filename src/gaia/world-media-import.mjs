// @ts-check
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { atomicJSON } from "../core/config.mjs";
import {
  isWorldMedia,
  mergeMediaRecords,
  syncMediaPath,
} from "../core/media-record.mjs";

const ownerId = /^[a-z][a-z0-9_-]{0,63}$/;
const resourceName = /^([a-f0-9]{64})\.(json|bin)$/;
/** @param {string} file */
const exists = (file) => Boolean(fs.lstatSync(file, { throwIfNoEntry: false }));
const invalid = () => Error("GAIA_WORLD_MEDIA_INVALID");

/** @param {string} file */
function plainFile(file) {
  const info = fs.lstatSync(file);
  if (!info.isFile()) throw invalid();
  return info;
}

/** @param {string | undefined} root */
function dirs(root) {
  if (!root || !exists(root)) return [];
  if (!fs.lstatSync(root).isDirectory()) throw invalid();
  return fs.readdirSync(root, { withFileTypes: true });
}

/** @param {string | undefined} root */
function readPairs(root, native = false) {
  const pairs = new Map();
  if (!root) return pairs;
  for (const owner of dirs(root)) {
    if (!ownerId.test(owner.name) || !owner.isDirectory()) throw invalid();
    const dir = path.join(root, owner.name);
    const ids = new Set();
    for (const entry of dirs(dir)) {
      const match = resourceName.exec(entry.name);
      if (!match) continue;
      if (!entry.isFile()) throw invalid();
      ids.add(match[1]);
    }
    for (const id of ids) {
      const binary = path.join(dir, id + ".bin");
      const metadata = path.join(dir, id + ".json");
      const info = plainFile(binary);
      if (plainFile(metadata).size > 4 * 1024 * 1024) throw invalid();
      const record = JSON.parse(fs.readFileSync(metadata, "utf8"));
      if (record?.id !== id || record.bytes !== info.size) throw invalid();
      const world = isWorldMedia(record);
      if (native && !world) throw invalid();
      if (world) validateWorldRecord(record, owner.name);
      pairs.set(owner.name + "/" + id, {
        id,
        owner: owner.name,
        binary,
        record,
      });
    }
  }
  return pairs;
}

/** @param {any} record @param {string} owner */
function validateWorldRecord(record, owner) {
  const scene = record.homeScene;
  if (record.mimeType !== "image/png") throw invalid();
  if (record.kind === "room-scene" || scene !== undefined) {
    if (
      scene?.version !== 1 ||
      scene.ownerAgentId !== owner ||
      typeof scene.identityGeneration !== "string" ||
      !Number.isSafeInteger(scene.layoutRevision) ||
      scene.layoutRevision < 0 ||
      (scene.tagline !== null &&
        (typeof scene.tagline?.itemId !== "string" ||
          !Number.isSafeInteger(scene.tagline?.itemRevision) ||
          scene.tagline.itemRevision < 1))
    )
      throw invalid();
  }
  if (record.kind === "garden-snapshot" && record.gardenSnapshot !== true)
    throw invalid();
}

/** @param {string} file @param {string} id */
function validBinary(file, id) {
  if (plainFile(file).size > 8 * 1024 * 1024) throw invalid();
  return (
    createHash("sha256").update(fs.readFileSync(file)).digest("hex") === id
  );
}

/** Import from an immutable media snapshot. Only a staged generation is written.
 * @param {{sourceMedia?:string, sourceWorldMedia?:string, targetMedia:string, worldMedia:string}} options */
export function stageWorldMedia({
  sourceMedia,
  sourceWorldMedia,
  targetMedia,
  worldMedia,
}) {
  try {
    const roots = [sourceMedia, sourceWorldMedia, targetMedia, worldMedia]
      .filter((root) => typeof root === "string")
      .map((root) => path.resolve(root));
    if (!targetMedia || !worldMedia || new Set(roots).size !== roots.length)
      throw invalid();
    const legacy = readPairs(sourceMedia);
    const native = readPairs(sourceWorldMedia, true);
    const keys = new Set([
      ...[...legacy]
        .filter(([, resource]) => isWorldMedia(resource.record))
        .map(([key]) => key),
      ...native.keys(),
    ]);
    if (!keys.size) return { resources: 0, mixed: 0 };
    fs.mkdirSync(worldMedia, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(worldMedia).isDirectory()) throw invalid();
    let mixed = 0;
    const touched = new Set([worldMedia]);
    for (const key of keys) {
      const legacyCopy = legacy.get(key);
      const nativeCopy = native.get(key);
      const resource = nativeCopy ?? legacyCopy;
      const { id, owner, binary } = resource;
      const record =
        nativeCopy && legacyCopy
          ? mergeMediaRecords(legacyCopy.record, nativeCopy.record)
          : resource.record;
      validateWorldRecord(record, owner);
      if (
        !validBinary(binary, id) ||
        (legacyCopy &&
          binary !== legacyCopy.binary &&
          !validBinary(legacyCopy.binary, id))
      )
        throw invalid();
      if (record.sources?.length || record.sourceEventId) mixed++;

      const target = path.join(worldMedia, owner);
      fs.mkdirSync(target, { mode: 0o700, recursive: true });
      if (!fs.lstatSync(target).isDirectory()) throw invalid();
      touched.add(target);
      const targetBin = path.join(target, id + ".bin");
      const targetMeta = path.join(target, id + ".json");
      if (!exists(targetBin))
        fs.copyFileSync(binary, targetBin, fs.constants.COPYFILE_EXCL);
      if (!validBinary(targetBin, id)) throw invalid();
      if (!exists(targetMeta)) atomicJSON(targetMeta, record);
      plainFile(targetMeta);
      if (
        !isDeepStrictEqual(
          JSON.parse(fs.readFileSync(targetMeta, "utf8")),
          JSON.parse(JSON.stringify(record)),
        )
      )
        throw invalid();
      for (const file of [targetBin, targetMeta]) {
        fs.chmodSync(file, 0o600);
        syncMediaPath(file);
      }
      syncMediaPath(target, true);

      if (legacyCopy) {
        const ordinary = path.join(targetMedia, owner);
        if (!exists(ordinary)) continue;
        if (!fs.lstatSync(ordinary).isDirectory()) throw invalid();
        const ordinaryMeta = path.join(ordinary, id + ".json");
        const ordinaryBin = path.join(ordinary, id + ".bin");
        if (exists(ordinaryMeta)) {
          plainFile(ordinaryMeta);
          if (
            !isDeepStrictEqual(
              JSON.parse(fs.readFileSync(ordinaryMeta, "utf8")),
              legacyCopy.record,
            )
          )
            throw invalid();
        }
        if (exists(ordinaryBin) && !validBinary(ordinaryBin, id))
          throw invalid();
        for (const file of [ordinaryMeta, ordinaryBin])
          fs.rmSync(file, { force: true });
        touched.add(ordinary);
      }
    }
    for (const dir of touched) syncMediaPath(dir, true);
    return { resources: keys.size, mixed };
  } catch (error) {
    if (error instanceof Error && error.message === "GAIA_WORLD_MEDIA_INVALID")
      throw error;
    throw invalid();
  }
}
