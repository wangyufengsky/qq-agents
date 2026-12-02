// @ts-check
import { gardenReceiptActorMatches } from "./property-economy.mjs";
import { createHash } from "node:crypto";
import { canonical } from "../backends/session-contract.mjs";
import { Board } from "../core/board.mjs";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";

/** @typedef {{operation:string,target:string,place_id:string,generation:string,source_key:string,digest:string}} SourceRequest */

/** @param {unknown} input */
const hash = (input) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(input)))
    .digest("hex");

/** @param {import("./kernel.mjs").WorldKernel} world @param {string} agentId @param {string} requestId */
export function habitatSourceRequest(world, agentId, requestId) {
  return /** @type {SourceRequest | undefined} */ (
    world.db
      .prepare(
        "SELECT h.* FROM habitat_requests AS h JOIN avatars AS a ON a.entity_id=h.avatar_id WHERE a.agent_id=? AND h.request_id=?",
      )
      .get(agentId, requestId)
  );
}

/** @param {import("./kernel.mjs").WorldKernel} world
 * @param {{worldId:string,avatar:{id:string},place:{id:string}}} view
 * @param {{requestId:string,operation:string,target:string,expectedVersion:number,parameters:Record<string,unknown>}} args
 * @param {string} agentId @param {string} generation @param {string} [sharedRequestId] */
export function reserveHabitatSource(
  world,
  view,
  args,
  agentId,
  generation,
  sharedRequestId,
) {
  const digest = hash(args);
  const source =
    sharedRequestId ??
    hash([view.worldId, agentId, generation, args.requestId]);
  return withImmediateTransaction(world.db, () => {
    if (
      world.db
        .prepare(
          "SELECT 1 FROM avatar_receipts WHERE avatar_id=? AND request_id=?",
        )
        .get(view.avatar.id, args.requestId)
    )
      throw Error("GAIA_REQUEST_CONFLICT");
    const prior = habitatSourceRequest(world, agentId, args.requestId);
    if (prior) {
      if (
        prior.digest !== digest ||
        prior.generation !== generation ||
        prior.place_id !== view.place.id
      )
        throw Error("GAIA_REQUEST_CONFLICT");
      return prior.source_key;
    }
    world.db
      .prepare(
        `INSERT INTO habitat_requests(avatar_id,request_id,digest,operation,target,place_id,generation,source_key)
      VALUES(?,?,?,?,?,?,?,?)`,
      )
      .run(
        view.avatar.id,
        args.requestId,
        digest,
        args.operation,
        args.target,
        view.place.id,
        generation,
        source,
      );
    return source;
  });
}

/** @param {import("node:sqlite").DatabaseSync} db @param {string} agentId @param {string} requestId @param {string} generation */
export function currentGardenReceipt(db, agentId, requestId, generation) {
  const row = db
    .prepare(
      `SELECT seq,actor_generation FROM property_garden_actions
      WHERE actor_kind='agent' AND actor_id=? AND request_id=?`,
    )
    .get(agentId, requestId);
  return row &&
    gardenReceiptActorMatches(db, agentId, generation, row.actor_generation)
    ? { seq: row.seq }
    : undefined;
}

/** @param {any} runtime @param {SourceRequest} request @param {string} agentId */
export function authoritativeHabitatReceipt(runtime, request, agentId) {
  switch (request.target) {
    case "service:layout": {
      const receipt = runtime.home.rooms.store.receipt(
        request.generation,
        request.source_key,
      );
      return receipt
        ? {
            domain: "layout",
            id: receipt.operationId,
            revision: receipt.layoutRevision,
            committedAt: receipt.committedAt,
          }
        : undefined;
    }
    case "service:garden": {
      const statement =
        "SELECT seq,at,actor_generation,json_extract(result,'$.revision') AS revision FROM";
      const predicate =
        "WHERE actor_kind='agent' AND actor_id=? AND request_id=?";
      const world = runtime.gaia.gardenPropertyWorld();
      const row = world?.db
        .prepare(`${statement} property_garden_actions ${predicate}`)
        .get(agentId, request.source_key);
      return row &&
        world &&
        gardenReceiptActorMatches(
          world.db,
          agentId,
          request.generation,
          row.actor_generation,
        )
        ? {
            domain: "garden",
            id: String(row.seq),
            revision: row.revision,
            committedAt: new Date(row.at).toISOString(),
          }
        : undefined;
    }
    case "service:board":
      return new Board(runtime.gaia.layoutDatabase()).actionReceipt(
        { kind: "agent", id: agentId },
        request.source_key,
      );
    default:
      return undefined;
  }
}
