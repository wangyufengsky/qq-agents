// @ts-check
import { createHash } from "node:crypto";
import { canonical } from "../backends/session-contract.mjs";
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
 * @param {string} agentId @param {string} generation */
export function reserveHabitatSource(world, view, args, agentId, generation) {
  const digest = hash(args);
  const source = hash([view.worldId, agentId, generation, args.requestId]);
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

/** @param {any} runtime @param {SourceRequest} request @param {string} agentId */
export function authoritativeHabitatReceipt(runtime, request, agentId) {
  switch (request.target) {
    case "service:layout":
      return (
        runtime.home.rooms.store.receipt(
          request.generation,
          request.source_key,
        ) !== null
      );
    case "service:garden":
      return !!runtime.home.garden.db
        .prepare(
          "SELECT 1 FROM garden_actions WHERE actor_kind='agent' AND actor_id=? AND request_id=?",
        )
        .get(agentId, request.source_key);
    case "service:board":
      return !!runtime.memory.db
        .prepare(
          "SELECT 1 FROM board_entries WHERE author_kind='agent' AND author_id=? AND request_id=?",
        )
        .get(agentId, request.source_key);
    default:
      return false;
  }
}
