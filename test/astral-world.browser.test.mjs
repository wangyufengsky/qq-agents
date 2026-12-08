/* global document, window */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { createServer } from "../src/server.mjs";
import { saveAstralTopology } from "../src/gaia/astral-topology.mjs";
import { adminAstralDiy } from "../src/gaia/astral-world.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { performGardenAction } from "../src/home/garden-console.mjs";
import { keepNeutralWeather } from "./garden-fixtures.mjs";
import { config, context as actorContext, fixture } from "./helpers.mjs";

async function capture(page, name) {
  const directory = process.env.XINGYU_SCREENSHOT_DIR;
  if (directory) {
    await mkdir(directory, { recursive: true });
    await page.screenshot({ path: path.join(directory, name + ".png") });
  }
}

test("Astral World renders the live graph with furnished rooms, preserves a personal layout and opens the room on desktop and mobile", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const cfg = config(3);
  cfg.gaia = {
    avatarRoles: cfg.agents.map(({ id }) => id),
    npcModelRole: "agent-0",
  };
  cfg.agents[0].model = "deepseek-fixture";
  cfg.agents[1].model = "gemini-fixture";
  let now = Date.parse("2026-06-15T00:00:00.000Z");
  const { runtime } = fixture(t, {
    cfg,
    clock: () => new Date(now),
  });
  runtime.syncGaia();
  runtime.gaia.worldFor("agent-0");
  const generation = runtime.home.generation("agent-2");
  const { layout, layoutRevision } = runtime.home.read("room", "agent-2");
  runtime.home.rooms.store.saveLayout(
    generation,
    {
      ...layout,
      palette: "blue",
      paletteSelected: true,
      astralBlueprint: {
        version: 1,
        preset: "sun",
        objects: [
          {
            id: "custom-lamp",
            name: "合成家具",
            ref: "standing-lamp",
            at: [3, 3],
          },
        ],
      },
    },
    layoutRevision,
    runtime.now(),
  );
  const db = runtime.gaia.layoutDatabase();
  const facility = db.prepare(
    "INSERT INTO entities(id,place_id,kind,version,state) VALUES(?,?,'item',1,'{}')",
  );
  const publishFacility = db.prepare(
    "INSERT INTO society_items(id,placement,item_type,use_limit,portable) VALUES(?,'public','craft',2,0)",
  );
  for (const id of ["study", "admin-room"]) {
    facility.run("fixture-craft-" + id, id);
    publishFacility.run("fixture-craft-" + id);
  }
  keepNeutralWeather(runtime.home.garden);
  runtime.home.garden.initialize(runtime.now(), {
    ...defaultGardenSettings(),
    startingWater: 10,
  });
  performGardenAction(
    runtime,
    { kind: "admin", id: "administrator" },
    {
      requestId: "astral-dry-plant",
      action: { kind: "plant", plot: 1, cropId: "clover" },
    },
  );
  saveAstralTopology(runtime, {
    action: "connect",
    from: "garden",
    to: "living",
    requestId: globalThis.crypto.randomUUID(),
    route: { kind: "boardwalk" },
  });
  const token = "test-admin-token-placeholder";
  const app = createServer({ runtime, token, allowLive: true });
  const base = `http://127.0.0.1:${await app.listen()}`;
  t.after(() => app.close());

  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 870 },
    reducedMotion: "reduce",
  });
  const errors = [];
  page.setDefaultTimeout(8000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    const setTimeout = window.setTimeout.bind(window);
    window.setTimeout = (callback, delay, ...args) => {
      if (delay === 10_000 && callback.name === "refresh")
        window.pollAstralWorld ??= callback;
      return setTimeout(callback, delay, ...args);
    };
  });
  await page.goto(base + "/home-space/");
  await page.getByRole("link", { name: "前往管理台登录" }).waitFor();
  assert.equal(await page.locator(".astral-island").count(), 0);
  await page.getByText("桌宠素材署名", { exact: true }).click();
  await page.getByRole("link", { name: "CC BY-NC-SA 4.0" }).waitFor();

  await page.evaluate(
    (value) => window.sessionStorage.setItem("qq-unified-token", value),
    token,
  );
  const readWorld = async () => {
    const response = await fetch(base + "/api/gaia/astral-world", {
      headers: { "x-admin-token": token },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const graph = await readWorld();
  assert.ok(graph.places.length > 1);
  assert.ok(graph.edges.length > 0);

  await page.reload();
  await page.locator("#astral-world").waitFor();
  await page
    .locator('.astral-routes [data-route-kind="boardwalk"] .astral-route')
    .waitFor({ state: "attached" });
  const scene = page.locator(".astral-island");
  const visiblePlaces = graph.places.filter((place) => !place.parentPlaceId);
  assert.equal(await scene.count(), visiblePlaces.length);
  const distant = (id) => page.locator(`.astral-island[data-place-id="${id}"]`);
  const details = [
    ["living", '[data-instance="sofa"]'],
    ["study", '[data-facility="craft"]'],
    ["admin-room", '[data-facility="craft"]'],
    ["garden", '[data-plot="1"][data-crop="clover"]'],
  ];
  for (const [owner, ref] of [
    ["agent-0", "theme-tide-coral"],
    ["agent-1", "theme-sun-yarn"],
    ["agent-2", "theme-sun-yarn"],
  ]) {
    const room = visiblePlaces.find(
      ({ ownerAgentId }) => ownerAgentId === owner,
    );
    assert.ok(room, owner);
    details.push([room.id, `[data-ref="${ref}"]`]);
    if (owner === "agent-2")
      details.push([room.id, '[data-instance="custom-lamp"]']);
  }
  for (const [id, selector] of details)
    assert.equal(
      await distant(id).locator(selector).count(),
      1,
      `${id} ${selector}`,
    );
  const customRoom = visiblePlaces.find(
    ({ ownerAgentId }) => ownerAgentId === "agent-2",
  );
  assert.equal(
    await distant(customRoom.id)
      .locator("svg.astral-scene")
      .evaluate((node) => node.style.getPropertyValue("--astral-fabric")),
    "#627f98",
  );
  await capture(page, "main-map-furnished-rooms");
  assert.ok(visiblePlaces.some((place) => place.id === "study"));
  const hall = graph.places.find((place) => place.id === "hall");
  assert.equal(hall.parentPlaceId, "living");
  assert.equal(
    await page.locator('.astral-island[data-place-id="hall"]').count(),
    0,
  );
  assert.equal(
    await page
      .locator('.astral-island[data-place-id="living"] > .astral-area-preview')
      .count(),
    1,
  );
  const visibleIds = new Set(
    visiblePlaces.filter(({ canDesign }) => canDesign).map(({ id }) => id),
  );
  const visibleEdges = graph.edges.filter(
    ({ from, to }) => visibleIds.has(from) && visibleIds.has(to),
  );
  const routeCount = (edges) =>
    new Set(edges.map(({ from, to }) => JSON.stringify([from, to].sort())))
      .size;
  assert.equal(
    await page.locator(".astral-routes .astral-route").count(),
    routeCount(visibleEdges),
  );
  const connected = visiblePlaces.find(({ id }) => id === visibleEdges[0].from);
  assert.ok(connected);
  const island = page.locator(
    `.astral-island[data-place-id="${connected.id}"]`,
  );
  assert.match(await island.getAttribute("aria-label"), /，\d+ 位居民$/);
  const line = page.locator(".astral-routes .astral-route").first();
  const defaultX = await line.getAttribute("d");
  const routeStartX = () => line.evaluate((node) => node.getPointAtLength(0).x);
  const startX = await routeStartX();
  const bounds = await island.boundingBox();
  assert.ok(bounds);
  await page.mouse.move(
    bounds.x + bounds.width / 2,
    bounds.y + bounds.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    bounds.x + bounds.width / 2 + 51,
    bounds.y + bounds.height / 2 + 30,
    {
      steps: 5,
    },
  );
  await page.waitForFunction(
    (start) =>
      document
        .querySelector(".astral-routes .astral-route")
        .getAttribute("d") !== start,
    defaultX,
  );
  await page.mouse.up();
  assert.equal(new URL(page.url()).hash, "");
  const savedX = await line.getAttribute("d");
  assert.notEqual(savedX, defaultX);
  const storageKey = "qq-agents:astral-layout:" + graph.worldId;
  assert.ok(
    await page.evaluate((key) => localStorage.getItem(key), storageKey),
  );

  await page.reload();
  await page.locator("#astral-world").waitFor();
  assert.equal(await line.getAttribute("d"), savedX);
  const plane = page.locator("#astral-plane");
  const map = page.locator("#astral-map");
  const previous = await plane.evaluate((node) => node.style.transform);
  await map.focus();
  await page.keyboard.press("ArrowDown");
  const transform = await plane.evaluate((node) => node.style.transform);
  assert.notEqual(transform, previous);
  await page.getByRole("button", { name: "放大", exact: true }).click();
  assert.notEqual(
    await plane.evaluate((node) => node.style.transform),
    transform,
  );
  const wheelWrites = await map.evaluate(async (viewport) => {
    const plane = document.getElementById("astral-plane");
    const records = [];
    const observer = new window.MutationObserver((entries) =>
      records.push(...entries),
    );
    observer.observe(plane, { attributes: true, attributeFilter: ["style"] });
    const bounds = viewport.getBoundingClientRect();
    for (let count = 0; count < 8; count++) {
      viewport.dispatchEvent(
        new window.WheelEvent("wheel", {
          cancelable: true,
          deltaY: -12,
          clientX: bounds.left + bounds.width / 2,
          clientY: bounds.top + bounds.height / 2,
        }),
      );
    }
    await new Promise((resolve) => window.requestAnimationFrame(resolve));
    records.push(...observer.takeRecords());
    observer.disconnect();
    return records.length;
  });
  assert.equal(wheelWrites, 1);
  await page.getByRole("button", { name: "重置布局" }).click();
  assert.equal(await line.getAttribute("d"), defaultX);

  // A pre-upgrade personal position can occupy the new study's default slot.
  const studyIsland = page.locator('.astral-island[data-place-id="study"]');
  const studyPosition = () =>
    studyIsland.evaluate((node) => [
      parseFloat(node.style.left),
      parseFloat(node.style.top),
    ]);
  const studyDefault = await studyPosition();
  await page.evaluate(
    ({ key, id, position }) => {
      localStorage.setItem(key, JSON.stringify({ [id]: position }));
    },
    { key: storageKey, id: connected.id, position: studyDefault },
  );
  await page.reload();
  await studyIsland.waitFor();
  assert.deepEqual(
    await island.evaluate((node) => [
      parseFloat(node.style.left),
      parseFloat(node.style.top),
    ]),
    studyDefault,
  );
  assert.notEqual(await line.getAttribute("d"), defaultX);
  assert.notDeepEqual(await studyPosition(), studyDefault);
  await page.getByRole("button", { name: "重置布局" }).click();
  await island.focus();
  await page.keyboard.press("Shift+ArrowRight");
  assert.ok(Math.abs((await routeStartX()) - startX - 24) < 8);
  await page.keyboard.press("Enter");
  await page.locator("#astral-place h1").waitFor();
  assert.equal(
    await page.locator("#astral-place h1").textContent(),
    connected.name,
  );
  assert.equal(
    await page.locator("#astral-place .astral-stage > svg").count(),
    1,
  );
  await page.getByRole("link", { name: "返回星图" }).click();

  const garden = graph.places.find(({ kind }) => kind === "garden");
  const living = graph.places.find(({ kind }) => kind === "living");
  assert.ok(garden && living);
  await page.setViewportSize({ width: 375, height: 740 });
  await page.reload();
  const gardenArt = "**/garden-art/art.css";
  const releaseArt = Promise.withResolvers();
  const artRequested = page.waitForRequest(gardenArt);
  await page.route(gardenArt, async (route) => {
    await releaseArt.promise;
    await route.continue();
  });
  const plotDialog = page.getByRole("dialog", { name: "第 1 块花圃" });
  try {
    await page
      .locator("#astral-places")
      .getByRole("link", { name: garden.name })
      .click();
    await artRequested;
    await page.locator('#astral-place [data-astral-facility="plot:1"]').click();
    releaseArt.resolve();
    await plotDialog.getByRole("button", { name: "浇水" }).waitFor();
    await page.locator('#astral-place [data-plot="1"] image').waitFor();
    // Native close events can be postponed by a busy browser while the
    // closed dialog is already hidden and the plot can be focused again.
    await plotDialog.evaluate((node) =>
      node.addEventListener(
        "close",
        (event) => event.stopImmediatePropagation(),
        { capture: true, once: true },
      ),
    );
    await page.keyboard.press("Escape");
    await plotDialog.waitFor({ state: "hidden" });
  } finally {
    releaseArt.resolve();
    await page.unroute(gardenArt);
  }
  const dryPlot = page.locator('#astral-place [data-plot="1"]');
  await page
    .locator('#astral-place [data-plot="1"][data-soil="low"]')
    .waitFor();
  assert.equal(await dryPlot.locator("image").getAttribute("width"), "17");
  assert.match(
    await dryPlot.locator("image").getAttribute("href"),
    /plant-seedling\.webp/,
  );
  assert.match(await dryPlot.getAttribute("aria-label"), /三叶草.*缺水/);
  const plotEntry = page.getByRole("button", {
    name: /第 1 块花圃.*三叶草.*缺水/,
  });
  const plotTarget = await plotEntry.boundingBox();
  assert.ok(plotTarget.width >= 44 && plotTarget.height >= 44);
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth),
    375,
  );
  await dryPlot.focus();
  await page.keyboard.press("Space");
  await plotDialog.getByRole("button", { name: "浇水" }).waitFor();
  assert.equal(new URL(page.url()).hash, "#place/" + garden.id);
  await page.keyboard.press("Escape");
  await plotDialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement.dataset.plot === "1");
  await plotEntry.click();
  await plotDialog.getByRole("button", { name: "浇水" }).click();
  await plotDialog.getByText("浇水完成").waitFor();
  await page
    .locator('#astral-place [data-plot="1"]:not([data-soil="low"])')
    .waitFor();
  await page.keyboard.press("Escape");
  await plotDialog.waitFor({ state: "hidden" });
  await page.waitForFunction(
    () => document.activeElement.dataset.astralFacility === "plot:1",
  );
  assert.equal(new URL(page.url()).hash, "#place/" + garden.id);
  assert.equal(
    await page.getByRole("link", { name: "公共仓库" }).getAttribute("href"),
    "/?view=garden&gardenId=garden&facility=warehouse",
  );
  await page.getByRole("link", { name: "返回星图" }).click();
  await page
    .locator("#astral-places")
    .getByRole("link", { name: living.name })
    .click();
  const areas = page.getByRole("navigation", { name: living.name + "区域" });
  await areas.getByRole("link", { name: hall.name }).click();
  await page.waitForURL(base + "/home-space/#place/hall");
  assert.equal(
    await page.locator("#astral-place h1").textContent(),
    living.name,
  );
  await page.reload();
  await areas.getByRole("link", { name: hall.name }).waitFor();
  assert.equal(
    await areas
      .getByRole("link", { name: hall.name })
      .getAttribute("aria-current"),
    "page",
  );
  await areas.getByRole("link", { name: living.name }).click();
  const design = page.getByRole("button", { name: "编辑星屿图纸" });
  await design.click();
  const dialog = page.getByRole("dialog", { name: "星屿图纸" });
  const field = dialog.getByRole("textbox", { name: "星屿图纸 JSON" });
  await field.fill("invalid json");
  await dialog.getByRole("button", { name: "预览图纸" }).click();
  assert.match(await dialog.getByRole("status").textContent(), /有效的 JSON/);
  const blueprint = {
    version: 1,
    base: "meadow",
    palette: {},
    definitions: [],
    objects: [],
    anchors: [],
  };
  await field.fill(JSON.stringify(blueprint));
  await dialog.getByRole("button", { name: "预览图纸" }).click();
  await dialog
    .getByRole("status")
    .filter({ hasText: "预览已更新。" })
    .waitFor();
  await dialog.getByRole("button", { name: "保存图纸" }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() =>
    document
      .getElementById("astral-announcement")
      .textContent.includes("已保存星屿图纸"),
  );
  const changed = await readWorld();
  assert.deepEqual(
    changed.places.find(({ id }) => id === living.id).blueprint,
    blueprint,
  );

  await design.click();
  assert.deepEqual(JSON.parse(await field.inputValue()), blueprint);
  page.once("dialog", (confirmation) => confirmation.accept());
  await dialog.getByRole("button", { name: "清除图纸" }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() =>
    document
      .getElementById("astral-announcement")
      .textContent.includes("已清除星屿图纸"),
  );
  const cleared = await readWorld();
  assert.equal(
    cleared.places.find(({ id }) => id === living.id).blueprint,
    undefined,
  );

  const livingHash = "#place/" + living.id;
  const boardHotspot = page.locator('#astral-place [data-instance="board"]');
  await boardHotspot.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  assert.match(
    await boardHotspot.evaluate((node) => window.getComputedStyle(node).filter),
    /drop-shadow/,
  );
  await page.keyboard.press("Enter");
  const board = page.getByRole("dialog", { name: "客厅留言板" });
  await board.locator(".board-wall").waitFor();
  assert.equal(new URL(page.url()).hash, livingHash);
  await board.getByRole("button", { name: "返回当前场景" }).click();
  await page.waitForFunction(
    () => document.activeElement.dataset.instance === "board",
  );

  const table = living.facilities.find(({ kind }) => kind === "table");
  assert.ok(table);
  const tableHotspot = page.locator(
    '#astral-place [data-instance="society:table:living"]',
  );
  const tablePanel = page.getByRole("dialog", { name: table.label });
  await tableHotspot.focus();
  const originalHotspot = await tableHotspot.elementHandle();
  const world = runtime.gaia.worldFor("agent-0");
  function moveResident(id, target) {
    const move = world
      .observe(id)
      .availableActions.find(
        ({ action, target: destination }) =>
          action === "move" && destination === target,
      );
    assert.ok(move, `${id} can move to ${target}`);
    assert.equal(
      world.act(id, { ...move, requestId: `astral-focus-${id}-${target}` })
        .status,
      "succeeded",
    );
  }
  const mapChanges = await page.evaluateHandle(() => {
    const plane = document.getElementById("astral-plane");
    const records = [];
    const observer = new window.MutationObserver((entries) =>
      records.push(...entries),
    );
    observer.observe(plane, { subtree: true, childList: true });
    return () => {
      records.push(...observer.takeRecords());
      observer.disconnect();
      const changedNodes = records.flatMap(({ addedNodes, removedNodes }) => [
        ...addedNodes,
        ...removedNodes,
      ]);
      return changedNodes.filter((node) =>
        node.matches?.(".astral-island, .astral-routes, .astral-route"),
      ).length;
    };
  });
  moveResident("agent-0", "hall");
  await page.evaluate(() => window.pollAstralWorld());
  await page
    .locator("#astral-residents")
    .getByText("公共客厅 · 门廊")
    .waitFor({ state: "attached" });
  assert.equal(await mapChanges.evaluate((read) => read()), 0);
  assert.equal(
    await originalHotspot.evaluate((node) => node === document.activeElement),
    true,
  );

  moveResident("agent-1", "living");
  await page.evaluate(() => window.pollAstralWorld());
  const resident = page.locator(
    '#astral-place [data-resident-id="agent-1"] [data-astral-pet]',
  );
  await resident.waitFor();
  const stayingPet = await resident.elementHandle();
  await page.setViewportSize({ width: 1280, height: 540 });
  await page.evaluate(() => window.scrollTo(0, 75));
  const scroll = await page.evaluate(() => window.scrollY);
  assert.ok(scroll > 0);
  moveResident("agent-0", "garden");
  const returnToLiving = world
    .observe("agent-0")
    .availableActions.find(
      ({ action, target }) => action === "move" && target === "living",
    );
  assert.ok(returnToLiving);
  assert.equal(
    world.act("agent-0", {
      ...returnToLiving,
      requestId: "astral-focus-agent-0-join-living",
    }).status,
    "succeeded",
  );
  await page.evaluate(() => window.pollAstralWorld());
  await page.locator('#astral-place [data-resident-id="agent-0"]').waitFor();
  assert.equal(
    await resident.evaluate((node, old) => node === old, stayingPet),
    true,
  );
  assert.equal(
    await originalHotspot.evaluate((node) => node === document.activeElement),
    true,
  );
  assert.equal(await page.evaluate(() => window.scrollY), scroll);
  await page.setViewportSize({ width: 1280, height: 870 });
  await page.keyboard.press("Enter");
  await tablePanel.getByText("所在场所 · " + living.name).waitFor();
  await tablePanel.getByRole("button", { name: "返回当前场景" }).click();
  await page.waitForFunction(
    () => document.activeElement.dataset.instance === "society:table:living",
  );

  await page.goto("about:blank");
  const worldRoute = (url) => url.pathname === "/api/gaia/astral-world";
  const facilityModule = "**/home-space/astral-facility.mjs";
  const releaseWorld = Promise.withResolvers();
  const releaseModule = Promise.withResolvers();
  const description = "客厅场景已有更新。";
  let initialWorldRead = true;
  await page.route(worldRoute, async (route) => {
    if (initialWorldRead) {
      initialWorldRead = false;
      await route.continue();
      return;
    }
    await releaseWorld.promise;
    const headers = route.request().headers();
    delete headers["if-none-match"];
    const response = await route.fetch({ headers });
    const next = await response.json();
    next.places.find(({ id }) => id === living.id).description = description;
    const responseHeaders = response.headers();
    delete responseHeaders.etag;
    await route.fulfill({ response, headers: responseHeaders, json: next });
  });
  await page.route(facilityModule, async (route) => {
    await releaseModule.promise;
    await route.continue();
  });
  try {
    // Start with a cold facility module, then keep it pending through the redraw.
    await page.goto(base + "/home-space/" + livingHash);
    await tableHotspot.waitFor();
    const staleTrigger = await tableHotspot.elementHandle();
    await Promise.all([
      page.waitForRequest(facilityModule),
      staleTrigger.press("Enter"),
    ]);
    releaseWorld.resolve();
    await page.evaluate(() => window.pollAstralWorld());
    await page.locator("#astral-place").getByText(description).waitFor();
    assert.equal(
      await staleTrigger.evaluate((node) => node.isConnected),
      false,
    );
    assert.equal(await tablePanel.isVisible(), false);
    const newTrigger = await tableHotspot.elementHandle();

    releaseModule.resolve();
    await tablePanel.getByText("所在场所 · " + living.name).waitFor();
    assert.equal(new URL(page.url()).hash, livingHash);
    await tablePanel.getByRole("button", { name: "返回当前场景" }).click();
    await page.waitForFunction(
      (node) => document.activeElement === node,
      newTrigger,
    );
  } finally {
    releaseWorld.resolve();
    releaseModule.resolve();
    await Promise.all([page.unroute(worldRoute), page.unroute(facilityModule)]);
  }

  const furnishing = page.getByRole("button", { name: "布置空间" });
  await furnishing.click();
  const editor = page.getByRole("dialog", { name: "室内布置" });
  await editor.locator("#astral-editor").waitFor();
  await editor.getByLabel("配色").selectOption("blue");
  await capture(page, "8.4-astral-furniture");
  await editor.getByRole("button", { name: "保存布置" }).click();
  await editor.getByText("布置已保存。").waitFor();
  await editor.getByRole("button", { name: "关闭布置" }).click();
  assert.equal(new URL(page.url()).hash, livingHash);
  await page.waitForFunction(
    () => document.activeElement.dataset.astralFacility === "edit",
  );
  assert.equal(
    (await readWorld()).places.find(({ id }) => id === living.id).layout
      .palette,
    "blue",
  );

  const room = graph.places.find(({ kind }) => kind === "room");
  assert.ok(room);
  await page.goto(base + "/home-space/#place/" + encodeURIComponent(room.id));
  const intro = page.getByRole("button", { name: "查看介绍卡" });
  await intro.click();
  const introDialog = page.getByRole("dialog", { name: "介绍卡" });
  await introDialog.locator(".home-text-card").first().waitFor();
  await introDialog.getByRole("button", { name: "返回当前场景" }).click();
  await page.waitForFunction(
    () => document.activeElement.dataset.astralFacility === "intro",
  );
  await page.getByRole("button", { name: "查看礼物" }).click();
  const gifts = page.getByRole("dialog", { name: "礼物展示" });
  await gifts.locator(".gift-shelf").waitFor();
  await gifts.getByRole("button", { name: "返回当前场景" }).click();
  await page.getByRole("button", { name: "查看信件" }).click();
  const letters = page.getByRole("dialog", { name: /的信件/ });
  assert.equal(
    await letters
      .getByRole("link", { name: "在管理台查看访问归档" })
      .getAttribute("href"),
    "/?view=visits&agentId=" + encodeURIComponent(room.ownerAgentId),
  );
  await letters.getByRole("button", { name: "返回当前场景" }).click();
  await page.getByRole("button", { name: "查看布置" }).click();
  await editor
    .getByText("这间房由房主自主布置。这里可以查看当前摆设。")
    .waitFor();
  assert.equal(
    await editor.getByRole("button", { name: "保存布置" }).count(),
    0,
  );
  await editor.getByRole("button", { name: "关闭布置" }).click();

  await page.goto(base + "/home-space/#place/study");
  const shelf = page.locator('#astral-place [data-instance="shelf"]');
  await shelf.press("Enter");
  const library = page.getByRole("dialog", { name: "故事书架" });
  await library.getByLabel("搜书名或作者").waitFor();
  assert.equal(new URL(page.url()).hash, "#place/study");
  await library.getByRole("button", { name: "返回当前场景" }).click();
  await page.waitForFunction(
    () => document.activeElement.dataset.instance === "shelf",
  );

  await page.getByRole("link", { name: "写故事" }).click();
  await page.getByRole("button", { name: "＋ 开一本书" }).click();
  await page.getByLabel("书名", { exact: true }).fill("桌上的星图");
  await page.getByLabel("第一段").fill("她在书房窗边铺开星图。");
  await page.getByRole("button", { name: "保存开篇" }).click();
  await page.getByLabel("接着写下去").fill("星图带他们看到了归航的小船。");
  await page.getByRole("button", { name: "提出结尾" }).click();
  await page.getByRole("button", { name: "预览入馆" }).click();
  await page.getByLabel("简介", { exact: true }).fill("书房里的故事。");
  await page.getByRole("button", { name: "确认入馆" }).click();
  await page.getByText("已入馆", { exact: true }).waitFor();
  await page.getByRole("link", { name: "返回书房" }).click();
  await page.waitForFunction(
    () => document.activeElement.dataset.instance === "desk",
  );
  assert.equal(new URL(page.url()).hash, "#place/study");
  await page.getByRole("button", { name: "阅读故事" }).click();
  await library.getByRole("button", { name: /桌上的星图/ }).click();
  await library.getByText("她在书房窗边铺开星图。").waitFor();
  await library.getByRole("button", { name: "返回当前场景" }).click();
  await page.getByRole("link", { name: "返回星图" }).click();
  await page.locator("#astral-world").waitFor();
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
  const expand = page.getByRole("button", { name: "扩建世界" });
  const expansion = page.getByRole("dialog", { name: "扩建世界" });
  const drafts = [];
  let committedIsland;
  await page.route("**/api/gaia/astral-topology", async (route) => {
    const draft = route.request().postDataJSON();
    drafts.push(draft);
    if (drafts.length === 1) {
      // Commit before dropping the response so only the browser retry uses HTTP.
      committedIsland = saveAstralTopology(runtime, draft).placeId;
      await route.abort("connectionreset");
    } else await route.continue();
  });
  const islandPositions = () =>
    scene.evaluateAll((nodes) =>
      Object.fromEntries(
        nodes.map((node) => [
          node.dataset.placeId,
          [node.style.left, node.style.top],
        ]),
      ),
    );
  const originalPositions = await islandPositions();
  const originalCamera = await plane.evaluate((node) => node.style.transform);
  await expand.click();
  const appendIsland = expansion.getByRole("button", { name: "新增岛屿" });
  assert.equal(await appendIsland.isEnabled(), false);
  await expansion.getByRole("textbox", { name: "岛屿名称" }).fill("观星岛");
  await expansion.getByLabel("相连的公共岛屿").selectOption(garden.id);
  await page.evaluate(() => {
    const restore = window.crypto.randomUUID.bind(window.crypto);
    window.crypto.randomUUID = () => {
      window.crypto.randomUUID = restore;
      return "10000000-0000-4000-8000-000000000002";
    };
  });
  await appendIsland.click();
  await expansion.getByText("暂时无法确认更新结果，可重试相同内容。").waitFor();
  await appendIsland.click();
  await expansion.waitFor({ state: "hidden" });
  assert.deepEqual(drafts[1], drafts[0]);
  const newEntry = page
    .locator("#astral-places")
    .getByRole("link", { name: /观星岛/ });
  await newEntry.getByText("公共星屿").waitFor();
  assert.equal(await newEntry.locator(".astral-new").textContent(), "新");
  await newEntry.focus();
  assert.equal(await page.locator(".astral-new").count(), 0);
  await page
    .locator("#astral-announcement")
    .getByText("新增公共星屿：观星岛。")
    .waitFor();
  const currentPositions = await islandPositions();
  for (const [id, point] of Object.entries(originalPositions))
    assert.deepEqual(currentPositions[id], point);
  assert.equal(
    await plane.evaluate((node) => node.style.transform),
    originalCamera,
  );
  const expanded = await readWorld();
  const added = expanded.places.filter(({ name }) => name === "观星岛");
  assert.equal(added.length, 1);
  const [newIsland] = added;
  assert.equal(newIsland.id, committedIsland);
  assert.equal(newIsland.blueprintRevision, 0);
  for (const edge of [
    { from: newIsland.id, to: garden.id },
    { from: garden.id, to: newIsland.id },
  ])
    assert.ok(
      expanded.edges.some(
        ({ from, to }) => from === edge.from && to === edge.to,
      ),
    );

  await expand.click();
  await expansion.getByLabel("操作").selectOption("connect");
  await expansion.getByLabel("相连的公共岛屿").selectOption(newIsland.id);
  const destinations = expansion.getByLabel("终点公共岛屿");
  assert.equal(
    await destinations
      .locator("option")
      .getByText(garden.name, { exact: true })
      .count(),
    0,
  );
  await destinations.selectOption(living.id);
  await expansion.getByRole("button", { name: "新增航路" }).click();
  await expansion.waitFor({ state: "hidden" });
  await page.getByText("已新增双向航路。", { exact: true }).waitFor();
  const connectedWorld = await readWorld();
  assert.equal(
    await page.locator(".astral-routes .astral-route").count(),
    routeCount(visibleEdges) + 2,
  );
  assert.equal(connectedWorld.places.length, expanded.places.length);
  for (const edge of [
    { from: newIsland.id, to: living.id },
    { from: living.id, to: newIsland.id },
  ])
    assert.ok(
      connectedWorld.edges.some(
        ({ from, to }) => from === edge.from && to === edge.to,
      ),
    );
  for (const [index, name] of ["风铃岛", "云杉岛"].entries())
    saveAstralTopology(runtime, {
      action: "create-island",
      requestId: "10000000-0000-4000-8000-00000000000" + index,
      name,
      from: garden.id,
    });
  await page.evaluate(() => window.pollAstralWorld());
  const fresh = await readWorld();
  const islandIds = fresh.places.filter(({ kind }) => kind === "island");
  assert.equal(islandIds.length, 3);
  const styles = await page
    .locator(".astral-island svg.astral-scene")
    .evaluateAll(
      (nodes, ids) =>
        nodes
          .filter((node) =>
            ids.includes(node.closest("button").dataset.placeId),
          )
          .map((node) =>
            JSON.stringify([
              node.querySelector(":scope > use").getAttribute("href"),
              node.style.cssText,
              Array.from(
                node.querySelectorAll("[data-ref]"),
                (part) => part.dataset.ref,
              ),
            ]),
          ),
      islandIds.map(({ id }) => id),
    );
  assert.equal(styles.length, 3);
  assert.equal(new Set(styles).size, 3);
  const afterRemoteExpansion = await islandPositions();
  for (const [id, point] of Object.entries(originalPositions))
    assert.deepEqual(afterRemoteExpansion[id], point);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole("button", { name: "全局" }).click();
  await capture(page, "1.5-three-expansion-islands");

  now += 9 * 60 * 60 * 1000;
  runtime.syncGaia();
  await expand.click();
  const initialBlueprint = expansion.getByLabel("初始图纸");
  assert.equal(await initialBlueprint.inputValue(), "");
  await initialBlueprint.selectOption({ label: "潮汐市集" });
  await expansion.getByRole("textbox", { name: "岛屿名称" }).fill("潮汐样板岛");
  await expansion.getByLabel("相连的公共岛屿").selectOption(garden.id);
  await appendIsland.click();
  await page.locator("#astral-place .astral-pixel-scene canvas").waitFor();
  const marketWorld = await readWorld();
  const market = marketWorld.places.find(({ name }) => name === "潮汐样板岛");
  assert.equal(
    new URL(page.url()).hash,
    "#place/" + encodeURIComponent(market.id),
  );
  assert.equal(market.blueprintRevision, 1);
  for (const [from, to] of [
    [garden.id, market.id],
    [market.id, garden.id],
  ])
    assert.equal(
      marketWorld.edges.find((edge) => edge.from === from && edge.to === to)
        .route.kind,
      "stone-path",
    );
  for (const id of ["seed-keeper", "pastry-chef", "tea-host"]) {
    const npc = page.locator(
      `#astral-place .astral-pixel-residents [data-npc-id="${id}"]`,
    );
    await npc.click();
    const card = page.locator(".astral-npc-card");
    await card.waitFor();
    await card.getByRole("heading", { name: "今日行踪" }).waitFor();
    await card.getByRole("heading", { name: "街坊小签" }).waitFor();
    if (id === "tea-host") {
      assert.equal(
        await card.locator("[data-npc-operation=reserve]").count(),
        0,
      );
      await card.getByRole("button", { name: "搭话", exact: true }).click();
      await card
        .getByRole("status")
        .getByText(/壶里的茶还热着/)
        .waitFor();
      await card.getByText("在避雨茶摊打过招呼。", { exact: true }).waitFor();
      const adapter = runtime.backendConnections.adapter(
        runtime.agent("agent-0"),
      );
      adapter.config = { type: "openai", model: "fixture-model" };
      const calls = [];
      const delayed = {
        entered: Promise.withResolvers(),
        finish: Promise.withResolvers(),
      };
      adapter.request = async (_path, { body }) => {
        const { words } = JSON.parse(body.messages[1].content);
        calls.push(words);
        if (words === "这句会晚到") {
          delayed.entered.resolve();
          await delayed.finish.promise;
        }
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  type: "say",
                  text: words
                    ? "茶摊听见了：" + words
                    : "檐下有张空凳子，进来坐。",
                }),
              },
            },
          ],
        };
      };
      const field = card.getByRole("textbox", { name: "想说的话" });
      const talk = card.getByRole("button", { name: "搭话", exact: true });
      await field.focus();
      assert.equal(calls.length, 0);
      await talk.click();
      await card
        .getByRole("status")
        .getByText("檐下有张空凳子，进来坐。")
        .waitFor();
      const cleared = [];
      for (const closeFirst of [true, false]) {
        await field.fill("这句草稿先放一放");
        if (closeFirst)
          await card.getByRole("button", { name: "关闭常驻角色卡" }).click();
        await npc.click();
        const visible = await field.inputValue();
        await talk.click();
        await card
          .getByRole("status")
          .getByText("檐下有张空凳子，进来坐。")
          .waitFor();
        cleared.push({ closeFirst, visible, words: calls.at(-1) });
      }
      assert.deepEqual(cleared, [
        { closeFirst: true, visible: "", words: "" },
        { closeFirst: false, visible: "", words: "" },
      ]);
      await field.fill("请问今天泡的什么茶？");
      await page.evaluate(() => window.pollAstralWorld());
      const visible = await field.inputValue();
      assert.equal(visible, "请问今天泡的什么茶？");
      assert.deepEqual(calls, ["", "", ""]);
      await talk.click();
      await card
        .getByRole("status")
        .getByText("茶摊听见了：请问今天泡的什么茶？")
        .waitFor();
      assert.equal(calls.at(-1), visible);
      assert.doesNotMatch(
        await card.textContent(),
        /檐下有张空凳子|壶里的茶还热着/,
      );
      await card.scrollIntoViewIfNeeded();
      await capture(page, "wave1-tea-host-card");
      await field.fill("这句会晚到");
      await talk.click();
      await delayed.entered.promise;
      const left = page.waitForResponse(
        (response) =>
          response.url().endsWith("/api/gaia/astral-npc-visit") &&
          response.request().method() === "DELETE",
      );
      try {
        await page
          .locator("#astral-place")
          .getByRole("link", { name: "返回星图" })
          .click();
        assert.ok((await left).ok());
      } finally {
        delayed.finish.resolve();
      }
      await page.goto(
        base + "/home-space/#place/" + encodeURIComponent(market.id),
      );
      await page
        .locator(
          '#astral-place .astral-pixel-residents [data-npc-id="tea-host"]',
        )
        .click();
      assert.doesNotMatch(
        await card.textContent(),
        /这句会晚到|请问今天泡的什么茶/,
      );
      assert.deepEqual(calls, [
        "",
        "",
        "",
        "请问今天泡的什么茶？",
        "这句会晚到",
      ]);
    }
    await card.getByRole("button", { name: "关闭常驻角色卡" }).click();
  }
  await capture(page, "built-in-market-first-open");
  const note = "合成茶摊黑板正文";
  const result = adminAstralDiy(runtime, {
    placeId: market.id,
    command: {
      action: "astral.diy",
      operation: "write",
      target: "tea-stall",
      text: note,
      requestId: "fixture-macro-blackboard",
      expectedRevision: 1,
    },
  });
  assert.equal(result.status, "succeeded");
  const sign = adminAstralDiy(runtime, {
    placeId: market.id,
    command: {
      action: "astral.diy",
      operation: "place",
      kind: "wood-sign",
      at: "path",
      requestId: "fixture-wave1-wood-sign",
      expectedRevision: 2,
    },
  });
  assert.equal(sign.status, "succeeded");
  await page.evaluate(() => window.pollAstralWorld());
  const teaBoard = page
    .locator("#astral-place [data-blackboard]")
    .filter({ hasText: "街坊小事" });
  await teaBoard.getByRole("heading", { name: "手写留言" }).waitFor();
  await teaBoard.getByText(new RegExp(note)).waitFor();
  await teaBoard
    .locator("[data-astral-tea-news]")
    .getByText(/新木牌/)
    .waitFor();
  assert.doesNotMatch(
    await teaBoard.locator("[data-astral-tea-news]").textContent(),
    new RegExp(note),
  );
  assert.equal(
    await teaBoard.locator("[data-astral-tea-news]").textContent(),
    "岛上刚挂了一块新木牌。",
  );
  await capture(page, "wave1-tea-stall-blackboard");
  const { places: currentPlaces, atmosphere } = await readWorld();
  const fromServer = currentPlaces.find(({ id }) => id === market.id);
  assert.ok(fromServer.npcs.length && fromServer.shops.length);
  assert.match(JSON.stringify(fromServer.surfaces), new RegExp(note));
  await page.goto(base + "/home-space/#world");
  await page.reload();
  const marketMap = distant(market.id);
  const thumbnail = marketMap.locator("canvas");
  await thumbnail.waitFor();
  assert.equal(
    await marketMap.locator("[data-npc-id], .astral-shop-sign").count(),
    0,
  );
  assert.doesNotMatch(await marketMap.textContent(), new RegExp(note));
  assert.deepEqual(
    await thumbnail.evaluate(
      async (node, { place, phase }) => {
        const { renderAstralScene } =
          await import("/home-space/astral-scene.mjs");
        const art = renderAstralScene(
          {
            kind: place.kind,
            name: place.name,
            blueprint: place.blueprint,
            marketActive: true,
            dayPhase: phase,
            season: { id: place.season.id },
            tide: place.tide,
            sky: place.sky,
            weather: place.weather,
            growth: place.growth.map(({ kind, at }) => ({ kind, at })),
          },
          { preview: true, shared: true },
        );
        const expected = art.querySelector("canvas").toDataURL();
        const withDetails = renderAstralScene(
          { ...place, dayPhase: phase },
          { preview: true, shared: true },
        );
        return [
          node.toDataURL() === expected,
          withDetails.querySelector("canvas").toDataURL() !== expected,
        ];
      },
      { place: fromServer, phase: atmosphere.dayPhase },
    ),
    [true, true],
  );
  await capture(page, "main-map-tide-market");

  const deskWorld = runtime.gaia.publicWorld();
  deskWorld.publishAdministratorSpeech(
    { requestId: "browser-desk-note", text: "合成桌边便签" },
    () => {},
  );
  await page.goto(base + "/home-space/#place/admin-room");
  await page.reload();
  await page.getByRole("button", { name: "打开现场对话" }).click();
  const floating = page.locator("#astral-chat-window");
  const firstMessage = floating.getByText("合成桌边便签");
  await firstMessage.waitFor();
  const existingMessage = await firstMessage.elementHandle();
  const draft = floating.getByRole("textbox", { name: "管理员发言" });
  await draft.fill("本地草稿");
  const draftNode = await draft.elementHandle();
  const roomScene = await page
    .locator("#astral-place .astral-stage > svg")
    .elementHandle();
  deskWorld.publishAdministratorSpeech(
    { requestId: "browser-desk-note-new", text: "新增合成便签" },
    () => {},
  );
  await floating.getByText("新增合成便签").waitFor();
  assert.equal(
    await firstMessage.evaluate((node, old) => node === old, existingMessage),
    true,
  );
  assert.equal(await roomScene.evaluate((node) => node.isConnected), true);
  assert.equal(
    await draftNode.evaluate((node) => node === document.activeElement),
    true,
  );
  assert.equal(await draft.inputValue(), "本地草稿");
  assert.deepEqual(errors, []);
});

test("public design protects drafts, reconciles concurrent changes and restores keyboard focus", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const { runtime } = fixture(t);
  const token = "test-admin-token-placeholder";
  const app = createServer({ runtime, token });
  const base = "http://127.0.0.1:" + (await app.listen());
  t.after(() => app.close());

  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
  await page.addInitScript((admin) => {
    sessionStorage.setItem("qq-unified-token", admin);
    let hidden = false;
    Object.defineProperty(document, "hidden", { get: () => hidden });
    window.setHiddenForTest = (value) => {
      hidden = value;
      document.dispatchEvent(new Event("visibilitychange"));
    };
  }, token);
  await page.goto(base + "/home-space/#place/living");
  const launcher = page.getByRole("button", { name: "编辑星屿图纸" });
  const dialog = page.getByRole("dialog", { name: "星屿图纸" });
  const field = dialog.getByRole("textbox");
  const save = dialog.getByRole("button", { name: "保存图纸" });
  const preview = dialog.getByRole("button", { name: "预览图纸" });
  const status = dialog.getByRole("status");
  const draft = {
    version: 1,
    base: "meadow",
    palette: {},
    definitions: [],
    objects: [],
    anchors: [],
  };
  await launcher.click();
  await field.fill(JSON.stringify(draft));
  page.once("dialog", (prompt) => prompt.dismiss());
  await page.keyboard.press("Escape");
  assert.equal(await field.inputValue(), JSON.stringify(draft));
  page.once("dialog", (prompt) => prompt.dismiss());
  await page.evaluate(() => {
    window.location.hash = "#world";
  });
  await page.waitForFunction(() => window.location.hash === "#place/living");
  assert.equal(await field.inputValue(), JSON.stringify(draft));
  await page.clock.install();
  const originalField = await field.elementHandle();
  await page.evaluate(() => window.setHiddenForTest(true));
  await page.clock.fastForward(30_000);
  assert.equal(await page.locator("#astral-place").isVisible(), true);
  assert.equal(await dialog.isVisible(), true);
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/gaia/astral-world")),
    page.evaluate(() => window.setHiddenForTest(false)),
  ]);
  assert.equal(await field.inputValue(), JSON.stringify(draft));
  assert.equal(await originalField.evaluate((node) => node.isConnected), true);

  const tooLarge = {
    ...draft,
    definitions: [
      {
        id: "dense",
        parts: Array.from({ length: 54 }, () => ({
          shape: "path",
          fill: "#aabbcc",
          d: [["M", 0, 0], ...Array.from({ length: 127 }, () => ["L", 0, 0])],
        })),
      },
    ],
  };
  const tooLargeResponse = await fetch(base + "/api/gaia/astral-blueprint", {
    method: "PUT",
    headers: { "x-admin-token": token, "content-type": "application/json" },
    body: JSON.stringify({
      placeId: "living",
      expectedRevision: 0,
      requestId: crypto.randomUUID(),
      blueprint: tooLarge,
    }),
  });
  assert.equal(tooLargeResponse.status, 400);
  assert.equal((await tooLargeResponse.json()).error, "HOME_SCENE_INVALID");
  await field.fill(JSON.stringify(tooLarge));
  await preview.click();
  assert.match(await status.textContent(), /64,000 字节/);
  await save.click();
  assert.match(await status.textContent(), /64,000 字节/);
  await field.fill(JSON.stringify(draft));

  const concurrent = await fetch(base + "/api/gaia/astral-blueprint", {
    method: "PUT",
    headers: { "x-admin-token": token, "content-type": "application/json" },
    body: JSON.stringify({
      placeId: "living",
      expectedRevision: 0,
      requestId: crypto.randomUUID(),
      blueprint: { ...draft, base: "cottage" },
    }),
  });
  assert.equal(concurrent.status, 200);
  const conflictResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/gaia/astral-blueprint") &&
      response.request().method() === "PUT",
  );
  await save.click();
  assert.equal((await conflictResponse).status(), 409);
  const reload = dialog.getByRole("button", { name: "重新读取当前版本" });
  await reload.waitFor();
  await reload.click();
  await dialog.getByText("当前已保存的图纸").click();
  assert.match(await dialog.locator("pre").textContent(), /cottage/);
  assert.equal(await field.inputValue(), JSON.stringify(draft));
  await save.click();
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() =>
    document
      .querySelector("#astral-announcement")
      .textContent.includes("已保存星屿图纸"),
  );
  assert.equal(
    await launcher.evaluate((element) => element === document.activeElement),
    true,
  );

  await launcher.click();
  await field.fill("one-login-draft");
  await page.evaluate(() => {
    window.setHiddenForTest(true);
    sessionStorage.removeItem("qq-unified-token");
    window.setHiddenForTest(false);
  });
  await page.getByRole("link", { name: "前往管理台登录" }).waitFor();
  assert.equal(await page.locator(".astral-design").count(), 0);
  await page.evaluate((admin) => {
    sessionStorage.setItem("qq-unified-token", admin);
    window.setHiddenForTest(false);
  }, token);
  await launcher.click();
  assert.doesNotMatch(await field.inputValue(), /one-login-draft/);
  await dialog.getByRole("button", { name: "关闭" }).click();
  const island = saveAstralTopology(runtime, {
    action: "create-island",
    from: "living",
    name: "外观测试岛",
    requestId: crypto.randomUUID(),
  }).placeId;
  await page.goto(base + "/home-space/#place/" + encodeURIComponent(island));
  await launcher.click();
  const invalid = { ...draft, skins: { "invented-skin": "wood-bench" } };
  await field.fill(JSON.stringify(invalid));
  await preview.click();
  assert.match(await status.textContent(), /未知的家具 ID、作物 ID 或设施种类/);
  const put = (blueprint) =>
    fetch(base + "/api/gaia/astral-blueprint", {
      method: "PUT",
      headers: { "x-admin-token": token, "content-type": "application/json" },
      body: JSON.stringify({
        placeId: island,
        requestId: crypto.randomUUID(),
        expectedRevision: 0,
        blueprint,
      }),
    });
  assert.equal((await put(invalid)).status, 400);
  const valid = { ...draft, skins: { bench: "wood-bench" } };
  await field.fill(JSON.stringify(valid));
  await preview.click();
  await status.filter({ hasText: "预览已更新。" }).waitFor();
  assert.equal((await put(valid)).status, 200);
});

test("root login opens Astral World and the explicit console survives history and deep links", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const cfg = config(1);
  cfg.mode = "isolated";
  const { runtime } = fixture(t, { cfg });
  runtime.initializeRuntime();
  const token = "synthetic-astral-root-login";
  const server = createServer({ runtime, token });
  const base = "http://127.0.0.1:" + (await server.listen());
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: "reduce" });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto(base + "/");
  await page.locator("#token").fill("incorrect-astral-login");
  await page.locator("#login-button").click();
  await page.getByText(/令牌不正确/).waitFor();
  assert.equal(page.url(), base + "/");
  await page.locator("#token").fill(token);
  await page.locator("#token").press("Enter");
  await page.waitForURL(base + "/home-space/");
  await page.locator("#astral-world").waitFor();

  await page.reload();
  await page.getByRole("link", { name: "管理台", exact: true }).click();
  await page.locator("#content").waitFor();
  assert.equal(page.url(), base + "/?view=overview");
  await page.locator('[data-section="links"]').click();
  await page.waitForURL(base + "/?view=links");
  await page.locator('[data-section="home"]').click();
  await page.waitForURL(base + "/?view=overview");
  await page.reload();
  await page.locator("#content").waitFor();
  assert.equal(page.url(), base + "/?view=overview");
  await page.goBack();
  await page.waitForURL(base + "/?view=links");
  await page.goForward();
  await page.waitForURL(base + "/?view=overview");

  await page.goto(base + "/");
  await page.waitForURL(base + "/home-space/");
  await page.goto(base + "/home-space/#place/living");
  await page.getByRole("button", { name: "打开参观小册" }).click();
  const guide = page.getByRole("dialog", { name: "参观小册" });
  await guide.waitFor();
  assert.equal(new URL(page.url()).hash, "#place/living");
  await guide.getByRole("button", { name: "返回当前场景" }).click();
  await page.waitForFunction(
    () => document.activeElement.dataset.astralFacility === "guide",
  );
  await page.goto(base + "/home-space/?open=guide");
  await page
    .locator("#astral-reader")
    .getByRole("heading", { name: "参观小册" })
    .waitFor();
  assert.equal(new URL(page.url()).hash, "#place/living");

  const deep = await browser.newPage();
  await deep.goto(base + "/home-space/");
  await deep.getByRole("link", { name: "前往管理台登录" }).click();
  assert.equal(deep.url(), base + "/?view=overview");
  await deep.goto(base + "/?view=links");
  await deep.locator("#token").fill(token);
  await deep.locator("#login-button").click();
  await deep.locator("#content").waitFor();
  assert.equal(deep.url(), base + "/?view=links");
  assert.deepEqual(errors, []);
});

test("world and facility projections retain the open draft during interruption and clear it on expiry or authorization loss", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const cfg = config(2);
  cfg.gaia = { avatarRoles: ["agent-0", "agent-1"] };
  cfg.agents[0].subject.enabled = true;
  cfg.agents[0].home = { enabled: true, publishing: true, maxWritesPerDay: 20 };
  const { runtime } = fixture(t, { cfg });
  runtime.syncGaia();
  runtime.gaia.worldFor("agent-0");
  const actor = actorContext(runtime, "agent-0", "@subject");
  const room = await runtime.executeTool(actor, "room_read", {});
  await runtime.executeTool(actor, "room_publish", {
    slot: "intro",
    identityGeneration: room.identityGeneration,
    expectedItemRevision: room.items.find(({ slot }) => slot === "intro")
      .itemRevision,
    requestId: "publish-intro-fixture",
    title: "约好一起看海",
    body: "合成验收正文。\n".repeat(60),
    source: "original-text",
  });
  const token = "test-admin-token-placeholder";
  const app = createServer({ runtime, token });
  const base = `http://127.0.0.1:${await app.listen()}`;
  t.after(() => app.close());
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());

  for (const variant of [
    {
      endpoint: "/api/gaia/astral-world",
      hash: "#place/living",
      view: "#astral-place",
      draft: "textarea[aria-label='星屿图纸 JSON']",
      launcher: "编辑星屿图纸",
      status: "#astral-status",
      denied: 401,
    },
    {
      endpoint: "/api/gaia/astral-world",
      hash: "#place/living",
      view: "#astral-place",
      draft: "#astral-editor [data-home-editor=palette]",
      launcher: "布置空间",
      status: "#astral-status",
      denied: 403,
    },
  ]) {
    const page = await browser.newPage({
      viewport: { width: 420, height: 620 },
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(8000);
    await page.clock.install();
    await page.addInitScript((admin) => {
      sessionStorage.setItem("qq-unified-token", admin);
      window.jsonFailures = 0;
      const report = console.error.bind(console);
      console.error = (error) => {
        if (error instanceof SyntaxError) window.jsonFailures++;
        if (error.message === "fixture render failed")
          window.renderFailureStack = error.stack;
        report(error);
      };
      let hidden = false;
      Object.defineProperty(document, "hidden", { get: () => hidden });
      window.visibilityForTest = (value) => {
        hidden = value;
        document.dispatchEvent(new Event("visibilitychange"));
      };
    }, token);
    let network = "online";
    let checks = 0;
    const matches = (url) => url.pathname === variant.endpoint;
    await page.route(matches, async (route) => {
      checks++;
      if (network === "offline") await route.abort("internetdisconnected");
      else if (network === "invalid-json")
        await route.fulfill({
          status: 200,
          body: "{",
          contentType: "application/json",
        });
      else if (network === "render-change") {
        const headers = route.request().headers();
        delete headers["if-none-match"];
        const response = await route.fetch({ headers });
        const world = await response.json();
        world.places.find(({ id }) => id === "living").description =
          "触发重绘的合成变更";
        const responseHeaders = response.headers();
        delete responseHeaders.etag;
        await route.fulfill({
          response,
          headers: responseHeaders,
          json: world,
        });
      } else if (network === "denied")
        await route.fulfill({
          status: variant.denied,
          json: { error: "UNAUTHORIZED" },
        });
      else await route.continue();
    });
    await page.goto(base + "/home-space/" + variant.hash);
    const view = page.locator(variant.view);
    await view.waitFor();
    const launch = page.getByRole("button", {
      name: variant.launcher,
      exact: true,
    });
    await launch.click();
    const field = page.locator(variant.draft);
    const draftText = variant.denied === 401 ? "本地草稿" : "rose";
    if (variant.denied === 401) await field.fill(draftText);
    else await field.selectOption(draftText);
    await page.evaluate(() => window.scrollTo(0, 75));
    const scroll = await page.evaluate(() => window.scrollY);
    const element = await field.elementHandle();

    const count = checks;
    await page.evaluate(() => window.visibilityForTest(true));
    await page.clock.fastForward(120_000);
    assert.equal(checks, count);
    assert.equal(await element.evaluate((node) => node.isConnected), true);
    await Promise.all([
      page.waitForResponse((response) => matches(new URL(response.url()))),
      page.evaluate(() => window.visibilityForTest(false)),
    ]);
    assert.equal(await field.inputValue(), draftText);

    const notice = page.locator(".home-connection-notice");
    const errors = [];
    page.on("console", (event) => {
      if (event.type() === "error") errors.push(event.text());
    });
    network = "invalid-json";
    for (let index = 0; index < 3; index++) {
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await page.waitForFunction((amount) => {
        return window.jsonFailures >= amount;
      }, index + 1);
    }
    assert.equal(
      errors.filter((message) => message.includes("SyntaxError")).length,
      3,
    );
    assert.equal(await element.evaluate((node) => node.isConnected), true);
    assert.equal(await view.isVisible(), true);

    if (variant.denied === 401) {
      const originalHeading = await view.locator("h1").elementHandle();
      network = "render-change";
      await page.evaluate(() => {
        const place = document.getElementById("astral-place");
        place.replaceChildren = () => {
          delete place.replaceChildren;
          throw new TypeError("fixture render failed");
        };
        window.dispatchEvent(new Event("online"));
      });
      await notice.getByText(/fixture render failed/).waitFor();
      assert.match(
        await page.evaluate(() => window.renderFailureStack),
        /TypeError: fixture render failed[\s\S]*renderPlace/,
      );
      assert.equal(
        await originalHeading.evaluate((node) => node.isConnected),
        true,
      );
      assert.equal(await view.isVisible(), true);
      await capture(page, "7.2-render-error-keeps-view");
    }

    network = "offline";
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await notice.getByText(/连接不稳/).waitFor();
    assert.equal(await view.isVisible(), true);
    assert.equal(await field.inputValue(), draftText);
    if (variant.denied === 401)
      await capture(page, "1.2-short-interruption-with-draft");

    for (let index = 0; index < 2; index++) {
      const failed = page.waitForEvent("requestfailed", {
        predicate: (request) => matches(new URL(request.url())),
      });
      await page.clock.runFor(10_001);
      await failed;
    }
    await notice.getByText(/已暂时隐藏页面/).waitFor();
    await view.waitFor({ state: "hidden" });
    assert.equal(await element.evaluate((node) => node.isConnected), true);

    network = "online";
    await notice.getByRole("button", { name: "重试" }).click();
    await notice.waitFor({ state: "hidden" });
    assert.equal(await view.isVisible(), true);
    assert.equal(await field.inputValue(), draftText);
    assert.equal(new URL(page.url()).hash, variant.hash);
    assert.equal(await page.evaluate(() => window.scrollY), scroll);

    network = "denied";
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page
      .locator(variant.status)
      .getByText(/登录已失效/)
      .waitFor();
    await view.waitFor({ state: "hidden" });

    if (variant.denied === 401) {
      network = "online";
      const response = await fetch(base + variant.endpoint, {
        headers: { "x-admin-token": token },
      });
      const ownedRoom = (await response.json()).places.find(
        ({ ownerAgentId }) => ownerAgentId === "agent-0",
      );
      await page.goto("about:blank");
      await page.goto(
        base + "/home-space/#place/" + encodeURIComponent(ownedRoom.id),
      );
      await page.getByRole("button", { name: "查看介绍卡" }).click();
      const body = page.getByText(/合成验收正文/);
      const text = await body.elementHandle();
      const scroll = await text.evaluate((node) => {
        const scroller = node.closest("dialog");
        scroller.scrollTop = 75;
        return scroller.scrollTop;
      });
      assert.ok(scroll > 0);
      await page.evaluate(() => window.visibilityForTest(true));
      await page.clock.fastForward(120_000);
      assert.equal(await text.evaluate((node) => node.isConnected), true);
      await Promise.all([
        page.waitForResponse((response) => matches(new URL(response.url()))),
        page.evaluate(() => window.visibilityForTest(false)),
      ]);
      assert.equal(
        await text.evaluate((node) => node.closest("dialog").scrollTop),
        scroll,
      );
      await capture(page, "7.1-content-after-foreground");
    }
    await page.close();
  }
});

test("a cold facility retries at the same URL after Chromium comes back online", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const cfg = config(1);
  cfg.gaia = { avatarRoles: ["agent-0"] };
  const { runtime } = fixture(t, { cfg });
  runtime.syncGaia();
  runtime.gaia.worldFor("agent-0");
  const token = "test-admin-token-placeholder";
  const app = createServer({ runtime, token });
  const base = `http://127.0.0.1:${await app.listen()}`;
  t.after(() => app.close());
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());

  const context = await browser.newContext({
    viewport: { width: 1150, height: 840 },
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  await page.addInitScript((admin) => {
    sessionStorage.setItem("qq-unified-token", admin);
  }, token);
  page.setDefaultTimeout(8000);
  const requests = [];
  const errors = [];
  const navigations = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/home-space/astral-facility.mjs")
      requests.push(url.href);
  });
  page.on("pageerror", ({ message }) => errors.push(message));
  await page.goto(base + "/home-space/#place/living");
  page.on("framenavigated", (frame) => navigations.push(frame.url()));
  const open = page.getByRole("button", { name: "打开留言板", exact: true });
  await open.waitFor();
  await context.setOffline(true);
  assert.equal(await page.evaluate(() => navigator.onLine), false);
  await open.click();
  const notice = page.locator("[data-astral-facility-feedback]");
  await notice.getByText(/暂时无法打开场所功能/).waitFor();
  await open.click();
  await notice.getByRole("button", { name: "重试" }).waitFor();
  assert.equal(await notice.getByRole("button", { name: "重试" }).count(), 1);
  await page.evaluate(() => {
    window.location.hash = "#world";
  });
  await page.locator("#astral-world").waitFor();
  await page.evaluate(() => {
    window.location.hash = "#place/living";
  });
  await open.click();
  await notice.getByText(/暂时无法打开场所功能/).waitFor();
  navigations.length = 0;
  await capture(page, "1.6-facility-retry");
  const offlineRequests = requests.length;
  await context.setOffline(false);
  await notice.getByRole("button", { name: "重试", exact: true }).click();
  await page.getByRole("dialog", { name: "客厅留言板" }).waitFor();
  assert.equal(requests.length, offlineRequests + 1);
  assert.ok(
    requests.every((url) => url === base + "/home-space/astral-facility.mjs"),
  );
  await capture(page, "7.4-facility-after-retry");
  assert.deepEqual(navigations, []);
  assert.deepEqual(errors, []);
  await context.close();
});

test("20 Astral previews share stock definitions and keep their own colors and exportable geometry", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const { runtime } = fixture(t, { cfg: config(0) });
  const token = "test-admin-token-placeholder";
  const server = createServer({ runtime, token });
  const base = "http://127.0.0.1:" + (await server.listen());
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  page.setDefaultTimeout(8000);
  await page.addInitScript((admin) => {
    sessionStorage.setItem("qq-unified-token", admin);
  }, token);
  let count = 1;
  const colors = ["#6aabb9", "#996bb8", "#e06849"];
  const fixturePlace = (index) => ({
    id: "island:fixture-" + index,
    kind: "island",
    mapSlot: index,
    name: "合成星屿 " + (index + 1),
    canDesign: true,
    blueprintRevision: 1,
    residents: [],
    facilities: [],
    blueprint: {
      version: 1,
      base: "meadow",
      palette: { grass: colors[index % 2] },
      definitions: [],
      anchors: [],
      objects: [{ id: "tree", ref: "tree", name: "合成树", at: [1.6, 2.7] }],
    },
  });
  await page.route("**/api/gaia/astral-world", (route) =>
    route.fulfill({
      json: {
        worldId: "synthetic-shared-sprite",
        entryPlaceId: null,
        homeRooms: [],
        places: Array.from({ length: count }, (_, index) =>
          fixturePlace(index),
        ),
        edges: [],
      },
    }),
  );
  await page.goto(base + "/home-space/");
  await page.locator("#astral-world").waitFor();
  const stock = page.locator(".astral-library defs *");
  const initialDefinitions = await stock.count();
  assert.ok(initialDefinitions > 0);
  count = 20;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  const scene = page.locator("#astral-plane .astral-island > svg");
  await scene.nth(19).waitFor();
  assert.equal(await stock.count(), initialDefinitions);
  assert.equal(await page.locator("#astral-plane defs").count(), 0);
  assert.equal(
    await scene.nth(0).locator(":scope > use").getAttribute("href"),
    await scene.nth(1).locator(":scope > use").getAttribute("href"),
  );

  const exported = await browser.newPage();
  async function hasGrass(locator, hex) {
    const png = (await locator.screenshot()).toString("base64");
    return exported.evaluate(
      async ({ png, hex }) => {
        const bytes = Uint8Array.from(window.atob(png), (character) =>
          character.charCodeAt(0),
        );
        const image = await window.createImageBitmap(
          new window.Blob([bytes], { type: "image/png" }),
        );
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(image, 0, 0);
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        const color = Number.parseInt(hex.slice(1), 16);
        let matches = 0;
        for (let index = 0; index < pixels.length; index += 4)
          if (
            ((pixels[index] << 16) |
              (pixels[index + 1] << 8) |
              pixels[index + 2]) ===
            color
          )
            matches++;
        return matches > 10;
      },
      { png, hex },
    );
  }
  await page.getByRole("button", { name: "全局" }).click();
  assert.equal(await hasGrass(scene.nth(0), colors[0]), true);
  assert.equal(await hasGrass(scene.nth(1), colors[1]), true);
  await scene
    .nth(0)
    .evaluate(
      (svg, grass) => svg.style.setProperty("--astral-grass", grass),
      colors[2],
    );
  assert.equal(await hasGrass(scene.nth(0), colors[2]), true);
  assert.equal(await hasGrass(scene.nth(1), colors[1]), true);
  await capture(page, "3.3-shared-palette");

  const standalone = await page.evaluate(async (place) => {
    const { renderAstralScene } = await import("/home-space/astral-scene.mjs");
    return new window.XMLSerializer().serializeToString(
      renderAstralScene(place, { preview: true }),
    );
  }, fixturePlace(0));
  await exported.setContent(standalone);
  assert.equal(await exported.locator(".astral-library").count(), 0);
  assert.equal(
    await exported.locator("svg defs *").count(),
    initialDefinitions,
  );
  assert.equal(await hasGrass(exported.locator("svg"), colors[0]), true);
});

test("Astral World supports mobile gestures, keyboard island navigation and projection feedback", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const cfg = config(2);
  cfg.gaia = { avatarRoles: ["agent-0", "agent-1"] };
  const { runtime } = fixture(t, { cfg });
  runtime.syncGaia();
  runtime.gaia.worldFor("agent-0");
  const token = "test-admin-token-placeholder";
  const app = createServer({ runtime, token, allowLive: true });
  const base = `http://127.0.0.1:${await app.listen()}`;
  t.after(() => app.close());
  const result = await fetch(base + "/api/gaia/astral-world", {
    headers: { "x-admin-token": token },
  });
  const graph = await result.json();
  const owner = graph.places.find(({ kind }) => kind === "room");
  owner.ownerStatus = "offline";

  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 375, height: 812 },
    isMobile: true,
    hasTouch: true,
    reducedMotion: "reduce",
  });
  await page.addInitScript((value) => {
    window.sessionStorage.setItem("qq-unified-token", value);
    const setTimeout = window.setTimeout.bind(window);
    window.setTimeout = (callback, delay, ...args) => {
      if (delay === 10_000) window.pollAstralWorld = callback;
      return setTimeout(callback, delay, ...args);
    };
  }, token);

  const request = Promise.withResolvers();
  t.after(() => request.resolve());
  let projection = graph;
  await page.route("**/api/gaia/astral-world", async (route) => {
    await request.promise;
    await route.fulfill({ json: projection });
  });
  await page.goto(base + "/home-space/", { waitUntil: "commit" });
  await page.locator('#astral-gate[aria-busy="true"]').waitFor();
  await page.getByText("正在读取世界…", { exact: true }).waitFor();
  request.resolve();
  await page.locator("#astral-world").waitFor();
  assert.equal(
    await page.locator("#astral-gate").getAttribute("aria-busy"),
    null,
  );

  const map = page.locator("#astral-map");
  const plane = page.locator("#astral-plane");
  const camera = () =>
    plane.evaluate((node) => {
      const transform = new window.DOMMatrixReadOnly(
        window.getComputedStyle(node).transform,
      );
      return [transform.a, transform.e, transform.f];
    });
  const box = await map.boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, points = [], timestamp) =>
    cdp.send("Input.dispatchTouchEvent", {
      type,
      timestamp,
      touchPoints: points.map(([x, y], id) => ({ x, y, id })),
    });
  async function tapAt(timestamp, point) {
    await touch("touchStart", [point], timestamp);
    await touch("touchEnd", [], timestamp + 0.02);
  }
  const [scale, left, top] = await camera();
  await touch("touchStart", [
    [x - 15, y],
    [x + 15, y],
  ]);
  await touch("touchMove", [
    [x - 42, y + 12],
    [x + 42, y + 12],
  ]);
  await touch("touchEnd");
  const [zoomed, nextLeft, nextTop] = await camera();
  assert.ok(zoomed > scale * 2, `zoom scaled from ${scale} to ${zoomed}`);
  assert.ok(
    Math.abs(
      (box.width / 2 - left) / scale - (box.width / 2 - nextLeft) / zoomed,
    ) < 1,
  );
  assert.ok(
    Math.abs(
      (box.height / 2 - top) / scale - (box.height / 2 + 12 - nextTop) / zoomed,
    ) < 1,
  );
  assert.equal(new URL(page.url()).hash, "");

  await page.getByRole("button", { name: "全局" }).click();
  const [fitted] = await camera();
  const blank = await map.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    for (let y = rect.top + 4; y < rect.bottom; y += 8)
      for (let x = rect.left + 4; x < rect.right; x += 8)
        if (document.elementFromPoint(x, y) === node) return [x, y];
  });
  assert.ok(blank);
  // CDP timestamps use epoch seconds so IPC delay cannot stretch the gesture.
  const tappedAt = Date.now() / 1000;
  await tapAt(tappedAt, blank);
  await tapAt(tappedAt + 0.1, blank);
  assert.ok((await camera())[0] > fitted, "double tap zooms");
  await page.getByRole("button", { name: "全局" }).click();
  await page.mouse.dblclick(...blank);
  assert.ok((await camera())[0] > fitted, "mouse double click zooms");
  await page.getByRole("button", { name: "全局" }).click();

  const first = await page
    .locator(".astral-island")
    .evaluateAll(
      (islands) =>
        islands.sort(
          (a, b) => parseFloat(a.style.left) - parseFloat(b.style.left),
        )[0].dataset.placeId,
    );
  await page.locator(`.astral-island[data-place-id="${first}"]`).focus();
  await page.keyboard.press("ArrowRight");
  const focused = await page.evaluate(
    () => document.activeElement.dataset.placeId,
  );
  assert.ok(focused && focused !== first);
  await page.keyboard.press("Enter");
  await page.locator("#astral-place h1:focus").waitFor();
  assert.equal(
    new URL(page.url()).hash,
    "#place/" + encodeURIComponent(focused),
  );
  await page.keyboard.press("Shift+Tab");
  await page.locator(".astral-back:focus").waitFor();
  await page.keyboard.press("Enter");
  await page.locator("#astral-world-title:focus").waitFor();

  const targets = [
    ".astral-header nav a",
    ".astral-console",
    ".astral-map-toolbar button",
    ".astral-list a",
    "#astral-home-directory summary",
  ];
  async function assertMobileTargets(selectors) {
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth),
      375,
    );
    const sizes = await page
      .locator(selectors.join(", "))
      .evaluateAll((nodes) =>
        nodes
          .filter((node) => node.getClientRects().length)
          .map((node) => [
            node.textContent.trim(),
            node.getBoundingClientRect().width,
            node.getBoundingClientRect().height,
          ]),
      );
    assert.ok(sizes.length > 0);
    for (const [label, width, height] of sizes)
      assert.ok(width >= 44 && height >= 44, `${label}: ${width}×${height}`);
  }
  await assertMobileTargets(targets);
  await capture(page, "5.2-mobile-star-map");
  const zoomOut = page.getByRole("button", { name: "缩小", exact: true });
  for (let count = 0; count < 8; count++) await zoomOut.click();
  await assertMobileTargets(["#astral-places a"]);

  await page
    .locator("#astral-places")
    .getByRole("link", { name: owner.name })
    .click();
  await page.getByText("房主离线", { exact: true }).waitFor();
  const room = page.locator("#astral-place .astral-scene");
  const originalRoom = await room.elementHandle();
  owner.ownerStatus = "paused";
  await page.evaluate(() => window.pollAstralWorld());
  await page.getByText("房主已暂停", { exact: true }).waitFor();
  assert.equal(
    await room.evaluate((node, original) => node === original, originalRoom),
    true,
  );
  await assertMobileTargets([
    ...targets,
    ".astral-back",
    ".astral-place-aside .astral-actions button",
  ]);
  await capture(page, "5.4-mobile-owner-paused");

  await page.getByRole("link", { name: "返回星图" }).click();
  projection = { ...graph, entryPlaceId: null, places: [], edges: [] };
  await page.evaluate(() => window.pollAstralWorld());
  await page.getByText(/世界暂时没有场所.*扩建世界/).waitFor();
  await page.getByRole("button", { name: "扩建世界" }).click();
  await page.getByRole("dialog", { name: "扩建世界" }).waitFor();
});
