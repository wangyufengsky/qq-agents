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

/** @param {Db} db @param {{owner:string,generation:string,mediaId:string,place:string,group:{at:number,cycle:number,members:string[]}}} capture */
export function storeGatheringCapture(
  db,
  { owner, generation, mediaId, place, group },
) {
  db.prepare(
    `INSERT OR IGNORE INTO astral_gathering_photos
    (id,owner,generation,media_id,place_id,cycle,at_ms,members) VALUES(?,?,?,?,?,?,?,?)`,
  ).run(
    randomUUID(),
    owner,
    generation,
    mediaId,
    place,
    group.cycle,
    group.at,
    JSON.stringify(group.members),
  );
  return String(
    db
      .prepare(
        `SELECT id FROM astral_gathering_photos
    WHERE owner=? AND generation=? AND media_id=? AND cycle=?`,
      )
      .get(owner, generation, mediaId, group.cycle)?.id,
  );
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

/** @param {any} runtime @param {any} ctx @param {string} id */
export function publishGatheringPhoto(runtime, ctx, id) {
  const a = runtime.home.rooms.authorize(ctx);
  runtime.home.rooms.assertNoProtectedSource(ctx);
  if (
    runtime.configChanging ||
    runtime.updateMaintenance ||
    runtime.maintenance.active ||
    a.home.sceneView?.enabled !== true
  )
    throw Error("HOME_WRITE_DENIED");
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

/** @param {any} runtime @param {{offset:number,photoId?:string}} query */
export function astralGazette(runtime, { offset, photoId }) {
  return runtime.gaia.readLayoutSnapshot(() => {
    const db = /** @type {Db} */ (runtime.gaia.layoutDatabase());
    if (photoId) {
      const row = /** @type {Photo|undefined} */ (
        db
          .prepare(
            `SELECT id,owner,generation,media_id,place_id,cycle,at_ms
        FROM astral_gathering_photos WHERE id=? AND published=1`,
          )
          .get(photoId)
      );
      if (!row) throw Error("HOME_SOURCE_DENIED");
      requirePublicSource(runtime, row);
      return { png: runtime.media.read(row.owner, row.media_id).data };
    }
    const photos = /** @type {Photo[]} */ (
      db
        .prepare(
          `SELECT id,owner,generation,media_id,place_id,cycle,at_ms
      FROM astral_gathering_photos WHERE published=1 ORDER BY at_ms DESC,id DESC LIMIT 9 OFFSET ?`,
        )
        .all(offset)
    );
    const entries = astralChronicle(db, { offset, limit: 9 });
    return {
      entries: entries.slice(0, 8),
      photos: photos.slice(0, 8).flatMap((row) => {
        try {
          requirePublicSource(runtime, row);
        } catch (error) {
          if (error instanceof Error && error.message === "HOME_SOURCE_DENIED")
            return [];
          throw error;
        }
        return [{ id: row.id, title: astralGatheringLabel(row.cycle) }];
      }),
      nextOffset:
        Math.max(entries.length, photos.length) > 8 ? offset + 8 : null,
    };
  });
}
