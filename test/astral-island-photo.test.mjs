/* global document, window */
import { scopedCatalog } from "../src/tools/catalog.mjs";
import { fullTestTier } from "../scripts/lib/test-tier.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { saveAstralTopology } from "../src/gaia/astral-topology.mjs";
import { installWorldPack } from "../src/gaia/world-packs.mjs";
import {
  adminAstralDiy,
  astralCurrentPublicIsland,
  astralWorld,
  savePublicBlueprint,
} from "../src/gaia/astral-world.mjs";
import { homeSceneView } from "../src/home/scene-view.mjs";
import { drawAstralPhoto } from "../src/home/astral-photo.mjs";
import { assertHomeSceneMedia } from "../src/home/scene-media.mjs";
import { homeDefinitions } from "../src/tools/home.mjs";
import { mediaLease } from "../src/tools/media-lease.mjs";
import { MediaAssetStore } from "../src/multimodal/asset-store.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { context, config, fixture } from "./helpers.mjs";
import { astralDesignGuide } from "../public/home-space/astral-blueprint.mjs";
import { loadAstralContent } from "../src/gaia/astral-content.mjs";
import { createServer } from "../src/server.mjs";
import {
  sharedChromium,
  newTestPage,
  newTestContext,
} from "./fixtures/shared-chromium.mjs";
import { DAY, HOUR, defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { addGardenHarvest } from "../src/gaia/property-economy.mjs";
import { withImmediateTransaction } from "../src/core/sqlite-transaction.mjs";

const browserForTest = sharedChromium(test);

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);

function setup(t, count = 2, clock) {
  const cfg = config(count);
  cfg.gaia = { avatarRoles: cfg.agents.map(({ id }) => id) };
  for (const a of cfg.agents) {
    a.home.enabled = true;
    a.home.publishing = true;
    a.home.sceneView.enabled = true;
    a.subject.enabled = true;
    a.tools.push(
      ...GAIA_TOOLS,
      "room_scene_view",
      "media_list",
      "sticker_read",
    );
  }
  const f = fixture(t, { cfg, clock });
  f.runtime.media = new MediaAssetStore(path.join(f.root, "media"));
  f.runtime.initializeRuntime();
  const world = f.runtime.gaia.worldFor("agent-0");
  for (const id of cfg.gaia.avatarRoles.slice(1)) f.runtime.gaia.worldFor(id);
  const ctx = context(f.runtime, "agent-0");
  return { ...f, world, ctx };
}

async function act({ runtime, ctx }, action, target) {
  const view = await runtime.callTool(ctx, "gaia_observe", { detail: "full" });
  const command = view.availableActions.find(
    (entry) => entry.action === action && (!target || entry.target === target),
  );
  assert.ok(command, action + " " + (target ?? ""));
  const result = await runtime.callTool(ctx, "gaia_act", {
    ...command,
    requestId: randomUUID(),
  });
  assert.equal(result.status, "succeeded");
  return result;
}

function newIsland(runtime, name) {
  return saveAstralTopology(runtime, {
    action: "create-island",
    from: "garden",
    name,
    requestId: randomUUID(),
  }).placeId;
}

const args = { type: "current", style: "astral" };
const image = (result) => JSON.parse(result.content[0].text);

test("shared Chromium isolates test pages, cookies and storage", async (t) => {
  const browser = await browserForTest(t);
  if (!browser) return;
  const origin = "http://chromium-fixture.invalid";
  async function open(context) {
    await context.route(origin + "/", (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    const page = await context.newPage();
    await page.goto(origin);
    return page;
  }
  assert.deepEqual(browser.contexts(), []);
  const first = await newTestContext(t, browser);
  const page = await open(first);
  await page.evaluate(() => {
    document.cookie = "fixture=first";
    window.localStorage.setItem("fixture", "first");
    window.sessionStorage.setItem("fixture", "first");
  });
  assert.equal((await first.cookies(origin))[0].value, "first");
  await first.close();
  assert.equal(page.isClosed(), true);
  assert.deepEqual(browser.contexts(), []);
  const second = await newTestContext(t, browser);
  assert.deepEqual(second.pages(), []);
  const next = await open(second);
  assert.deepEqual(await second.cookies(origin), []);
  assert.deepEqual(
    await next.evaluate(() => [
      window.localStorage.getItem("fixture"),
      window.sessionStorage.getItem("fixture"),
    ]),
    [null, null],
  );
});

test(
  "Chromium fits the first island after polling an empty region",
  { timeout: 60_000, skip: !fullTestTier },
  async (t) => {
    const browser = await browserForTest(t);
    if (!browser) return;
    const { runtime } = setup(t, 2, () => new Date("2026-06-15T12:00:00Z"));
    runtime.home.garden.initialize(runtime.now(), defaultGardenSettings());
    const token = "test-admin-token-placeholder";
    const server = createServer({ runtime, token });
    const base = "http://127.0.0.1:" + (await server.listen()) + "/home-space/";
    t.after(() => server.close());
    const page = await newTestPage(t, browser, {
      viewport: { width: 1280, height: 560 },
      reducedMotion: "reduce",
    });
    await page.addInitScript(
      (value) => window.sessionStorage.setItem("qq-unified-token", value),
      token,
    );
    await page.clock.install();
    await page.goto(base);
    const map = page.locator("#astral-map");
    const plane = page.locator("#astral-plane");
    const matrix = () =>
      plane.evaluate((node) => {
        const transform = new window.DOMMatrixReadOnly(
          window.getComputedStyle(node).transform,
        );
        return { x: transform.e, y: transform.f, scale: transform.a };
      });
    const scope = page.locator(".astral-views");
    await scope.getByRole("button", { name: "小窝", exact: true }).click();
    const home = await matrix();
    for (let i = 0; i < 30; i++) await map.press("ArrowRight");
    assert.equal((await matrix()).x, home.x - 1500);
    const town = scope.getByRole("button", { name: "小镇", exact: true });
    await town.click();
    assert.equal(await plane.locator(".astral-island").count(), 0);

    const market = newIsland(runtime, "潮汐市集");
    const blueprint = structuredClone(
      loadAstralContent().blueprints.get("tide-market"),
    );
    const publish = (expectedRevision) =>
      savePublicBlueprint(runtime, {
        placeId: market,
        blueprint,
        expectedRevision,
        requestId: randomUUID(),
      });
    publish(0);
    await page.clock.fastForward(10_000);
    const island = plane.locator(`[data-place-id="${market}"]`);
    await island.waitFor({ state: "attached", timeout: 20_000 });
    assert.equal(await town.getAttribute("aria-pressed"), "true");
    assert.equal(await plane.locator(".astral-island").count(), 1);
    assert.equal(await page.locator("#astral-places a").count(), 1);
    const viewport = await map.boundingBox();
    const first = await island.boundingBox();
    assert.ok(
      first.x >= viewport.x &&
        first.y >= viewport.y &&
        first.x + first.width <= viewport.x + viewport.width &&
        first.y + first.height <= viewport.y + viewport.height,
      `First island ${JSON.stringify(first)} is outside ${JSON.stringify(viewport)}`,
    );
    const directory = process.env.XINGYU_SCREENSHOT_DIR;
    if (directory) {
      await mkdir(directory, { recursive: true });
      await page.screenshot({
        path: path.join(directory, "wave5-first-town-island.png"),
      });
    }

    const fitted = await matrix();
    await map.press("ArrowLeft");
    await map.press("-");
    const manual = await matrix();
    assert.ok(manual.x !== fitted.x && manual.scale < fitted.scale);
    const previous = await island.elementHandle();
    blueprint.objects[0].name = "轮询更新的市集摆件";
    publish(1);
    // A new blueprint revision rebuilds the island on the next page poll.
    await page.clock.fastForward(10_000);
    await page.waitForFunction((node) => !node.isConnected, previous, {
      timeout: 20_000,
    });
    assert.equal(await island.count(), 1);
    assert.deepEqual(await matrix(), manual);
  },
);

test(
  "Chromium refits a town that becomes empty between polls",
  { timeout: 90_000, skip: !fullTestTier },
  async (t) => {
    const browser = await browserForTest(t);
    if (!browser) return;
    const { runtime } = setup(t, 2, () => new Date("2026-06-15T12:00:00Z"));
    runtime.home.garden.initialize(runtime.now(), defaultGardenSettings());
    const blueprints = loadAstralContent().blueprints;
    const publish = (placeId, blueprint, expectedRevision) =>
      savePublicBlueprint(runtime, {
        placeId,
        blueprint,
        expectedRevision,
        requestId: randomUUID(),
      });
    const reef = newIsland(runtime, "测试观星礁");
    publish(reef, blueprints.get("stargazing-reef"), 0);
    const token = "test-admin-token-placeholder";
    const server = createServer({ runtime, token });
    const base = "http://127.0.0.1:" + (await server.listen()) + "/home-space/";
    t.after(() => server.close());
    const page = await newTestPage(t, browser, {
      viewport: { width: 1280, height: 560 },
      reducedMotion: "reduce",
    });
    await page.addInitScript(
      (value) => window.sessionStorage.setItem("qq-unified-token", value),
      token,
    );
    await page.clock.install();
    await page.goto(base);
    const map = page.locator("#astral-map");
    const plane = page.locator("#astral-plane");
    const islands = plane.locator(".astral-island");
    const camera = () => plane.evaluate((node) => node.style.transform);
    const town = page.locator('.astral-views [data-view="town"]');
    await town.click();
    assert.deepEqual(
      await islands.evaluateAll((nodes) =>
        nodes.map((node) => node.dataset.placeId),
      ),
      [reef],
    );
    const initiallyFitted = await camera();
    await map.press("ArrowRight");
    await map.press("-");
    const reefCamera = await camera();
    assert.notEqual(reefCamera, initiallyFitted);

    publish(reef, null, 1);
    await page.clock.fastForward(10_000);
    const empty = page.getByText("这个视角暂时没有场所。", { exact: true });
    await empty.waitFor({ timeout: 20_000 });
    assert.equal(await islands.count(), 0);
    assert.equal(await camera(), reefCamera);

    const emptyRoutes = await plane.locator(".astral-routes").elementHandle();
    const market = newIsland(runtime, "潮汐市集");
    // The second snapshot includes the new vector island, which is still outside town.
    await page.clock.fastForward(10_000);
    await page.waitForFunction((node) => !node.isConnected, emptyRoutes, {
      timeout: 20_000,
    });
    assert.equal(await empty.isVisible(), true);
    assert.equal(await islands.count(), 0);
    assert.equal(await camera(), reefCamera);

    const blueprint = structuredClone(blueprints.get("tide-market"));
    publish(market, blueprint, 0);
    await page.clock.fastForward(10_000);
    const island = plane.locator(`[data-place-id="${market}"]`);
    await island.waitFor({ state: "attached", timeout: 20_000 });
    assert.equal(await town.getAttribute("aria-pressed"), "true");
    assert.equal(await islands.count(), 1);
    const viewport = await map.boundingBox();
    const first = await island.boundingBox();
    const directory = process.env.XINGYU_SCREENSHOT_DIR;
    if (directory) {
      await mkdir(directory, { recursive: true });
      await page.screenshot({
        path: path.join(directory, "wave5-town-refilled.png"),
      });
    }
    assert.ok(
      first.x >= viewport.x &&
        first.y >= viewport.y &&
        first.x + first.width <= viewport.x + viewport.width &&
        first.y + first.height <= viewport.y + viewport.height,
      `Refilled town island ${JSON.stringify(first)} is outside ${JSON.stringify(viewport)}`,
    );

    const refitted = await camera();
    await map.press("ArrowLeft");
    await map.press("-");
    const manual = await camera();
    assert.notEqual(manual, refitted);
    const previous = await island.elementHandle();
    blueprint.objects[0].name = "持续小镇的摆件";
    publish(market, blueprint, 1);
    await page.clock.fastForward(10_000);
    await page.waitForFunction((node) => !node.isConnected, previous, {
      timeout: 20_000,
    });
    assert.equal(await islands.count(), 1);
    assert.deepEqual(await camera(), manual);
  },
);

test(
  "Wave 5 Chromium keeps place scenes and chart views isolated",
  { timeout: 60_000 },
  async (t) => {
    const browser = await browserForTest(t);
    if (!browser) return;
    const { runtime } = setup(t, 2, () => new Date("2026-06-15T12:00:00Z"));
    runtime.home.garden.initialize(runtime.now(), defaultGardenSettings());
    const market = newIsland(runtime, "潮汐市集");
    savePublicBlueprint(runtime, {
      placeId: market,
      blueprint: loadAstralContent().blueprints.get("tide-market"),
      expectedRevision: 0,
      requestId: randomUUID(),
    });
    saveAstralTopology(runtime, { action: "install-post", preview: false });
    const projection = astralWorld(runtime);
    const { street, reef } = projection.townExpansion;
    const { postOffice } = projection;
    const future = "fixture-future-island";
    const town = [market, street, reef, postOffice, future].sort();
    const token = "test-admin-token-placeholder";
    const server = createServer({ runtime, token });
    const base = "http://127.0.0.1:" + (await server.listen()) + "/home-space/";
    t.after(() => server.close());
    const page = await newTestPage(t, browser, {
      viewport: { width: 1280, height: 560 },
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(8000);
    await page.addInitScript(
      (value) => window.sessionStorage.setItem("qq-unified-token", value),
      token,
    );
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const directory = process.env.XINGYU_SCREENSHOT_DIR;
    if (directory) await mkdir(directory, { recursive: true });
    const capture = async (name) => {
      if (directory)
        await page.screenshot({
          path: path.join(directory, "wave5-" + name + ".png"),
        });
    };
    let revision = 0;
    let futureName = "合成新岛";
    await page.route("**/api/gaia/astral-world", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      const { atmosphere, places, transits } = data;
      const scene = places.find(({ id }) => id === market);
      scene.blueprintRevision += revision;
      scene.npcs.push({
        id: "fixture-guide",
        label: "合成向导",
        state: "watching",
        journal: Array.from(
          { length: 14 },
          (_, i) => `第 ${i + 1} 次巡岛，经过潮汐市集与南码头。`,
        ).concat(revision ? ["轮询后记下南码头近况。"] : []),
      });
      places.push({
        id: future,
        kind: "island",
        canDesign: true,
        name: futureName,
        blueprint: places.find(({ id }) => id === reef).blueprint,
        residents: [],
        facilities: [],
      });
      for (const [id, from, to] of [
        ["fixture-crossing", "garden", market],
        ["fixture-in-town", market, street],
      ])
        transits.push({
          id,
          from,
          to,
          start: atmosphere.logicalMs,
          end: atmosphere.logicalMs + 60_000,
          edge: { requiresBoat: id === "fixture-crossing" },
        });
      const headers = response.headers();
      delete headers.etag;
      await route.fulfill({ response, headers, json: data });
    });

    await page.goto(base + "#place/" + market);
    const toolbar = page.locator(".astral-place-title .astral-place-tools");
    const stage = page.locator(".astral-place-grid > .astral-stage");
    const canvas = stage.locator("canvas");
    const aside = page.locator(".astral-place-aside");
    const chat = page.locator("#astral-place-chat-open");
    const edit = page.locator("[data-astral-design-trigger]");
    await canvas.waitFor();
    const initial = await canvas.boundingBox();
    assert.ok(initial.width > 320);
    assert.ok(Math.abs(initial.width / initial.height - 20 / 12) < 0.01);
    assert.ok(initial.x >= 0 && initial.y >= 0);
    assert.ok(
      initial.x + initial.width <= 1280 && initial.y + initial.height <= 560,
    );
    assert.ok(initial.x + initial.width <= (await aside.boundingBox()).x);
    assert.equal(await toolbar.locator("button").count(), 3);
    assert.equal(
      await toolbar
        .locator("#astral-place-chat-open, [data-astral-design-trigger]")
        .count(),
      2,
    );
    assert.equal(
      await aside
        .locator("#astral-place-chat-open, [data-astral-design-trigger]")
        .count(),
      0,
    );

    const diy = aside.getByText("岛屿布置", { exact: true });
    await diy.click();
    await aside.getByRole("button", { name: "朝海长椅" }).waitFor();
    assert.deepEqual(await canvas.boundingBox(), initial);
    await diy.click();
    const guide = aside.getByRole("button", { name: "合成向导", exact: true });
    const journal = aside.locator(".astral-npc-card .astral-list li");
    await guide.click();
    await aside.getByRole("heading", { name: "今日行踪" }).waitFor();
    assert.equal(await journal.count(), 14);
    assert.deepEqual(await canvas.boundingBox(), initial);
    await capture("desktop-before-scroll");
    await diy.click();
    const scrollTop = await aside.evaluate((node) => {
      const journal = node.querySelector(".astral-npc-card h4");
      node.scrollTop +=
        journal.getBoundingClientRect().top -
        node.getBoundingClientRect().top -
        24;
      return node.scrollTop;
    });
    assert.ok(scrollTop > 0);
    const oldCanvas = await canvas.elementHandle();
    revision++;
    // Let the page's own interval fetch and apply a newer projection.
    await journal
      .last()
      .filter({ hasText: "轮询后记下南码头近况。" })
      .waitFor({ timeout: 15_000 });
    assert.equal(await oldCanvas.evaluate((node) => node.isConnected), false);
    assert.deepEqual(await canvas.boundingBox(), initial);
    assert.equal(await aside.evaluate((node) => node.scrollTop), scrollTop);
    assert.equal(
      await aside.locator(".astral-diy-panel").evaluate((node) => node.open),
      true,
    );
    await capture("desktop-after-poll");

    const focused = (locator) =>
      locator.evaluate((node) => document.activeElement === node);
    await chat.press("Enter");
    const float = page.getByRole("dialog", { name: "潮汐市集" });
    await float.getByRole("textbox", { name: "管理员发言" }).waitFor();
    await page.keyboard.press("Escape");
    await float.waitFor({ state: "hidden" });
    assert.equal(await focused(chat), true);
    await page.keyboard.press("Tab");
    assert.equal(await focused(edit), true);
    await page.keyboard.press("Enter");
    const editor = page.getByRole("dialog", { name: "星屿图纸", exact: true });
    await editor.waitFor();
    await page.keyboard.press("Escape");
    await editor.waitFor({ state: "hidden" });
    await page.waitForFunction(() =>
      document.activeElement.matches("[data-astral-design-trigger]"),
    );
    await diy.click();

    await page.setViewportSize({ width: 375, height: 812 });
    await page.evaluate(() => window.scrollTo(0, 0));
    const narrow = await canvas.boundingBox();
    const narrowAside = await aside.boundingBox();
    assert.ok(
      narrow.x + narrow.width <= 375 &&
        narrow.y + narrow.height <= narrowAside.y,
    );
    assert.deepEqual(
      await aside.evaluate((node) => [
        window.getComputedStyle(node).overflowY,
        node.scrollHeight - node.clientHeight,
        document.documentElement.scrollWidth,
      ]),
      ["visible", 0, 375],
    );
    await capture("mobile-375");
    await page.mouse.move(narrowAside.x + 30, narrowAside.y + 20);
    await page.mouse.wheel(0, 280);
    await page.waitForFunction(() => window.scrollY > 0);
    assert.equal(await aside.evaluate((node) => node.scrollTop), 0);
    await chat.press("Enter");
    const fullChat = page.locator("#astral-chat-page");
    await fullChat.getByRole("textbox", { name: "管理员发言" }).waitFor();
    await fullChat.getByRole("link", { name: "进入实景" }).press("Enter");
    await page.waitForFunction(
      () => document.activeElement.id === "astral-place-chat-open",
    );

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("link", { name: "返回星图", exact: false }).click();
    const view = (name) =>
      page.locator(".astral-views").getByRole("button", { name, exact: true });
    const map = page.locator("#astral-map");
    const plane = page.locator("#astral-plane");
    const islands = plane.locator(".astral-island");
    const island = (id) =>
      islands.and(plane.locator(`[data-place-id="${id}"]`));
    const route = (from, to) =>
      plane.locator(
        `[data-from="${from}"][data-to="${to}"], [data-from="${to}"][data-to="${from}"]`,
      );
    const crossing = route("garden", market);
    const crossMarker = plane.locator('[data-transit="fixture-crossing"]');
    const townMarker = plane.locator('[data-transit="fixture-in-town"]');
    const position = (id) =>
      island(id).evaluate((node) => [node.style.left, node.style.top]);
    const ids = () =>
      islands.evaluateAll((nodes) =>
        nodes.map((node) => node.dataset.placeId).sort(),
      );
    assert.equal(await view("全局").getAttribute("aria-pressed"), "true");
    await crossing.first().waitFor({ state: "attached" });
    assert.equal(await crossMarker.count(), 1);
    const homeIsland = island("garden");
    const from = await homeIsland.locator(":scope > span").boundingBox();
    const near = await island(market).boundingBox();
    const original = await position("garden");
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      near.x + near.width / 2,
      near.y + near.height / 2 + 40,
      { steps: 8 },
    );
    await page.mouse.up();
    const moved = await position("garden");
    assert.notDeepEqual(moved, original);
    assert.ok(
      Math.abs(parseFloat(moved[0]) - parseFloat((await position(market))[0])) <
        120,
    );

    await view("小窝").click();
    assert.equal(await island("garden").count(), 1);
    for (const id of town) assert.equal(await island(id).count(), 0);
    assert.equal(await crossing.count(), 0);
    await view("小镇").click();
    async function assertTown() {
      assert.deepEqual(await ids(), town);
      const links = await page
        .locator("#astral-places a")
        .evaluateAll((nodes) =>
          nodes.map((node) => decodeURIComponent(node.hash.slice(7))).sort(),
        );
      assert.deepEqual(links, town);
      for (const [from, to] of await plane
        .locator("[data-route-kind]")
        .evaluateAll((routes) =>
          routes.map(({ dataset }) => [dataset.from, dataset.to]),
        ))
        assert.ok(town.includes(from) && town.includes(to));
      const routes = await plane.locator(".astral-route").count();
      assert.equal(
        await page.locator("#astral-world-summary").textContent(),
        `5 个地点 · ${routes} 条航路`,
      );
      assert.equal(await crossing.count(), 0);
      assert.equal(await crossMarker.count(), 0);
      assert.equal(await townMarker.count(), 1);
    }
    await assertTown();
    await map.focus();
    const tabbed = [];
    for (let i = 0; i < town.length; i++) {
      await page.keyboard.press("Tab");
      tabbed.push(
        await page.evaluate(() => document.activeElement.dataset.placeId),
      );
    }
    assert.deepEqual(tabbed.sort(), town);
    await page.keyboard.press("Tab");
    assert.equal(await focused(view("全局")), true);
    await island(market).focus();
    await page.keyboard.press("ArrowRight");
    const next = await page.evaluate(
      () => document.activeElement.dataset.placeId,
    );
    assert.ok(next !== market && town.includes(next));
    await capture("town-isolated");
    const transform = () => plane.evaluate((node) => node.style.transform);
    const fitted = await transform();
    await page.getByRole("button", { name: "缩小", exact: true }).click();
    await map.press("ArrowRight");
    assert.notEqual(await transform(), fitted);
    futureName = "合成新岛（轮询）";
    await island(future)
      .getByText(futureName, { exact: true })
      .waitFor({ timeout: 15_000 });
    await assertTown();
    await page.reload();
    await island(future).waitFor();
    assert.equal(await view("小镇").getAttribute("aria-pressed"), "true");
    await assertTown();
    await view("全局").click();
    assert.ok((await ids()).length > town.length);
    assert.deepEqual(await position("garden"), moved);
    await crossing.first().waitFor({ state: "attached" });
    assert.equal(await crossMarker.count(), 1);
    await capture("world-restored");
    assert.deepEqual(errors, []);
  },
);

test(
  "Wave 3 Chromium charts three views, a real ferry, and occupancy-lit windows in room_scene_view",
  { timeout: 45_000 },
  async (t) => {
    const browser = await browserForTest(t);
    if (!browser) return;
    const epoch = Date.parse("2026-06-15T00:00:00.000Z");
    let now = epoch;
    const f = setup(t, 3, () => new Date(now));
    const { runtime, world, ctx } = f;
    runtime.home.garden.initialize(now, defaultGardenSettings());
    const market = newIsland(runtime, "潮汐市集");
    savePublicBlueprint(runtime, {
      placeId: market,
      blueprint: loadAstralContent().blueprints.get("tide-market"),
      expectedRevision: 0,
      requestId: randomUUID(),
    });
    const advance = (time) => {
      now = epoch + time;
      for (let i = 0; i < 16 && world.clockState().logicalMs < time; i++)
        runtime.syncGaia();
      assert.equal(world.clockState().logicalMs, time);
    };
    const token = "test-admin-token-placeholder";
    const server = createServer({ runtime, token, allowLive: true });
    const base = "http://127.0.0.1:" + (await server.listen());
    t.after(() => server.close());
    const page = await newTestPage(t, browser, {
      viewport: { width: 1440, height: 900 },
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(8_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript(
      (secret) => window.sessionStorage.setItem("qq-unified-token", secret),
      token,
    );
    await page.goto(base + "/home-space/");
    const saveEvidence = async (name, data) => {
      const directory = process.env.XINGYU_SCREENSHOT_DIR;
      if (!directory) return;
      await mkdir(directory, { recursive: true });
      const target = path.join(directory, name + ".png");
      if (data) await writeFile(target, Buffer.from(data, "base64"));
      else await page.screenshot({ path: target });
    };
    await page.getByRole("button", { name: "扩建世界" }).click();
    await page
      .getByRole("dialog", { name: "扩建世界" })
      .getByLabel("操作")
      .selectOption("install-town");
    await page.getByRole("button", { name: "预览扩建" }).click();
    await page
      .getByRole("dialog")
      .getByText(/已连通/)
      .waitFor();
    await page.getByRole("button", { name: "发布两岛" }).click();
    const streetIsland = page.getByRole("button", { name: /星灯宿街/ });
    await streetIsland.waitFor();
    const street = await streetIsland.getAttribute("data-place-id");
    const reef = await page
      .getByRole("button", { name: /夜航观星礁/ })
      .getAttribute("data-place-id");
    const planet = page.locator("#astral-plane");
    const allIslandCount = await page.locator(".astral-island").count();
    const transforms = [];
    advance(18 * HOUR + 125_000);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    const ferry = page.locator("[data-ferry][data-transit=night-watcher]");
    await ferry.waitFor({ state: "attached" });
    const sea = page.locator('[data-route-kind="sea-route"] .astral-route');
    assert.match(await sea.getAttribute("d"), /^M.+ C.+/);
    assert.match(
      await streetIsland
        .locator("canvas")
        .evaluate((canvas) => canvas.parentElement.style.clipPath),
      /^path\(/,
    );
    for (const [label, suffix] of [
      ["全局", "all"],
      ["小窝", "home"],
      ["小镇", "town"],
    ]) {
      const view = page.getByRole("button", { name: label, exact: true });
      await view.click();
      assert.equal(await view.getAttribute("aria-pressed"), "true");
      const islandCount = await page.locator(".astral-island").count();
      if (suffix === "all") assert.equal(islandCount, allIslandCount);
      else assert.ok(islandCount > 0 && islandCount < allIslandCount);
      transforms.push(await planet.evaluate((node) => node.style.transform));
      await saveEvidence("wave3-atlas-" + suffix);
    }
    assert.equal(new Set(transforms).size, 3);
    const boatTo = await ferry.getAttribute("transform");
    advance(18 * HOUR + 202_000);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.waitForFunction(
      (before) =>
        document
          .querySelector("[data-ferry][data-transit]")
          ?.getAttribute("transform") !== before,
      boatTo,
    );
    await saveEvidence("wave3-ferry-underway");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const keyboard = await page.evaluate((streetId) => {
      const map = document.querySelector("#astral-map");
      const plane = document.querySelector("#astral-plane");
      const view = (name) =>
        [...document.querySelectorAll(".astral-views button")]
          .find((button) => button.textContent.trim() === name)
          .click();
      const arrow = (target, shiftKey = false) =>
        target.dispatchEvent(
          new window.KeyboardEvent("keydown", {
            key: "ArrowRight",
            shiftKey,
            bubbles: true,
            cancelable: true,
          }),
        );
      const x = () =>
        new window.DOMMatrixReadOnly(window.getComputedStyle(plane).transform)
          .e;
      view("小窝");
      const panMotion = plane.getAnimations()[0];
      panMotion.currentTime = 120;
      const before = x();
      arrow(map);
      const panDelta = x() - before;
      const panStopped = panMotion.playState === "idle";
      view("小镇");
      const street = [...document.querySelectorAll(".astral-island")].find(
        (island) => island.dataset.placeId === streetId,
      );
      const islandMotion = plane.getAnimations()[0];
      islandMotion.currentTime = 120;
      const islandBefore = parseFloat(street.style.left);
      arrow(street, true);
      return {
        panDelta,
        panStopped,
        islandStopped: islandMotion.playState === "idle",
        islandDelta: parseFloat(street.style.left) - islandBefore,
      };
    }, street);
    assert.ok(Math.abs(keyboard.panDelta + 50) < 0.1);
    assert.equal(keyboard.panStopped, true);
    assert.equal(keyboard.islandStopped, true);
    assert.equal(keyboard.islandDelta, 24);
    await saveEvidence("wave3-keyboard-interrupt");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "重置布局" }).click();
    const original = await streetIsland.evaluate((node) => [
      node.style.left,
      node.style.top,
    ]);
    await streetIsland.focus();
    await page.keyboard.press("Shift+ArrowRight");
    const moved = await streetIsland.evaluate((node) => [
      node.style.left,
      node.style.top,
    ]);
    assert.notDeepEqual(moved, original);
    await page.reload();
    assert.deepEqual(
      await streetIsland.evaluate((node) => [node.style.left, node.style.top]),
      moved,
    );
    await page.getByRole("button", { name: "重置布局" }).click();
    assert.deepEqual(
      await streetIsland.evaluate((node) => [node.style.left, node.style.top]),
      original,
    );
    const move = await runtime.callTool(ctx, "gaia_act", {
      action: "move",
      target: street + "/street-gate",
      requestId: randomUUID(),
      expectedVersion: world.observe(ctx.agentId).avatar.version,
    });
    assert.equal(move.status, "succeeded");
    await page.goto(base + "/home-space/#place/" + encodeURIComponent(street));
    const scene = page.locator("#astral-place .astral-pixel-scene");
    await scene.waitFor();
    await scene.locator("summary[aria-label^='留给远来旅人的空房']").click();
    await scene
      .getByText("留给远来旅人的空房，还未挂起名字。", { exact: true })
      .waitFor();
    assert.deepEqual(
      (await scene.getAttribute("data-lit-windows")).split(" ").sort(),
      ["pastry-home", "seed-home", "tea-home"],
    );
    const afterDusk = await runtime.callTool(ctx, "room_scene_view", args);
    assert.equal(image(afterDusk).imageAvailable, true);
    assert.deepEqual(image(afterDusk).place.litWindows.sort(), [
      "pastry-home",
      "seed-home",
      "tea-home",
    ]);
    await saveEvidence(
      "wave3-room-scene-view-evening",
      afterDusk.content[1].data,
    );
    await saveEvidence("wave3-street-evening");
    await page.setViewportSize({ width: 375, height: 812 });
    const plaque = scene.locator("summary[aria-label^='留给远来旅人的空房']");
    const inscription = scene.getByText("留给远来旅人的空房，还未挂起名字。", {
      exact: true,
    });
    const { left: plaqueLeft, right: plaqueRight } = await plaque.evaluate(
      (node) => node.getBoundingClientRect().toJSON(),
    );
    const { left, right, width } = await inscription.evaluate((node) =>
      node.getBoundingClientRect().toJSON(),
    );
    assert.ok(
      width > 80 &&
        left >= 0 &&
        left < plaqueLeft &&
        right <= plaqueRight &&
        right <= 375,
    );
    await saveEvidence("wave3-street-plaque-375");
    await page.setViewportSize({ width: 1440, height: 900 });
    advance(DAY + 6 * HOUR + 180_000);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page
      .locator('#astral-place [data-lit-windows*="watch-home"]')
      .waitFor();
    const afterLanding = await runtime.callTool(ctx, "room_scene_view", args);
    assert.equal(image(afterLanding).imageAvailable, true);
    assert.ok(image(afterLanding).place.litWindows.includes("watch-home"));
    const photoPage = await newTestPage(t, browser);
    const sampleWindow = (data, x) =>
      photoPage.evaluate(
        async ({ data, x }) => {
          const png = new window.Image();
          png.src = "data:image/png;base64," + data;
          await png.decode();
          const canvas = document.createElement("canvas");
          canvas.width = png.width;
          canvas.height = png.height;
          const paint = canvas.getContext("2d");
          paint.drawImage(png, 0, 0);
          const scale = png.width / 320;
          return Array.from(
            paint.getImageData(x * scale, 72 * scale, 1, 1).data,
          ).slice(0, 3);
        },
        { data, x },
      );
    const watchAt = 14 * 16 + 16;
    const duskWatch = await sampleWindow(afterDusk.content[1].data, watchAt);
    const dawnWatch = await sampleWindow(afterLanding.content[1].data, watchAt);
    assert.ok(duskWatch[0] < 145 && dawnWatch[0] > 225 && dawnWatch[1] > 174);
    const duskSeed = await sampleWindow(afterDusk.content[1].data, 2 * 16 + 16);
    const dawnSeed = await sampleWindow(
      afterLanding.content[1].data,
      2 * 16 + 16,
    );
    assert.ok(duskSeed[0] > 225 && dawnSeed[0] < 145);
    await saveEvidence(
      "wave3-room-scene-view-dawn",
      afterLanding.content[1].data,
    );
    await page.goto(base + "/home-space/#place/" + encodeURIComponent(reef));
    await page
      .getByText("日间夜船停航，入夜亮灯开船。", { exact: true })
      .waitFor();
    await page
      .locator('#astral-place [data-world-growth="starlight"]')
      .waitFor();
    await saveEvidence("wave3-reef");
    await page.locator("[data-astral-design-trigger]").click();
    const reefDraft = page.getByRole("textbox", { name: "星屿图纸 JSON" });
    const saved = JSON.parse(await reefDraft.inputValue());
    await reefDraft.fill(
      JSON.stringify({
        ...saved,
        anchors: saved.anchors.filter(({ id }) => id !== "star-dais"),
      }),
    );
    const preview = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/gaia/astral-blueprint") &&
        response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "预览图纸" }).click();
    const rejected = await preview;
    assert.equal(rejected.status(), 400);
    assert.equal((await rejected.json()).anchorId, "star-dais");
    await page.getByText(/日程仍引用锚点「star-dais」/).waitFor();
    await saveEvidence("wave3-reef-protected-preview");
    assert.deepEqual(errors, []);
  },
);

test(
  "Wave 2 shows real street growth in the live place, star map, chronicle and room_scene_view photo",
  { timeout: 45000 },
  async (t) => {
    const browser = await browserForTest(t);
    if (!browser) return;
    const epoch = Date.parse("2026-06-15T00:00:00.000Z");
    let now = epoch;
    const f = setup(t, 2, () => new Date(now));
    const garden = defaultGardenSettings();
    garden.weather.fallback = "sun";
    for (const [id, entry] of Object.entries(garden.weather.entries))
      entry.enabled = id === "sun";
    for (const entry of Object.values(garden.events.entries))
      entry.enabled = false;
    garden.roles = {
      [f.ctx.agentId]: f.runtime.home.generation(f.ctx.agentId),
    };
    f.runtime.home.garden.initialize(f.runtime.now(), garden);
    const placeId = newIsland(f.runtime, "潮汐市集");
    savePublicBlueprint(f.runtime, {
      placeId,
      blueprint: loadAstralContent().blueprints.get("tide-market"),
      expectedRevision: 0,
      requestId: randomUUID(),
    });
    assert.equal(
      adminAstralDiy(f.runtime, {
        placeId,
        command: {
          action: "astral.diy",
          operation: "place",
          at: [2, 8],
          kind: "wood-sign",
          requestId: randomUUID(),
          expectedRevision: 1,
        },
      }).status,
      "succeeded",
    );
    const token = "test-admin-token-placeholder";
    const app = createServer({ runtime: f.runtime, token });
    const base = "http://127.0.0.1:" + (await app.listen());
    t.after(() => app.close());
    const page = await newTestPage(t, browser, {
      viewport: { width: 1600, height: 1000 },
      reducedMotion: "reduce",
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript(
      (value) => window.sessionStorage.setItem("qq-unified-token", value),
      token,
    );
    page.setDefaultTimeout(9000);
    const advance = (ms) => {
      now = epoch + ms;
      for (let i = 0; i < 10; i++) {
        f.runtime.syncGaia();
        if (
          f.runtime.gaia.worldFor(f.ctx.agentId).clockState().logicalMs === ms
        )
          return;
      }
      assert.fail("fixture clock did not drain");
    };
    const rainOn = (day) => {
      f.runtime.gaia
        .worldFor(f.ctx.agentId)
        .db.prepare("INSERT OR REPLACE INTO ecology_garden_events VALUES(?,?)")
        .run(
          day,
          JSON.stringify({
            id: "fixture-rain",
            name: "试验降雨",
            status: "open",
            kind: "weather_flip",
            effect: { kind: "weather_flip", hour: 15 },
            targetWeather: { kind: "drizzle", label: "小雨", growthRate: 1 },
          }),
        );
    };
    rainOn(1);
    advance(12 * HOUR + 30_000);
    const move = (target) =>
      f.runtime.callTool(f.ctx, "gaia_act", {
        action: "move",
        target,
        requestId: randomUUID(),
        expectedVersion: f.runtime.gaia
          .worldFor(f.ctx.agentId)
          .observe(f.ctx.agentId).avatar.version,
      });
    assert.equal((await move("tide-market/shallow")).status, "succeeded");
    withImmediateTransaction(f.world.db, () =>
      addGardenHarvest(f.world.db, {
        cropId: "strawberry",
        plantedBy: f.ctx.agentId,
        quality: "normal",
        quantity: 3,
        harvestedAt: 0,
      }),
    );
    const url = base + "/home-space/#place/" + encodeURIComponent(placeId);
    await page.goto(url);
    const scene = page.locator("#astral-place .astral-pixel-scene");
    const pixels = scene.locator("canvas");
    await pixels.waitFor();
    assert.equal(await scene.getAttribute("data-world-growth"), null);
    await pixels.evaluate(
      (canvas) => (canvas.dataset.fixtureWave2 = "same-node"),
    );
    const snapshotColors = (canvas) => {
      const scale = canvas.width / 320;
      return [
        [293, 53],
        [184, 57],
      ].map(([x, y]) =>
        Array.from(
          canvas.getContext("2d").getImageData(x * scale, y * scale, 1, 1).data,
        ),
      );
    };
    const before = await pixels.evaluate(snapshotColors);
    let finishOldPhoto;
    const oldPhoto = homeSceneView(
      f.runtime,
      f.ctx,
      args,
      () =>
        new Promise((resolve) => {
          finishOldPhoto = () => resolve(png);
        }),
    );
    const stalePhoto = assert.rejects(oldPhoto, /HOME_REVISION_CONFLICT/);
    t.after(() => finishOldPhoto());
    await scene.locator('[data-npc-id="tail-bird"]').click();
    const feed = page.getByRole("button", { name: "喂一颗草莓" });
    for (let index = 0; index < 3; index++) {
      const receipt = page.waitForResponse((response) =>
        response.url().endsWith("/api/gaia/astral-npc"),
      );
      await feed.click();
      assert.equal((await (await receipt).json()).status, "succeeded");
      await page
        .locator(".astral-npc-card [role='status']")
        .waitFor({ state: "attached" });
    }
    await page.locator('#astral-place [data-world-growth="flowers"]').waitFor();
    const feedNotes = page
      .locator("[data-astral-tea-news]")
      .getByText("有人在浅滩喂了缺半根尾羽的小鸟。", { exact: true });
    await feedNotes.first().waitFor();
    assert.equal(await feedNotes.count(), 1);
    finishOldPhoto();
    await stalePhoto;
    const evidence = process.env.XINGYU_SCREENSHOT_DIR;
    if (evidence) {
      await mkdir(evidence, { recursive: true });
      await page.screenshot({
        path: path.join(evidence, "wave2-low-tide-feeding.png"),
        fullPage: true,
      });
    }
    await page.getByRole("button", { name: "关闭常驻角色卡" }).click();
    advance(15 * HOUR + 30_000);
    advance(DAY + 8 * HOUR);
    rainOn(2);
    advance(DAY + 15 * HOUR + 30_000);
    f.runtime.gaia.close();
    f.runtime.home.garden.syncClock(f.runtime.now(), false, false);
    advance(DAY + 15 * HOUR + 30_000);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page
      .locator('#astral-place [data-world-growth="eave flowers"]')
      .waitFor();
    assert.equal(await pixels.getAttribute("data-fixture-wave2"), "same-node");
    const grown = await pixels.evaluate(snapshotColors);
    assert.notDeepEqual(grown[0], before[0]);
    assert.notDeepEqual(grown[1], before[1]);
    assert.ok(grown[0][2] > grown[0][0] && grown[1][0] > grown[1][2]);
    await page.getByRole("button", { name: "小镇志", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "星屿小镇志" });
    await drawer.getByText(/檐角亮起暖黄小灯/).waitFor();
    const pages = await drawer.locator("li").allTextContents();
    assert.match(pages[0], /第 2 个潮汐日/);
    assert.match(pages[1], /第 1 个潮汐日.*淡蓝野花/);
    assert.equal(pages.length, 2);
    if (evidence)
      await page.screenshot({
        path: path.join(evidence, "wave2-town-chronicle.png"),
      });
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "hidden" });
    assert.equal(
      await page
        .getByRole("button", { name: "小镇志", exact: true })
        .evaluate((node) => node === document.activeElement),
      true,
    );
    if (evidence)
      await page.screenshot({
        path: path.join(evidence, "wave2-rainy-market.png"),
        fullPage: true,
      });
    const shot = await f.runtime.callTool(f.ctx, "room_scene_view", args);
    const receipt = image(shot);
    assert.equal(receipt.imageAvailable, true);
    assert.equal(receipt.place.blueprintRevision, 2);
    assert.equal(receipt.place.blueprint, undefined);
    assert.deepEqual(
      receipt.place.growth.map(({ kind }) => kind),
      ["eave", "flowers"],
    );
    assert.ok(Buffer.byteLength(shot.content[0].text) < 4000);
    const data = shot.content[1].data;
    if (evidence)
      await writeFile(
        path.join(evidence, "wave2-room-scene-view.png"),
        Buffer.from(data, "base64"),
      );
    const photo = await newTestPage(t, browser);
    const decodePhoto = (source) =>
      photo.evaluate(async (source) => {
        const img = document.createElement("img");
        img.src = "data:image/png;base64," + source;
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = img.width;
        canvas.height = img.height;
        canvas.getContext("2d").drawImage(img, 0, 0);
        document.body.replaceChildren(canvas);
      }, source);
    await decodePhoto(data);
    assert.deepEqual(
      await photo.locator("canvas").evaluate(snapshotColors),
      grown,
    );
    await page.getByRole("link", { name: "返回星图" }).click();
    const distant = page.locator(
      '#astral-plane [data-place-id="' +
        placeId +
        '"] [data-world-growth="eave flowers"]',
    );
    await distant.waitFor();
    assert.deepEqual(
      await distant.locator("canvas").evaluate(snapshotColors),
      grown,
    );
    if (evidence)
      await page.screenshot({
        path: path.join(evidence, "wave2-star-map.png"),
      });
    await page.getByRole("button", { name: "小镇志", exact: true }).click();
    await drawer.getByText(/檐角亮起暖黄小灯/).waitFor();
    assert.deepEqual(await drawer.locator("li").allTextContents(), pages);
    await page.keyboard.press("Escape");
    advance(DAY + 15 * HOUR + 36_000);
    const original = astralCurrentPublicIsland(f.runtime, f.ctx.agentId).place
      .blueprint;
    const colliding = structuredClone(original);
    colliding.objects.find(({ id }) => id === "old-elm").at = [10, 1];
    colliding.objects.find(({ id }) => id === "tea-stall").at = [14, 2];
    const publish = (blueprint, expectedRevision) =>
      savePublicBlueprint(f.runtime, {
        placeId,
        expectedRevision,
        blueprint,
        requestId: randomUUID(),
      });
    publish(colliding, 2);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    const single = page.locator(
      '#astral-plane [data-place-id="' +
        placeId +
        '"] [data-world-growth="flowers"]',
    );
    const sharedTile = (canvas) => {
      const scale = canvas.width / 320;
      return Array.from(
        canvas.getContext("2d").getImageData(213 * scale, 53 * scale, 1, 1)
          .data,
      );
    };
    const macroPixel = await single.locator("canvas").evaluate(sharedTile);
    await page.goto(url);
    await page.locator('#astral-place [data-world-growth="flowers"]').waitFor();
    const nearPixel = await pixels.evaluate(sharedTile);
    assert.deepEqual(nearPixel, macroPixel);
    assert.ok(nearPixel[2] > nearPixel[0]);
    const collidingShot = await f.runtime.callTool(
      f.ctx,
      "room_scene_view",
      args,
    );
    assert.deepEqual(image(collidingShot).place.growth, [
      { kind: "flowers", label: "淡蓝野花", at: [13, 3] },
    ]);
    await decodePhoto(collidingShot.content[1].data);
    assert.deepEqual(
      await photo.locator("canvas").evaluate(sharedTile),
      nearPixel,
    );
    if (evidence)
      await writeFile(
        path.join(evidence, "wave2-collision-room-scene-view.png"),
        Buffer.from(collidingShot.content[1].data, "base64"),
      );
    publish(original, 3);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page
      .locator('#astral-place [data-world-growth="eave flowers"]')
      .waitFor();
    await page.getByRole("link", { name: "返回星图" }).click();
    await distant.waitFor();
    await page.getByRole("button", { name: "小镇志", exact: true }).click();
    await drawer.getByText(/檐角亮起暖黄小灯/).waitFor();
    assert.deepEqual(await drawer.locator("li").allTextContents(), pages);
    await page.keyboard.press("Escape");
    for (let day = 3; day <= 98; day += 1) advance(day * DAY);
    await page.getByRole("button", { name: "小镇志", exact: true }).click();
    await drawer.getByText(/第 99 个潮汐日.*星光冬/).waitFor();
    const recent = await drawer.locator("li").allTextContents();
    assert.equal(recent.length, 8);
    assert.match(recent[7], /檐角亮起暖黄小灯/);
    await drawer.getByRole("button", { name: "较早" }).click();
    await drawer.getByText(/榆树开了淡蓝野花/).waitFor();
    assert.deepEqual(await drawer.locator("li").allTextContents(), [pages[1]]);
    await drawer.getByRole("button", { name: "较新" }).click();
    await drawer.getByText(/第 99 个潮汐日.*星光冬/).waitFor();
    assert.deepEqual(await drawer.locator("li").allTextContents(), recent);
    assert.deepEqual(errors, []);
    const anonymous = await fetch(base + "/api/gaia/astral-town-chronicle");
    assert.equal(anonymous.status, 401);
    t.diagnostic(
      `Wave 2 Chromium photo receipt: ${Buffer.byteLength(shot.content[0].text)} UTF-8 bytes`,
    );
  },
);

test("publishing the pixel market drives the live scene and the current-island PNG", async (t) => {
  const browser = await browserForTest(t);
  if (!browser) return;
  const noon = new Date("2026-06-15T12:00:00.000Z");
  let now = +noon - 8 * HOUR;
  const f = setup(t, 5, () => new Date(now));
  const garden = defaultGardenSettings();
  garden.weather.fallback = "sun";
  for (const [id, entry] of Object.entries(garden.weather.entries))
    entry.enabled = id === "sun";
  f.runtime.home.garden.initialize(f.runtime.now(), garden);
  const placeId = newIsland(f.runtime, "潮汐市集");
  const blueprint = loadAstralContent().blueprints.get("tide-market");
  f.world.db
    .prepare(
      "INSERT INTO entities(id,place_id,kind,version,state) VALUES('sample-craft',?,'item',1,'{}')",
    )
    .run(placeId);
  f.world.db.exec(
    "INSERT INTO society_items(id,placement,item_type,use_limit,portable) VALUES('sample-craft','public','craft',2,0)",
  );
  const token = "test-admin-token-placeholder";
  const app = createServer({ runtime: f.runtime, token });
  const base = "http://127.0.0.1:" + (await app.listen());
  t.after(() => app.close());
  now = +noon;
  for (const { id } of f.runtime.config.agents)
    await act({ ...f, ctx: context(f.runtime, id) }, "move", placeId);
  const page = await newTestPage(t, browser, {
    viewport: { width: 1600, height: 1000 },
    reducedMotion: "reduce",
  });
  await page.clock.setFixedTime(noon);
  await page.addInitScript(
    (value) => window.sessionStorage.setItem("qq-unified-token", value),
    token,
  );
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(() => {
    if (errors.length) t.diagnostic(errors.join("\n"));
  });
  page.setDefaultTimeout(8000);
  const bad = structuredClone(blueprint);
  bad.objects.find(({ id }) => id === "paw").at = [9, 0];
  const update = (draft) =>
    fetch(base + "/api/gaia/astral-blueprint", {
      method: "PUT",
      headers: { "x-admin-token": token, "content-type": "application/json" },
      body: JSON.stringify({
        placeId,
        expectedRevision: 0,
        requestId: randomUUID(),
        blueprint: draft,
      }),
    });
  const rejected = await update(bad);
  assert.equal(rejected.status, 400);
  assert.equal((await rejected.json()).layout.ok, false);
  const marketUrl = base + "/home-space/#place/" + encodeURIComponent(placeId);
  await page.goto(marketUrl);
  const launcher = page.locator("[data-astral-design-trigger]");
  const loadTemplate = page.getByRole("button", {
    name: "载入内置样板：潮汐市集",
  });
  const editor = page.locator(".astral-design");
  const field = page.getByRole("textbox", { name: "星屿图纸 JSON" });
  const templateUrl = /astral-blueprint-templates\?id=tide-market$/;
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    const gate = Promise.withResolvers();
    window.releaseAstralTemplate = gate.resolve;
    window.fetch = async (url, options) => {
      if (
        typeof url !== "string" ||
        !url.endsWith("astral-blueprint-templates?id=tide-market")
      )
        return fetch(url, options);
      // Deliver the original response after the editor has closed.
      window.fetch = fetch;
      const response = await fetch(url, { ...options, signal: undefined });
      await gate.promise;
      return response;
    };
  });
  await launcher.click();
  const previousField = await field.elementHandle();
  const requested = page.waitForResponse(templateUrl);
  await loadTemplate.click();
  assert.equal((await requested).status(), 200);
  await editor.getByRole("button", { name: "关闭", exact: true }).click();
  await page.goto(base + "/home-space/#place/living");
  await page.getByRole("heading", { name: "公共客厅", exact: true }).waitFor();
  await launcher.click();
  await field.fill("另一个场所的草稿");
  await page.evaluate(() => window.releaseAstralTemplate());
  assert.equal(await field.inputValue(), "另一个场所的草稿");
  assert.equal(await previousField.evaluate((node) => node.value), "");
  page.once("dialog", (prompt) => prompt.accept());
  await editor.getByRole("button", { name: "关闭", exact: true }).click();
  await editor.waitFor({ state: "detached" });

  await page.goto(marketUrl);
  await page.getByRole("heading", { name: "潮汐市集", exact: true }).waitFor();
  await launcher.click();
  await field.fill(JSON.stringify(bad));
  await page.getByRole("button", { name: "预览图纸" }).click();
  await page.getByText(/受影响的格子.*\(9, 0\)/).waitFor();
  await page
    .locator('.astral-design-preview [data-kind="blocked"] [data-cell="9,0"]')
    .waitFor();
  await loadTemplate.click();
  await editor.getByText("预览已更新。", { exact: true }).waitFor();
  await page.locator(".astral-design-preview canvas").waitFor();
  assert.deepEqual(JSON.parse(await field.inputValue()), blueprint);
  assert.equal(
    astralCurrentPublicIsland(f.runtime, f.ctx.agentId).place.blueprintRevision,
    0,
  );
  await editor.getByRole("button", { name: "重新读取当前版本" }).click();
  await editor.getByText("已恢复当前已保存的图纸。", { exact: true }).waitFor();
  assert.equal(await field.inputValue(), "");
  await loadTemplate.click();
  await editor.getByText("预览已更新。", { exact: true }).waitFor();
  await page.getByRole("button", { name: "保存图纸" }).click();
  const canvas = page.locator("#astral-place .astral-stage canvas");
  await page.waitForFunction(
    () => document.querySelector("#astral-place canvas")?.width === 960,
  );
  assert.equal(await canvas.evaluate((node) => node.height), 576);
  const diy = page.locator(".astral-diy-panel");
  await diy.getByText("岛屿布置", { exact: true }).click();
  await diy.getByRole("button", { name: "朝海长椅" }).click();
  await diy.getByText("预览就绪。").waitFor();
  await page
    .locator('.astral-tile-overlay[data-kind="candidate"] span')
    .first()
    .waitFor();
  const selected = page.locator(
    '.astral-tile-overlay[data-kind="selected"] [data-cell]',
  );
  assert.equal(await selected.getAttribute("data-cell"), "2,8");
  const competitor = await fetch(base + "/api/gaia/astral-diy", {
    method: "POST",
    headers: { "x-admin-token": token, "content-type": "application/json" },
    body: JSON.stringify({
      placeId,
      command: {
        action: "astral.diy",
        operation: "place",
        kind: "warm-lamp",
        at: [2, 8],
        expectedRevision: 1,
        requestId: randomUUID(),
      },
    }),
  });
  const otherPlacement = await competitor.json();
  assert.equal(otherPlacement.status, "succeeded");
  assert.deepEqual(otherPlacement.at, [2, 8]);
  const renamePalette = async (before, after) => {
    const latest = astralCurrentPublicIsland(f.runtime, f.ctx.agentId).place;
    const drawing = structuredClone(latest.blueprint);
    drawing.palette.find(({ id }) => id === before).id = after;
    const { blueprintRevision } = savePublicBlueprint(f.runtime, {
      placeId,
      expectedRevision: latest.blueprintRevision,
      requestId: randomUUID(),
      blueprint: drawing,
    });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    return blueprintRevision;
  };
  await renamePalette("wood", "wood-local");
  await diy.getByText(/图纸已变化，草稿仍保留/).waitFor();
  assert.equal(
    await diy.getByRole("button", { name: "发布布置" }).isEnabled(),
    false,
  );
  const repreview = page.waitForResponse(
    (response) =>
      response.url() === base + "/api/gaia/astral-diy" &&
      response.request().method() === "POST",
  );
  await diy.getByRole("button", { name: "用当前图纸重新预览" }).click();
  const revised = await repreview;
  const { command: revisedCommand } = revised.request().postDataJSON();
  assert.equal(revisedCommand.at, "sea");
  assert.equal(revisedCommand.expectedRevision, 3);
  assert.equal((await revised.json()).status, "preview");
  await diy.getByText("预览就绪。").waitFor();
  const recommended = await selected.getAttribute("data-cell");
  assert.notEqual(recommended, "2,8");
  await diy.getByRole("button", { name: "发布布置" }).click();
  await page.waitForFunction(
    () => !document.querySelector(".astral-diy-panel").open,
  );
  await diy.getByText("岛屿布置", { exact: true }).click();
  await diy.getByRole("button", { name: "自绘店招与小旗" }).click();
  await diy.getByLabel("插槽").selectOption("shop.sign:seed-shop");
  await diy.getByRole("button", { name: "颜色 f", exact: true }).click();
  const pixel = diy.getByRole("button", {
    name: "第 1 列，第 1 行",
    exact: true,
  });
  await pixel.click();
  const color = await pixel.evaluate((cell) => cell.style.backgroundColor);
  await renamePalette("wood-dark", "wood-dark-local");
  await diy.getByText(/图纸已变化，草稿仍保留/).waitFor();
  assert.equal(
    await pixel.evaluate((cell) => cell.style.backgroundColor),
    color,
  );
  await diy.getByRole("button", { name: "预览画稿" }).click();
  await diy.getByText("预览就绪。").waitFor();
  await diy.getByRole("button", { name: "发布布置" }).click();
  await page.waitForFunction(
    () => !document.querySelector(".astral-diy-panel").open,
  );
  const revision = await renamePalette("gold", "gold-local");
  const placed = astralCurrentPublicIsland(f.runtime, f.ctx.agentId).place;
  assert.equal(placed.blueprintRevision, 7);
  assert.equal(placed.blueprintRevision, revision);
  const bench = placed.blueprint.objects.find(
    ({ ref }) => ref === "diy-sea-bench",
  );
  assert.equal(bench.at.join(","), recommended);
  assert.deepEqual(
    placed.blueprint.objects.find(({ id }) => id === otherPlacement.target).at,
    [2, 8],
  );
  const board = placed.surfaces.find(({ id }) => id === "shop.sign:seed-shop");
  assert.equal(board.pixels[0], "f.......");
  await page.reload({ waitUntil: "domcontentloaded" });
  await canvas.waitFor();
  const scene = page.locator("#astral-place .astral-pixel-scene");
  await scene.locator("[data-npc-id='seed-keeper']").click();
  const card = page.locator(".astral-npc-card");
  await card.getByText("营业中 · 潮汐市集", { exact: true }).waitFor();
  await canvas.evaluate((node) => (node.dataset.fixtureCanvas = "same-node"));
  await card.getByRole("button", { name: "留一包" }).click();
  await card.getByText("蓝雨绣球 · 已留货").waitFor();
  assert.equal(await canvas.getAttribute("data-fixture-canvas"), "same-node");
  await card.getByRole("button", { name: "取预留" }).click();
  await card.getByText("蓝雨绣球 · 已结清").waitFor();
  await card.getByRole("button", { name: "关闭常驻角色卡" }).click();
  const facility = scene.getByRole("button", { name: "手作台" });
  await facility.locator("use").waitFor();
  await facility.click();
  await page.getByRole("heading", { name: "手作台" }).waitFor();
  await page.getByRole("button", { name: "返回当前场景" }).click();
  const people = scene.locator("[data-resident-id]");
  assert.equal(await people.count(), 5);
  for (const person of await people.all()) {
    const name = await person.getAttribute("aria-label");
    await person.click();
    await page.getByRole("button", { name: "取消点名 " + name }).waitFor();
    await page.getByRole("button", { name: "关闭现场对话" }).click();
  }
  assert.ok(
    (await people.nth(4).evaluate((node) => parseFloat(node.style.top))) >
      (await people.nth(0).evaluate((node) => parseFloat(node.style.top))),
  );
  const stagePixels = await scene.screenshot();
  const readPixels = (node) =>
    [
      [0, 0],
      [1, 0],
      [2, 2],
      [300, 205],
      [430, 153],
    ].map(([x, y]) =>
      Array.from(node.getContext("2d").getImageData(x, y, 1, 1).data),
    );
  const basePixels = await canvas.evaluate(readPixels);
  const diyPixels = (node, { benchAt, signAt }) =>
    [
      [benchAt[0] * 16 + 2, benchAt[1] * 16 + 4],
      [signAt[0] * 16 - 8, signAt[1] * 16 - 11],
    ].map(([x, y]) =>
      Array.from(node.getContext("2d").getImageData(3 * x, 3 * y, 3, 3).data),
    );
  const sampleAt = { benchAt: bench.at, signAt: board.at };
  const liveDiyPixels = await canvas.evaluate(diyPixels, sampleAt);
  assert.ok(
    liveDiyPixels.every((sample) =>
      sample.every((channel, i) => channel === sample[i % 4]),
    ),
  );
  const facilityPixels = (node) =>
    Array.from(node.getContext("2d").getImageData(35, 495, 70, 49).data);
  const baseFacilityPixels = await canvas.evaluate(facilityPixels);
  assert.deepEqual(basePixels[0], basePixels[2]);
  assert.equal(basePixels[0][3], 255);
  await page.setViewportSize({ width: 1280, height: 880 });
  await page.waitForFunction(
    () => document.querySelector("#astral-place canvas")?.width === 640,
  );
  const mobile = await newTestPage(t, browser, {
    viewport: { width: 375, height: 812 },
    deviceScaleFactor: 2,
  });
  const night = new Date("2026-06-15T22:00:00.000Z");
  await mobile.clock.setFixedTime(night);
  mobile.setDefaultTimeout(8000);
  await mobile.addInitScript(
    (value) => window.sessionStorage.setItem("qq-unified-token", value),
    token,
  );
  await mobile.goto(page.url());
  const small = mobile.locator("#astral-place .astral-stage canvas");
  const bounds = await small.boundingBox();
  assert.ok(bounds.width <= 375 && bounds.width >= 280);
  assert.equal(
    await small.evaluate((node) => node.width),
    Math.floor((bounds.width * 2) / 320) * 320,
  );
  assert.equal(
    await mobile.evaluate(() => document.documentElement.scrollWidth),
    375,
  );
  await mobile.setViewportSize({ width: 320, height: 812 });
  await mobile.waitForFunction(() => {
    const node = document.querySelector("#astral-place .astral-pixel-scene");
    return (
      node &&
      node.parentElement.clientWidth < 320 &&
      node.getBoundingClientRect().width === node.parentElement.clientWidth
    );
  });

  const shot = await f.runtime.callTool(f.ctx, "room_scene_view", {
    ...args,
    viewport: "mobile",
  });
  assert.equal(image(shot).imageAvailable, true);
  assert.deepEqual(image(shot).place.facilities, [
    { id: "sample-craft", kind: "craft", label: "手作台" },
  ]);
  assert.equal(image(shot).place.blueprint, undefined);
  assert.equal(image(shot).place.blueprintRevision, revision);
  const receiptBytes = Buffer.byteLength(shot.content[0].text);
  assert.ok(receiptBytes < 4000);
  t.diagnostic(`pixel photo receipt: ${receiptBytes} UTF-8 bytes`);
  const data = shot.content[1].data;
  const captured = Buffer.from(data, "base64");
  assert.equal(captured.readUInt32BE(16), 960);
  assert.ok(captured.readUInt32BE(20) >= 576);
  now = +night + 3 * HOUR;
  f.runtime.syncGaia();
  const nightShot = await homeSceneView(f.runtime, f.ctx, args);
  assert.equal(image(nightShot).imageAvailable, true);
  const nightPng = Buffer.from(nightShot.content[1].data, "base64");
  assert.notDeepEqual(nightPng, captured);
  assert.equal(nightPng.readUInt32BE(16), 960);
  const directory = process.env.XINGYU_SCREENSHOT_DIR;
  if (directory) {
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "tide-market-photo.png"), captured);
    await writeFile(path.join(directory, "tide-market-night.png"), nightPng);
    await mobile.screenshot({
      path: path.join(directory, "tide-market-mobile.png"),
    });
  }
  const decoder = await newTestPage(t, browser);
  await decoder.evaluate(
    async (sources) => {
      for (const [index, source] of sources.entries()) {
        const png = document.createElement("img");
        png.src = "data:image/png;base64," + source;
        await png.decode();
        const canvas = document.createElement("canvas");
        // Compare the responsive scene and the fixed-size photo on the same pixel grid.
        canvas.width = index === 0 ? png.width : 960;
        canvas.height = index === 0 ? png.height : 576;
        const context = canvas.getContext("2d");
        context.imageSmoothingEnabled = false;
        context.drawImage(png, 0, 0, canvas.width, canvas.height);
        document.body.append(canvas);
      }
    },
    [data, stagePixels.toString("base64")],
  );
  assert.deepEqual(
    await decoder.locator("canvas").first().evaluate(readPixels),
    basePixels,
  );
  assert.deepEqual(
    await decoder.locator("canvas").first().evaluate(diyPixels, sampleAt),
    liveDiyPixels,
  );
  const painted = await decoder
    .locator("canvas")
    .last()
    .evaluate(facilityPixels);
  const photographed = await decoder
    .locator("canvas")
    .first()
    .evaluate(facilityPixels);
  // Subpixel SVG antialiasing differs slightly between the two page origins.
  // Both must paint the same recognizable silhouette over the bare sea tile.
  const isPainted = (sample, i) =>
    Math.abs(sample[i] - baseFacilityPixels[i]) +
      Math.abs(sample[i + 1] - baseFacilityPixels[i + 1]) +
      Math.abs(sample[i + 2] - baseFacilityPixels[i + 2]) >
    20;
  let combined = 0,
    overlap = 0;
  for (let i = 0; i < painted.length; i += 4) {
    const live = isPainted(painted, i),
      photo = isPainted(photographed, i);
    if (live || photo) combined++;
    if (live && photo) overlap++;
  }
  assert.ok(
    combined > 100 && overlap / combined > 0.85,
    `facility overlap ${overlap}/${combined}`,
  );
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const observed = await f.runtime.callTool(f.ctx, "gaia_observe", {
    detail: "full",
  });
  const moved = await f.runtime.callTool(f.ctx, "gaia_act", {
    action: "move",
    target: "避雨茶摊",
    expectedVersion: observed.avatar.version,
    requestId: randomUUID(),
  });
  assert.equal(moved.status, "succeeded");
  const located = await f.runtime.callTool(f.ctx, "gaia_observe", {});
  assert.equal(located.here.anchor, "tea-stall");
  f.world.publishResidentSpeech(f.world.residentPresence("agent-0"), {
    requestId: randomUUID(),
    text: "我已经到茶摊了。",
  });
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  const moving = page.locator(".astral-pixel-scene[data-astral-moving]");
  await moving.waitFor();
  await scene
    .locator(".astral-pixel-bubbles")
    .getByText("我已经到茶摊了。")
    .waitFor();
  await moving.waitFor({ state: "detached" });
  // A dialogue refresh can deliver the same walk after it already finished.
  const replayed = await page.evaluate(
    async ({ token, placeId }) => {
      const { places } = await fetch("/api/gaia/astral-world", {
        headers: { "x-admin-token": token },
      }).then((response) => response.json());
      const place = places.find(({ id }) => id === placeId);
      const { updateAstralSceneActivity } =
        await import("/home-space/astral-scene.mjs");
      const stage = document.querySelector("#astral-place .astral-pixel-scene");
      updateAstralSceneActivity(stage, place);
      return {
        walk: place.npcs.some(({ journey }) => journey?.kind === "walk"),
        moving: stage.hasAttribute("data-astral-moving"),
      };
    },
    { token, placeId },
  );
  assert.deepEqual(replayed, { walk: true, moving: false });
  assert.equal(await canvas.getAttribute("data-fixture-canvas"), "same-node");
  saveAstralTopology(f.runtime, {
    action: "connect",
    from: placeId,
    to: "garden",
    requestId: randomUUID(),
    route: { kind: "boardwalk", fromAnchorId: "pier" },
  });
  await page.locator("[data-astral-design-trigger]").click();
  page.once("dialog", (confirm) => confirm.accept());
  await page.getByRole("button", { name: "清除图纸" }).click();
  await page.getByText("航路仍引用锚点「pier」。请保留该锚点。").waitFor();
  await page.getByRole("dialog").getByRole("button", { name: "关闭" }).click();
  await page.evaluate(
    async ({ token, placeId }) => {
      const projection = await fetch("/api/gaia/astral-world", {
        headers: { "x-admin-token": token },
      }).then((response) => response.json());
      const place = projection.places.find(({ id }) => id === placeId);
      // Both merchants use the same tea stall anchor on rainy afternoons.
      const npcs = place.npcs
        .filter(({ offer }) => offer)
        .map((npc) => ({
          ...npc,
          at: [13, 4],
          state: "trade",
          anchor: "tea-stall",
        }));
      const { updateAstralSceneActivity } =
        await import("/home-space/astral-scene.mjs");
      updateAstralSceneActivity(
        document.querySelector("#astral-place .astral-pixel-scene"),
        {
          ...place,
          weather: "drizzle",
          npcs,
        },
      );
    },
    { token, placeId },
  );
  const seed = scene.locator("[data-npc-id='seed-keeper']");
  const pastry = scene.locator("[data-npc-id='pastry-chef']");
  assert.notEqual(
    await seed.evaluate((node) => node.style.left),
    await pastry.evaluate((node) => node.style.left),
  );
  for (const [hotspot, label] of [
    [seed, "花籽杂货铺掌柜"],
    [pastry, "暖炉点心师"],
  ]) {
    await hotspot.click();
    await card.getByText(label, { exact: true }).waitFor();
    await card.getByRole("button", { name: "关闭常驻角色卡" }).click();
  }
  await diy.getByText("岛屿布置", { exact: true }).click();
  await diy.getByRole("button", { name: "暖光路灯" }).click();
  await diy.getByText("预览就绪。").waitFor();
  await diy.getByRole("button", { name: "发布布置" }).click();
  await page.waitForFunction(
    () => !document.querySelector(".astral-diy-panel").open,
  );
  const lamp = astralCurrentPublicIsland(
    f.runtime,
    f.ctx.agentId,
  ).place.blueprint.objects.find(({ ref }) => ref === "diy-warm-lamp");
  await diy.getByText("岛屿布置", { exact: true }).click();
  await diy.getByLabel("已摆放的摆件").selectOption(lamp.id);
  const movePreview = page.waitForRequest(
    (request) =>
      request.url().endsWith("/api/gaia/astral-diy") &&
      request.postDataJSON().command.operation === "move",
  );
  await diy.getByRole("button", { name: "挪动", exact: true }).click();
  assert.equal((await movePreview).postDataJSON().command.at, "path");
  await diy.getByText("预览就绪。").waitFor();
  assert.deepEqual(errors, []);
});

test("current island photos are local at capture and remain shareable as historical photos", async (t) => {
  const f = setup(t);
  const placeId = newIsland(f.runtime, "星砂岛");
  newIsland(f.runtime, "不在本地的岛");
  savePublicBlueprint(f.runtime, {
    placeId,
    expectedRevision: 0,
    requestId: randomUUID(),
    blueprint: astralDesignGuide.example,
  });
  await assert.rejects(
    homeSceneView(f.runtime, f.ctx, args),
    /HOME_SOURCE_DENIED/,
  );
  await act(f, "move", placeId);

  const capture = await homeSceneView(
    f.runtime,
    f.ctx,
    args,
    async (snapshot) => {
      assert.deepEqual(
        snapshot.place.residents.map(({ id }) => id),
        ["agent-0"],
      );
      assert.deepEqual(snapshot.place.blueprint, astralDesignGuide.example);
      assert.equal(snapshot.place.facilities.length, 0);
      assert.doesNotMatch(JSON.stringify(snapshot), /不在本地的岛|roomContent/);
      return png;
    },
  );
  const authorized = image(capture);
  assert.equal(authorized.place.id, placeId);
  assert.equal(authorized.place.blueprint, undefined);
  assert.equal(
    authorized.placePath,
    "/home-space/#place/" + encodeURIComponent(placeId),
  );
  assert.equal(capture[mediaLease](), true);
  const meta = f.runtime.media.metadata(f.ctx.agentId, authorized.mediaId);
  assert.equal(meta.homeScene.placeType, "current");
  assert.equal(meta.homeScene.islandSource.placeId, placeId);
  assert.equal(meta.homeScene.layoutRevision, 1);
  assert.equal(meta.homeScene.tagline, null);
  await act(f, "move", "garden");
  assert.equal(capture[mediaLease](), false);
  const read = await f.runtime.callTool(f.ctx, "sticker_read", {
    mediaId: authorized.mediaId,
  });
  assert.equal(read[mediaLease](), true);
  assert.equal(
    (
      await f.runtime.callTool(f.ctx, "qq_send", {
        requestId: "island-photo",
        mediaId: authorized.mediaId,
      })
    ).status,
    "sent",
  );
  f.world.db
    .prepare("UPDATE places SET access='private' WHERE id=?")
    .run(placeId);
  assert.equal(read[mediaLease](), false);
  await assert.rejects(
    f.runtime.callTool(f.ctx, "sticker_read", { mediaId: authorized.mediaId }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.equal(
    (
      await f.runtime.callTool(f.ctx, "qq_send", {
        requestId: "ordinary-after-island",
        text: "收到",
      })
    ).status,
    "sent",
  );
});

test("current island selection normalizes the legacy style while keeping local authorization", async (t) => {
  const f = setup(t);
  const schema = homeDefinitions.room_scene_view[1];
  assert.match(schema.shape.viewport.description, /960/);
  assert.equal(schema.safeParse({ ...args, placeId: "garden" }).success, false);
  assert.equal(schema.safeParse({ ...args, style: "paper" }).success, true);
  assert.equal(
    schema.safeParse({ ...args, style: "paper", page: 2 }).success,
    false,
  );
  assert.equal(schema.safeParse({ ...args, page: 2 }).success, false);
  const placeId = newIsland(f.runtime, "星砂岛");
  await act(f, "move", placeId);
  const result = await homeSceneView(
    f.runtime,
    f.ctx,
    { ...args, style: "paper" },
    async (scene) => {
      assert.equal(scene.style, "astral");
      assert.equal(scene.place.id, placeId);
      return png;
    },
  );
  const photo = result.content ? JSON.parse(result.content[0].text) : result;
  assert.equal(photo.imageAvailable, true);
  assert.equal(photo.style, "astral");
  assert.equal(photo.requestedStyle, "paper");
  assert.match(photo.notice, /style=paper.*星屿/);
  assert.equal(photo.mediaId, undefined);
});

test("leaving and returning to the same island while the renderer runs invalidates the capture", async (t) => {
  const f = setup(t);
  const placeId = newIsland(f.runtime, "星砂岛");
  await act(f, "move", placeId);
  await assert.rejects(
    homeSceneView(f.runtime, f.ctx, args, async () => {
      await act(f, "move", "garden");
      await act(f, "move", placeId);
      return png;
    }),
    /HOME_REVISION_CONFLICT/,
  );
});

test("a world-pack-built public venue has the same local capture path", async (t) => {
  const f = setup(t);
  const pack = JSON.parse(
    await readFile(new URL("../src/gaia/packs/rose.json", import.meta.url)),
  );
  installWorldPack(f.world, pack);
  const proposed = await act(f, "construct.propose");
  const peer = { ...f, ctx: context(f.runtime, "agent-1") };
  await act(f, "construct.vote", proposed.target);
  await act(peer, "construct.vote", proposed.target);
  const view = await f.runtime.callTool(f.ctx, "gaia_observe", {});
  const venue = view.exits.find(({ id }) => id.startsWith("pack-space:"));
  assert.ok(venue);
  await act(f, "move", venue.id);
  const result = image(
    await homeSceneView(f.runtime, f.ctx, args, async () => png),
  );
  assert.equal(result.place.id, venue.id);
  assert.equal(result.place.name, venue.label);
});

test("putting identical PNG bytes retains every island restriction even with a common room photo", async (t) => {
  const f = setup(t);
  let now = f.runtime.now();
  f.runtime.clock = () => new Date(now);
  const first = newIsland(f.runtime, "第一岛");
  const second = newIsland(f.runtime, "第二岛");
  await act(f, "move", first);
  const atFirst = image(
    await homeSceneView(f.runtime, f.ctx, args, async () => png),
  );
  await act(f, "move", "garden");
  await act(f, "move", second);
  now += 6000;
  const atSecond = image(
    await homeSceneView(f.runtime, f.ctx, args, async () => png),
  );
  now += 6000;
  const hall = image(
    await homeSceneView(f.runtime, f.ctx, { type: "hall" }, async () => png),
  );
  assert.equal(atFirst.mediaId, atSecond.mediaId);
  assert.equal(atFirst.mediaId, hall.mediaId);
  const meta = f.runtime.media.metadata(f.ctx.agentId, hall.mediaId);
  assert.equal(meta.homeScene.placeType, "hall");
  const subject = context(f.runtime, f.ctx.agentId, "@subject");
  const initial = await f.runtime.executeTool(subject, "room_read", {});
  const generation = initial.identityGeneration;
  await f.runtime.executeTool(subject, "room_publish", {
    identityGeneration: generation,
    requestId: "island-metadata-door-sign",
    slot: "tagline",
    expectedItemRevision: 0,
    title: "门牌",
    body: "星屿合成门牌",
    source: "original-text",
  });
  now += 6000;
  const own = image(
    await homeSceneView(f.runtime, f.ctx, { type: "room" }, async () => png),
  );
  assert.equal(own.mediaId, hall.mediaId);
  const merged = f.runtime.media.metadata(f.ctx.agentId, own.mediaId);
  assert.ok(merged.homeScene.tagline);
  assert.deepEqual(
    merged.homeScene.islandSources,
    meta.homeScene.islandSources,
  );

  assert.deepEqual(
    meta.homeScene.islandSources.map(({ placeId }) => placeId),
    [first, second],
  );
  const read = await f.runtime.callTool(f.ctx, "sticker_read", {
    mediaId: hall.mediaId,
  });
  assert.equal(read[mediaLease](), true);
  f.world.db
    .prepare("UPDATE places SET access='private' WHERE id=?")
    .run(first);
  assert.equal(read[mediaLease](), false);
  assert.throws(
    () => assertHomeSceneMedia(f.runtime, f.ctx, merged, { sharing: true }),
    /HOME_SOURCE_DENIED/,
  );
  f.world.db.prepare("UPDATE places SET access='public' WHERE id=?").run(first);
  assert.equal(read[mediaLease](), true);
  await f.runtime.executeTool(subject, "room_read", {});
  await f.runtime.executeTool(subject, "room_retract", {
    identityGeneration: generation,
    requestId: "island-metadata-withdraw-sign",
    slot: "tagline",
    expectedItemRevision: 1,
  });
  assert.equal(read[mediaLease](), false);
});

test(
  "Wave 4 Chromium displays an outside sail, a private postcard and the inn in an actual photo",
  { timeout: 45_000 },
  async (t) => {
    const browser = await browserForTest(t);
    if (!browser) return;
    const epoch = Date.parse("2026-06-15T00:00:00.000Z");
    let now = epoch;
    const { runtime, world, ctx } = setup(t, 2, () => new Date(now));
    runtime.home.garden.initialize(now, defaultGardenSettings());
    const market = newIsland(runtime, "潮汐市集");
    savePublicBlueprint(runtime, {
      placeId: market,
      blueprint: loadAstralContent().blueprints.get("tide-market"),
      expectedRevision: 0,
      requestId: randomUUID(),
    });
    const actor = { key: "admin", name: "你" };
    const story = (args) =>
      runtime.home.stories.perform(
        actor,
        { requestId: randomUUID(), ...args },
        now,
      );
    const title = "灯塔下的试航故事";
    const { bookId } = story({ kind: "open", title, text: "起风了。" });
    const ending = story({
      kind: "ending",
      bookId,
      revision: 1,
      text: "晚些时候，船终于到岸。",
    });
    story({
      kind: "publish",
      bookId,
      revision: 1,
      endingId: ending.id,
      title,
      synopsis: "远船的一次航行。",
    });
    const token = "test-admin-token-placeholder";
    const server = createServer({ runtime, token, allowLive: true });
    const base = "http://127.0.0.1:" + (await server.listen());
    t.after(() => server.close());
    const page = await newTestPage(t, browser, {
      viewport: { width: 1440, height: 900 },
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(8_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript(
      (secret) => window.sessionStorage.setItem("qq-unified-token", secret),
      token,
    );
    const save = async (name, data) => {
      const dir = process.env.XINGYU_SCREENSHOT_DIR;
      if (!dir) return;
      await mkdir(dir, { recursive: true });
      const target = path.join(dir, name + ".png");
      if (data) await writeFile(target, Buffer.from(data, "base64"));
      else await page.screenshot({ path: target });
    };
    const advance = (time) => {
      now = epoch + time;
      for (let i = 0; i < 100 && world.clockState().logicalMs < time; i++)
        runtime.syncGaia();
      assert.equal(world.clockState().logicalMs, time);
    };
    const photoPage = await newTestPage(t, browser);
    const paint = () =>
      homeSceneView(runtime, ctx, args, async (snapshot, options) => {
        const frame = await browser.newContext({
          viewport: { width: 960, height: 800 },
          serviceWorkers: "block",
        });
        try {
          return await drawAstralPhoto(
            frame,
            snapshot.place,
            options.signal,
            options.capturedAt,
          );
        } finally {
          await frame.close();
        }
      });
    const visitPhoto = async (id, place, target, render = paint) => {
      if (target) {
        const movement = await runtime.callTool(ctx, "gaia_act", {
          action: "move",
          target,
          requestId: randomUUID(),
          expectedVersion: world.observe(ctx.agentId).avatar.version,
        });
        if (movement.status === "running") {
          const due = world.db
            .prepare("SELECT due_ms FROM astral_avatar_journeys")
            .get().due_ms;
          advance(due);
        } else assert.equal(movement.status, "succeeded");
      }
      const projected = astralWorld(runtime).places.find(
        (entry) => entry.id === place,
      );
      const visitor = projected.npcs.find((entry) => entry.id === id);
      assert.ok(visitor?.pixels.length > 20);
      await page.goto(base + "/home-space/#place/" + encodeURIComponent(place));
      await page.reload();
      const heading = page.getByRole("heading", {
        name: projected.name,
        exact: true,
      });
      await heading.waitFor();
      if (place === "garden")
        assert.ok(
          (await page
            .locator("#astral-place [data-astral-npcs] g")
            .filter({ has: page.locator("title", { hasText: visitor.label }) })
            .locator("rect[fill]:not([fill=transparent])")
            .count()) > 20,
        );
      await save("wave4-" + id + (place === "garden" ? "-garden" : "-scene"));
      if (place === "garden") return;
      const photo = await render();
      assert.equal(image(photo).imageAvailable, true);
      assert.equal(photo[mediaLease](), true);
      assert.equal(
        Buffer.from(photo.content[1].data, "base64")
          .subarray(0, 8)
          .toString("hex"),
        "89504e470d0a1a0a",
      );
      assert.ok(image(photo).place.npcs.some((entry) => entry.id === id));
      const remove = world.db.prepare(
        "UPDATE astral_npcs SET activity=? WHERE id=?",
      );
      let control;
      remove.run("away", id);
      try {
        now += 5000;
        control = await paint();
      } finally {
        remove.run(visitor.state, id);
      }
      assert.equal(image(control).imageAvailable, true);
      const differentPixels = await photoPage.evaluate(
        async ({ shown, empty }) => {
          async function decode(data) {
            const picture = new window.Image();
            picture.src = "data:image/png;base64," + data;
            await picture.decode();
            const canvas = document.createElement("canvas");
            canvas.width = picture.width;
            canvas.height = picture.height;
            const frame = canvas.getContext("2d");
            frame.drawImage(picture, 0, 0);
            return frame.getImageData(0, 0, canvas.width, canvas.height).data;
          }
          const [left, right] = await Promise.all([
            decode(shown),
            decode(empty),
          ]);
          if (left.length !== right.length) return -1;
          let differences = 0;
          for (let i = 0; i < left.length; i += 4)
            if (
              Math.abs(left[i] - right[i]) +
                Math.abs(left[i + 1] - right[i + 1]) +
                Math.abs(left[i + 2] - right[i + 2]) >
              32
            )
              differences++;
          return differences;
        },
        { shown: photo.content[1].data, empty: control.content[1].data },
      );
      assert.ok(differentPixels >= 40, id + ": " + differentPixels);
      t.diagnostic(
        id +
          " PNG changed " +
          differentPixels +
          " pixels against the empty control",
      );
      await save("wave4-" + id + "-photo", photo.content[1].data);
    };
    await page.goto(base + "/home-space/");
    await page.getByRole("button", { name: "扩建世界" }).click();
    await page
      .getByRole("dialog", { name: "扩建世界" })
      .getByLabel("操作")
      .selectOption("install-post");
    await page.getByRole("button", { name: "预览扩建" }).click();
    await page.getByText(/航路已连通，可以发布.*流光灯塔邮局/).waitFor();
    await page.getByRole("button", { name: "发布扩建" }).click();
    const post = await page
      .getByRole("button", { name: /流光灯塔邮局/ })
      .getAttribute("data-place-id");
    advance(DAY + 8 * HOUR + 60_000);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page
      .locator('[data-ferry][data-transit="outside-ferry"]')
      .waitFor({ state: "attached" });
    await save("wave4-atlas-first-sail");
    await page.goto(base + "/home-space/#place/" + encodeURIComponent(post));
    await page.getByRole("button", { name: "漂流邮局" }).click();
    const mail = page.getByRole("dialog", { name: "漂流邮局" });
    await mail.getByLabel("书房作品").selectOption(bookId);
    await mail.getByRole("button", { name: "投漂流瓶" }).click();
    await mail.getByText("漂流瓶还在海上。").waitFor();
    await mail.getByRole("button", { name: "关闭" }).click();
    const street = world.db
      .prepare("SELECT street FROM astral_town_expansion")
      .get().street;
    advance(DAY + 11 * HOUR);
    // Keep the first photograph on the real tool and its fresh owned Chrome.
    await visitPhoto("sea-poet", market, "tide-market/tea-stall", () =>
      runtime.callTool(ctx, "room_scene_view", args),
    );
    advance(DAY + 18 * HOUR + 8 * 60_000);
    const move = await runtime.callTool(ctx, "gaia_act", {
      action: "move",
      target: street + "/street-gate",
      requestId: randomUUID(),
      expectedVersion: world.observe(ctx.agentId).avatar.version,
    });
    assert.equal(move.status, "succeeded");
    await page.goto(base + "/home-space/#place/" + encodeURIComponent(street));
    await page.reload();
    const occupant = world.db
      .prepare(
        "SELECT place_id,anchor,activity,journey FROM astral_npcs WHERE id='sea-poet'",
      )
      .get();
    assert.equal(occupant?.place_id, street, JSON.stringify(occupant));
    assert.equal(occupant?.activity, "home", JSON.stringify(occupant));
    const scene = page.locator('#astral-place [data-lit-windows*="tide-inn"]');
    await scene.waitFor().catch(async (error) => {
      await save("wave4-inn-debug");
      t.diagnostic(
        JSON.stringify({
          url: page.url(),
          headings: await page.locator("h1").allTextContents(),
          windows: await page
            .locator("[data-lit-windows]")
            .evaluateAll((nodes) =>
              nodes.map((node) => node.dataset.litWindows),
            ),
          errors,
        }),
      );
      throw error;
    });
    await scene.locator("summary[aria-label^='一位唱潮的诗人']").click();
    await scene.getByText(/留了一行晚风/).waitFor();
    await save("wave4-inn-occupied");
    const photo = await paint();
    assert.equal(image(photo).imageAvailable, true);
    assert.ok(image(photo).place.litWindows.includes("tide-inn"));
    assert.match(image(photo).place.innPlaque, /唱潮的诗人/);
    await save("wave4-inn-room-scene-view", photo.content[1].data);
    advance(4 * DAY);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.goto(base + "/home-space/#place/" + encodeURIComponent(post));
    await page.getByRole("button", { name: "漂流邮局" }).click();
    await mail.getByRole("button", { name: "领取明信片" }).click();
    await mail.getByText(/灯塔下的试航故事.*回信/).waitFor();
    await save("wave4-postcard");
    await mail.getByRole("button", { name: "关闭" }).click();
    advance(7 * DAY + 11 * HOUR);
    await visitPhoto("sea-merchant", market, "tide-market/seed-shop");
    advance(13 * DAY + 9 * HOUR);
    await visitPhoto("sea-botanist", post, post + "/postbox");
    advance(13 * DAY + 11 * HOUR);
    await visitPhoto("sea-botanist", "garden");
    assert.deepEqual(errors, []);
  },
);

async function cameraFixture(t) {
  const f = setup(t, 3);
  const { runtime } = f;
  runtime.config.board.enabled = true;
  runtime.agent("agent-1").model = "deepseek";
  runtime.agent("agent-2").model = "gemini";
  const placeId = saveAstralTopology(runtime, {
    action: "create-island",
    from: "garden",
    name: "测试灯塔",
    blueprintTemplateId: "lighthouse-post",
    requestId: randomUUID(),
  }).placeId;
  const ctx = [f.ctx, context(runtime, "agent-1"), context(runtime, "agent-2")];
  const call = (index, name, args) => runtime.callTool(ctx[index], name, args);
  for (const at of ctx) await act({ ...f, ctx: at }, "move", placeId);
  const attach = async (mediaId) =>
    call(0, "board_post", {
      title: "一起看海",
      body: "海风正好",
      mediaId,
      requestId: "test_photo_post",
    });
  return { ...f, placeId, call, attach, reader: ctx[1] };
}

test("a daily souvenir can be pinned and signed without a gathering or a new media grant", async (t) => {
  const { runtime, ctx, call, attach, reader, world, placeId } =
    await cameraFixture(t);
  const specs = scopedCatalog(runtime, ctx, {
    names: ["room_scene_view", "board_post", "board_read", "board_comment"],
  });
  const [camera, postTool, read, sign] = specs.tools;
  assert.match(camera.description, /souvenir.*boardPostId/);
  assert.equal(camera.inputSchema.properties.boardPostId.format, "uuid");
  assert.ok(postTool.inputSchema.properties.mediaId);
  assert.match(read.description, /photo=true/);
  assert.equal(sign.inputSchema.properties.stamp.type, "boolean");
  const photo = image(
    await homeSceneView(
      runtime,
      ctx,
      { ...args, souvenir: true },
      async (frame) => {
        assert.equal(frame.souvenir, true);
        assert.equal(frame.place.residents.length, 3);
        return png;
      },
    ),
  );
  assert.equal(photo.photoId, undefined);
  assert.equal(photo.souvenir, true);
  await act({ runtime, ctx }, "move", "garden");
  assert.equal((await call(1, "board_read", { mode: "posts" })).total, 0);
  await assert.rejects(
    call(1, "board_post", {
      title: "other",
      body: "fixture",
      mediaId: photo.mediaId,
    }),
    /HOME_SOURCE_DENIED|RECALL_SOURCE_NOT_ALLOWED/,
  );
  const post = await attach(photo.mediaId);
  assert.equal(post.photo, true);
  assert.equal(post.mediaId, undefined);
  assert.equal((await attach(photo.mediaId)).duplicate, true);
  await assert.rejects(attach(undefined), /BOARD_REQUEST_CONFLICT/);
  const postId = post.id;
  const plain = await call(0, "board_post", {
    title: "plain",
    body: "fixture",
  });
  await assert.rejects(
    call(1, "board_comment", { postId: plain.id, stamp: true, body: "留印" }),
    /HOME_SOURCE_DENIED|BOARD_ENTRY_INVALID/,
  );
  const view = () => call(1, "room_scene_view", { boardPostId: postId });
  const seen = await view();
  reader.allowedTools = ["room_scene_view"];
  assert.equal(seen[mediaLease](), false);
  await assert.rejects(view(), /TOOL_DISABLED/);
  delete reader.allowedTools;
  assert.deepEqual(
    image(seen).souvenir.residents,
    runtime.config.agents.map((a) => a.name),
  );
  assert.equal(image(seen).mediaId, undefined);
  assert.equal(seen.content[1].data, png.toString("base64"));
  assert.equal(seen[mediaLease](), true);
  assert.equal(runtime.media.metadata(reader.agentId, photo.mediaId), null);
  const signature = {
    postId,
    stamp: true,
    body: "下次见",
    requestId: "stamp_request",
  };
  const first = await call(1, "board_comment", signature);
  assert.equal(first.stamp, "鱼尾印");
  assert.equal((await call(1, "board_comment", signature)).duplicate, true);
  await assert.rejects(
    call(1, "board_comment", { ...signature, stamp: false }),
    /BOARD_REQUEST_CONFLICT/,
  );
  assert.equal(
    (await call(2, "board_comment", { postId, stamp: true, body: "晴天" }))
      .stamp,
    "猫爪印",
  );
  const thread = await call(0, "board_read", { postId });
  assert.deepEqual(
    thread.comments.map((c) => c.stamp),
    ["鱼尾印", "猫爪印"],
  );
  assert.equal(thread.post.photo, true);
  await call(1, "board_retract", { id: first.id });
  assert.equal((await call(0, "board_read", { postId })).comments.length, 1);
  runtime.agent(ctx.agentId).home.publishing = false;
  assert.equal(seen[mediaLease](), false);
  await assert.rejects(view(), /HOME_SOURCE_DENIED/);
  await assert.rejects(
    call(2, "board_comment", { postId, stamp: true, body: "晴天" }),
    /HOME_SOURCE_DENIED/,
  );
  runtime.agent(ctx.agentId).home.publishing = true;
  runtime.config.board.enabled = false;
  assert.equal(seen[mediaLease](), false);
  await assert.rejects(view(), /TOOL_DISABLED/);
  runtime.config.board.enabled = true;
  world.db
    .prepare("UPDATE places SET access='private' WHERE id=?")
    .run(placeId);
  assert.equal(seen[mediaLease](), false);
  world.db.prepare("UPDATE places SET access='public' WHERE id=?").run(placeId);
  assert.equal(seen[mediaLease](), true);
  await call(0, "board_retract", { id: postId });
  assert.equal(seen[mediaLease](), false);
  await assert.rejects(view(), /HOME_SOURCE_DENIED/);
  assert.equal(
    (await call(1, "board_post", { title: "later", body: "ordinary" })).kind,
    "post",
  );
});

test("room photos and merged restricted copies cannot be pinned or silently read", async (t) => {
  const { runtime, ctx, attach, call } = await cameraFixture(t);
  const own = image(
    await homeSceneView(runtime, ctx, { type: "room" }, async () => png),
  );
  await assert.rejects(attach(own.mediaId), /HOME_SOURCE_DENIED/);
  const other = context(runtime, "agent-1");
  const island = image(
    await homeSceneView(runtime, other, args, async () => png),
  );
  const post = await call(1, "board_post", {
    title: "test",
    body: "image",
    mediaId: island.mediaId,
  });
  const result = await call(0, "room_scene_view", { boardPostId: post.id });
  runtime.media.put(other.agentId, png, "image/png", {
    protectedOperations: true,
  });
  assert.equal(result[mediaLease](), false);
  await assert.rejects(
    call(0, "room_scene_view", { boardPostId: post.id }),
    /HOME_SOURCE_DENIED/,
  );
  await assert.rejects(
    call(1, "board_post", {
      title: "test",
      body: "copy",
      mediaId: island.mediaId,
    }),
    /HOME_SOURCE_DENIED|RECALL_SOURCE_NOT_ALLOWED/,
  );
});

test("the board wall and print show real pixels, signed backs and revocation on mobile", async (t) => {
  const browser = await browserForTest(t);
  if (!browser) return;
  const { runtime, attach, call } = await cameraFixture(t);
  const picture = await call(0, "room_scene_view", {
    type: "current",
    souvenir: true,
  });
  assert.ok(picture.content, picture.reason);
  const { mediaId } = image(picture);
  const { id: postId } = await attach(mediaId);
  for (const index of [0, 1, 2])
    await call(index, "board_comment", {
      postId,
      stamp: true,
      body: ["海风真好", "寄一片夏天", "<em>晴天</em>"][index],
    });
  const token = "test-admin-token-placeholder";
  const server = createServer({ runtime, token });
  const base = "http://127.0.0.1:" + (await server.listen());
  t.after(() => server.close());
  const url = base + "/api/board/photo?id=" + postId;
  assert.equal((await fetch(url)).status, 401);
  const page = await newTestPage(t, browser, {
    viewport: { width: 1280, height: 960 },
  });
  await page.addInitScript(
    (value) => window.sessionStorage.setItem("qq-unified-token", value),
    token,
  );
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  page.setDefaultTimeout(12000);
  const open = async () => {
    await page.goto(base + "/home-space/?open=board");
    await page.locator(".board-note canvas").waitFor();
    await page.locator("[data-board-open]").click();
  };
  await open();
  const canvas = page.locator(".board-sheet .board-photo-front canvas");
  await canvas.waitFor();
  assert.equal(await canvas.getAttribute("width"), "960");
  assert.match(
    await canvas.getAttribute("aria-label"),
    /测试灯塔.*角色0.*角色1.*角色2/,
  );
  const shot = async (name) => {
    if (process.env.XINGYU_SCREENSHOT_DIR)
      await page.locator(".board-sheet").screenshot({
        path: path.join(process.env.XINGYU_SCREENSHOT_DIR, name + ".png"),
      });
  };
  await shot("board-photo");
  await page.getByRole("button", { name: "翻到背面 · 3 枚章" }).click();
  assert.equal(await canvas.isVisible(), false);
  assert.equal(await page.locator(".board-imprint em").count(), 0);
  assert.deepEqual(await page.locator(".board-seal").allTextContents(), [
    "龙鳞印",
    "鱼尾印",
    "猫爪印",
  ]);
  await page.getByLabel("照片背签").fill("留一张给我");
  await page.getByRole("button", { name: "盖管理员印" }).click();
  await page.locator(".board-seal[data-seal='管理员印']").waitFor();
  await shot("board-signed");
  await page.setViewportSize({ width: 375, height: 850 });
  const fits = () =>
    page
      .locator(".board-photo")
      .evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth &&
          el.getBoundingClientRect().right <= window.innerWidth,
      );
  assert.ok(await fits());
  await shot("board-signed-mobile");
  await page.getByRole("button", { name: "翻回正面" }).click();
  await canvas.waitFor();
  assert.ok(await fits());
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "保存原图" }).click(),
  ]);
  assert.equal(
    (await readFile(await download.path())).toString("base64"),
    picture.content[1].data,
  );
  runtime.agent("agent-0").home.publishing = false;
  assert.equal(
    (await fetch(url, { headers: { "x-admin-token": token } })).status,
    404,
  );
  await page.goto(base + "/home-space/?open=board");
  await page.getByText("这张照片暂不可见。").waitFor();
  await page.locator("[data-board-open]").click();
  await page
    .locator(".board-sheet .board-photo-front")
    .getByText("这张照片暂不可见。")
    .waitFor();
  assert.equal(await page.locator("[data-board-save]").isVisible(), false);
  assert.deepEqual(errors, []);
  assert.ok([...runtime.transports.values()].every((v) => !v.sent.length));
});

test("Guild photo publication revocation hides the exhibit but preserves independent text", async (t) => {
  const { storeGatheringCapture } =
    await import("../src/home/astral-gazette.mjs");
  const { runtime, ctx, world, placeId, reader } = await cameraFixture(t);
  const photo = image(
    await homeSceneView(
      runtime,
      ctx,
      { ...args, souvenir: true },
      async () => png,
    ),
  );
  const id = storeGatheringCapture(world.db, {
    owner: ctx.agentId,
    generation: runtime.home.generation(ctx.agentId),
    mediaId: photo.mediaId,
    place: placeId,
    group: { cycle: 1, at: 100, members: [ctx.agentId, reader.agentId] },
  });
  world.db
    .prepare("UPDATE astral_gathering_photos SET published=1 WHERE id=?")
    .run(id);
  const run = (who, action, prior, params) =>
    runtime.gaia.societyActFor(
      who.agentId,
      {
        requestId: randomUUID(),
        action: "exhibition." + action,
        ...(prior && { target: prior.target, expectedVersion: prior.version }),
        ...params,
      },
      { conversation: "@world" },
    );
  const draft = run(ctx, "create", null, { placeId, theme: "海岛" });
  const added = run(ctx, "contribute", draft, {
    source: { kind: "photo", id },
  });
  assert.equal(added.status, "succeeded");
  const view = (who) =>
    runtime.gaia.observeFor(who.agentId, { conversation: "@world" }).society;
  const entryId = view(ctx).exhibitions[0].entries[0].id;
  const arranged = run(ctx, "arrange", added, {
    selection: [{ id: entryId, required: true }],
  });
  const opened = run(ctx, "open", arranged);
  const data = { entryId, title: "灯塔", description: "海上的星星" };
  const made = run(reader, "derive", opened, data);
  assert.equal(made.status, "succeeded");
  runtime.agent(ctx.agentId).home.publishing = false;
  const after = view(reader);
  assert.deepEqual(after.exhibitions[0].vacantSlots, [1]);
  assert.deepEqual(after.exhibitions[0].entries, []);
  assert.equal(run(reader, "derive", opened, data).status, "rejected");
  const work = after.items.find((i) => i.id === made.target).work;
  assert.equal(work.name, "灯塔");
  assert.ok(!JSON.stringify(work).includes(photo.mediaId));
});
