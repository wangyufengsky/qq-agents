// @ts-check
import { z } from "zod";
import { DAY, HOUR } from "./ecology-cultivated.mjs";
import { astralBlueprintAt, marketPlace } from "./astral-npcs.mjs";
import {
  AstralTileLayoutError,
  pixelPath,
  pixelWalkable,
} from "../../public/home-space/astral-tiles.mjs";
import { worldRequestIdPattern } from "./request-id.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {{kind?:string,requiresBoat?:boolean,travelSeconds?:number,openWhen?:string,fromAnchorId?:string,toAnchorId?:string}} Edge */
/** @typedef {{from:string,to:string,edge:Edge}} Leg */
/** @typedef {{id:string,kind:"anchor"|"sign",at:number[]}} Destination */
/** @typedef {{place:string,path:number[][]|undefined,mode:"walk"|"quick",arrival:number,edges:Leg[],goal?:Destination|null}} Plan */
/** @typedef {Plan & {origin:string,version:number,started:number}} Journey */
/** @typedef {import("./astral-npcs.mjs").PixelBlueprint} PixelBlueprint */

/** @type {Record<string,string>} */
const signLabels = {
  "sign-fish": "蓝鱼招牌",
  "sign-flower": "蓝花招牌",
  "sign-paw": "爪印招牌",
  "sign-star-moon": "星月招牌",
};

/** @param {PixelBlueprint|undefined} board */
export function astralLandmarkSigns(board) {
  return (board?.objects ?? []).flatMap(({ id, ref, at, name }) => {
    if (!ref.startsWith("sign-")) return [];
    const label =
      signLabels[ref] ??
      board?.definitions
        .find((entry) => entry.id === ref)
        ?.label?.replace(/木牌$/, "招牌");
    return label ? [{ id, at, label, ...(name && { name }) }] : [];
  });
}

export const astralNavigationSchema = `
CREATE TABLE IF NOT EXISTS astral_avatar_positions (
  avatar TEXT PRIMARY KEY REFERENCES avatars(entity_id),
  place_id TEXT NOT NULL REFERENCES places,
  x INTEGER NOT NULL, y INTEGER NOT NULL,
  motion TEXT
);
CREATE TABLE IF NOT EXISTS astral_avatar_journeys (
  avatar TEXT PRIMARY KEY REFERENCES avatars(entity_id),
  request_id TEXT NOT NULL,
  due_ms INTEGER NOT NULL,
  plan TEXT NOT NULL
);
`;

export const moveCommand = z.strictObject({
  // Preserve the serialized order used by pre-Astral move receipts.
  requestId: z.string().regex(worldRequestIdPattern),
  action: z.literal("move"),
  target: z.union([
    z
      .string()
      .trim()
      .min(1)
      .max(128)
      .refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value)),
    z.tuple([z.number().int().min(0).max(19), z.number().int().min(0).max(11)]),
  ]),
  expectedVersion: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  mode: z.enum(["quick", "walk"]).optional(),
});

/** @param {Db} db @param {string} from @param {string} to @returns {Edge|undefined} */
export function astralEdge(db, from, to) {
  const row = db
    .prepare(
      `
    SELECT r.route FROM connections c LEFT JOIN habitat_connection_routes r USING(from_id,to_id)
    WHERE c.from_id=? AND c.to_id=?`,
    )
    .get(from, to);
  return row && (typeof row.route === "string" ? JSON.parse(row.route) : {});
}

/** @param {Edge} edge @param {number} at */
function edgeDuration(edge, at) {
  const hour = (at % DAY) / HOUR;
  let wait = 0;
  if (edge.openWhen === "day" && (hour < 6 || hour >= 18))
    wait = ((hour < 6 ? 6 : 30) - hour) * HOUR;
  if (edge.openWhen === "night" && hour >= 6 && hour < 18)
    wait = (18 - hour) * HOUR;
  if (wait && !edge.requiresBoat) return undefined;
  return Math.round(
    wait +
      (edge.requiresBoat ? Math.max(1, edge.travelSeconds ?? 0) * 1000 : 0),
  );
}

/** @param {Db} db @param {string} avatar @param {string} place @returns {{at:number[],motion?:unknown}|undefined} */
export function astralAvatarPosition(db, avatar, place) {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE name='astral_avatar_positions'",
      )
      .get()
  )
    return undefined;
  const journey = db
    .prepare("SELECT plan FROM astral_avatar_journeys WHERE avatar=?")
    .get(avatar);
  if (journey) {
    const plan = /** @type {Journey} */ (JSON.parse(String(journey.plan)));
    if (
      plan.origin === place &&
      plan.place === place &&
      plan.mode === "walk" &&
      plan.path
    ) {
      const at = Number(
        db.prepare("SELECT logical_ms FROM world").get()?.logical_ms,
      );
      const cursor = Math.max(
        0,
        Math.min(plan.path.length - 1, Math.floor((at - plan.started) / 450)),
      );
      return { at: plan.path[cursor] };
    }
  }
  const row = db
    .prepare(
      "SELECT x,y,motion FROM astral_avatar_positions WHERE avatar=? AND place_id=?",
    )
    .get(avatar, place);
  return (
    row && {
      at: [Number(row.x), Number(row.y)],
      ...(typeof row.motion === "string" && { motion: JSON.parse(row.motion) }),
    }
  );
}

/** @param {Db} db @param {string} avatar @param {string} place @param {Pick<Plan,"path"|"mode">} plan @param {number} [eventSeq] */
export function setAstralAvatarPosition(db, avatar, place, plan, eventSeq) {
  if (!plan.path?.length) return;
  const [x, y] = plan.path[plan.path.length - 1];
  db.prepare(
    `INSERT INTO astral_avatar_positions VALUES(?,?,?,?,?)
    ON CONFLICT(avatar) DO UPDATE SET place_id=excluded.place_id,x=excluded.x,y=excluded.y,motion=excluded.motion`,
  ).run(
    avatar,
    place,
    x,
    y,
    plan.path.length > 1 && plan.mode !== "walk"
      ? JSON.stringify({
          eventSeq,
          from: plan.path[0],
          to: [x, y],
          path: plan.path,
        })
      : null,
  );
}

/** Route search covers public connections. Adjacent private rooms use the door policy.
 * @param {Db} db @param {{id:string,place_id:string}} avatar @param {import("zod").infer<typeof moveCommand>} action
 * @param {number} at @param {boolean} direct @returns {Plan|undefined}
 */
export function planAstralMove(db, avatar, action, at, direct) {
  const origin = avatar.place_id;
  const target = action.target;
  const qualified = typeof target === "string" && target.includes("/");
  const [island, anchor] =
    qualified && typeof target === "string"
      ? target.split("/")
      : [direct ? target : origin, undefined];
  const destination = island === "tide-market" ? marketPlace(db) : island;
  if (
    qualified &&
    (!destination ||
      !anchor ||
      typeof target !== "string" ||
      target.split("/").length !== 2)
  )
    return undefined;
  const mode = action.mode ?? "quick";
  const originBlueprint = astralBlueprintAt(db, origin);
  /** @param {PixelBlueprint|undefined} blueprint @param {string} [id] */
  const exit = (blueprint, id) =>
    blueprint?.anchors.find(
      (entry) => entry.id === (id ?? blueprint.access.entry),
    )?.at;
  /** @type {{place:string,arrival:number,start:number[]|undefined,edges:Leg[]}[]} */
  const queue = [
    {
      place: origin,
      arrival: at,
      start:
        astralAvatarPosition(db, avatar.id, origin)?.at ??
        exit(originBlueprint),
      edges: [],
    },
  ];
  const visited = new Set();
  const publicEdges = db.prepare(`
    SELECT c.to_id AS toId,r.route FROM connections c JOIN places p ON p.id=c.to_id AND p.access='public'
    LEFT JOIN habitat_connection_routes r USING(from_id,to_id)
    WHERE c.from_id=? ORDER BY c.to_id`);
  let route;
  for (; queue.length;) {
    queue.sort((left, right) => left.arrival - right.arrival);
    const [current] = queue.splice(0, 1);
    if (current.place === destination) {
      route = current;
      break;
    }
    if (direct && current.place !== origin) continue;
    const key = JSON.stringify([current.place, current.start]);
    if (visited.has(key)) continue;
    visited.add(key);
    const board = astralBlueprintAt(db, current.place);
    for (const { toId: rawId, route: stored } of publicEdges.all(
      current.place,
    )) {
      const toId = String(rawId);
      if (direct && toId !== destination) continue;
      const edge = /** @type {Edge} */ (
        typeof stored === "string" ? JSON.parse(stored) : {}
      );
      const end = exit(board, edge.fromAnchorId);
      const path =
        board &&
        current.start &&
        end &&
        pixelPath(pixelWalkable(board), current.start, end);
      if (board && !path) continue;
      const walkTime =
        mode === "walk" ? Math.max(0, (path?.length ?? 1) - 1) * 450 : 0;
      const travelStart = current.arrival + walkTime;
      const duration = edgeDuration(edge, travelStart);
      if (duration === undefined) continue;
      queue.push({
        place: toId,
        arrival:
          travelStart +
          (duration ||
            (mode === "walk" ? (edge.travelSeconds ?? 0) * 1000 : 0)),
        start: exit(astralBlueprintAt(db, toId), edge.toAnchorId),
        edges: [...current.edges, { from: current.place, to: toId, edge }],
      });
    }
  }
  if (!route) return undefined;
  const { place: from, start, edges } = route;
  let { arrival } = route;
  const toAnchor = edges.at(-1)?.edge.toAnchorId;
  const board = astralBlueprintAt(db, from);
  /** @type {number[][]|undefined} */
  let path;
  /** @type {Destination|null} */
  let goal = null;
  if (board) {
    if (!start) return undefined;
    const walkable = pixelWalkable(board);
    const landmark =
      anchor ??
      (typeof target === "string" && !direct
        ? board.anchors.find(
            ({ id, label }) => id === target || label === target,
          )?.id
        : undefined);
    const sign =
      !landmark &&
      astralLandmarkSigns(board).find(
        ({ id, label }) => id === target || label === target,
      );
    if (sign) {
      goal = { id: sign.id, kind: "sign", at: sign.at };
      const [x, y] = sign.at;
      for (const at of [
        [x + 1, y],
        [x - 1, y],
        [x, y + 1],
        [x, y - 1],
      ]) {
        const candidate = pixelPath(walkable, start, at);
        if (candidate && (!path || candidate.length < path.length))
          path = candidate;
      }
    } else {
      const anchorId = landmark ?? toAnchor ?? board.access.entry;
      const end = Array.isArray(target)
        ? target
        : direct || qualified || landmark
          ? exit(board, anchorId)
          : undefined;
      if (end && !Array.isArray(target))
        goal = { id: anchorId, kind: "anchor", at: end };
      if (end) path = pixelPath(walkable, start, end);
    }
    if (!path) return undefined;
  } else if (!direct) return undefined;
  if (mode === "walk") arrival += Math.max(0, (path?.length ?? 1) - 1) * 450;
  return { place: from, path, mode, arrival, edges, goal };
}

/** @param {number[]|undefined} a @param {number[]|undefined} b */
const sameCell = (a, b) => a && b && a[0] === b[0] && a[1] === b[1];

/** @param {PixelBlueprint|null|undefined} board @param {Destination|null|undefined} goal */
function goalFits(board, goal) {
  if (!goal) return true;
  const features =
    goal.kind === "anchor"
      ? board?.anchors
      : astralLandmarkSigns(board ?? undefined);
  return Boolean(
    sameCell(features?.find(({ id }) => id === goal.id)?.at, goal.at),
  );
}

/** @param {Db} db @param {string} avatar @param {number} at */
export function interruptAstralJourney(db, avatar, at) {
  const current = db
    .prepare(
      `SELECT e.place_id AS place,j.plan FROM astral_avatar_journeys j
    JOIN entities e ON e.id=j.avatar WHERE j.avatar=?`,
    )
    .get(avatar);
  if (!current) return undefined;
  const plan = /** @type {Journey} */ (JSON.parse(String(current.plan)));
  const place = String(current.place);
  const position =
    plan.mode === "walk" && plan.origin === plan.place
      ? astralAvatarPosition(db, avatar, place)?.at
      : undefined;
  const row = db
    .prepare(
      "DELETE FROM astral_avatar_journeys WHERE avatar=? RETURNING request_id",
    )
    .get(avatar);
  if (row) {
    if (position) {
      setAstralAvatarPosition(db, avatar, place, {
        path: [position],
        mode: "walk",
      });
      if (!sameCell(position, plan.path?.[0]))
        db.prepare("UPDATE entities SET version=version+1 WHERE id=?").run(
          avatar,
        );
    }
    db.prepare(
      "UPDATE avatar_receipts SET result=json_patch(result,?) WHERE avatar_id=? AND request_id=?",
    ).run(
      JSON.stringify({ status: "interrupted", logicalMs: at }),
      avatar,
      row.request_id,
    );
  }
  return row && String(row.request_id);
}

/** @param {Db} db @param {string} avatar */
export function activeAstralJourney(db, avatar) {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE name='astral_avatar_journeys'",
      )
      .get()
  )
    return undefined;
  const row = db
    .prepare(
      "SELECT request_id,due_ms,plan FROM astral_avatar_journeys WHERE avatar=?",
    )
    .get(avatar);
  if (!row) return undefined;
  const plan = /** @type {Journey} */ (JSON.parse(String(row.plan)));
  return {
    id: String(row.request_id),
    mode: plan.edges.some(({ edge }) => edge.requiresBoat) ? "boat" : plan.mode,
    destination: plan.place,
    dueAt: Number(row.due_ms),
  };
}

/** @param {Db} db @param {string} place @param {PixelBlueprint|null} board */
export function validateAstralFooting(db, place, board) {
  const positions = db
    .prepare(
      `SELECT p.x,p.y FROM astral_avatar_positions p
    JOIN avatars a ON a.entity_id=p.avatar WHERE p.place_id=? AND a.resident_active=1`,
    )
    .all(place)
    .map(({ x, y }) => [Number(x), Number(y)]);
  const movedGoals = [];
  for (const { plan } of db
    .prepare(
      `SELECT plan FROM astral_avatar_journeys
    WHERE json_extract(plan,'$.place')=? OR json_extract(plan,'$.origin')=?`,
    )
    .all(place, place)) {
    const journey = /** @type {Journey} */ (JSON.parse(String(plan)));
    if (journey.place !== place || !journey.path) continue;
    positions.push(...journey.path);
    const goal =
      journey.goal === undefined
        ? (astralBlueprintAt(db, place)
            ?.anchors.filter(({ at }) => sameCell(at, journey.path?.at(-1)))
            .map(({ id, at }) => ({
              id,
              at,
              kind: /** @type {const} */ ("anchor"),
            })) ?? [])
        : [journey.goal];
    for (const target of goal)
      if (target && !goalFits(board, target)) movedGoals.push(target);
  }
  for (const { journey } of db
    .prepare(
      "SELECT journey FROM astral_npcs WHERE place_id=? AND journey IS NOT NULL",
    )
    .all(place)) {
    const path = /** @type {{path?:number[][]}} */ (JSON.parse(String(journey)))
      .path;
    if (path) positions.push(...path);
  }
  if (!positions.length) return;
  const walkable = board && pixelWalkable(board);
  const start = board?.anchors.find(({ id }) => id === board.access.entry)?.at;
  const blockedCells = positions.filter(
    (at) => !walkable || !start || !pixelPath(walkable, start, at),
  );
  if (blockedCells.length || movedGoals.length)
    throw Error("HOME_SCENE_INVALID", {
      cause: new AstralTileLayoutError({
        ok: false,
        blocked: [
          ...blockedCells.map((at) => ({
            reason: "unreachable",
            id: "resident-position",
            at,
          })),
          ...movedGoals.map(({ at, id }) => ({
            reason: "unreachable",
            id,
            at,
          })),
        ],
        blockedCells: [...blockedCells, ...movedGoals.map(({ at }) => at)],
        suggest: ["保留在场居民和进行中行程的可走格，或等行程结束后再发布。"],
      }),
    });
}

/** @param {Db} db @param {string|null} sender @param {string} place @param {string} callee @param {number} at */
export function callWalkingResident(db, sender, place, callee, at) {
  const target = db
    .prepare(
      `SELECT a.entity_id AS id,j.plan FROM avatars a JOIN entities e ON e.id=a.entity_id
    JOIN astral_avatar_journeys j ON j.avatar=a.entity_id
    WHERE a.agent_id=? AND a.resident_active=1 AND e.place_id=? AND a.entity_id<>?`,
    )
    .get(callee, place, sender ?? "");
  if (!target) return;
  const plan = /** @type {Journey} */ (JSON.parse(String(target.plan)));
  if (plan.mode !== "walk" || plan.origin !== plan.place) return;
  const targetId = String(target.id);
  const position = astralAvatarPosition(db, targetId, place)?.at;
  const board = sender ? astralBlueprintAt(db, place) : undefined;
  const source =
    sender &&
    (astralAvatarPosition(db, sender, place)?.at ??
      board?.anchors.find(({ id }) => id === board.access.entry)?.at);
  if (
    !position ||
    (sender &&
      (!source ||
        Math.abs(source[0] - position[0]) + Math.abs(source[1] - position[1]) >
          2))
  )
    return;
  interruptAstralJourney(db, targetId, at);
}

/** @param {Db} db @param {number} now @param {string} avatar @param {(plan:Plan,request:string)=>number} arrive */
export function finishAstralJourney(db, now, avatar, arrive) {
  const row = db
    .prepare(
      "DELETE FROM astral_avatar_journeys WHERE avatar=? RETURNING request_id,plan",
    )
    .get(avatar);
  if (!row) throw Error("GAIA_RULE_STATE_INVALID");
  const request = String(row.request_id);
  const plan = /** @type {Journey} */ (JSON.parse(String(row.plan)));
  const { place, path, edges, origin, version } = plan;
  const current = db
    .prepare(
      `SELECT place_id,version FROM entities JOIN avatars ON entity_id=entities.id
    WHERE id=? AND resident_active=1`,
    )
    .get(avatar);
  const reachable = edges.every(
    ({ from, to, edge }) =>
      JSON.stringify(astralEdge(db, from, to)) === JSON.stringify(edge),
  );
  const board = path && astralBlueprintAt(db, place);
  const fits =
    !path || (board && pixelPath(pixelWalkable(board), path[0], path.at(-1)));
  const result =
    current?.place_id === origin &&
    current.version === version &&
    reachable &&
    goalFits(board || undefined, plan.goal) &&
    fits
      ? {
          status: "completed",
          eventSeq: arrive(plan, request),
          placeId: place,
        }
      : { status: "interrupted", reason: "GAIA_TARGET_UNAVAILABLE" };
  db.prepare(
    "UPDATE avatar_receipts SET result=json_patch(result,?) WHERE avatar_id=? AND request_id=?",
  ).run(JSON.stringify({ ...result, logicalMs: now }), avatar, request);
}
