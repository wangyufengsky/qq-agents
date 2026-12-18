// @ts-check
import { createHash } from "node:crypto";
import { requirePublicSource } from "./scene-media.mjs";
import { Board } from "../core/board.mjs";
import { residentArt } from "./resident-art.mjs";

/** @param {any} runtime @param {any} ctx @param {string} tool */
export function requirePhotoTool(runtime, ctx, tool) {
  const a = runtime.assertActive(ctx);
  if (
    !a.home?.enabled ||
    !a.home.sceneView?.enabled ||
    !runtime.config.board.enabled ||
    (ctx.allowedTools && !ctx.allowedTools.includes(tool)) ||
    !runtime.toolsForContext(a, ctx).includes(tool)
  )
    throw Error("TOOL_DISABLED");
}

/** @param {any} runtime @param {any} agent */
export function residentStamp(runtime, agent) {
  const backend = runtime.config.backends.find(
    (/** @type {any} */ b) => b.id === agent.backendId,
  );
  const art = backend && residentArt(agent, backend)?.id;
  return art === "fish"
    ? "鱼尾印"
    : art === "cat"
      ? "猫爪印"
      : art === "dragon"
        ? "龙鳞印"
        : "星屿印";
}

/** @param {any} runtime @param {string} owner @param {string} mediaId */
export function boardAttachment(runtime, owner, mediaId) {
  const meta = requirePublicSource(runtime, { owner, media_id: mediaId });
  return {
    mediaId,
    generation: meta.homeScene.identityGeneration,
    placeId: meta.homeScene.islandSource.placeId,
  };
}

/** @param {any} runtime @param {string} postId */
export function boardPhotoSource(runtime, postId) {
  const source = new Board(runtime.gaia.layoutDatabase()).photoSource(postId);
  if (!source) throw Error("HOME_SOURCE_DENIED");
  const meta = requirePublicSource(runtime, source);
  return { source, souvenir: meta.homeScene.souvenir };
}

// Only a visible post can resolve the original. No copy is added to the reader's library.
/** @param {any} runtime @param {string} postId */
export function readBoardPhoto(runtime, postId) {
  const { source, souvenir } = boardPhotoSource(runtime, postId);
  const { bytes } = runtime.media.asset(source.owner, source.media_id);
  if (createHash("sha256").update(bytes).digest("hex") !== source.media_id)
    throw Error("HOME_SOURCE_DENIED");
  return { png: bytes.toString("base64"), souvenir };
}
