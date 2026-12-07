// @ts-check
import { createHash } from "node:crypto";
import { connectLivingToHallNeighbors } from "./community-routes.mjs";
import { z } from "zod";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { HomeStore } from "../home/store.mjs";
import { astralContentIdPattern } from "../../public/home-space/astral-tiles.mjs";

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
CREATE TABLE IF NOT EXISTS habitat_connection_routes (
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  route TEXT NOT NULL CHECK(json_valid(route)),
  PRIMARY KEY(from_id,to_id),
  FOREIGN KEY(from_id,to_id) REFERENCES connections(from_id,to_id) ON DELETE CASCADE
);
`;

const endpoint = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const anchorId = z.string().regex(astralContentIdPattern);
const routeSchema = z
  .strictObject({
    kind: z.enum(["boardwalk", "stone-path", "sea-route"]),
    fromAnchorId: anchorId.optional(),
    toAnchorId: anchorId.optional(),
    travelSeconds: z.number().int().min(0).max(86400).default(0),
    requiresBoat: z.boolean().default(false),
    openWhen: z.enum(["day", "night"]).optional(),
  })
  .refine(({ kind, requiresBoat }) => !requiresBoat || kind === "sea-route");
const operation = {
  requestId: z.uuid(),
  from: endpoint,
  route: routeSchema.optional(),
};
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

/** @param {string} placeId */
export function publicBlueprintKey(placeId) {
  return "astral-public:" + placeId;
}

/** @param {any} blueprint @param {string} id */
function hasAnchor(blueprint, id) {
  return (
    blueprint?.grid &&
    blueprint.anchors.some(
      (/** @type {{id:string}} */ anchor) => anchor.id === id,
    )
  );
}

/** @param {import("node:sqlite").DatabaseSync} db @param {string} placeId @param {any} blueprint */
export function assertRouteAnchorsRetained(db, placeId, blueprint) {
  const anchors = db
    .prepare(
      `
    SELECT json_extract(route,'$.fromAnchorId') AS id FROM habitat_connection_routes WHERE from_id=?
    UNION
    SELECT json_extract(route,'$.toAnchorId') AS id FROM habitat_connection_routes WHERE to_id=?
  `,
    )
    .all(placeId, placeId);
  if (
    anchors.some(
      ({ id }) => typeof id === "string" && !hasAnchor(blueprint, id),
    )
  )
    throw Error("HOME_SCENE_INVALID");
}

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
    const { route } = action;
    if (route) {
      const store = new HomeStore(db);
      for (const [place, anchor] of [
        [action.from, route.fromAnchorId],
        [placeId, route.toAnchorId],
      ]) {
        if (
          anchor &&
          !hasAnchor(
            store.read(publicBlueprintKey(String(place)), null).layout,
            anchor,
          )
        )
          throw Error("HOME_SCENE_INVALID");
      }
    }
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
        JSON.stringify({
          label: action.name,
          from: action.from,
          ...(route && { route }),
        }),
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
    let routeChanged = false;
    if (route) {
      const save = db.prepare(`
        INSERT INTO habitat_connection_routes(from_id,to_id,route) VALUES(?,?,?)
        ON CONFLICT(from_id,to_id) DO UPDATE SET route=excluded.route
        WHERE habitat_connection_routes.route!=excluded.route
      `);
      const forward = save.run(action.from, placeId, JSON.stringify(route));
      const reverse = save.run(
        placeId,
        action.from,
        JSON.stringify(
          routeSchema.parse({
            ...route,
            fromAnchorId: route.toAnchorId,
            toAnchorId: route.fromAnchorId,
          }),
        ),
      );
      routeChanged = Boolean(forward.changes || reverse.changes);
    }
    if (action.from === "hall" || placeId === "hall")
      connectLivingToHallNeighbors(db);
    if (action.action === "connect" && (link.changes || routeChanged))
      event.run(
        link.changes
          ? "habitat.astral-route-created"
          : "habitat.astral-route-updated",
        action.from,
        action.requestId,
        JSON.stringify({
          from: action.from,
          to: placeId,
          ...(route && { route }),
        }),
      );
    db.prepare("INSERT INTO habitat_topology_requests VALUES(?,?,?)").run(
      action.requestId,
      digest,
      placeId,
    );
    return { placeId };
  });
}
