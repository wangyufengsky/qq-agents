import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { saveAstralTopology } from "../src/gaia/astral-topology.mjs";
import {
  publicBlueprintKey,
  routeAnchorIds,
} from "../src/gaia/astral-topology-store.mjs";
import { loadAstralContent } from "../src/gaia/astral-content.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { marketPlace } from "../src/gaia/astral-npcs.mjs";
import { initializeWorldLayouts } from "../src/gaia/habitat-scene-store.mjs";
import { HomeStore } from "../src/home/store.mjs";
import { backupDatabase } from "../src/memory/backup.mjs";
import { createServer } from "../src/server.mjs";
import { config, fixture } from "./helpers.mjs";

const create = (options = {}) => ({
  action: "create-island",
  requestId: randomUUID(),
  from: "garden",
  name: "月灯岛",
  ...options,
});
const connect = (from, to) => ({
  action: "connect",
  requestId: randomUUID(),
  from,
  to,
});

test("world islands and routes persist with names, receipts and avatar travel after SQLite backup", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "gaia-astral-topology-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "gaia.sqlite");
  const target = path.join(root, "restored.sqlite");
  const legacy = new WorldKernel(source, { create: true, clock: () => 100 });
  legacy.initialize();
  legacy.db.exec("DROP TABLE habitat_connection_routes");
  legacy.close();
  const world = new WorldKernel(source, { clock: () => 100 });
  try {
    initializeWorldLayouts(world.db);
    world.bindAvatar("fish");
    const apply = (input) =>
      saveAstralTopology(
        {
          gaia: { layoutDatabase: () => world.db },
          maintenance: { snapshot: () => ({ active: false }) },
        },
        input,
      );
    const request = create();
    const first = apply(request);
    const { placeId } = first;
    assert.match(placeId, /^island:/);
    assert.deepEqual(apply({ ...request }), first);
    assert.throws(
      () => apply({ ...request, name: "消失的岛" }),
      /GAIA_REQUEST_CONFLICT/,
    );
    const second = apply(create({ name: "长风岛" }));
    const route = connect(placeId, second.placeId);
    assert.deepEqual(apply(route), second);
    assert.deepEqual(apply(route), second);
    assert.deepEqual(apply(connect(second.placeId, placeId)), first);
    const blueprint = loadAstralContent().blueprints.get("tide-market");
    const store = new HomeStore(world.db);
    for (const id of [placeId, second.placeId])
      store.commit(
        publicBlueprintKey(id),
        {
          expectedRevision: 0,
          requestId: randomUUID(),
          layout: blueprint,
        },
        null,
        (value) => value,
        100,
      );
    const attributes = {
      kind: "sea-route",
      fromAnchorId: "pier",
      toAnchorId: "north-entry",
      travelSeconds: 120,
      requiresBoat: true,
      openWhen: "day",
    };
    const update = { ...connect(placeId, second.placeId), route: attributes };
    assert.deepEqual(apply(update), second);
    assert.deepEqual(apply(update), second);
    assert.throws(
      () => apply({ ...update, route: { ...attributes, openWhen: "night" } }),
      /GAIA_REQUEST_CONFLICT/,
    );
    assert.throws(
      () =>
        apply({
          ...connect(placeId, second.placeId),
          route: { ...attributes, fromAnchorId: "absent" },
        }),
      /HOME_SCENE_INVALID/,
    );
    assert.deepEqual(routeAnchorIds(world.db, placeId), ["pier"]);
    const view = world.observe("fish");
    assert.ok(
      view.exits.some((exit) => exit.id === placeId && exit.label === "月灯岛"),
    );
    const move = view.availableActions.find(
      ({ action, target }) => action === "move" && target === placeId,
    );
    assert.equal(
      world.act("fish", { ...move, requestId: "island-test-move" }).status,
      "succeeded",
    );
    assert.deepEqual(world.observe("fish").place, {
      id: placeId,
      label: "月灯岛",
    });
    assert.ok(
      world
        .observe("fish")
        .exits.some(
          (exit) => exit.id === second.placeId && exit.label === "长风岛",
        ),
    );
    assert.equal(
      world.db
        .prepare(
          "SELECT count(*) AS total FROM events WHERE type='habitat.astral-route-created'",
        )
        .get().total,
      1,
    );
    assert.equal((await backupDatabase(source, target)).integrity, "ok");
    const restored = new WorldKernel(target, { clock: () => 100 });
    try {
      assert.deepEqual(restored.observe("fish").place, {
        id: placeId,
        label: "月灯岛",
      });
      const routes = restored.db
        .prepare("SELECT from_id,route FROM habitat_connection_routes")
        .all();
      assert.equal(routes.length, 2);
      assert.deepEqual(
        JSON.parse(routes.find(({ from_id }) => from_id === placeId).route),
        attributes,
      );
      assert.deepEqual(
        JSON.parse(
          routes.find(({ from_id }) => from_id === second.placeId).route,
        ),
        {
          ...attributes,
          fromAnchorId: "north-entry",
          toAnchorId: "pier",
        },
      );
      assert.ok(
        restored
          .observe("fish")
          .exits.some(
            (exit) => exit.id === second.placeId && exit.label === "长风岛",
          ),
      );
      assert.deepEqual(
        saveAstralTopology(
          {
            gaia: { layoutDatabase: () => restored.db },
            maintenance: { snapshot: () => ({ active: false }) },
          },
          request,
        ),
        first,
      );
    } finally {
      restored.close();
    }
  } finally {
    world.close();
  }
});

test("route references enforce reachable anchors across creation and public blueprint revisions", async (t) => {
  const { runtime } = fixture(t);
  const token = randomUUID();
  const app = createServer({ runtime, token });
  t.after(() => app.close());
  const base = "http://127.0.0.1:" + (await app.listen());
  const headers = {
    "x-admin-token": token,
    "content-type": "application/json",
  };
  const post = (path, method, body) =>
    fetch(base + "/api/gaia/" + path, {
      method,
      headers,
      body: JSON.stringify(body),
    });
  const { placeId } = saveAstralTopology(runtime, create());
  const other = saveAstralTopology(runtime, create()).placeId;
  const blueprint = loadAstralContent().blueprints.get("tide-market");
  const anchor = {
    id: "optional-landing",
    kind: "point",
    at: [0, 11],
    required: false,
  };
  blueprint.anchors.push(anchor);
  const write = (value, expectedRevision) =>
    post("astral-blueprint", "PUT", {
      placeId,
      expectedRevision,
      requestId: randomUUID(),
      blueprint: value,
    });
  assert.equal((await write(blueprint, 0)).status, 200);
  const route = {
    ...connect(placeId, other),
    route: { kind: "boardwalk", fromAnchorId: anchor.id },
  };
  async function rejected(response, anchorReason) {
    assert.equal(response.status, 400);
    const error = await response.json();
    assert.equal(error.error, "HOME_SCENE_INVALID");
    assert.equal(error.anchorId, anchor.id);
    assert.equal(error.anchorReason, anchorReason);
  }
  await rejected(await post("astral-topology", "POST", route), "unreachable");
  anchor.at = [10, 5];
  assert.equal((await write(blueprint, 1)).status, 200);
  assert.equal((await post("astral-topology", "POST", route)).status, 200);
  const blocked = structuredClone(blueprint);
  blocked.anchors.at(-1).at = [0, 11];
  await rejected(await write(blocked, 2), "unreachable");
  blocked.anchors.pop();
  await rejected(await write(blocked, 2), "missing");
  await rejected(await write(null, 2), "missing");
  assert.equal((await post("astral-topology", "POST", route)).status, 200);
  const world = await fetch(base + "/api/gaia/astral-world", { headers }).then(
    (reply) => reply.json(),
  );
  const saved = world.places.find(({ id }) => id === placeId);
  assert.equal(saved.blueprintRevision, 2);
  assert.deepEqual(saved.blueprint, blueprint);
  assert.equal(
    world.edges.find(({ from, to }) => from === placeId && to === other).route
      .fromAnchorId,
    anchor.id,
  );
});

test("built-in catalog is admin-only and island publication, routes and market binding share one receipt", async (t) => {
  const cfg = config(1);
  cfg.gaia.avatarRoles = ["agent-0"];
  const { runtime } = fixture(t, { cfg });
  runtime.syncGaia();
  const world = runtime.gaia.worldFor("agent-0");
  const { db } = world;
  const token = randomUUID();
  const app = createServer({ runtime, token });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${await app.listen()}/api/gaia/`;
  const catalogUrl = base + "astral-blueprint-templates";
  const headers = {
    "x-admin-token": token,
    "content-type": "application/json",
  };
  const post = (action) =>
    fetch(base + "astral-topology", {
      method: "POST",
      headers,
      body: JSON.stringify(action),
    });
  const { islands, blueprints } = loadAstralContent();
  const market = "tide-market";
  const template = blueprints.get(market);
  assert.equal((await fetch(catalogUrl)).status, 401);
  assert.equal((await fetch(catalogUrl + "?id=" + market)).status, 401);
  assert.equal(
    (await fetch(catalogUrl + "?id=unknown", { headers })).status,
    404,
  );
  assert.equal(
    (await fetch(catalogUrl, { method: "POST", headers })).status,
    400,
  );
  const catalog = await fetch(catalogUrl, { headers });
  assert.equal(catalog.status, 200);
  assert.deepEqual(await catalog.json(), {
    templates: [...islands.values()].map(({ id, label }) => ({ id, label })),
  });
  const detail = await fetch(catalogUrl + "?id=" + market, { headers });
  assert.equal(detail.status, 200);
  assert.deepEqual(await detail.json(), { blueprint: template });
  assert.equal(marketPlace(db), undefined);

  const tables = [
    "places",
    "connections",
    "habitat_connection_routes",
    "events",
    "habitat_world_islands",
    "habitat_scene_layouts",
    "habitat_scene_operations",
    "astral_market",
    "astral_npcs",
    "astral_npc_stock",
    "habitat_topology_requests",
  ];
  const counts = () =>
    tables.map(
      (table) =>
        db.prepare(`SELECT count(*) AS total FROM ${table}`).get().total,
    );
  const initial = counts();
  const action = create({ name: "潮汐市集", blueprintTemplateId: market });
  assert.equal(
    (await post({ ...action, blueprintTemplateId: "unknown" })).status,
    400,
  );
  const badRoute = await post({
    ...action,
    route: { kind: "stone-path", toAnchorId: "missing" },
  });
  assert.equal(badRoute.status, 400);
  assert.equal((await badRoute.json()).anchorId, "missing");
  assert.deepEqual(counts(), initial);

  // Fail after every write except the topology receipt, then retry the same request.
  db.exec(`
    CREATE TEMP TRIGGER fail_topology_receipt BEFORE INSERT ON habitat_topology_requests
    BEGIN SELECT RAISE(ABORT,'fixture topology receipt failure'); END;
  `);
  assert.equal((await post(action)).ok, false);
  assert.deepEqual(counts(), initial);
  db.exec("DROP TRIGGER fail_topology_receipt");
  const saved = await post(action);
  assert.equal(saved.status, 200);
  const receipt = await saved.json();
  const { placeId } = receipt;
  const committed = counts();
  const replay = await post({ ...action });
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), receipt);
  const conflict = await post({ ...action, blueprintTemplateId: undefined });
  assert.equal((await conflict.json()).error, "GAIA_REQUEST_CONFLICT");
  assert.deepEqual(counts(), committed);
  assert.equal(marketPlace(db), placeId);
  assert.deepEqual(new HomeStore(db).read(publicBlueprintKey(placeId), null), {
    layoutRevision: 1,
    layout: template,
  });
  assert.deepEqual(routeAnchorIds(db, placeId), [template.access.entry]);
  const move = world
    .observe("agent-0")
    .availableActions.find(
      ({ action, target }) => action === "move" && target === placeId,
    );
  assert.ok(move);
  assert.equal(
    world.act("agent-0", { ...move, requestId: "fixture-market-move" }).status,
    "succeeded",
  );
  assert.equal(world.observe("agent-0").place.id, placeId);
  assert.ok(
    world.observe("agent-0").exits.some(({ id }) => id === action.from),
  );
  const npcIds = (id) =>
    db
      .prepare("SELECT id FROM astral_npcs WHERE place_id=? ORDER BY id")
      .all(id)
      .map(({ id }) => id);
  assert.ok(npcIds(placeId).includes("seed-keeper"));
  assert.ok(npcIds(placeId).includes("pastry-chef"));
  const replica = saveAstralTopology(
    runtime,
    create({ blueprintTemplateId: market }),
  ).placeId;
  assert.equal(marketPlace(db), placeId);
  assert.deepEqual(npcIds(replica), []);
  assert.deepEqual(
    new HomeStore(db).read(publicBlueprintKey(replica), null).layout,
    template,
  );
});

test("astral topology endpoint requires admin and restricts both ends to public places", async (t) => {
  const { runtime } = fixture(t);
  const token = randomUUID();
  const server = createServer({ runtime, token });
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + (await server.listen());
  const post = (body, admin = true) =>
    fetch(base + "/api/gaia/astral-topology", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(admin && { "x-admin-token": token }),
      },
      body: JSON.stringify(body),
    });
  const payload = create();
  assert.equal((await post(payload, false)).status, 401);
  const [first, retry] = await Promise.all([post(payload), post(payload)]);
  assert.equal(first.status, 200);
  assert.equal(retry.status, 200);
  const result = await first.json();
  assert.deepEqual(await retry.json(), result);
  const { placeId } = result;
  const db = runtime.gaia.layoutDatabase();
  const privateId = String(
    db.prepare("SELECT id FROM places WHERE access='private'").get().id,
  );
  for (const input of [
    create({ from: privateId }),
    connect(privateId, placeId),
    connect(placeId, privateId),
    connect("garden", "absent"),
  ]) {
    const response = await post(input);
    assert.equal((await response.json()).error, "HOME_WRITE_DENIED");
  }
  for (const input of [
    connect(placeId, placeId),
    create({ name: "换\u0001行" }),
    { ...payload, action: "delete" },
  ]) {
    const response = await post(input);
    assert.equal((await response.json()).error, "HOME_SCENE_INVALID");
  }
  assert.equal(
    (await (await post({ ...payload, name: "冲突" })).json()).error,
    "GAIA_REQUEST_CONFLICT",
  );
  const projection = await fetch(base + "/api/gaia/astral-world", {
    headers: { "x-admin-token": token },
  }).then((reply) => reply.json());
  assert.equal(
    projection.places.find(({ id }) => id === placeId).name,
    "月灯岛",
  );
  assert.ok(
    projection.edges.some(
      ({ from, to }) => from === "garden" && to === placeId,
    ),
  );
  const route = { kind: "boardwalk" };
  assert.equal(
    (await post({ ...connect("garden", placeId), route })).status,
    200,
  );
  const updated = await fetch(base + "/api/gaia/astral-world", {
    headers: { "x-admin-token": token },
  }).then((reply) => reply.json());
  assert.deepEqual(
    updated.edges.find(({ from, to }) => from === "garden" && to === placeId)
      .route,
    { kind: "boardwalk", travelSeconds: 0, requiresBoat: false },
  );
  assert.ok(
    updated.edges.some(
      ({ from, to, route }) =>
        from !== placeId && to !== placeId && route === undefined,
    ),
  );
  assert.ok(
    projection.edges.some(
      ({ from, to }) => from === placeId && to === "garden",
    ),
  );
  assert.equal(
    db.prepare("SELECT count(*) AS total FROM habitat_world_islands").get()
      .total,
    1,
  );
  assert.equal(
    db.prepare("SELECT count(*) AS total FROM habitat_topology_requests").get()
      .total,
    2,
  );
});
