// @ts-check
import { createHash } from "node:crypto";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { canonical, GameError } from "../games/core/value.mjs";
import { fact, requireActor, state } from "./society-state.mjs";

const MAX_AGE_MS = 60_000;
export const gameObserved = "creation.subworld.observed";

/** @typedef {import("./kernel.mjs").WorldKernel} WorldKernel */
/** @typedef {{agentId:string,conversation:string}} Context */
/** @typedef {{kind:"game",key:string,roomId:string,observedAt:number,expiresAt:number,revision:number,eventSeq:number,lifecycle:string}} ConfirmedSource */
/** @typedef {{domain:"subworld",worldId:string,requestId:string,action:"use-service",logicalMs:number,status:"unknown"|"confirmed",roomId:string,sourceKey:string,conversation:string,source?:ConfirmedSource,eventSeq?:number}} Receipt */

/** @param {unknown} value */
const hash = (value) =>
  createHash("sha256").update(canonical(value)).digest("hex");

/** @param {WorldKernel} world @param {string} avatar @param {string} requestId */
function prior(world, avatar, requestId) {
  return /** @type {{digest:string,result:string}|undefined} */ (
    world.db
      .prepare(
        "SELECT digest,result FROM avatar_receipts WHERE avatar_id=? AND request_id=?",
      )
      .get(avatar, requestId)
  );
}

/** @param {any} runtime @param {Context} ctx @param {string} roomId */
function assertSource(runtime, ctx, roomId) {
  runtime.assertActive(ctx);
  const view = runtime.gaia.observeFor(ctx.agentId, ctx);
  if (
    !view.services.some(
      (/** @type {any} */ service) =>
        service.id === "service:games" &&
        service.operations.some(
          (/** @type {any} */ operation) => operation.tool === "game_view",
        ),
    )
  )
    throw Error("GAIA_TARGET_UNAVAILABLE");
  try {
    // Existing game authority validates the actor, source conversation and
    // current QQ permission. Gaia never reads a game bearer or launches a turn.
    runtime.games.chatAccess(ctx, roomId);
  } catch (cause) {
    throw Error("GAIA_TARGET_UNAVAILABLE", { cause });
  }
  return view;
}

/** @param {WorldKernel} world @param {Context} ctx
 * @param {{requestId:string,worldId:string,avatarId:string,logicalMs:number,roomId:string}} input
 */
function reserve(world, ctx, input) {
  const { requestId, worldId, avatarId, logicalMs, roomId } = input;
  const digest = hash([
    "subworld.game.read",
    worldId,
    ctx.conversation,
    roomId,
  ]);
  return withImmediateTransaction(world.db, () => {
    const existing = prior(world, avatarId, requestId);
    if (existing) {
      const receipt = /** @type {Receipt} */ (JSON.parse(existing.result));
      if (existing.digest !== digest || receipt.domain !== "subworld")
        throw Error("GAIA_REQUEST_CONFLICT");
      return receipt;
    }
    if (
      world.db
        .prepare(
          "SELECT 1 FROM habitat_requests WHERE avatar_id=? AND request_id=?",
        )
        .get(avatarId, requestId)
    )
      throw Error("GAIA_REQUEST_CONFLICT");
    /** @type {Receipt} */
    const receipt = {
      domain: "subworld",
      worldId,
      requestId,
      action: "use-service",
      logicalMs,
      status: "unknown",
      roomId,
      sourceKey: hash([worldId, "game", roomId]),
      conversation: ctx.conversation,
    };
    world.db
      .prepare(
        "INSERT INTO avatar_receipts(avatar_id,request_id,digest,result) VALUES(?,?,?,?)",
      )
      .run(avatarId, requestId, digest, JSON.stringify(receipt));
    return receipt;
  });
}

/** @param {WorldKernel} world @param {Context} ctx @param {Receipt} receipt
 * @param {ConfirmedSource} source
 */
function confirm(world, ctx, receipt, source) {
  return withImmediateTransaction(world.db, () => {
    const actor = requireActor(world.db, ctx.agentId);
    const existing = prior(world, actor.avatar, receipt.requestId);
    if (!existing) throw Error("GAIA_ACTION_NOT_FOUND");
    const stored = /** @type {Receipt} */ (JSON.parse(existing.result));
    if (stored.domain !== "subworld" || stored.sourceKey !== receipt.sourceKey)
      throw Error("GAIA_REQUEST_CONFLICT");
    if (stored.status === "confirmed") return stored;
    const sourceHash = hash([
      source.key,
      actor.avatar,
      source.revision,
      source.eventSeq,
      source.lifecycle,
    ]);
    const row = world.db
      .prepare(
        "SELECT event_seq FROM creation_external_facts WHERE source_hash=?",
      )
      .get(sourceHash);
    const current = state(world);
    const eventSeq = row
      ? Number(row.event_seq)
      : fact(current, gameObserved, {
          target: source.key,
          members: [actor.avatar],
          payload: {
            kind: "game",
            sourceRevision: source.revision,
            sourceEventSeq: source.eventSeq,
            lifecycle: source.lifecycle,
          },
        });
    if (!row)
      world.db
        .prepare(
          "INSERT INTO creation_external_facts(source_hash,event_seq,room_id) VALUES(?,?,?)",
        )
        .run(sourceHash, eventSeq, source.roomId);
    /** @type {Receipt} */
    const result = {
      ...stored,
      status: "confirmed",
      logicalMs: current.now,
      source,
      eventSeq,
    };
    world.db
      .prepare(
        "UPDATE avatar_receipts SET result=? WHERE avatar_id=? AND request_id=?",
      )
      .run(JSON.stringify(result), actor.avatar, stored.requestId);
    return result;
  });
}

/** @param {Receipt} stored @param {number} now */
function projectReceipt(stored, now) {
  const {
    worldId,
    requestId,
    action,
    domain,
    logicalMs,
    status,
    sourceKey,
    eventSeq,
    source,
  } = stored;
  return {
    worldId,
    requestId,
    action,
    domain,
    logicalMs,
    status,
    sourceKey,
    ...(eventSeq !== undefined && { eventSeq }),
    ...(source && { source, stale: now >= source.expiresAt }),
  };
}

/** @param {Receipt} stored @param {number} now */
function withoutLiveView(stored, now) {
  const receipt = projectReceipt(stored, now);
  return {
    externalReceipt:
      stored.status === "confirmed" ? { ...receipt, stale: true } : receipt,
  };
}

/** @param {any} runtime @param {Context} ctx @param {WorldKernel} world
 * @param {string} requestId @param {string} roomId */
export function readGameSubworld(runtime, ctx, world, requestId, roomId) {
  const view = assertSource(runtime, ctx, roomId);
  const stored = reserve(world, ctx, {
    requestId,
    roomId,
    worldId: view.worldId,
    avatarId: view.avatar.id,
    logicalMs: view.logicalMs,
  });
  const now = runtime.now();
  if (
    stored.status === "confirmed" &&
    stored.source &&
    now >= stored.source.expiresAt
  )
    return withoutLiveView(stored, now);
  let game;
  try {
    game = runtime.games.view(ctx, { roomId });
  } catch (cause) {
    if (
      cause instanceof GameError &&
      cause.status < 500 &&
      !["ROOM_DEADLINE_REACHED", "JOIN_REQUIRED"].includes(cause.message)
    )
      throw Error("GAIA_TARGET_UNAVAILABLE", { cause });
    return withoutLiveView(stored, now);
  }
  const checkedAt = runtime.now();
  if (
    game.roomId !== roomId ||
    !Number.isSafeInteger(game.revision) ||
    !Number.isSafeInteger(game.eventSeq) ||
    !Number.isSafeInteger(game.snapshotAt) ||
    game.snapshotAt > checkedAt ||
    checkedAt - game.snapshotAt >= MAX_AGE_MS ||
    typeof game.lifecycle !== "string"
  )
    return withoutLiveView(stored, now);
  const source = {
    kind: /** @type {const} */ ("game"),
    key: stored.sourceKey,
    roomId,
    observedAt: game.snapshotAt,
    expiresAt: game.snapshotAt + MAX_AGE_MS,
    revision: game.revision,
    eventSeq: game.eventSeq,
    lifecycle: game.lifecycle,
  };
  const confirmed = confirm(world, ctx, stored, source);
  const externalReceipt = projectReceipt(confirmed, checkedAt);
  // Keep the live board temporary. History persists the source revision and
  // receipt, not a copied board or any game participant credentials.
  if (
    confirmed.source?.revision !== source.revision ||
    confirmed.source?.eventSeq !== source.eventSeq ||
    confirmed.source?.lifecycle !== source.lifecycle
  )
    return { externalReceipt: { ...externalReceipt, stale: true } };
  return { ...game, externalReceipt };
}

/** @param {any} runtime @param {Context} ctx @param {WorldKernel} world @param {string} requestId */
export function gameSubworldStatus(runtime, ctx, world, requestId) {
  const actor = requireActor(world.db, ctx.agentId);
  const receipt = prior(world, actor.avatar, requestId);
  if (!receipt) return undefined;
  const stored = /** @type {Receipt} */ (JSON.parse(receipt.result));
  if (stored.domain !== "subworld") return undefined;
  if (stored.conversation !== ctx.conversation)
    throw Error("GAIA_ACTION_NOT_FOUND");
  assertSource(runtime, ctx, stored.roomId);
  return projectReceipt(stored, runtime.now());
}

/** @param {any} runtime @param {WorldKernel} world @param {string} agentId
 * @param {{type:string,seq:number}} event @param {Context} [ctx]
 */
function canReadGameFact(runtime, world, agentId, event, ctx) {
  if (
    ctx?.agentId !== agentId ||
    !runtime.config.games.enabled ||
    !runtime.games.kernel
  )
    return false;
  const origin = world.db
    .prepare("SELECT room_id FROM creation_external_facts WHERE event_seq=?")
    .get(event.seq);
  if (!origin || typeof origin.room_id !== "string") return false;
  try {
    runtime.games.chatAccess(ctx, origin.room_id);
    return Boolean(
      runtime.games.kernel.store.db
        .prepare("SELECT 1 FROM game_rooms WHERE id=?")
        .get(origin.room_id),
    );
  } catch {
    return false;
  }
}

/** @param {any} runtime @param {string} agentId @param {Context} [ctx] @returns {string[]} */
export function gameHistoryRoomIds(runtime, agentId, ctx) {
  if (ctx?.agentId !== agentId) return [];
  try {
    return runtime.games.chatRoomIds(ctx);
  } catch {
    return [];
  }
}

/** @template {{type:string,seq:number,entityId?:any}} T
 * @param {any} runtime @param {WorldKernel} world @param {string} agentId
 * @param {T[]} events @param {Context} [ctx]
 */
export function scopeGameFacts(runtime, world, agentId, events, ctx) {
  return events.flatMap((event) => {
    if (event.type !== gameObserved) return [event];
    if (!canReadGameFact(runtime, world, agentId, event, ctx)) return [];
    // A remembered observation is evidence of participation, not a game locator.
    return [{ ...event, entityId: null }];
  });
}
