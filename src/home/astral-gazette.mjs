// @ts-check
import { randomUUID } from "node:crypto";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import {
  addPage,
  astralChronicle,
  astralSeason,
} from "../gaia/astral-town.mjs";
import { astralGatheringLabel } from "../gaia/astral-seasonal.mjs";
import { assertHomeSceneMedia } from "./scene-media.mjs";
import { mergeProtection } from "../memory/protection.mjs";

/** @typedef {import('node:sqlite').DatabaseSync} Db */
/** @typedef {{id:string,owner:string,generation:string,media_id:string,place_id:string,cycle:number,at_ms:number}} Photo */
/** @typedef {Photo & {capture_seq:number}} OrderedPhoto */

/** @param {Db} db @param {{owner:string,generation:string,mediaId:string,place:string,group:{at:number,cycle:number,members:string[]}}} capture */
export function storeGatheringCapture(
  db,
  { owner, generation, mediaId, place, group },
) {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO astral_gathering_photos
    (id,owner,generation,media_id,place_id,cycle,at_ms,members) VALUES(?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    owner,
    generation,
    mediaId,
    place,
    group.cycle,
    group.at,
    JSON.stringify(group.members),
  );
  return id;
}

/** @param {any} runtime @param {Photo} row */
function requirePublicSource(runtime, row) {
  const agent = runtime.config.agents.find(
    (/** @type {{id:string}} */ a) => a.id === row.owner,
  );
  const meta = runtime.media.metadata(row.owner, row.media_id);
  if (
    !agent?.home.publishing ||
    !meta ||
    meta.mimeType !== "image/png" ||
    meta.homeScene?.placeType !== "current" ||
    meta.homeScene?.islandSource?.placeId !== row.place_id ||
    meta.homeScene?.identityGeneration !== row.generation ||
    Object.keys(mergeProtection(meta)).length ||
    meta.protectedPeerQzoneTargets?.length ||
    meta.conversation ||
    meta.sources?.length ||
    meta.fileIds?.length ||
    meta.appRecordIds?.length
  )
    throw Error("HOME_SOURCE_DENIED");
  assertHomeSceneMedia(runtime, { agentId: row.owner }, meta, {
    sharing: true,
  });
}

/** @param {any} runtime @param {Db} db @param {string} id */
export function publishedGatheringPhoto(runtime, db, id) {
  const row = /** @type {Photo|undefined} */ (
    db
      .prepare(
        "SELECT id,owner,generation,media_id,place_id,cycle,at_ms FROM astral_gathering_photos WHERE id=? AND published=1",
      )
      .get(id)
  );
  if (!row) return;
  try {
    requirePublicSource(runtime, row);
    return row;
  } catch (error) {
    if (error instanceof Error && error.message === "HOME_SOURCE_DENIED")
      return;
    throw error;
  }
}

/** @param {any} runtime @param {Db} db @param {number} limit @param {number} [before] */
function visiblePhotos(runtime, db, limit, before) {
  const select = `SELECT capture_seq,id,owner,generation,media_id,place_id,cycle,at_ms
    FROM astral_gathering_photos WHERE published=1`;
  const order = " ORDER BY at_ms DESC,capture_seq DESC LIMIT ?";
  const next = db.prepare(
    select +
      ` AND (at_ms,capture_seq)<(
        SELECT at_ms,capture_seq FROM astral_gathering_photos WHERE capture_seq=? AND published=1
      )` +
      order,
  );
  /** @type {OrderedPhoto[]} */
  const visible = [];
  const batchSize = 32;
  let batch =
    before === undefined
      ? db.prepare(select + order).all(batchSize)
      : next.all(before, batchSize);
  while (batch.length) {
    for (const row of /** @type {OrderedPhoto[]} */ (batch)) {
      try {
        requirePublicSource(runtime, row);
      } catch (error) {
        if (error instanceof Error && error.message === "HOME_SOURCE_DENIED")
          continue;
        throw error;
      }
      visible.push(row);
      if (visible.length === limit) return visible;
    }
    if (batch.length < batchSize) break;
    batch = next.all(batch[batch.length - 1].capture_seq, batchSize);
  }
  return visible;
}

/** @param {any} runtime @param {any} ctx @param {string} id */
export function publishGatheringPhoto(runtime, ctx, id) {
  const a = runtime.home.rooms.authorize(ctx, true);
  runtime.home.rooms.assertNoProtectedSource(ctx);
  if (a.home.sceneView?.enabled !== true) throw Error("HOME_WRITE_DENIED");
  const db = /** @type {Db} */ (runtime.gaia.layoutDatabase());
  return withImmediateTransaction(db, () => {
    const row = /** @type {Photo|undefined} */ (
      db
        .prepare(
          `SELECT id,owner,generation,media_id,place_id,cycle,at_ms
      FROM astral_gathering_photos WHERE id=? AND owner=? AND generation=?`,
        )
        .get(id, a.id, runtime.home.generation(a.id))
    );
    if (!row) throw Error("HOME_SOURCE_DENIED");
    requirePublicSource(runtime, row);
    const published = db
      .prepare(
        "UPDATE astral_gathering_photos SET published=1 WHERE id=? AND published=0",
      )
      .run(id);
    if (published.changes) {
      const season = astralSeason(row.at_ms);
      addPage(
        db,
        row.at_ms,
        "gathering:" + row.cycle,
        row.place_id,
        season.id === "summer"
          ? `${season.label}夜灯全亮，街坊聚在岸边合影。`
          : `${season.label}聚会灯亮，街坊到场合影。`,
      );
    }
    return {
      photoId: id,
      published: true,
      title: astralGatheringLabel(row.cycle),
    };
  });
}

/** @param {any} runtime @param {{beforeEntry?:number,beforePhoto?:number,photoId?:string}} query */
export function astralGazette(runtime, { beforeEntry, beforePhoto, photoId }) {
  return runtime.gaia.readLayoutSnapshot(() => {
    const db = /** @type {Db} */ (runtime.gaia.layoutDatabase());
    if (photoId) {
      const row = publishedGatheringPhoto(runtime, db, photoId);
      if (!row) throw Error("HOME_SOURCE_DENIED");
      return { png: runtime.media.read(row.owner, row.media_id).data };
    }
    const firstPage = beforeEntry === undefined && beforePhoto === undefined;
    const pageSize = 8;
    const photos =
      firstPage || beforePhoto !== undefined
        ? visiblePhotos(runtime, db, pageSize + 1, beforePhoto)
        : [];
    const entries =
      firstPage || beforeEntry !== undefined
        ? astralChronicle(db, { before: beforeEntry, limit: pageSize + 1 })
        : [];
    const next = {
      ...(entries.length > pageSize && {
        beforeEntry: entries[pageSize - 1].seq,
      }),
      ...(photos.length > pageSize && {
        beforePhoto: photos[pageSize - 1].capture_seq,
      }),
    };
    return {
      entries: entries.slice(0, pageSize),
      photos: photos.slice(0, pageSize).map(({ id, cycle }) => ({
        id,
        title: astralGatheringLabel(cycle),
      })),
      next: Object.keys(next).length ? next : null,
    };
  });
}
