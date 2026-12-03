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

async function openPreparedGarden(t, { configure, beforeLogin } = {}) {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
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
  const token = randomUUID();
  const server = createServer({ runtime, token, allowLive: true });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1080, height: 860 },
  });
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
    garden.locator(".garden-nav").getByRole("button", { name, exact: true });
  await detail.getByRole("button", { name: "播种" }).waitFor();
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
      await page.route("**/api/home-garden", async (route) => {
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
