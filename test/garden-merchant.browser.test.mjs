import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { chromium } from "playwright-core";
import { defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { createServer } from "../src/server.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { fixedWeather } from "./garden-fixtures.mjs";
import { config, fixture } from "./helpers.mjs";

test("a booted garden offers and selects both merchant purchase modes", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const now = 1_800_000_000_000;
  const cfg = config(1);
  cfg.desktopHome.enabled = true;
  const { runtime } = fixture(t, {
    cfg,
    clock: () => new Date(now),
  });
  runtime.initializeRuntime();
  const settings = defaultGardenSettings();
  settings.weather = fixedWeather();
  settings.events.rate = 1;
  for (const [id, entry] of Object.entries(settings.events.entries))
    entry.enabled = id === "merchant";
  settings.events.entries.merchant.conditions = [];
  settings.events.entries.merchant.effect.giftOffers = [
    { giftId: "dried-fish", stock: 1, price: 12 },
  ];
  runtime.home.garden.initialize(now, settings);
  const token = randomUUID();
  const server = createServer({ runtime, token, allowLive: true });
  const port = await server.listen();
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 430, height: 800 } });
  page.setDefaultTimeout(8000);
  await page.goto(`http://127.0.0.1:${port}/?view=garden`);
  await page.locator("#token").fill(token);
  await page.locator("#login-button").click();
  await page.locator("#content").waitFor();
  await page.getByRole("button", { name: "今日事件", exact: true }).click();
  await page.getByRole("button", { name: "小礼物", exact: true }).click();
  const gift = page.locator(".garden-merchant .garden-shelf article", {
    hasText: "小鱼干",
  });
  await gift.locator("summary").click();
  const mode = gift.getByLabel("购买方式");
  assert.deepEqual(await mode.getByRole("option").allTextContents(), [
    "买下收好",
    "买下送给…",
  ]);
  assert.equal(await mode.isEnabled(), true);
  assert.deepEqual(await mode.selectOption("send"), ["send"]);
  const recipient = gift.getByLabel("送给", { exact: true });
  await recipient.selectOption({ label: "角色0" });
  await gift
    .getByText("用公共金币 12 元，送给角色0。", { exact: true })
    .waitFor();
  assert.deepEqual(await mode.selectOption("keep"), ["keep"]);
  assert.equal(await recipient.isVisible(), false);
});
