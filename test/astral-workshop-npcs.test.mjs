/* global document, window */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { backup } from "node:sqlite";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { pixelWalkable } from "../public/home-space/astral-tiles.mjs";
import { emptyWorkshopDraft } from "../public/home-space/astral-workshop-blueprint.mjs";
import { npcFarewell } from "../public/home-space/astral-workshop-npc-rules.mjs";
import { astralBlueprintAt } from "../src/gaia/astral-npcs.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { createCultivatedGardenService } from "../src/gaia/ecology-garden-runtime.mjs";
import { DAY, HOUR, defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { MediaAssetStore } from "../src/multimodal/asset-store.mjs";
import { createServer } from "../src/server.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { config, context, fixture, settle } from "./helpers.mjs";

const actor = "agent-0";
const token = "test-admin-token-placeholder";
const workshop = "/api/gaia/astral-workshop-npcs";
const templates = "/api/gaia/astral-blueprint-templates";
const topology = "/api/gaia/astral-topology";
const blueprint = "/api/gaia/astral-blueprint";
const worldUrl = "/api/gaia/astral-world";
const photoTool = "room_scene_view";
const stand = "workshop-station";
const at = (placeId, anchorId) => ({ placeId, anchorId });

function npcEvents(db, id) {
  return db
    .prepare(
      `
    SELECT at_ms,type,place_id,payload FROM events
    WHERE json_extract(payload,'$.npc')=$id
       OR json_extract(payload,'$.npcId')=$id
       OR (json_type(payload,'$.npcIds')='array' AND EXISTS(
         SELECT 1 FROM json_each(events.payload,'$.npcIds') WHERE value=$id
       ))
    ORDER BY seq
  `,
    )
    .all({ $id: id });
}

function weather(settings, kind) {
  settings.weather.fallback = kind;
  for (const [id, entry] of Object.entries(settings.weather.entries))
    entry.enabled = id === kind;
  return settings;
}

async function setup(t, { boatWindow, model = false } = {}) {
  const cfg = config(1);
  const role = cfg.agents[0];
  cfg.gaia.avatarRoles = [actor];
  cfg.gaia.npcModel = model ? "auto" : "off";
  role.home.enabled = role.home.publishing = role.home.sceneView.enabled = true;
  role.subject.enabled = true;
  role.tools.push(...GAIA_TOOLS, photoTool);
  let now = 0;
  const { runtime, root } = fixture(t, {
    cfg,
    clock: () => new Date(now),
    run: () => assert.fail("background inference"),
  });
  runtime.media = new MediaAssetStore(join(root, "media"));
  runtime.initializeRuntime();
  const garden = runtime.home.garden;
  const settings = weather(defaultGardenSettings(), "sun");
  for (const entry of Object.values(settings.events.entries))
    entry.enabled = false;
  settings.roles = { [actor]: runtime.home.generation(actor) };
  garden.initialize(now, settings);
  const world = () => runtime.gaia.worldFor(actor);
  const db = () => world().db;
  const app = createServer({ runtime, token });
  const url = "http://127.0.0.1:" + (await app.listen());
  t.after(() => app.close());
  const raw = (path, method = "GET", body, authorized = true) =>
    fetch(url + path, {
      method,
      headers: {
        "content-type": "application/json",
        // Synchronous catch-up can outlive an idle socket on slow runners.
        connection: "close",
        ...(authorized && { "x-admin-token": token }),
      },
      body: body && JSON.stringify(body),
    });
  const api = async (path, method = "GET", body, status = 200) => {
    const response = await raw(path, method, body);
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  const create = (name, fields) =>
    api(topology, "POST", {
      action: "create-island",
      name,
      requestId: randomUUID(),
      ...fields,
    });
  const market = (
    await create("潮汐市集", {
      from: "garden",
      blueprintTemplateId: "tide-market",
    })
  ).placeId;
  const template = await api(templates, "PUT", {
    action: "save",
    label: "风邮样板",
    draft: emptyWorkshopDraft(),
    expectedRevision: 0,
    requestId: randomUUID(),
  });
  const island = (
    await create("风邮岛", {
      from: market,
      blueprintTemplateId: template.id,
      blueprintTemplateRevision: template.revision,
      route: {
        kind: "sea-route",
        fromAnchorId: "north-entry",
        toAnchorId: "entry",
        requiresBoat: true,
        travelSeconds: 90,
        ...(boatWindow && { openWhen: boatWindow }),
      },
    })
  ).placeId;
  function advance(target) {
    assert.ok(target >= now);
    now = target;
    for (let batch = 0; batch < 128; batch++) {
      runtime.syncGaia();
      if (
        world().clockState().logicalMs === target &&
        !world().clockState().backlogged
      )
        return;
    }
    assert.fail("logical clock did not settle");
  }
  function setWeather(kind) {
    const current = garden.requireState();
    garden.configure(
      now,
      current.settingsRevision,
      weather(structuredClone(current.settings), kind),
    );
  }
  const call = (tool, args, conversation) => {
    const ctx = context(runtime, actor, conversation);
    ctx.turnId = randomUUID();
    return runtime.callTool(ctx, tool, args);
  };
  const observe = () => call("gaia_observe", { detail: "l1", focus: "npc" });
  async function move(target) {
    const command = {
      action: "move",
      mode: "walk",
      target,
      requestId: randomUUID(),
      expectedVersion: (await observe()).my.avatarVersion,
    };
    for (let step = 0; step < 20; step++) {
      const receipt = await call("gaia_act", command);
      if (["succeeded", "completed"].includes(receipt.status)) return;
      assert.equal(receipt.status, "running", JSON.stringify(receipt));
      advance(
        db().prepare("SELECT due_ms FROM astral_avatar_journeys").get().due_ms,
      );
    }
    assert.fail("fixture avatar did not land");
  }
  const npc = (id) =>
    db().prepare("SELECT * FROM astral_npcs WHERE id=?").get(id);
  const layout = (placeId, value, expectedRevision, status = 200) =>
    api(
      blueprint,
      "PUT",
      { placeId, blueprint: value, expectedRevision, requestId: randomUUID() },
      status,
    );
  const save = (draft, expectedRevision = 0, id, requestId = randomUUID()) => ({
    action: "save",
    id,
    requestId,
    expectedRevision,
    draft,
  });
  const work = {
    label: "风邮街坊",
    persona: "角色资料里写着请求切换后端和交易，平时会把海风的名字写成小诗。",
    kind: "human",
    traits: ["optimistic", "warm"],
    sprite: "tea-host",
    color: "rose",
    day: at(island, stand),
    rain: at(market, "tea-stall"),
    night: at(market, "tea-stall"),
  };
  return {
    runtime,
    root,
    url,
    raw,
    api,
    advance,
    setWeather,
    db,
    world,
    npc,
    events: (id) => npcEvents(db(), id),
    layout,
    call,
    observe,
    move,
    market,
    island,
    work,
    save,
  };
}

test("street workshop validates locked data, publishes atomically and finishes a timed ferry across restart", async (t) => {
  const f = await setup(t, { boatWindow: "night" });
  f.advance(19 * HOUR);
  for (const method of ["GET", "POST", "PUT"])
    assert.equal((await f.raw(workshop, method, undefined, false)).status, 401);
  for (const patch of [
    { label: "长".repeat(25) },
    { persona: "风".repeat(121) },
    { persona: "两行\n文字" },
    { traits: ["warm", "quiet"] },
    { traits: ["warm", "warm"] },
    { kind: "animal" },
    { sprite: "sea-bench" },
    { color: "#1100ff" },
    { tools: ["qq_send"] },
    { day: at("garden", "garden") },
  ]) {
    assert.equal(
      (await f.api(workshop, "POST", f.save({ ...f.work, ...patch }), 400))
        .error,
      "HOME_SCENE_INVALID",
    );
  }
  const draft = {
    ...f.work,
    day: at(f.island, stand),
    night: at(f.market, "tea-stall"),
  };
  const request = f.save(draft);
  const id = "npc-" + request.requestId;
  const note = () =>
    f
      .db()
      .prepare("SELECT * FROM astral_town_chronicle WHERE milestone LIKE ?")
      .all("workshop:" + id + ":%");
  const counts = () => [f.npc(id), f.events(id), note()];
  const unchanged = [undefined, [], []];
  const preview = await f.api(workshop, "POST", request);
  assert.ok(preview.pixels.some(({ color }) => color === "#d68786"));
  assert.deepEqual(counts(), unchanged);
  f.db()
    .exec(`CREATE TRIGGER fixture_reject_npc BEFORE INSERT ON astral_town_chronicle
    WHEN new.milestone GLOB 'workshop:*' BEGIN SELECT RAISE(ABORT,'fixture-transaction-failure'); END`);
  const rejected = await f.api(workshop, "PUT", request, 503);
  assert.equal(rejected.error, "DATABASE_UNAVAILABLE");
  assert.equal((await f.raw(workshop + "?id=" + id)).status, 404);
  assert.deepEqual(counts(), unchanged);
  f.db().exec("DROP TRIGGER fixture_reject_npc");
  const published = await f.api(workshop, "PUT", request);
  assert.deepEqual(await f.api(workshop, "PUT", request), published);
  assert.equal(
    (
      await f.api(
        workshop,
        "PUT",
        { ...request, draft: { ...draft, label: "重复请求" } },
        409,
      )
    ).error,
    "HOME_REQUEST_CONFLICT",
  );
  assert.equal(f.npc(id).anchor, "tea-stall");
  assert.equal(f.npc(id).due_ms, DAY + 6 * HOUR);
  assert.equal(f.events(id)[0].at_ms, 19 * HOUR);
  assert.match(note()[0].text, /岛上新搬来一位街坊，屋檐下亮起灯。$/u);
  f.advance(DAY + 6 * HOUR + 30_000);
  let row = f.npc(id);
  assert.equal(row.activity, "waiting");
  assert.equal(JSON.parse(row.journey).segment.end, DAY + 18 * HOUR);
  const updated = f.save({ ...draft, night: at(f.island, stand) }, 1, id);
  await f.api(workshop, "PUT", updated);
  const hasWaiting = (db) =>
    db.prepare("SELECT * FROM astral_npcs WHERE id=?").get(id);
  const targets = [
    DAY + 7 * HOUR,
    DAY + 18 * HOUR + 15_000,
    DAY + 18 * HOUR + 120_000,
    2 * DAY + 6 * HOUR + 60_000,
  ];
  const files = [
    join(f.root, "stepped.sqlite"),
    join(f.root, "reopened.sqlite"),
  ];
  for (const file of files) await backup(f.db(), file);
  const results = [];
  for (const [index, file] of files.entries()) {
    const open = () =>
      new WorldKernel(file, {
        clock: () => DAY + 6 * HOUR + 30_000,
        batchSize: index ? 1 : 64,
      });
    let world = open();
    let garden = createCultivatedGardenService(world);
    garden.syncClock(DAY + 6 * HOUR + 30_000, true, false);
    const drain = (time) => {
      for (let i = 0; i < 900; i++) if (!world.advance(time).backlogged) return;
      assert.fail("catch-up did not settle");
    };
    const snapshots = [];
    try {
      for (const target of targets) {
        if (index) {
          world.advance(target);
          world.close();
          world = open();
          garden = createCultivatedGardenService(world);
          garden.syncClock(target, true, false);
        } else {
          for (
            let time = world.clockState().logicalMs + 30_000;
            time < target;
            time += 30_000
          )
            drain(time);
        }
        drain(target);
        row = hasWaiting(world.db);
        snapshots.push({
          placeId: row.place_id,
          anchor: row.anchor,
          activity: row.activity,
          footing: row.footing,
          journey: row.journey,
          events: npcEvents(world.db, id),
        });
      }
    } finally {
      world.close();
    }
    results.push(snapshots);
  }
  for (const [, sailing, landed] of results) {
    const { segment } = JSON.parse(sailing.journey);
    assert.equal(segment.kind, "cross");
    assert.equal(landed.placeId, f.island);
    assert.ok(
      sailing.events.some(
        ({ type, at_ms, place_id }) =>
          type === "astral.npc-left" &&
          at_ms === segment.start &&
          place_id === segment.from,
      ),
      "the committed crossing has a departure event",
    );
    assert.ok(
      landed.events.some(
        ({ type, at_ms, place_id }) =>
          type === "astral.npc-arrived" &&
          at_ms === segment.end &&
          place_id === segment.to,
      ),
      "the committed crossing has an arrival event",
    );
  }
  assert.deepEqual(results[0], results[1]);
  f.advance(DAY + 18 * HOUR + 15_000);
  assert.equal(JSON.parse(f.npc(id).journey).segment.kind, "cross");
  const farewell = {
    action: "archive",
    id,
    expectedRevision: 2,
    requestId: randomUUID(),
  };
  const beforeFarewell = f.events(id);
  const left = await f.api(workshop, "PUT", farewell);
  const afterFarewell = f.events(id);
  assert.deepEqual(afterFarewell.slice(0, -1), beforeFarewell);
  assert.equal(afterFarewell.at(-1).type, "astral.npc-archived");
  assert.deepEqual(await f.api(workshop, "PUT", farewell), left);
  assert.deepEqual(f.events(id), afterFarewell);
  assert.equal(f.npc(id).journey, null);
  f.advance(DAY + 18 * HOUR + 120_000);
  assert.deepEqual(f.events(id), afterFarewell);
});

test("Chromium publishes a street resident, protects legs and preserves an authorized photo after farewell", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const f = await setup(t, { model: true });
  const backend = f.runtime.config.backends[0];
  Object.assign(backend, {
    type: "dsh",
    preset: "qq-unified",
    provider: "fixture",
  });
  const model = "deepseek-v4.1-flash";
  let calls = 0;
  const dispatched = Promise.withResolvers();
  const finish = Promise.withResolvers();
  t.mock.method(f.runtime.backendConnections, "npcAdapter", () => ({
    models: async () => ({
      groups: [{ id: "fixture", models: [{ id: model }] }],
    }),
    run: async (turn) => {
      turn.onInputDispatch();
      calls++;
      dispatched.resolve(turn);
      await finish.promise;
      return {
        model,
        provider: "fixture",
        tools: [],
        text: '{"type":"say","text":"迟到回声"}',
      };
    },
  }));
  const proof = process.env.ASTRAL_NPC_ACCEPTANCE_DIR;
  if (proof) await mkdir(proof, { recursive: true });
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const accept = new Map();
  const errors = [];
  const confirms = [];
  async function pageAt(path = "") {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 1080 },
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(10_000);
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("dialog", async (dialog) => {
      confirms.push(dialog.message());
      await (accept.get(page) === false ? dialog.dismiss() : dialog.accept());
    });
    await page.addInitScript(
      (token) => window.sessionStorage.setItem("qq-unified-token", token),
      token,
    );
    await page.goto(f.url + "/home-space/" + path);
    return page;
  }
  async function open(page) {
    await page.getByRole("button", { name: "造物台", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "造物台" });
    await dialog.getByLabel("样板名称").waitFor();
    return dialog;
  }
  const shot = (page, name) =>
    proof && page.screenshot({ path: join(proof, name + ".png") });
  const button = (dialog, name) =>
    dialog.getByRole("button", { name, exact: true });
  const tab = (dialog, name) => dialog.getByRole("tab", { name });
  f.advance(7 * HOUR);
  const page = await pageAt();
  const dialog = await open(page);
  const islandName = dialog.getByLabel("样板名称");
  await islandName.fill("保留的样板草稿");
  accept.set(page, false);
  await tab(dialog, "街坊 NPC").click();
  assert.equal(await islandName.inputValue(), "保留的样板草稿");
  assert.equal(
    await islandName.evaluate((node) => node === document.activeElement),
    true,
  );
  await shot(page, "01-island-tab");
  accept.set(page, true);
  await tab(dialog, "街坊 NPC").click();
  const name = dialog.getByLabel("名字 · 1～24 字");
  await name.fill(f.work.label);
  await dialog.getByLabel("一句人设").fill(f.work.persona);
  await dialog.getByText("乐观", { exact: true }).click();
  assert.equal(
    await dialog.getByRole("checkbox", { name: "悲观多愁" }).isDisabled(),
    true,
  );
  await dialog.getByText("热情健谈", { exact: true }).click();
  await button(dialog, "珊瑚红").click();
  for (const [shift, point] of Object.entries({
    白天常在: f.work.day,
    下雨躲去: f.work.rain,
    夜晚歇脚: f.work.night,
  })) {
    await dialog.getByLabel(shift + "岛屿").selectOption(point.placeId);
    await dialog.getByLabel(shift + "锚点").selectOption(point.anchorId);
  }
  await name.focus();
  accept.set(page, false);
  const preview = dialog.getByRole("img", { name: "街坊站姿预览" });
  const before = await preview.evaluate((canvas) => canvas.toDataURL());
  await tab(dialog, "岛屿样板").click();
  assert.equal(
    await name.evaluate((node) => node === document.activeElement),
    true,
  );
  assert.equal(await name.inputValue(), f.work.label);
  assert.equal(await preview.evaluate((canvas) => canvas.toDataURL()), before);
  accept.set(page, true);
  await button(dialog, "检查预览").click();
  await dialog.getByText(/预览通过/).waitFor();
  assert.deepEqual((await f.api(workshop)).npcs, []);
  await shot(page, "02-npc-tab");
  const held = Promise.withResolvers();
  const sent = Promise.withResolvers();
  await page.route(
    "**" + workshop,
    async (route) => {
      const response = await route.fetch();
      sent.resolve();
      await held.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await button(dialog, "发布街坊").click();
  await sent.promise;
  const confirmationCount = confirms.length;
  assert.equal(await tab(dialog, "岛屿样板").isDisabled(), true);
  assert.equal(await button(dialog, "关闭").isDisabled(), true);
  await page.keyboard.press("Escape");
  assert.equal(confirms.length, confirmationCount);
  assert.equal(await dialog.isVisible(), true);
  held.resolve();
  await dialog.getByText(/街坊已发布 · 修订 1/).waitFor();
  const [{ id }] = (await f.api(workshop)).npcs;
  const second = await pageAt();
  const another = await open(second);
  await tab(another, "街坊 NPC").click();
  await another.getByLabel("街坊档案").selectOption(id);
  await button(another, "载入街坊").click();
  await another.getByRole("button", { name: "暂别小镇" }).waitFor();
  await name.fill("风邮街坊阿岚");
  const updatedName = await name.inputValue();
  await button(dialog, "发布街坊").click();
  await dialog.getByText(/街坊已发布 · 修订 2/).waitFor();
  await another.getByLabel("名字").fill("另一窗口的旧草稿");
  await button(another, "发布街坊").click();
  await another.getByText(/另一个窗口修改/).waitFor();
  await second.close();
  await button(dialog, "关闭").click();
  assert.equal(f.npc(id).anchor, stand);
  f.setWeather("drizzle");
  f.advance(DAY + 8 * HOUR);
  assert.equal(f.npc(id).anchor, "tea-stall");
  const meeting = f.events(id).find(({ type }) => type === "astral.npc-met");
  assert.ok(meeting);
  const partner = JSON.parse(meeting.payload).npcIds.find(
    (member) => member !== id,
  );
  assert.ok(partner);
  assert.ok(
    npcEvents(f.db(), partner).some(
      ({ payload }) => payload === meeting.payload,
    ),
  );
  f.setWeather("sun");
  f.advance(2 * DAY + 10 * HOUR);
  assert.equal(f.npc(id).place_id, f.island);
  await f.move(f.market);
  await f.move(f.island + "/entry");
  const location = await pageAt("#place/" + encodeURIComponent(f.island));
  const near = location.locator("#astral-place .astral-pixel-scene canvas");
  await near.waitFor();
  await location.locator(`#astral-place [data-npc-id="${id}"]`).waitFor();
  const toolNpc = (await f.observe()).npcs.find((entry) => entry.id === id);
  const worldNpc = (await f.api(worldUrl)).places
    .find(({ id }) => id === f.island)
    .npcs.find((entry) => entry.id === id);
  assert.deepEqual(toolNpc.pixels, worldNpc.pixels);
  assert.deepEqual(toolNpc.appearance, { sprite: "tea-host", color: "rose" });
  const photo = await f.call(photoTool, { type: "current", style: "astral" });
  assert.ok(
    JSON.parse(photo.content[0].text).place.npcs.some(
      (entry) => entry.id === id,
    ),
  );
  const bytes = Buffer.from(photo.content[1].data, "base64");
  const mask = toolNpc.pixels
    .filter(({ color }) => color === "#d68786")
    .map(({ x, y }) => [toolNpc.at[0] * 16 + x, toolNpc.at[1] * 16 + y]);
  const sample = (canvas, coords) => {
    const scale = canvas.width / 320;
    return coords.map(([x, y]) => [
      ...canvas
        .getContext("2d")
        .getImageData(
          Math.floor((x + 0.5) * scale),
          Math.floor((y + 0.5) * scale),
          1,
          1,
        ).data,
    ]);
  };
  const sceneColors = await near.evaluate(sample, mask);
  const photoPage = await browser.newPage();
  await photoPage.evaluate(async (data) => {
    const image = new window.Image();
    image.src = "data:image/png;base64," + data;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    canvas.getContext("2d").drawImage(image, 0, 0);
    document.body.append(canvas);
  }, photo.content[1].data);
  const photoColors = await photoPage.locator("canvas").evaluate(sample, mask);
  await shot(location, "03-island-closeup");
  if (proof) await writeFile(join(proof, "04-room-scene-view.png"), bytes);
  assert.ok(
    sceneColors.every(
      ([r, g, b, alpha]) => r > g + 40 && r > b + 40 && alpha === 255,
    ),
  );
  assert.deepEqual(sceneColors, photoColors);

  const homeBoard = astralBlueprintAt(f.db(), f.island);
  const homeAnchor = homeBoard.anchors.find(({ id }) => id === stand);
  const oldSpot = homeAnchor.at;
  homeAnchor.at = [oldSpot[0] - 1, oldSpot[1]];
  await f.layout(f.island, homeBoard, 1);
  assert.deepEqual(JSON.parse(f.npc(id).footing), oldSpot);
  const pinned = (await f.observe()).npcs.find((entry) => entry.id === id);
  assert.deepEqual(pinned.at, oldSpot);

  const departure = 2 * DAY + 18 * HOUR;
  f.advance(departure + 20_000);
  const inFlight = JSON.parse(f.npc(id).journey);
  assert.equal(inFlight.segment.kind, "cross");
  const current = await f.api(workshop + "?id=" + id);
  const {
    id: _id,
    revision,
    archived: _archived,
    shelter: _shelter,
    ...revised
  } = current;
  revised.night = at(f.market, "shallow");
  revised.label = "改班后的风邮阿岚";
  const revisedReceipt = await f.api(
    workshop,
    "PUT",
    f.save(revised, revision, id),
  );
  assert.deepEqual(JSON.parse(f.npc(id).journey), inFlight);
  const underway = (await f.api(worldUrl)).transits;
  assert.ok(
    underway.some((entry) => entry.id === id && entry.label === updatedName),
  );
  const marketBoard = astralBlueprintAt(f.db(), f.market);
  const station = marketBoard.anchors.find(({ id }) => id === "tea-stall");
  const missing = {
    ...marketBoard,
    anchors: marketBoard.anchors.filter((anchor) => anchor !== station),
  };
  const denied = await f.layout(f.market, missing, 1, 400);
  assert.ok(
    denied.npcDependencies.some(
      (entry) => entry.id === id && entry.shift === "下雨躲去",
    ),
  );
  const board = structuredClone(marketBoard);
  const land = board.anchors.find(({ id }) => id === "north-entry");
  const [x, y] = land.at;
  const next = [
    [x + 1, y],
    [x - 1, y],
    [x, y + 1],
    [x, y - 1],
  ].find((cell) => pixelWalkable(board).has(cell.join(",")));
  assert.ok(next);
  land.at = next;
  const blocked = structuredClone(board);
  blocked.base.rows[y] =
    blocked.base.rows[y].slice(0, x) + "~" + blocked.base.rows[y].slice(x + 1);
  const rejected = await f.layout(f.market, blocked, 1, 400);
  assert.ok(
    rejected.npcDependencies?.some(
      (entry) => entry.id === id && /航路/u.test(entry.shift),
    ),
    JSON.stringify(rejected),
  );
  await f.layout(f.market, board, 1);
  f.advance(inFlight.end);
  const landed = f.npc(id);
  assert.equal(landed.place_id, f.market);
  assert.deepEqual(JSON.parse(landed.footing), inFlight.segment.landing);
  assert.deepEqual(
    JSON.parse(landed.journey).path[0],
    inFlight.segment.landing,
  );
  assert.equal(JSON.parse(landed.journey).revision, revisedReceipt.revision);
  f.advance(landed.due_ms);
  assert.equal(f.npc(id).anchor, "shallow");
  assert.equal(f.npc(id).footing, null);
  await f.move(f.market + "/shallow");
  for (const day of [5, 10, 14]) f.advance(day * DAY + 19 * HOUR);
  const gathering = await f.call(photoTool, {
    type: "current",
    style: "astral",
  });
  const { photoId } = JSON.parse(gathering.content[0].text);
  assert.ok(photoId);
  const members = f
    .db()
    .prepare("SELECT members FROM astral_gathering_photos WHERE id=?")
    .get(photoId);
  assert.ok(JSON.parse(members.members).includes("npc:" + id));
  assert.equal(
    (await f.call(photoTool, { publishPhotoId: photoId }, "@subject"))
      .published,
    true,
  );
  const gazette = "/api/home-astral-gazette?photoId=" + photoId;
  const archivedOriginal = await (await f.raw(gazette)).arrayBuffer();
  assert.deepEqual(
    Buffer.from(archivedOriginal),
    Buffer.from(gathering.content[1].data, "base64"),
  );
  assert.equal(calls, 0);

  const greeting = {
    action: "npc.interact",
    operation: "talk",
    target: id,
    requestId: randomUUID(),
    text: "想听一首小诗。",
  };
  assert.equal((await f.call("gaia_act", greeting)).status, "succeeded");
  f.runtime.gaia.tickNpc();
  let dispatchedTurn;
  try {
    dispatchedTurn = await Promise.race([
      dispatched.promise,
      new Promise((_, reject) => {
        const timeout = setTimeout(
          () => reject(Error("fixture NPC input never reached adapter")),
          5000,
        );
        timeout.unref();
      }),
    ]);
    assert.equal(calls, 1);
    assert.deepEqual(dispatchedTurn.tools, []);
    assert.equal(dispatchedTurn.modelSelection.model, model);
    assert.doesNotMatch(
      dispatchedTurn.instructions,
      /海风的名字|改班后的风邮阿岚/u,
    );
    assert.equal(
      JSON.parse(dispatchedTurn.prompt).character.persona,
      revised.persona,
    );
    const map = await pageAt();
    const final = await open(map);
    await tab(final, "街坊 NPC").click();
    await final.getByLabel("街坊档案").selectOption(id);
    await button(final, "载入街坊").click();
    await button(final, "暂别小镇").click();
    await final.getByText("这位街坊已暂别小镇。").waitFor();
    assert.equal(confirms.at(-1), npcFarewell);
    await shot(map, "05-farewell");
  } finally {
    finish.resolve();
    await settle(f.runtime);
  }
  assert.equal(f.npc(id).activity, "away");
  assert.equal(f.npc(id).journey, null);
  assert.deepEqual(
    f
      .db()
      .prepare("SELECT status,reply FROM astral_npc_turns WHERE npc_id=?")
      .all(id)
      .map(({ status, reply }) => [status, reply]),
    [["done", null]],
  );
  const beforeRestart = f.events(id);
  f.runtime.gaia.close();
  const late = 14 * DAY + 19 * HOUR + 16_000;
  f.advance(late);
  assert.deepEqual(f.events(id), beforeRestart);
  assert.ok(!(await f.observe()).npcs.some((entry) => entry.id === id));
  assert.equal(
    (await f.call("gaia_act", { ...greeting, requestId: randomUUID() })).reason,
    "GAIA_TARGET_UNAVAILABLE",
  );
  const chronicles = f
    .db()
    .prepare(
      "SELECT text FROM astral_town_chronicle WHERE milestone LIKE ? ORDER BY seq",
    )
    .all("workshop:" + id + ":%");
  assert.match(chronicles[1].text, /一位街坊收拾行囊出海，风物仍留岸边。$/u);
  const tea = f
    .db()
    .prepare(
      `SELECT n.fact,e.type FROM astral_npc_news n JOIN events e ON e.seq=n.event_seq
       WHERE n.fact LIKE ? OR n.fact LIKE ? ORDER BY e.seq`,
    )
    .all("%" + f.work.label + "%", "%" + revised.label + "%");
  assert.deepEqual(
    tea.filter(({ type }) => type !== "astral.npc-met").map(({ fact }) => fact),
    [
      `茶摊听说，新街坊「${f.work.label}」今天搬来风邮岛安家了。`,
      `「${revised.label}」暂时乘船去远海走走，大家还记着常聊的近况。`,
    ],
  );
  assert.ok(
    tea.some(
      ({ type, fact }) =>
        type === "astral.npc-met" &&
        fact.includes(updatedName) &&
        fact.includes("茶檐"),
    ),
  );
  assert.deepEqual(
    await (await f.raw(gazette)).arrayBuffer(),
    archivedOriginal,
  );
  assert.equal(calls, 1);
  assert.deepEqual(errors, []);
  const empty = await pageAt("#place/" + encodeURIComponent(f.market));
  await empty.locator("#astral-place .astral-pixel-scene canvas").waitFor();
  assert.equal(
    await empty
      .getByRole("button", { name: revised.label, exact: true })
      .count(),
    0,
  );
  await shot(empty, "06-after-restart");
  if (proof)
    await writeFile(
      join(proof, "07-archived-public-photo.png"),
      Buffer.from(archivedOriginal),
    );
  const unauthorized = await pageAt();
  const revoked = await open(unauthorized);
  await unauthorized.route(
    "**" + workshop,
    (route) => route.fulfill({ status: 401 }),
    { times: 1 },
  );
  await tab(revoked, "街坊 NPC").click();
  await revoked.waitFor({ state: "detached" });
});
