import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { saveAstralTopology } from "../src/gaia/astral-topology.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { backupDatabase } from "../src/memory/backup.mjs";
import { createServer } from "../src/server.mjs";
import { fixture } from "./helpers.mjs";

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
  const world = new WorldKernel(source, { create: true, clock: () => 100 });
  try {
    world.initialize();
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
    1,
  );
});
