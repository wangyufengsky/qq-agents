// @ts-check
import { createHash } from "node:crypto";
import { connectLivingToHallNeighbors } from "./community-routes.mjs";
import { z } from "zod";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { HomeStore } from "../home/store.mjs";
import {
  astralGeometry,
  validateSavedBlueprint,
} from "../home/astral-layout.mjs";
import { astralContentIdPattern } from "../../public/home-space/astral-tiles.mjs";
import { loadAstralContent } from "./astral-content.mjs";
import { savePublicBlueprint } from "./astral-world.mjs";
import { readWorkshopTemplate } from "./astral-workshop.mjs";
import {
  archipelagoExpansion,
  postExpansion,
  publicBlueprintKey,
  townExpansion,
} from "./astral-topology-store.mjs";
import { bindAstralPost } from "./astral-visitors.mjs";
import { addPage, wakeAstralNpcs } from "./astral-town.mjs";
import {
  astralBlueprintAt,
  bindArchipelagoNpcs,
  bindTownWatcher,
  marketPlace,
} from "./astral-npcs.mjs";
import {
  pixelPath,
  pixelWalkable,
} from "../../public/home-space/astral-tiles.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */

const endpoint = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const anchorId = z.string().regex(astralContentIdPattern);
const routeSchema = z
  .strictObject({
    kind: z.enum(["boardwalk", "stone-path", "sea-route"]),
    fromAnchorId: anchorId.optional(),
    toAnchorId: anchorId.optional(),
    fromPort: z.enum(["n", "ne", "e", "se", "s", "sw", "w", "nw"]).optional(),
    toPort: z.enum(["n", "ne", "e", "se", "s", "sw", "w", "nw"]).optional(),
    travelSeconds: z.number().int().min(0).max(86400).default(0),
    requiresBoat: z.boolean().default(false),
    openWhen: z.enum(["day", "night", "low-tide"]).optional(),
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
    blueprintTemplateId: anchorId.optional(),
    blueprintTemplateRevision: z.number().int().positive().optional(),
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
const townAction = z.strictObject({
  action: z.enum(["install-town", "install-post", "install-archipelago"]),
  preview: z.boolean(),
});
const townIslands = [
  {
    requestId: "49804752-398f-447c-b09b-9aebd52e41c4",
    name: "星灯宿街",
    blueprintTemplateId: "starlight-street",
    route: {
      kind: "boardwalk",
      fromAnchorId: "old-elm",
      toAnchorId: "street-gate",
      fromPort: "ne",
      toPort: "s",
      travelSeconds: 18,
    },
  },
  {
    requestId: "474f8c5b-0eb8-4c49-ab0e-71866d707ea8",
    name: "夜航观星礁",
    blueprintTemplateId: "stargazing-reef",
    route: {
      kind: "sea-route",
      fromAnchorId: "pier",
      toAnchorId: "reef-pier",
      fromPort: "s",
      toPort: "n",
      requiresBoat: true,
      travelSeconds: 135,
      openWhen: "night",
    },
  },
];

const archipelagoNames = [
  "雾林温泉屿",
  "晚风风车坡",
  "海风玻璃窑",
  "听潮旧书坞",
  "潮隙秘湾",
];

/** @param {any} runtime @param {unknown} input */
export function saveAstralTopology(runtime, input) {
  if (
    runtime.closed ||
    runtime.updateMaintenance ||
    runtime.maintenance.snapshot().active
  )
    throw Error("UPDATE_IN_PROGRESS");
  /** @type {Db} */
  const db = runtime.gaia.layoutDatabase();
  const town = townAction.safeParse(input);
  if (town.success)
    return withImmediateTransaction(db, () =>
      town.data.action === "install-post"
        ? installPost(runtime, db, town.data.preview)
        : town.data.action === "install-archipelago"
          ? installArchipelago(runtime, db, town.data.preview)
          : installTown(runtime, db, town.data.preview),
    );
  const data = topology.safeParse(input);
  if (!data.success) throw Error("HOME_SCENE_INVALID");
  return withImmediateTransaction(db, () =>
    publishTopology(runtime, db, data.data),
  );
}

/** @param {any} runtime @param {Db} db @param {boolean} preview */
function installTown(runtime, db, preview) {
  const installed = townExpansion(db);
  if (installed)
    return { status: "installed", placeId: installed.street, ...installed };
  const market = marketPlace(db);
  const board = market && astralBlueprintAt(db, market);
  if (!market || !board)
    return { status: "blocked", missing: ["潮汐市集已发布图纸"] };
  const walkable = pixelWalkable(board);
  const entry = board.anchors.find(({ id }) => id === board.access.entry)?.at;
  const missing = ["north-entry", "old-elm", "pier"].flatMap((id) => {
    const anchor = board.anchors.find((a) => a.id === id);
    return entry && anchor && pixelPath(walkable, entry, anchor.at) ? [] : [id];
  });
  if (missing.length) return { status: "blocked", missing };
  if (preview)
    return {
      status: "ready",
      market,
      islands: townIslands.map(({ name }) => name),
    };
  const unmarkedGardenRoad =
    db
      .prepare(
        `
    SELECT count(*) AS n FROM connections c
    LEFT JOIN habitat_connection_routes r USING(from_id,to_id)
    WHERE ((c.from_id='garden' AND c.to_id=?) OR (c.from_id=? AND c.to_id='garden'))
    AND r.route IS NULL
  `,
      )
      .get(market, market)?.n === 2;
  if (unmarkedGardenRoad)
    publishTopology(
      runtime,
      db,
      topology.parse({
        requestId: "1f0bc3b6-45b7-47a7-a607-773d0867faa6",
        action: "connect",
        from: "garden",
        to: market,
        route: {
          kind: "stone-path",
          toAnchorId: "north-entry",
          fromPort: "e",
          toPort: "n",
          travelSeconds: 8,
        },
      }),
    );
  const [street, reef] = townIslands.map(
    (island) =>
      publishTopology(
        runtime,
        db,
        topology.parse({ ...island, action: "create-island", from: market }),
      ).placeId,
  );
  db.prepare("INSERT INTO astral_town_expansion VALUES(1,?,?)").run(
    street,
    reef,
  );
  const at = Number(
    db.prepare("SELECT logical_ms FROM world").get()?.logical_ms,
  );
  bindTownWatcher(db, street, at);
  wakeAstralNpcs(db, at, true);
  addPage(
    db,
    at,
    "town:street-connected",
    street,
    "榆树旁铺上栈桥，宿街第一次接上了市集",
  );
  return { status: "installed", placeId: street, street, reef };
}

/** @param {any} runtime @param {Db} db @param {boolean} preview */
function installPost(runtime, db, preview) {
  const installed = postExpansion(db);
  if (installed) return { status: "installed", placeId: installed.place };
  const market = marketPlace(db);
  const board = market && astralBlueprintAt(db, market);
  if (!market || !board)
    return { status: "blocked", missing: ["潮汐市集已发布图纸"] };
  const entry = board.anchors.find(({ id }) => id === board.access.entry)?.at;
  const pier = board.anchors.find(({ id }) => id === "pier")?.at;
  if (!entry || !pier || !pixelPath(pixelWalkable(board), entry, pier))
    return { status: "blocked", missing: ["pier"] };
  const name = "流光灯塔邮局";
  const installedTown = townExpansion(db);
  if (installedTown) {
    const street = astralBlueprintAt(db, installedTown.street);
    const gate = street?.anchors.find(
      ({ id }) => id === street.access.entry,
    )?.at;
    const inn = street?.anchors.find(({ id }) => id === "tide-inn")?.at;
    if (
      !street ||
      !gate ||
      !inn ||
      !pixelPath(pixelWalkable(street), gate, inn)
    )
      return { status: "blocked", missing: ["tide-inn"] };
  }
  if (!installedTown) {
    const ready = installTown(runtime, db, true);
    if (ready.status === "blocked") return ready;
    if (preview)
      return {
        status: "ready",
        market,
        islands: [...(ready.islands ?? []), name],
      };
    installTown(runtime, db, false);
  }
  if (preview) return { status: "ready", market, islands: [name] };
  const { placeId } = publishTopology(
    runtime,
    db,
    topology.parse({
      action: "create-island",
      requestId: "358fc201-78d9-40df-9fb2-b26237fa628c",
      from: market,
      name,
      blueprintTemplateId: "lighthouse-post",
      route: {
        kind: "sea-route",
        fromAnchorId: "pier",
        toAnchorId: "post-pier",
        fromPort: "s",
        toPort: "w",
        requiresBoat: true,
        travelSeconds: 175,
      },
    }),
  );
  const at = Number(
    db.prepare("SELECT logical_ms FROM world").get()?.logical_ms,
  );
  db.prepare("INSERT INTO astral_post_expansion VALUES(1,?,?)").run(
    placeId,
    at,
  );
  bindAstralPost(db, placeId, at);
  return { status: "installed", placeId };
}

/** @param {any} runtime @param {Db} db @param {boolean} preview */
function installArchipelago(runtime, db, preview) {
  const installed = archipelagoExpansion(db);
  if (installed)
    return { status: "installed", placeId: installed.hotspring, ...installed };
  const market = marketPlace(db);
  const board = market && astralBlueprintAt(db, market);
  if (!market || !board)
    return { status: "blocked", missing: ["潮汐市集已发布图纸"] };
  const installedPost = postExpansion(db);
  if (!installedPost) {
    const ready = installPost(runtime, db, true);
    if (ready.status === "blocked") return ready;
    if (preview)
      return {
        status: "ready",
        market,
        islands: [
          ...("islands" in ready && ready.islands ? ready.islands : []),
          ...archipelagoNames,
        ],
      };
    installPost(runtime, db, false);
  }
  const town = townExpansion(db);
  const post = postExpansion(db);
  if (!town || !post)
    return { status: "blocked", missing: ["潮汐市集已发布图纸"] };
  const missing = [];
  for (const [place, anchors] of /** @type {const} */ ([
    [town.street, ["handoff", "tide-inn"]],
    [post.place, ["post-pier", "bottle-shore"]],
  ])) {
    const plan = astralBlueprintAt(db, place);
    const entry = plan?.anchors.find(({ id }) => id === plan.access.entry)?.at;
    const walkable = plan && pixelWalkable(plan);
    for (const id of anchors) {
      const anchor = plan?.anchors.find((a) => a.id === id);
      if (
        !walkable ||
        !entry ||
        !anchor ||
        !pixelPath(walkable, entry, anchor.at)
      )
        missing.push(id);
    }
  }
  if (missing.length) return { status: "blocked", missing };
  if (preview) return { status: "ready", market, islands: archipelagoNames };
  const hotspring = publishTopology(
    runtime,
    db,
    topology.parse({
      action: "create-island",
      requestId: "d8916567-c81b-4e2d-a726-e540d50ccff7",
      from: town.street,
      name: "雾林温泉屿",
      blueprintTemplateId: "mist-hotspring",
      route: {
        kind: "stone-path",
        fromAnchorId: "handoff",
        toAnchorId: "spring-gate",
        fromPort: "n",
        toPort: "s",
        travelSeconds: 22,
      },
    }),
  ).placeId;
  const windmill = publishTopology(
    runtime,
    db,
    topology.parse({
      action: "create-island",
      requestId: "c7880222-f797-44fa-bd22-8035c02d5282",
      from: town.street,
      name: "晚风风车坡",
      blueprintTemplateId: "windmill-meadow",
      route: {
        kind: "boardwalk",
        fromAnchorId: "tide-inn",
        toAnchorId: "meadow-gate",
        fromPort: "e",
        toPort: "w",
        travelSeconds: 24,
      },
    }),
  ).placeId;
  const kiln = publishTopology(
    runtime,
    db,
    topology.parse({
      action: "create-island",
      requestId: "a463fbf5-7392-473f-9cec-19402da54519",
      from: windmill,
      name: "海风玻璃窑",
      blueprintTemplateId: "sea-glass-kiln",
      route: {
        kind: "boardwalk",
        fromAnchorId: "kiln-bridge",
        toAnchorId: "kiln-gate",
        fromPort: "e",
        toPort: "w",
        travelSeconds: 20,
      },
    }),
  ).placeId;
  const bookshop = publishTopology(
    runtime,
    db,
    topology.parse({
      action: "create-island",
      requestId: "d94b06fd-cc4e-448c-94e1-c9f5803ffce0",
      from: post.place,
      name: "听潮旧书坞",
      blueprintTemplateId: "driftwood-bookshop",
      route: {
        kind: "sea-route",
        fromAnchorId: "post-pier",
        toAnchorId: "book-pier",
        fromPort: "se",
        toPort: "nw",
        requiresBoat: true,
        travelSeconds: 120,
      },
    }),
  ).placeId;
  const cove = publishTopology(
    runtime,
    db,
    topology.parse({
      action: "create-island",
      requestId: "2974f155-a3aa-4236-9f39-78011a4bf1d7",
      from: post.place,
      name: "潮隙秘湾",
      blueprintTemplateId: "tidal-cove",
      route: {
        kind: "stone-path",
        fromAnchorId: "bottle-shore",
        toAnchorId: "cove-causeway",
        fromPort: "s",
        toPort: "n",
        travelSeconds: 30,
        openWhen: "low-tide",
      },
    }),
  ).placeId;
  const at = Number(
    db.prepare("SELECT logical_ms FROM world").get()?.logical_ms,
  );
  db.prepare(
    "INSERT INTO astral_archipelago_expansion VALUES(1,?,?,?,?,?,?)",
  ).run(hotspring, bookshop, kiln, cove, windmill, at);
  const places = { hotspring, bookshop, kiln, cove, windmill };
  bindArchipelagoNpcs(db, places, at);
  wakeAstralNpcs(db, at, true);
  addPage(
    db,
    at,
    "archipelago:connected",
    hotspring,
    "五座海风新屿接上航路，小镇多了新去处",
  );
  return { status: "installed", placeId: hotspring, ...places, installed: at };
}

/** @param {any} runtime @param {Db} db @param {z.infer<typeof topology>} action */
function publishTopology(runtime, db, action) {
  if (action.action === "connect" && action.from === action.to)
    throw Error("HOME_SCENE_INVALID");
  const digest = createHash("sha256")
    .update(JSON.stringify(action))
    .digest("hex");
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
  const templateId =
    action.action === "create-island" ? action.blueprintTemplateId : undefined;
  const revision =
    action.action === "create-island"
      ? action.blueprintTemplateRevision
      : undefined;
  const custom = templateId?.startsWith("workshop-")
    ? readWorkshopTemplate(db, templateId)
    : null;
  if (
    templateId?.startsWith("workshop-") &&
    (!custom || custom.archived || revision !== custom.revision)
  )
    throw Error("HOME_REVISION_CONFLICT");
  if (revision !== undefined && !custom) throw Error("HOME_SCENE_INVALID");
  const blueprint =
    custom?.blueprint ??
    (templateId && loadAstralContent().blueprints.get(templateId));
  if (templateId && !blueprint) throw Error("HOME_SCENE_INVALID");
  const route =
    (action.route && custom
      ? {
          ...action.route,
          toAnchorId: action.route.toAnchorId ?? custom.blueprint.access.entry,
        }
      : action.route) ??
    (blueprint
      ? routeSchema.parse({
          kind: "stone-path",
          toAnchorId: blueprint.access.entry,
        })
      : undefined);
  if (route) {
    const store = new HomeStore(db);
    for (const [place, anchor] of /** @type {const} */ ([
      [action.from, route.fromAnchorId],
      [placeId, route.toAnchorId],
    ])) {
      if (anchor)
        validateSavedBlueprint(
          astralGeometry(
            (place === placeId && blueprint) ||
              store.read(publicBlueprintKey(place), null).layout,
          ),
          {
            allowGrid: true,
            requiredAnchors: [anchor],
          },
        );
    }
  }
  const event = db.prepare(`
      INSERT INTO events(at_ms,type,place_id,request_id,payload)
      SELECT logical_ms,?,?,?,? FROM world
    `);
  if (action.action === "create-island") {
    db.prepare("INSERT INTO places(id,access) VALUES(?,'public')").run(placeId);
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
    if (custom)
      db.prepare("INSERT INTO astral_workshop_islands VALUES(?)").run(placeId);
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
          fromPort: route.toPort,
          toPort: route.fromPort,
        }),
      ),
    );
    routeChanged = Boolean(forward.changes || reverse.changes);
  }
  if (action.from === "hall" || placeId === "hall")
    connectLivingToHallNeighbors(db);
  if (blueprint)
    savePublicBlueprint(runtime, {
      placeId,
      blueprint,
      expectedRevision: 0,
      requestId: action.requestId,
    });
  if (link.changes || routeChanged)
    wakeAstralNpcs(
      db,
      Number(db.prepare("SELECT logical_ms FROM world").get()?.logical_ms),
      true,
    );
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
}
