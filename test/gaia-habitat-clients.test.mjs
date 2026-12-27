import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { actor as societyActor } from "../src/gaia/society-state.mjs";
import { createSocietyItem } from "../src/gaia/society-items.mjs";
import { desktopToken } from "../src/home/desktop-auth.mjs";
import { defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { createServer } from "../src/server.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, context, fixture } from "./helpers.mjs";

test("Web and desktop read the same committed resident and room without generating personal experiences", async (t) => {
  const cfg = config(2);
  cfg.desktopHome.enabled = true;
  cfg.gaia = { avatarRoles: ["agent-0"] };
  cfg.agents[0].tools.push(...GAIA_TOOLS);
  const { runtime, store } = fixture(t, { cfg });
  runtime.clock = () => new Date(100);
  runtime.initializeRuntime();
  runtime.syncGaia();
  const garden = defaultGardenSettings();
  garden.roles = { "agent-0": runtime.home.generation("agent-0") };
  runtime.home.garden.initialize(runtime.now(), garden);
  const token = randomUUID(),
    client = randomUUID();
  const server = createServer({ runtime, token, allowLive: true });
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + (await server.listen());
  const read = async (url, options) => {
    const response = await fetch(origin + url, options);
    return { status: response.status, value: await response.json() };
  };
  const web = (agentId, itemAfter) => {
    const params = new URLSearchParams({ agentId });
    if (itemAfter) params.set("itemAfter", itemAfter);
    return read("/api/home/habitat?" + params, {
      headers: { "x-admin-token": token },
    });
  };
  const post = (path, body, credential = desktopToken(token)) =>
    read("/api/desktop-home/" + path, {
      method: "POST",
      headers: {
        "x-desktop-home-token": credential,
        "content-type": "application/json",
      },
      body: JSON.stringify({ client, ...body }),
    });
  const connected = await post("client", { action: "sync", data: false });
  const { roomEpoch } = connected.value.room;
  const desk = () => post("habitat", { roomEpoch, agentId: "agent-0" });
  const before = await web("agent-0");
  assert.equal(before.value.view.place.id, "garden");
  assert.ok(
    before.value.view.entities.some(({ kind }) => kind === "garden-plot"),
  );
  assert.equal(before.value.view.balance, undefined);
  assert.equal(before.value.view.society.personalCoins, 300);
  assert.deepEqual(before.value.view.society.recentCoins, [
    { kind: "welcome", delta: 300, balance: 300 },
  ]);
  assert.equal(before.value.view.stock, undefined);
  const service = before.value.view.services.find(
    ({ id }) => id === "service:garden",
  );
  assert.deepEqual(
    service.operations.map(({ tool }) => tool),
    ["garden_read"],
  );
  assert.deepEqual((await desk()).value, before.value);
  const itemAfter = "item:continue";
  const continued = await web("agent-0", itemAfter);
  assert.equal(continued.value.view.society.itemPage.after, itemAfter);
  assert.deepEqual(
    (await post("habitat", { roomEpoch, agentId: "agent-0", itemAfter })).value,
    continued.value,
  );

  assert.deepEqual((await web("agent-1")).value, { available: false });
  assert.equal((await read("/api/home/habitat?agentId=agent-0")).status, 401);
  assert.equal(
    (await post("habitat", { roomEpoch, agentId: "agent-0" }, "invalid"))
      .status,
    401,
  );
  assert.equal(
    (await post("habitat", { roomEpoch: randomUUID(), agentId: "agent-0" }))
      .value.error,
    "DESKTOP_VISIT_UNAVAILABLE",
  );
  assert.equal(
    store.db
      .prepare("SELECT count(*) AS n FROM events WHERE kind='gaia.experience'")
      .get().n,
    0,
  );
  runtime.config.gaia.avatarRoles.push("agent-1");
  runtime.syncGaia();
  const ctx = context(runtime);
  const world = runtime.gaia.boundWorld("agent-0");
  const keepsake = createSocietyItem(
    { db: world.db },
    {
      itemType: "memento",
      owner: societyActor(world.db, "agent-0"),
    },
  );
  const show = runtime.gaia.societyActFor("agent-0", {
    action: "exhibition.create",
    placeId: "garden",
    theme: "晚风",
    fromMs: 900000,
    requestId: "evening",
  });
  runtime.gaia.societyActFor("agent-0", {
    action: "exhibition.series_update",
    target: show.target,
    editionId: show.target,
    expectedVersion: 1,
    editionVersion: 1,
    conventions: ["留白"],
    requestId: "charter",
  });
  const beforeGift = await web("agent-0");
  assert.deepEqual((await desk()).value, beforeGift.value);
  assert.equal(
    beforeGift.value.view.society.exhibitions[0].series.conventionCount,
    1,
  );
  assert.doesNotMatch(
    JSON.stringify(beforeGift.value),
    /留白|series_update|series_conclude/,
  );
  const giftAction = beforeGift.value.view.availableActions.find(
    ({ action, target, recipient }) =>
      action === "item.offer" && target === keepsake && recipient === "agent-1",
  );
  assert.ok(giftAction);
  const gifted = await runtime.callTool(ctx, "gaia_act", {
    ...giftAction,
    requestId: "client-view-gift",
  });
  assert.equal(gifted.status, "succeeded");
  runtime.gaia.societyActFor("agent-0", {
    action: "commission.create",
    requestId: "ask",
    recipient: "agent-1",
    title: "窗边花架",
    note: "私下商量",
  });
  const recipientWeb = (await web("agent-1")).value;
  const recipientDesktop = (
    await post("habitat", { roomEpoch, agentId: "agent-1" })
  ).value;
  assert.deepEqual(recipientDesktop, recipientWeb);
  assert.equal(recipientWeb.view.society.commissions[0].role, "maker");
  assert.doesNotMatch(
    JSON.stringify(recipientWeb),
    /私下商量|commission.respond|commission.cancel/,
  );
  assert.ok(
    recipientWeb.view.society.items.some(
      ({ id, owned }) => id === keepsake && owned,
    ),
  );
  assert.ok(
    recipientWeb.view.society.gifts.some(
      ({ id, status }) => id === gifted.target && status === "delivered",
    ),
  );
  const senderWeb = (await web("agent-0")).value;
  assert.deepEqual((await desk()).value, senderWeb);
  assert.equal(
    senderWeb.view.society.items.some(({ id }) => id === keepsake),
    false,
  );
  const move = async (target, requestId) => {
    const view = (await web("agent-0")).value.view;
    const opportunity = view.availableActions.find(
      (item) => item.action === "move" && item.target === target,
    );
    assert.ok(opportunity);
    const result = await runtime.callTool(ctx, "gaia_act", {
      ...opportunity,
      requestId,
    });
    assert.equal(result.status, "succeeded");
  };
  await move("hall", "to-hall");
  await move("living", "to-living");
  const left = (await web("agent-0")).value;
  assert.equal(left.view.place.label, "客厅");
  assert.ok(
    left.view.entities.some(
      (item) => item.kind === "furniture" && typeof item.revision === "number",
    ),
  );
  assert.deepEqual((await desk()).value, left);

  // The equivalent old tables in both runtime databases can be unavailable.
  store.db.exec(
    "DROP TABLE IF EXISTS home_layouts; DROP TABLE IF EXISTS home_operations",
  );
  const worldDb = runtime.gaia.layoutDatabase();
  worldDb.exec(
    `CREATE TABLE home_layouts(id INTEGER); CREATE TABLE home_operations(id INTEGER)`,
  );
  const sceneUrl = "/api/home/scene?type=living";
  const editHeaders = {
    "x-admin-token": token,
    "content-type": "application/json",
  };
  const { value: scene } = await read(sceneUrl, { headers: editHeaders });
  const changed = await read(sceneUrl, {
    method: "PUT",
    headers: editHeaders,
    body: JSON.stringify({
      requestId: "operator-update",
      expectedRevision: scene.layoutRevision,
      rosterRevision: runtime.home.rosterRevision(),
      layout: { ...scene.layout, palette: "blue" },
    }),
  });
  assert.equal(changed.status, 200);
  assert.equal(
    worldDb.prepare("SELECT count(*) AS n FROM home_layouts").get().n,
    0,
  );
  assert.equal(
    worldDb.prepare("SELECT count(*) AS n FROM home_operations").get().n,
    0,
  );
  assert.equal(
    worldDb
      .prepare(
        "SELECT count(*) AS n FROM events WHERE type='habitat.layout-changed'",
      )
      .get().n,
    1,
  );
  const refreshed = (await web("agent-0")).value;
  assert.deepEqual((await desk()).value, refreshed);
  const beforeFurniture = left.view.entities.filter(
    ({ kind }) => kind === "furniture",
  );
  const refreshedFurniture = refreshed.view.entities.filter(
    ({ kind }) => kind === "furniture",
  );
  assert.deepEqual(
    refreshedFurniture.map(({ id }) => id),
    beforeFurniture.map(({ id }) => id),
  );
  assert(
    refreshedFurniture.every(
      ({ revision }) => revision === changed.value.layoutRevision,
    ),
  );
});
