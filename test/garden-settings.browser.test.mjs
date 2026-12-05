import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { defaultGardenSettings, HOUR } from "../src/home/garden-rules.mjs";
import { createServer } from "../src/server.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { fixedWeather } from "./garden-fixtures.mjs";
import { config, fixture } from "./helpers.mjs";

let browser;
test.before(async () => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    return;
  }
  browser = await chromium.launch({ executablePath, headless: true });
});
test.after(() => browser?.close());

async function openPreparedGarden(t, { configure, prepare, beforeLogin } = {}) {
  if (!browser) {
    t.skip("local Chromium unavailable");
    return;
  }
  const cfg = config(1);
  cfg.desktopHome.enabled = true;
  let now = 1_800_000_000_000;
  const { runtime } = fixture(t, { cfg, clock: () => new Date(now) });
  runtime.initializeRuntime();
  const settings = defaultGardenSettings();
  settings.weather = fixedWeather();
  settings.events.rate = 0;
  configure?.(settings);
  runtime.home.garden.initialize(now, settings);
  prepare?.(runtime);
  const token = randomUUID();
  const server = createServer({ runtime, token, allowLive: true });
  t.after(() => server.close());
  const context = await browser.newContext({
    viewport: { width: 1080, height: 860 },
  });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await beforeLogin?.(page);
  await page.goto(`http://127.0.0.1:${await server.listen()}/?view=garden`);
  await page.locator("#token").fill(token);
  await page.locator("#login-button").click();
  return {
    page,
    errors,
    advance(hours) {
      now += hours * HOUR;
      runtime.syncGaia();
    },
  };
}

test("watering, harvesting and refresh preserve the garden settings draft and confirm navigation", async (t) => {
  const prepared = await openPreparedGarden(t, {
    configure(settings) {
      settings.startingWater = 10;
      settings.watering = 35;
      settings.crops.clover.hours = 1;
      settings.crops.clover.dailyWater = 0;
    },
  });
  if (!prepared) return;
  const { page, errors, advance } = prepared;
  const status = page.locator("[data-garden-status]");
  const garden = page.locator("#garden-page");
  const detail = garden.locator(".garden-inspector");
  const unrelated = garden.locator('[data-plot="2"]');
  const firstNav = page.locator('nav [data-section="home"]');
  const tab = (name) =>
    garden.locator(".garden-nav").getByRole("tab", { name, exact: true });
  await detail.getByRole("button", { name: "播种" }).waitFor();
  const width = page.viewportSize();
  await page.setViewportSize({ width: 375, height: width.height });
  const navigation = garden.getByRole("tablist", { name: "花园导航" });
  const board = navigation.getByRole("tab", { name: "花圃", selected: true });
  const event = navigation.getByRole("tab", { name: "今日事件" });
  for (const control of [board, event]) {
    const { width, height } = await control.boundingBox();
    assert.ok(width >= 44 && height >= 44);
  }
  assert.equal(
    await page.evaluate(() => globalThis.document.documentElement.scrollWidth),
    375,
  );
  await board.focus();
  await board.press("ArrowRight");
  assert.equal(await event.getAttribute("aria-selected"), "true");
  assert.equal(
    await event.evaluate((node) => node === node.ownerDocument.activeElement),
    true,
  );
  assert.equal(
    await garden.getByRole("tabpanel", { name: "今日事件" }).count(),
    1,
  );
  await event.press("End");
  const configuration = navigation.getByRole("tab", {
    name: "花园设置",
    selected: true,
  });
  assert.equal(await configuration.getAttribute("tabindex"), "0");
  await configuration.press("Home");
  assert.equal(await board.getAttribute("aria-selected"), "true");
  await page.setViewportSize(width);
  await firstNav.click();
  await page.waitForURL("**/?view=overview");
  await page.evaluate(() => globalThis.history.back());
  await page.waitForURL("**/?view=garden");
  await detail.getByRole("button", { name: "播种" }).click();
  await detail.getByRole("button", { name: "浇水" }).waitFor();

  await tab("花园设置").click();
  await garden.locator('[data-fold="garden-settings"] > summary').click();
  const settings = garden.locator("[data-garden-settings]");
  const form = await settings.elementHandle();
  const speed = settings.getByLabel("全园速度倍率");
  const crop = settings.locator('[data-crop="clover"]');
  await crop.locator("summary").click();
  const cropName = crop.getByLabel("名称", { exact: true });
  await speed.fill("5");
  await cropName.fill("尚未保存的三叶草");
  const plot = await unrelated.elementHandle();

  async function assertDraft() {
    assert.equal(await form.evaluate((node) => node.isConnected), true);
    assert.equal(await plot.evaluate((node) => node.isConnected), true);
    assert.equal(await speed.inputValue(), "5");
    assert.equal(await cropName.inputValue(), "尚未保存的三叶草");
    assert.equal(await crop.getAttribute("open"), "");
  }

  await tab("花圃").click();
  await detail.getByText(/水分 10 \/ 100/).waitFor();
  await detail.getByRole("button", { name: "浇水" }).click();
  await status.getByText("浇水完成", { exact: true }).waitFor();
  await detail.getByText(/水分 45 \/ 100/).waitFor();
  await assertDraft();

  const screenshots = process.env.QQ_TEST_GARDEN_SCREENSHOTS;
  if (screenshots) {
    await page.screenshot({ path: join(screenshots, "garden-watered.png") });
    await tab("花园设置").click();
    await cropName.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: join(screenshots, "garden-settings-draft.png"),
    });
    await tab("花圃").click();
  }

  advance(2);
  await garden.getByRole("button", { name: "刷新花园" }).click();
  await status.getByText("花园已刷新", { exact: true }).waitFor();
  await assertDraft();
  await detail.getByRole("button", { name: "收成" }).click();
  await status.getByText("收成完成", { exact: true }).waitFor();
  await detail.getByRole("button", { name: "播种" }).waitFor();
  await assertDraft();

  await tab("花园设置").click();
  let dialog = page.waitForEvent("dialog");
  const navigate = firstNav.click();
  let confirmation = await dialog;
  assert.equal(confirmation.type(), "confirm");
  assert.match(confirmation.message(), /未保存/);
  await confirmation.dismiss();
  await navigate;
  assert.match(page.url(), /\?view=garden$/);
  await assertDraft();

  dialog = page.waitForEvent("dialog");
  await page.evaluate(() => globalThis.history.forward());
  confirmation = await dialog;
  assert.equal(confirmation.type(), "confirm");
  await confirmation.dismiss();
  await page.waitForURL("**/?view=garden");
  await assertDraft();

  dialog = page.waitForEvent("dialog");
  const exit = garden.getByRole("link", { name: "返回花园岛" }).click();
  confirmation = await dialog;
  assert.equal(confirmation.type(), "beforeunload");
  await confirmation.dismiss();
  await exit;
  await assertDraft();

  await settings.getByRole("button", { name: "保存花园设置" }).click();
  await status.getByText("设置已保存", { exact: true }).waitFor();
  assert.equal(await speed.inputValue(), "5");
  await firstNav.click();
  await page.waitForURL("**/?view=overview");
  assert.deepEqual(errors, []);
});

test("the garden workspace reports a loading failure, retries, and shows a missing weather name", async (t) => {
  const workspace = "**/garden-art/workspace.js";
  const prepared = await openPreparedGarden(t, {
    async beforeLogin(page) {
      await page.route(workspace, (route) => route.abort(), { times: 1 });
      await page.route("**/api/home-gardens/garden", async (route) => {
        const response = await route.fetch();
        const garden = await response.json();
        delete garden.weather.name;
        await route.fulfill({ response, json: garden });
      });
    },
  });
  if (!prepared) return;
  const { page, errors } = prepared;
  const status = page.locator("[data-garden-status]");
  await status.getByText("花园工作台加载失败。", { exact: false }).waitFor();
  await status.getByRole("button", { name: "重试" }).click();
  await page
    .locator(".garden-workspace-head")
    .getByText(/天气未定/)
    .waitFor();
  assert.equal(await status.getByRole("button", { name: "重试" }).count(), 0);
  assert.equal(await page.locator(".garden-plot").count(), 9);
  assert.deepEqual(errors, []);
});

test("visible garden auto-refresh preserves drafts, retries failures, and stops in the background", async (t) => {
  let reads = 0;
  let failNext = false;
  let delayedRead;
  function delayNextRead() {
    delayedRead = {
      started: Promise.withResolvers(),
      complete: Promise.withResolvers(),
    };
    return delayedRead;
  }
  const prepared = await openPreparedGarden(t, {
    configure(settings) {
      settings.crops.clover.hours = 1;
      settings.crops.clover.dailyWater = 0;
    },
    async beforeLogin(page) {
      await page.clock.install();
      await page.route("**/api/home-gardens/garden", async (route) => {
        reads++;
        if (failNext) {
          failNext = false;
          return route.abort();
        }
        if (delayedRead) {
          const delay = delayedRead;
          delayedRead = undefined;
          delay.started.resolve();
          await delay.complete.promise;
          if (route.request().failure()) return;
        }
        await route.continue();
      });
    },
  });
  if (!prepared) return;
  const { page, errors, advance } = prepared;
  const garden = page.locator("#garden-page");
  const detail = garden.locator(".garden-inspector");
  const status = garden.locator("[data-garden-refresh-status]");
  const refreshResponse = () =>
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/home-gardens/garden",
    );
  const setHidden = (hidden) =>
    page.evaluate((hidden) => {
      Object.defineProperty(globalThis.document, "hidden", {
        configurable: true,
        value: hidden,
      });
      globalThis.document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await detail.getByRole("button", { name: "播种" }).click();
  await detail.getByRole("button", { name: "浇水" }).waitFor();
  await garden
    .locator(".garden-nav")
    .getByRole("tab", { name: "花园设置" })
    .click();
  await garden.locator('[data-fold="garden-settings"] > summary').click();
  const settings = garden.locator("[data-garden-settings]");
  const originalForm = await settings.elementHandle();
  const speed = settings.getByLabel("全园速度倍率");
  await speed.fill("3");
  const plot = garden.locator('[data-plot="1"]');
  assert.equal(reads, 1);
  advance(2);

  let response = refreshResponse();
  await page.clock.fastForward(30_000);
  assert.equal((await response).status(), 200);
  await plot.getByText("成熟", { exact: true }).waitFor({ state: "attached" });
  assert.equal(reads, 2);
  assert.equal(await originalForm.evaluate((node) => node.isConnected), true);
  assert.equal(await speed.inputValue(), "3");
  const screenshots = process.env.QQ_TEST_GARDEN_SCREENSHOTS;
  if (screenshots) {
    await speed.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(screenshots, "garden-auto-draft.png") });
  }

  failNext = true;
  await page.clock.fastForward(30_000);
  await status.getByText("连接中断，请重试。", { exact: false }).waitFor();
  assert.equal(reads, 3);
  response = refreshResponse();
  await status.getByRole("button", { name: "重试" }).click();
  assert.equal((await response).status(), 200);
  await status
    .getByRole("button", { name: "重试" })
    .waitFor({ state: "detached" });
  assert.equal(reads, 4);
  assert.equal(await speed.inputValue(), "3");

  const slowPoll = delayNextRead();
  await page.clock.fastForward(30_000);
  await slowPoll.started.promise;
  await page.clock.fastForward(90_000);
  assert.equal(reads, 5);
  const aborted = page.waitForEvent("requestfailed", {
    predicate: (request) =>
      new URL(request.url()).pathname === "/api/home-gardens/garden",
  });
  await setHidden(true);
  await aborted;
  slowPoll.complete.resolve();
  await page.clock.fastForward(90_000);
  assert.equal(reads, 5);

  await setHidden(false);
  response = refreshResponse();
  await page.clock.fastForward(30_000);
  assert.equal((await response).status(), 200);
  assert.equal(await speed.inputValue(), "3");
  assert.equal(reads, 6);

  const manual = delayNextRead();
  await garden.getByRole("button", { name: "刷新花园", exact: true }).click();
  await manual.started.promise;
  await setHidden(true);
  await setHidden(false);
  await page.clock.fastForward(30_000);
  assert.equal(reads, 7);
  assert.equal(
    await garden.locator("[data-garden-status]").textContent(),
    "花园已刷新",
  );
  manual.complete.resolve();
  await garden.locator(":scope[aria-busy]").waitFor({ state: "detached" });
  response = refreshResponse();
  await page.clock.fastForward(30_000);
  assert.equal((await response).status(), 200);
  assert.equal(reads, 8);

  page.once("dialog", (dialog) => dialog.accept());
  await page.locator('nav [data-section="home"]').click();
  await page.waitForURL("**/?view=overview");
  await page.clock.fastForward(90_000);
  assert.equal(reads, 8);
  assert.deepEqual(errors, []);
});

test("a saved custom crop in the twelfth bed has the same art and labels in every garden view", async (t) => {
  const crop = { id: "test-custom-clover", name: "试种三叶草" };
  const prepared = await openPreparedGarden(t, {
    configure(settings) {
      settings.startingWater = 10;
    },
    prepare(runtime) {
      const insert = runtime.gaia
        .layoutDatabase()
        .prepare(
          "INSERT INTO entities(id,place_id,kind,version,state) VALUES(?,'garden','garden-plot',1,?)",
        );
      for (const plot of [10, 11, 12])
        insert.run(
          "garden-plot:" + plot,
          JSON.stringify({ plot, sheltered: false }),
        );
    },
  });
  if (!prepared) return;
  const { page, errors } = prepared;
  const settingsTab = page
    .locator(".garden-nav")
    .getByRole("tab", { name: "花园设置", exact: true });
  await settingsTab.click();
  await page.locator('[data-fold="garden-settings"] > summary').click();
  const settings = page.locator("[data-garden-settings]");
  await settings.locator("[data-crop-id]").fill(crop.id);
  await settings.getByRole("button", { name: "新增作物" }).click();
  await settings
    .locator(`[data-crop="${crop.id}"]`)
    .getByLabel("名称", { exact: true })
    .fill(crop.name);
  const saved = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/home-gardens/garden/settings",
  );
  await settings.getByRole("button", { name: "保存花园设置" }).click();
  const configured = await (await saved).json();
  assert.equal(configured.catalog.crops[crop.id].art, "generic");
  assert.equal(configured.catalog.crops[crop.id].stages.sprouted, "发芽");
  assert.equal(
    configured.catalog.crops["sweet-corn"].harvestStages.tender,
    "嫩棒",
  );
  assert.equal(configured.catalog.eventKinds.merchant, "流浪商人");
  assert.equal(configured.plotCount, 12);
  await page.getByText("设置已保存", { exact: true }).waitFor();
  await page
    .locator(".garden-nav")
    .getByRole("tab", { name: "花圃", exact: true })
    .click();
  const tileSelector = '.garden-map-tile[data-plot="12"]';
  const consolePlot = page.locator(tileSelector);
  await consolePlot.click();
  const detail = page.locator(".garden-inspector");
  await detail.getByLabel("第 12 块的作物").selectOption(crop.id);
  await detail.getByRole("button", { name: "播种" }).click();
  await consolePlot.getByText(crop.name, { exact: true }).waitFor();
  assert.equal(await page.locator(".garden-map-tile").count(), 12);
  const origin = new URL(page.url()).origin;
  const token = await page.evaluate(() =>
    globalThis.sessionStorage.getItem("qq-unified-token"),
  );
  const context = page.context();
  const screenshots = process.env.QQ_TEST_GARDEN_SCREENSHOTS;

  async function assertTileAndReadArt(plot) {
    assert.equal(await plot.getAttribute("data-soil"), "low");
    assert.equal(await plot.locator("strong").textContent(), crop.name);
    assert.equal(
      await plot.locator(".garden-plot-status").textContent(),
      "已播种 · 缺水",
    );
    const img = plot.locator(".garden-art-plant");
    assert.equal(
      await img.evaluate((img) =>
        img.decode().then(() => img.naturalWidth > 0),
      ),
      true,
    );
    return {
      file: new URL(await img.getAttribute("src")).pathname,
      size: await img.getAttribute("data-size"),
      scale: await img.evaluate((node) =>
        Number(globalThis.getComputedStyle(node).scale),
      ),
    };
  }

  const consoleArt = await assertTileAndReadArt(consolePlot);
  assert.ok(consoleArt.scale > 0 && consoleArt.scale < 1);
  if (screenshots) {
    await page.evaluate(() => globalThis.scrollTo(0, 0));
    await page.screenshot({
      path: join(screenshots, "garden-shared-admin.png"),
      fullPage: true,
    });
  }
  // Keep the renderer focused on one garden view at a time.
  await page.close();

  const world = await context.newPage();
  world.setDefaultTimeout(8000);
  world.on("pageerror", (error) => errors.push(error.message));
  await world.addInitScript(
    (token) => globalThis.sessionStorage.setItem("qq-unified-token", token),
    token,
  );
  await world.goto(origin + "/home-space/#place/garden");
  const astralPlot = world.locator('#astral-place svg [data-plot="12"]');
  const astralPlant = astralPlot.locator('image[href*="/plant-seedling.webp"]');
  await astralPlant.waitFor();
  const label = crop.name + " · 已播种 · 缺水";
  assert.equal(
    await astralPlot.getAttribute("aria-label"),
    "第 12 块地 · " + label,
  );
  assert.equal(await astralPlot.getAttribute("data-soil"), "low");
  await world
    .locator("#astral-place")
    .getByText(label, { exact: true })
    .waitFor();
  const astralFile = new URL(await astralPlant.getAttribute("href")).pathname;
  assert.equal(astralFile, "/garden-art/plant-seedling.webp");
  assert.equal(consoleArt.file, astralFile);
  assert.equal(consoleArt.size, await astralPlant.getAttribute("width"));
  assert.equal(
    await world.locator("#astral-place svg [data-plot]").count(),
    12,
  );

  if (screenshots) {
    await world.screenshot({
      path: join(screenshots, "garden-shared-astral.png"),
      fullPage: true,
    });
  }
  await world.getByRole("button", { name: /^第 12 块花圃/ }).click();
  const dialog = world.getByRole("dialog", {
    name: "第 12 块花圃",
    exact: true,
  });
  await dialog.getByRole("heading", { name: crop.name }).waitFor();
  assert.equal(world.url(), origin + "/home-space/#place/garden");
  await dialog.getByRole("button", { name: "关闭" }).click();

  await world.goto(origin + "/?view=garden&gardenId=garden&plot=12");
  await world
    .locator('.garden-inspector[data-garden-detail="12"]')
    .getByRole("heading", { name: crop.name })
    .waitFor();
  assert.equal(
    await world.locator("#subtitle").textContent(),
    "一起照料 12 块共享花圃。",
  );
  await world
    .locator(".garden-nav")
    .getByRole("tab", { name: "花园记录", exact: true })
    .click();
  const journal = world.locator("[data-journal-body]");
  await journal.getByLabel("地块", { exact: true }).selectOption("12");
  const timeline = world.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/home-gardens/garden/journal" &&
      response.request().postDataJSON()?.plot === 12,
  );
  await journal.getByRole("button", { name: "筛选", exact: true }).click();
  assert.equal((await timeline).status(), 200);
  await journal
    .getByRole("button", { name: crop.name + "手帐 ↗" })
    .first()
    .waitFor();
  await world.close();

  const compact = await context.newPage();
  await compact.setViewportSize({ width: 430, height: 780 });
  compact.setDefaultTimeout(8000);
  compact.on("pageerror", (error) => errors.push(error.message));
  const compactUrl = origin + "/?view=compact-garden-test";
  await compact.route(compactUrl, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/garden-art/art.css"><main id="garden"></main>',
    }),
  );
  await compact.goto(compactUrl);
  await compact.evaluate(async (token) => {
    const { bindGardenWorkspace } = await import("/garden-art/workspace.js");
    const result = await fetch("/api/home-garden", {
      headers: { "x-admin-token": token },
    });
    bindGardenWorkspace(globalThis.document.querySelector("#garden"), {
      compact: true,
      initialPlot: 12,
    }).draw(await result.json());
  }, token);
  const compactArt = await assertTileAndReadArt(compact.locator(tileSelector));
  assert.deepEqual(compactArt, consoleArt);
  assert.equal(await compact.locator(".garden-map-tile").count(), 12);
  if (screenshots) {
    await compact.screenshot({
      path: join(screenshots, "garden-shared-compact.png"),
      fullPage: true,
    });
  }
  await compact.close();
  assert.deepEqual(errors, []);
});
