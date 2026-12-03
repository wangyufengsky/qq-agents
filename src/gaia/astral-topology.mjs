// @ts-check
import { createHash } from "node:crypto";
import { connectLivingToHallNeighbors } from "./community-routes.mjs";
import { z } from "zod";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";

// Existing kernels can still traverse the shared places and connections.
export const astralTopologySchema = `
CREATE TABLE IF NOT EXISTS habitat_world_islands (
  place_id TEXT PRIMARY KEY REFERENCES places,
  label TEXT NOT NULL,
  event_seq INTEGER NOT NULL UNIQUE REFERENCES events
);
CREATE TABLE IF NOT EXISTS habitat_topology_requests (
  request_id TEXT PRIMARY KEY,
  digest TEXT NOT NULL,
  place_id TEXT NOT NULL REFERENCES places
);
`;

const endpoint = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const operation = { requestId: z.uuid(), from: endpoint };
const topology = z.discriminatedUnion("action", [
  z.strictObject({
    ...operation,
    action: z.literal("create-island"),
    name: z
      .string()
      .trim()
      .min(1)
      .max(60)
      .refine((name) => !/[\p{Cc}\p{Cf}]/u.test(name)),
  }),
  z.strictObject({
    ...operation,
    action: z.literal("connect"),
    to: endpoint,
  }),
]);

/** @param {any} runtime @param {unknown} input */
export function saveAstralTopology(runtime, input) {
  if (
    runtime.closed ||
    runtime.updateMaintenance ||
    runtime.maintenance.snapshot().active
  )
    throw Error("UPDATE_IN_PROGRESS");
  const data = topology.safeParse(input);
  if (!data.success) throw Error("HOME_SCENE_INVALID");
  const action = data.data;
  if (action.action === "connect" && action.from === action.to)
    throw Error("HOME_SCENE_INVALID");
  const digest = createHash("sha256")
    .update(JSON.stringify(action))
    .digest("hex");
  /** @type {import("node:sqlite").DatabaseSync} */
  const db = runtime.gaia.layoutDatabase();
  return withImmediateTransaction(db, () => {
    const previous = db
      .prepare(
        "SELECT digest,place_id FROM habitat_topology_requests WHERE request_id=?",
      )
      .get(action.requestId);
    if (previous) {
      if (previous.digest !== digest) throw Error("GAIA_REQUEST_CONFLICT");
      return { placeId: String(previous.place_id) };
    }
    const isPublic = db.prepare(
      "SELECT 1 FROM places WHERE id=? AND access='public'",
    );
    if (
      !isPublic.get(action.from) ||
      (action.action === "connect" && !isPublic.get(action.to))
    )
      throw Error("HOME_WRITE_DENIED");
    const placeId =
      action.action === "connect" ? action.to : "island:" + action.requestId;
    const event = db.prepare(`
      INSERT INTO events(at_ms,type,place_id,request_id,payload)
      SELECT logical_ms,?,?,?,? FROM world
    `);
    if (action.action === "create-island") {
      db.prepare("INSERT INTO places(id,access) VALUES(?,'public')").run(
        placeId,
      );
      const created = event.run(
        "habitat.astral-island-created",
        placeId,
        action.requestId,
        JSON.stringify({ label: action.name, from: action.from }),
      );
      db.prepare("INSERT INTO habitat_world_islands VALUES(?,?,?)").run(
        placeId,
        action.name,
        created.lastInsertRowid,
      );
    }
    const link = db
      .prepare(
        `
      INSERT INTO connections(from_id,to_id) VALUES(?,?),(?,?)
      ON CONFLICT(from_id,to_id) DO NOTHING
    `,
      )
      .run(action.from, placeId, placeId, action.from);
    if (action.from === "hall" || placeId === "hall")
      connectLivingToHallNeighbors(db);
    if (action.action === "connect" && link.changes)
      event.run(
        "habitat.astral-route-created",
        action.from,
        action.requestId,
        JSON.stringify({ from: action.from, to: placeId }),
      );
    db.prepare("INSERT INTO habitat_topology_requests VALUES(?,?,?)").run(
      action.requestId,
      digest,
      placeId,
    );
    return { placeId };
  });
}
