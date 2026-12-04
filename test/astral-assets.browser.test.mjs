/* global document, window */
import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import { defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { createServer } from "../src/server.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { fixture } from "./helpers.mjs";

test("Chromium applies centralized responsive breakpoints and renders plot 10–12 anchors and thresholds", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const { runtime } = fixture(t);
  runtime.syncGaia();
  const settings = defaultGardenSettings();
  const [eventId, entry] = Object.entries(settings.events.entries)[0];
  entry.conditions = [{ field: "sheltered", op: "gte", value: 12 }];
  runtime.home.garden.initialize(runtime.now(), settings);
  const insertPlot = runtime.gaia.layoutDatabase().prepare(`
    INSERT INTO entities(id,kind,place_id,version,state)
    VALUES (?, 'garden-plot', 'garden', 1, ?)
  `);
  for (const plot of [10, 11, 12]) {
    insertPlot.run(
      "test-garden-plot-" + plot,
      JSON.stringify({ plot, sheltered: false }),
    );
  }
  const token = "test-admin-token-placeholder";
  const server = createServer({ runtime, token });
  const base = `http://127.0.0.1:${await server.listen()}`;
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 760, height: 900 } });
  await page.route("**/astral-asset-test", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<link rel="stylesheet" href="/home-space/responsive.css"><main></main>',
    }),
  );
  await page.goto(base + "/astral-asset-test");
  const narrow = () =>
    page.evaluate(() =>
      window
        .getComputedStyle(document.documentElement)
        .getPropertyValue("--astral-map-height")
        .trim(),
    );
  assert.equal(await narrow(), "clamp(450px, 70svh, 690px)");
  await page.setViewportSize({ width: 761, height: 900 });
  assert.equal(await narrow(), "");

  const layouts = await page.evaluate(async () => {
    const { renderAstralScene } = await import("/home-space/astral-scene.mjs");
    const place = {
      id: "garden",
      kind: "garden",
      plots: Array.from({ length: 12 }, (_, i) => ({ id: i + 1 })),
    };
    const transforms = (scene) =>
      Array.from(scene.querySelectorAll("[data-plot]"), (node) => [
        Number(node.dataset.plot),
        node.getAttribute("transform"),
      ]);
    const normal = transforms(renderAstralScene(place));
    const scene = renderAstralScene({
      ...place,
      blueprint: {
        version: 1,
        base: "field-island",
        palette: {},
        definitions: [],
        objects: [],
        anchors: [
          { slot: "plot.10", at: [1, 1] },
          { slot: "plot.11", at: [3, 2] },
          { slot: "plot.12", at: [5, 3] },
        ],
      },
    });
    document.querySelector("main").append(scene);
    return { normal, anchored: transforms(scene) };
  });
  assert.equal(layouts.anchored.length, 12);
  const normal = new Map(layouts.normal);
  const anchored = new Map(layouts.anchored);
  const moved = [10, 11, 12].map((id) => anchored.get(id));
  assert.equal(new Set(moved).size, 3);
  for (const [id, transform] of anchored) {
    if (id >= 10) assert.notEqual(transform, normal.get(id));
    else assert.equal(transform, normal.get(id));
  }
  await page.goto(base + "/?view=garden");
  await page.locator("#token").fill(token);
  await page.locator("#login-button").click();
  await page
    .getByRole("tab", { name: "花园设置", exact: true })
    .click({ timeout: 8000 });
  const condition = page
    .locator(`[data-event-entry="${eventId}"] [data-weather-condition]`)
    .first();
  const threshold = condition.locator('[name="weatherValue"]');
  assert.equal(await threshold.getAttribute("max"), "12");
  assert.equal(await threshold.inputValue(), "12");
  await condition.locator('[name="weatherField"]').evaluate((select) => {
    select.value = "alive";
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  assert.equal(await threshold.getAttribute("max"), "12");
});
