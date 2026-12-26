// @ts-check
import { z } from "zod";
import { DAY, HOUR } from "./ecology-cultivated.mjs";
import { astralBlueprintAt, marketPlace } from "./astral-npcs.mjs";
import { readWorkshopNpc } from "./astral-workshop-npcs.mjs";
import {
  AstralTileLayoutError,
  pixelPath,
  pixelWalkable,
} from "../../public/home-space/astral-tiles.mjs";
import { worldRequestIdPattern } from "./request-id.mjs";
import { astralTilePoint } from "./astral-tile-point.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {{kind?:string,requiresBoat?:boolean,travelSeconds?:number,openWhen?:string,fromAnchorId?:string,toAnchorId?:string,fromPort?:string,toPort?:string}} Edge */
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

/** @param {string} label */
export function builtInSign(label) {
  return Object.values(signLabels).includes(label);
}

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
    astralTilePoint,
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

export const astralWalkStepMs = 450;

/** @typedef {{kind:"walk"|"wait"|"cross",from:string,to:string,start:number,end:number,path?:number[][],anchor?:string,takeoff?:number[],landing?:number[],edge?:Edge}} Segment */
/** @typedef {{place:string,anchor?:string,start?:number[],arrival:number,edges:Leg[],segments:Segment[]}} RouteState */
/** @typedef {{path?:number[][],goal?:Destination|null}} RouteGoal */

/** @param {Edge} edge @param {number} at @param {boolean} [wait] */
export function astralDeparture(edge, at, wait = edge.requiresBoat) {
  const day = at - (at % DAY);
  const hour = (at - day) / HOUR;
  let departure = at;
  if (edge.openWhen === "day" && (hour < 6 || hour >= 18))
    departure = day + (hour < 6 ? 6 : 30) * HOUR;
  if (edge.openWhen === "night" && hour >= 6 && hour < 18)
    departure = day + 18 * HOUR;
  if (edge.openWhen === "low-tide") {
    const cycle = 12 * HOUR;
    const phase = at % cycle;
    if (phase >= 6 * HOUR) departure = at - phase + cycle;
  }
  return departure === at || wait ? departure : undefined;
}

/** @param {PixelBlueprint|undefined} board @param {string} [id] */
function routeAnchor(board, id) {
  return board?.anchors.find(
    ({ id: key }) => key === (id ?? board.access.entry),
  );
}

/** @param {Db} db @param {{origin:string,destination:string,at:number,position?:number[],originAnchor?:string,direct?:boolean,mode:"walk"|"quick",npc?:boolean,waitForWindows?:boolean,goal:(state:RouteState,board:PixelBlueprint|undefined)=>RouteGoal|undefined}} options */
export function planPublicAstralRoute(db, options) {
  const {
    origin,
    destination,
    at,
    position,
    originAnchor,
    mode,
    direct,
    npc,
    waitForWindows,
    goal,
  } = options;
  const boards = new Map();
  /** @param {string} place */
  function boardAt(place) {
    if (!boards.has(place)) boards.set(place, astralBlueprintAt(db, place));
    return /** @type {PixelBlueprint|undefined} */ (boards.get(place));
  }
  /** @param {number[][]|undefined} path */
  const walkMs = (path) =>
    mode === "quick" || !path || path.length < 2
      ? 0
      : npc
        ? Math.max(4000, path.length * astralWalkStepMs)
        : (path.length - 1) * astralWalkStepMs;
  const entry = routeAnchor(boardAt(origin), originAnchor);
  /** @type {RouteState[]} */
  const queue = [
    {
      place: origin,
      anchor: entry?.id ?? originAnchor,
      start: position ?? entry?.at,
      arrival: at,
      edges: [],
      segments: [],
    },
  ];
  const visited = new Set();
  const publicEdges = db.prepare(`
    SELECT c.to_id AS toId,r.route FROM connections c JOIN places p ON p.id=c.to_id AND p.access='public'
    LEFT JOIN habitat_connection_routes r USING(from_id,to_id)
    WHERE c.from_id=? ORDER BY c.to_id`);
  /** @type {(RouteState & RouteGoal)|undefined} */
  let best;
  while (queue.length) {
    queue.sort((left, right) => left.arrival - right.arrival);
    const [current] = queue.splice(0, 1);
    if (best && current.arrival >= best.arrival) break;
    const key = JSON.stringify([current.place, current.anchor, current.start]);
    if (visited.has(key)) continue;
    visited.add(key);
    const board = boardAt(current.place);
    if (current.place === destination) {
      const final = goal(current, board);
      if (final) {
        const arrival = current.arrival + walkMs(final.path);
        if (!best || arrival < best.arrival) {
          const segments = [...current.segments];
          if (arrival > current.arrival)
            segments.push({
              kind: "walk",
              from: destination,
              to: destination,
              start: current.arrival,
              end: arrival,
              path: final.path,
              anchor: final.goal?.id,
            });
          best = { ...current, ...final, arrival, segments };
        }
      }
    }
    if (direct && current.place !== origin) continue;
    for (const { toId: rawId, route: stored } of publicEdges.all(
      current.place,
    )) {
      const toId = String(rawId);
      if (direct && toId !== destination) continue;
      const edge = /** @type {Edge} */ (
        typeof stored === "string" ? JSON.parse(stored) : {}
      );
      const exit = routeAnchor(board, edge.fromAnchorId);
      const arrivalBoard = boardAt(toId);
      const landing = routeAnchor(arrivalBoard, edge.toAnchorId);
      const path =
        board &&
        current.start &&
        exit &&
        pixelPath(pixelWalkable(board), current.start, exit.at);
      if (
        (board && !path) ||
        (arrivalBoard &&
          (!landing || !pixelWalkable(arrivalBoard).has(landing.at.join(","))))
      )
        continue;
      const ready = current.arrival + walkMs(path || undefined);
      const departure = astralDeparture(
        edge,
        ready,
        waitForWindows ||
          edge.requiresBoat ||
          Boolean(npc && edge.openWhen === "low-tide"),
      );
      if (departure === undefined) continue;
      const travel =
        edge.requiresBoat || mode === "walk"
          ? Math.max(edge.requiresBoat ? 1 : 0, edge.travelSeconds ?? 0) * 1000
          : 0;
      const arrival = departure + Math.max(npc ? 1 : 0, travel);
      const segments = [...current.segments];
      const exitId = exit?.id ?? current.anchor ?? edge.fromAnchorId;
      if (ready > current.arrival)
        segments.push({
          kind: "walk",
          from: current.place,
          to: current.place,
          start: current.arrival,
          end: ready,
          path: path || undefined,
          anchor: exitId,
        });
      if (departure > ready)
        segments.push({
          kind: "wait",
          from: current.place,
          to: toId,
          start: ready,
          end: departure,
          path: exit && [exit.at],
          anchor: exitId,
          edge,
        });
      segments.push({
        kind: "cross",
        from: current.place,
        to: toId,
        start: departure,
        end: arrival,
        anchor: landing?.id ?? edge.toAnchorId ?? toId,
        takeoff: exit?.at,
        landing: landing?.at,
        edge,
      });
      queue.push({
        place: toId,
        arrival,
        anchor: landing?.id,
        start: landing?.at,
        edges: [...current.edges, { from: current.place, to: toId, edge }],
        segments,
      });
    }
  }
  return best;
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
        Math.min(
          plan.path.length - 1,
          Math.floor((at - plan.started) / astralWalkStepMs),
        ),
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
  if (typeof destination !== "string") return undefined;
  const route = planPublicAstralRoute(db, {
    origin,
    destination,
    at,
    mode,
    direct: direct || !qualified,
    position: astralAvatarPosition(db, avatar.id, origin)?.at,
    goal: ({ start, edges }, board) =>
      residentGoal(
        board,
        start,
        edges.at(-1)?.edge.toAnchorId,
        target,
        direct,
        qualified,
        anchor,
      ),
  });
  if (!route) return undefined;
  const { place, path, arrival, edges, goal } = route;
  return { place, path, mode, arrival, edges, goal };
}

/** @param {PixelBlueprint|undefined} board @param {number[]|undefined} start
 * @param {string|undefined} toAnchor @param {string|number[]} target
 * @param {boolean} direct @param {boolean} qualified @param {string|undefined} anchor
 * @returns {RouteGoal|undefined} */
function residentGoal(
  board,
  start,
  toAnchor,
  target,
  direct,
  qualified,
  anchor,
) {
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
          ? routeAnchor(board, anchorId)?.at
          : undefined;
      if (end && !Array.isArray(target))
        goal = { id: anchorId, kind: "anchor", at: end };
      if (end) path = pixelPath(walkable, start, end);
    }
    if (!path) return undefined;
  } else if (!direct) return undefined;
  return { path, goal };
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
      JSON.stringify({
        status: "interrupted",
        logicalMs: at,
        ...(plan.place !== plan.origin && { departedMs: plan.started }),
      }),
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
  const previous = astralBlueprintAt(db, place);
  /** @type {{id:string,at:number[],label?:string,shift?:string}[]} */
  const npcPositions = [];
  /** @type {{id:string,footing:string|null}[]} */
  const relocatedAnchors = [];
  for (const { id, journey, anchor, footing, place_id } of db
    .prepare(
      `SELECT id,journey,anchor,footing,place_id FROM astral_npcs WHERE activity<>'away'
      AND (place_id=? OR (json_extract(journey,'$.segment.kind')='cross'
        AND json_extract(journey,'$.segment.to')=?))`,
    )
    .all(place, place)) {
    const trip = /** @type {import("./astral-npcs.mjs").NpcJourney|null} */ (
      typeof journey === "string" ? JSON.parse(journey) : null
    );
    const segment = trip?.segment;
    const custom = readWorkshopNpc(db, String(id));
    if (custom && segment) {
      const route = segment.kind === "cross";
      const cells = route
        ? [
            segment.from === place && segment.takeoff,
            segment.to === place && segment.landing,
          ].filter(Boolean)
        : (trip.path ?? []);
      for (const at of cells)
        if (at)
          npcPositions.push({
            id: custom.id,
            label: custom.label,
            shift: route ? "正在走这段航路" : "正在这里走动",
            at,
          });
      // An existing leg has fixed coordinates. Only future legs use a moved anchor.
      continue;
    }
    if (segment?.kind === "cross") {
      if (segment.to === place && segment.landing && segment.anchor) {
        const goal = {
          kind: /** @type {const} */ ("anchor"),
          id: segment.anchor,
          at: segment.landing,
        };
        positions.push(goal.at);
        if (!goalFits(board, goal)) movedGoals.push(goal);
      }
      continue;
    }
    if (place_id !== place) continue;
    if (trip?.path) positions.push(...trip.path);
    if (!trip) {
      const key = String(anchor);
      const at =
        typeof footing === "string"
          ? JSON.parse(footing)
          : routeAnchor(previous, key)?.at;
      if (at) {
        npcPositions.push({
          id: String(id),
          at,
          ...(custom && { label: custom.label, shift: "正在这里站着" }),
        });
        const pinned = sameCell(at, routeAnchor(board ?? undefined, key)?.at)
          ? null
          : JSON.stringify(at);
        if (pinned !== footing)
          relocatedAnchors.push({ id: String(id), footing: pinned });
      }
    }
    const keeper = segment && routeAnchor(previous, segment.anchor);
    if (keeper) {
      const goal = {
        kind: /** @type {const} */ ("anchor"),
        id: keeper.id,
        at: keeper.at,
      };
      positions.push(goal.at);
      if (!goalFits(board, goal)) movedGoals.push(goal);
    }
  }
  if (!positions.length && !movedGoals.length && !npcPositions.length)
    return relocatedAnchors;
  const walkable = board && pixelWalkable(board);
  const start = board?.anchors.find(({ id }) => id === board.access.entry)?.at;
  const blocked = [
    ...positions.map((at) => ({
      id: "resident-position",
      at,
      label: undefined,
      shift: undefined,
    })),
    ...npcPositions,
  ].filter(({ at }) => !walkable || !start || !pixelPath(walkable, start, at));
  const dependencies = [
    ...new Map(
      blocked.flatMap((entry) => (entry.label ? [[entry.id, entry]] : [])),
    ).values(),
  ];
  const affected = [...blocked, ...movedGoals];
  if (affected.length)
    throw Object.assign(
      Error("HOME_SCENE_INVALID", {
        cause: new AstralTileLayoutError({
          ok: false,
          blocked: affected.map(({ id, at }) => ({
            reason: "unreachable",
            id,
            at,
          })),
          blockedCells: affected.map(({ at }) => at),
          suggest: [
            "保留在场居民、NPC 和进行中行程的可走格，或等行程结束后再发布。",
          ],
        }),
      }),
      {
        npcDependencies: dependencies.map(({ id, label, shift }) => ({
          id,
          label,
          shift,
        })),
      },
    );
  return relocatedAnchors;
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
  const reachable = edges.every(({ from, to, edge }) => {
    const currentEdge = astralEdge(db, from, to);
    if (JSON.stringify(currentEdge) === JSON.stringify(edge)) return true;
    // Adding ordinary road metadata preserves a walk already committed on a
    // legacy connection, including its original arrival time.
    if (
      Object.keys(edge).length ||
      currentEdge?.kind !== "stone-path" ||
      currentEdge.requiresBoat ||
      currentEdge.openWhen
    )
      return false;
    return [
      { place: from, anchorId: currentEdge.fromAnchorId },
      { place: to, anchorId: currentEdge.toAnchorId },
    ].every(({ place, anchorId }) => {
      const board = astralBlueprintAt(db, place);
      if (!board) return !anchorId;
      const entry = routeAnchor(board);
      const port = routeAnchor(board, anchorId);
      return (
        entry && port && pixelPath(pixelWalkable(board), entry.at, port.at)
      );
    });
  });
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
  ).run(
    JSON.stringify({
      ...result,
      logicalMs: now,
      ...(plan.place !== plan.origin && { departedMs: plan.started }),
    }),
    avatar,
    request,
  );
}
