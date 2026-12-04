import assert from "node:assert/strict";
import test from "node:test";
import { astralHomePlace } from "../src/gaia/astral-world.mjs";
import { homeSceneView } from "../src/home/scene-view.mjs";
import { createServer } from "../src/server.mjs";
import { config, context, fixture } from "./helpers.mjs";

test("the administrator can inspect non-Gaia rooms and automatically receives only visible nameplates", async (t) => {
  const cfg = config(2);
  cfg.gaia = { avatarRoles: ["agent-0"] };
  for (const agent of cfg.agents) {
    agent.subject.enabled = true;
    agent.home = {
      enabled: true,
      publishing: true,
      sceneView: { enabled: true },
    };
  }
  const { runtime } = fixture(t, { cfg });
  runtime.syncGaia();
  runtime.gaia.worldFor("agent-0");
  const db = runtime.gaia.layoutDatabase();
  const gaiaBefore = structuredClone(runtime.config.gaia);
  const membershipBefore = db
    .prepare("SELECT * FROM avatars ORDER BY agent_id")
    .all();
  const real = context(runtime, "agent-0", "@subject");
  const independent = context(runtime, "agent-1", "@subject");
  const configuredRoomId = "home-room:agent-1";
  const realTagline = "管理员可见的真实房间门牌";
  const independentTagline = "独立房间门牌" + "这里有许多晚灯".repeat(8);

  async function change(ctx, action, body) {
    const home = await runtime.executeTool(ctx, "room_read", {});
    const expectedItemRevision = home.items.find(
      ({ slot }) => slot === "tagline",
    ).itemRevision;
    const args = {
      identityGeneration: home.identityGeneration,
      expectedItemRevision,
      requestId: `${action}-tagline-${expectedItemRevision}`,
      slot: "tagline",
    };
    if (action === "hide")
      runtime.home.rooms.moderate(ctx.agentId, { ...args, action });
    else
      await runtime.executeTool(ctx, "room_" + action, {
        ...args,
        ...(body && { title: "新门牌", body, source: "original-text" }),
      });
  }
  await change(real, "publish", realTagline);
  await change(independent, "publish", independentTagline);
  const layout = runtime.home.read("room", independent.agentId).layout;
  const generation = runtime.home.generation(independent.agentId);
  const configured = runtime.home.rooms.store.layout(generation);
  runtime.home.rooms.store.saveLayout(
    generation,
    { ...layout, palette: "blue" },
    configured.layoutRevision,
    runtime.now(),
  );

  const token = "test-admin-token-placeholder";
  const server = createServer({ runtime, token, allowLive: true });
  const endpoint =
    "http://127.0.0.1:" + (await server.listen()) + "/api/gaia/astral-world";
  t.after(() => server.close());
  const read = (headers) =>
    fetch(endpoint, { headers: { "x-admin-token": token, ...headers } });
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await read({ origin: "https://example.invalid" })).status, 403);

  const initial = await read();
  assert.equal(initial.status, 200);
  const etag = initial.headers.get("etag");
  assert.equal((await read({ "if-none-match": etag })).status, 304);
  const data = await initial.json();
  const livingRoom = data.places.find(
    ({ ownerAgentId }) => ownerAgentId === "agent-0",
  );
  const room = data.homeRooms.find(({ id }) => id === configuredRoomId);
  const realName = runtime.agent(real.agentId).name;
  const independentName = runtime.agent(independent.agentId).name;
  assert.equal(livingRoom.roomTagline, realTagline);
  assert.equal(livingRoom.ownerName, realName);
  assert.equal(room.roomTagline, independentTagline);
  assert.equal(room.ownerName, independentName);
  assert.equal(room.ownerAgentId, independent.agentId);
  assert.equal(room.kind, "room");
  assert.equal(room.layout.palette, "blue");
  assert.equal(
    room.ownerStatus,
    runtime.home.residentState(runtime.agent(independent.agentId)),
  );
  assert.ok(room.sceneObjects.length > 0);
  assert.deepEqual(room.facilities, []);
  assert.deepEqual(room.residents, []);
  assert.equal(Object.hasOwn(room, "canDesign"), false);
  assert.ok(data.places.every(({ id }) => id !== room.id));
  assert.ok(
    data.edges.every(({ from, to }) => from !== room.id && to !== room.id),
  );
  assert.deepEqual(data.places.find(({ id }) => id === "hall").roomNameplates, {
    "agent-0": { name: realName, tagline: realTagline },
    "agent-1": { name: independentName, tagline: independentTagline },
  });

  for (const place of [
    astralHomePlace(runtime, "hall", real.agentId),
    astralHomePlace(runtime, "room", real.agentId, { social: true }),
  ]) {
    assert.equal(Object.hasOwn(place, "roomNameplates"), false);
    assert.equal(Object.hasOwn(place, "roomTagline"), false);
    assert.equal(Object.hasOwn(place, "ownerName"), false);
    assert.ok(!JSON.stringify(place).includes(independentTagline));
  }
  const tool = await homeSceneView(
    runtime,
    real,
    { type: "hall", style: "paper" },
    async (snapshot) => {
      assert.ok(!JSON.stringify(snapshot).includes(independentTagline));
      throw Error("SCREENSHOT_BROWSER_MISSING");
    },
  );
  assert.equal(tool.imageAvailable, false);
  assert.equal(tool.reason, "SCREENSHOT_BROWSER_MISSING");
  assert.ok(!JSON.stringify(tool).includes(independentTagline));

  const overviewRead = t.mock.method(runtime.home, "overview");
  const scoped = await fetch(endpoint + "?paperType=room&paperOwner=agent-1", {
    headers: { "x-admin-token": token },
  });
  assert.equal(scoped.status, 200);
  assert.equal(overviewRead.mock.callCount(), 1);
  const { paperProjection } = await scoped.json();
  assert.equal(paperProjection.scene.capabilities.read, true);
  assert.equal(paperProjection.scene.capabilities.write, false);

  await change(independent, "retract");
  await change(real, "hide");
  const updated = await read({ "if-none-match": etag });
  assert.equal(updated.status, 200);
  const latest = await updated.json();
  assert.deepEqual(
    latest.places.find(({ id }) => id === "hall").roomNameplates,
    { "agent-0": { name: realName }, "agent-1": { name: independentName } },
  );
  assert.equal(
    Object.hasOwn(
      latest.places.find(({ id }) => id === livingRoom.id),
      "roomTagline",
    ),
    false,
  );
  assert.equal(
    Object.hasOwn(
      latest.homeRooms.find(({ id }) => id === room.id),
      "roomTagline",
    ),
    false,
  );
  assert.deepEqual(runtime.config.gaia, gaiaBefore);
  assert.deepEqual(
    db.prepare("SELECT * FROM avatars ORDER BY agent_id").all(),
    membershipBefore,
  );
});
