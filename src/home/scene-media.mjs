// @ts-check
import { mergeProtection } from "../memory/protection.mjs";
import { homeSceneIslandSources } from "../core/media-record.mjs";
import { isPublicAstralIslandSource } from "../gaia/astral-world.mjs";
import { describeHomeScene } from "./layout.mjs";
import { assertRoomItemShareable } from "../core/social-protection.mjs";

/** Saved room photos retain their own source, not the caller's chat or work.
 * @param {any} runtime @param {any} ctx @param {any} snapshot
 * @param {Buffer} buffer @param {string} capturedAt */
export function saveHomeSceneMedia(runtime, ctx, snapshot, buffer, capturedAt) {
  const a = runtime.assertActive(ctx);
  const ownRoom =
    snapshot.type === "room" && snapshot.view.ownerAgentId === a.id;
  const publicPhoto =
    snapshot.style === "astral" &&
    ["hall", "living", "study", "current"].includes(snapshot.type);
  const islandPhoto = publicPhoto && snapshot.type === "current";
  const boundPublicPhoto =
    islandPhoto || (publicPhoto && snapshot.type === "study");
  if (!ownRoom && !publicPhoto) throw Error("HOME_SOURCE_DENIED");
  const resident = snapshot.residents.find(
    (/** @type {any} */ r) => r.id === a.id,
  );
  let tagline = null;
  if (
    ownRoom &&
    resident?.tagline &&
    describeHomeScene(snapshot.view.layout, snapshot.template).objects.some(
      (object) => object.id === "nameplate" && !object.hidden,
    )
  ) {
    const item = snapshot.roomContent.items.find(
      (/** @type {any} */ row) => row.slot === "tagline",
    );
    if (!item?.visible || item.body !== resident.tagline)
      throw Error("HOME_SOURCE_DENIED");
    tagline = { itemId: item.itemId, itemRevision: item.itemRevision };
  }
  const homeScene = {
    version: 1,
    ...(snapshot.souvenir && {
      souvenir: {
        place: snapshot.place.name,
        season: snapshot.place.season?.label,
        residents: snapshot.place.residents.map(
          (/** @type {any} */ r) => r.name,
        ),
        capturedAt,
      },
    }),
    ownerAgentId: a.id,
    identityGeneration: snapshot.identityGeneration,
    layoutRevision: boundPublicPhoto
      ? snapshot.place.blueprintRevision
      : snapshot.view.layoutRevision,
    tagline,
    ...(publicPhoto ? { placeType: snapshot.type } : {}),
    ...(boundPublicPhoto ? { islandSource: snapshot.islandSource } : {}),
  };
  assertHomeSceneMedia(runtime, ctx, { homeScene });
  if (!runtime.media) throw Error("MEDIA_UNAVAILABLE");
  const saved = runtime.media.put(a.id, buffer, "image/png", {
    saved: true,
    kind: "room-scene",
    title: publicPhoto
      ? islandPhoto
        ? snapshot.place.name
        : { hall: "星屿走廊", living: "星屿客厅", study: "星屿书房" }[
            String(snapshot.type)
          ]
      : "我的小窝",
    createdAt: capturedAt,
    homeScene,
  });
  return { mediaId: saved.id, mimeType: saved.mimeType, bytes: saved.bytes };
}

/** Current visibility protects reads; sharing additionally proves any rendered words.
 * Furniture changes do not revoke a frozen photo.
 * @param {any} runtime @param {any} ctx @param {any} meta
 * @param {{sharing?:boolean}} [options] */
export function assertHomeSceneMedia(
  runtime,
  ctx,
  meta,
  { sharing = false } = {},
) {
  if (meta?.homeScene === undefined) return;
  const source = meta.homeScene,
    a = runtime.agent(ctx.agentId);
  if (
    source?.version !== 1 ||
    (source.placeType !== undefined &&
      (!["hall", "living", "study", "current"].includes(source.placeType) ||
        source.tagline !== null)) ||
    source.ownerAgentId !== a.id ||
    source.identityGeneration !== runtime.home.generation(a.id) ||
    a.home?.enabled !== true ||
    a.home.sceneView?.enabled !== true
  )
    throw Error("HOME_SOURCE_DENIED");
  const islands = homeSceneIslandSources(source);
  if (
    islands.length &&
    islands.some(
      (island) =>
        typeof island?.worldId !== "string" ||
        typeof island?.placeId !== "string" ||
        island?.identityGeneration !== source.identityGeneration ||
        !isPublicAstralIslandSource(runtime, island),
    )
  )
    throw Error("HOME_SOURCE_DENIED");
  if (!source.tagline) return;
  const item = runtime.home.rooms.store.item(
    source.identityGeneration,
    "tagline",
  );
  if (
    !a.home.publishing ||
    !item ||
    item.state !== "published" ||
    item.item_id !== source.tagline.itemId ||
    item.revision !== source.tagline.itemRevision
  )
    throw Error("HOME_SOURCE_DENIED");
  if (sharing) {
    try {
      assertRoomItemShareable(runtime, ctx, {
        hostGeneration: source.identityGeneration,
        slot: "tagline",
        itemId: source.tagline.itemId,
        itemRevision: source.tagline.itemRevision,
      });
    } catch {
      throw Error("HOME_SOURCE_DENIED");
    }
  }
}

/** @param {any} runtime @param {{owner:string,media_id:string,generation?:string,place_id?:string}} row */
export function requirePublicSource(runtime, row) {
  const agent = runtime.config.agents.find(
    (/** @type {{id:string}} */ a) => a.id === row.owner,
  );
  const meta = runtime.media?.metadata(row.owner, row.media_id);
  if (
    !agent?.home.publishing ||
    !meta ||
    meta.id !== row.media_id ||
    meta.mimeType !== "image/png" ||
    meta.homeScene?.placeType !== "current" ||
    (row.place_id !== undefined &&
      meta.homeScene.islandSource?.placeId !== row.place_id) ||
    (row.generation !== undefined &&
      meta.homeScene.identityGeneration !== row.generation) ||
    Object.keys(mergeProtection(meta)).length ||
    meta.conversation ||
    meta.sources?.length ||
    meta.fileIds?.length ||
    meta.appRecordIds?.length
  )
    throw Error("HOME_SOURCE_DENIED");
  assertHomeSceneMedia(runtime, { agentId: row.owner }, meta, {
    sharing: true,
  });
  return meta;
}
