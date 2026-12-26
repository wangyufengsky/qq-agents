/* global window */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import {
  astralGardenPlace,
  astralHomePlace,
} from "../src/gaia/astral-world.mjs";
import { drawAstralPhoto } from "../src/home/astral-photo.mjs";
import { performGardenAction } from "../src/home/garden-console.mjs";
import { defaultGardenSettings, HOUR } from "../src/home/garden-rules.mjs";
import { createServer } from "../src/server.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { fixedWeather } from "./garden-fixtures.mjs";
import { config, fixture } from "./helpers.mjs";

const scenePlot = (page, id) =>
  page.locator(`#astral-place [data-plot="${id}"]`);
const gardenPanel = (page, id) =>
  page.getByRole("dialog", { name: `第 ${id} 块花圃`, exact: true });
const gardenApi = "/api/home-gardens/garden";
const note = "这张便签只在完整花园内展示。";

test("Astral garden applies existing receipts in place and clears the projection when access is denied", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const cfg = config(3);
  cfg.gaia = { avatarRoles: cfg.agents.map(({ id }) => id) };
  let now = 1_800_000_000_000;
  const { runtime } = fixture(t, { cfg, clock: () => new Date(now) });
  runtime.syncGaia();
  runtime.gaia.worldFor("agent-0");
  runtime.config.agents[1].paused = true;
  runtime.transports.get("qq-2").connected = false;
  const settings = defaultGardenSettings();
  settings.startingWater = 10;
  settings.watering = 35;
  settings.crops.clover.hours = 1;
  settings.crops.clover.dailyWater = 0;
  settings.weather = fixedWeather();
  settings.events.rate = 0;
  runtime.home.garden.initialize(now, settings);
  const act = (requestId, action) =>
    performGardenAction(
      runtime,
      { kind: "admin", id: "administrator" },
      { requestId, action },
    );
  await act("astral-mature-plant", {
    kind: "plant",
    plot: 2,
    cropId: "clover",
  });
  await act("astral-prepare-watering", {
    kind: "water",
    plot: 2,
    plantId: runtime.home.garden.requireState().plots[1].plant.id,
  });
  now += 2 * HOUR;
  runtime.syncGaia();
  await act("astral-dry-plant", { kind: "plant", plot: 1, cropId: "clover" });
  await act("astral-plot-note", {
    kind: "set_board_note",
    scope: "plot",
    plot: 1,
    text: note,
  });

  const token = "test-admin-token-placeholder";
  const server = createServer({ runtime, token, allowLive: true });
  const base = `http://127.0.0.1:${await server.listen()}`;
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());

  const world = await fetch(base + "/api/gaia/astral-world", {
    headers: { "x-admin-token": token },
  }).then((response) => response.json());
  const garden = world.places.find(({ id }) => id === "garden");
  const rooms = new Map(
    world.places
      .filter(({ ownerAgentId }) => ownerAgentId)
      .map((place) => [place.ownerAgentId, place]),
  );
  assert.equal(Object.hasOwn(rooms.get("agent-0"), "ownerStatus"), false);
  assert.equal(rooms.get("agent-1").ownerStatus, "paused");
  // A disconnected QQ channel cannot make an active resident disappear.
  assert.equal(Object.hasOwn(rooms.get("agent-2"), "ownerStatus"), false);
  assert.equal(
    world.places.filter((place) => Object.hasOwn(place, "ownerStatus")).length,
    1,
  );
  assert.equal(Object.hasOwn(rooms.get("agent-2"), "connectionId"), false);
  assert.equal(
    Object.hasOwn(astralHomePlace(runtime, "room", "agent-2"), "ownerStatus"),
    false,
  );
  assert.equal(garden.plots[0].hasNote, true);
  assert.equal(JSON.stringify(garden).includes(note), false);
  assert.equal(
    Object.hasOwn(astralGardenPlace(runtime).plots[0], "hasNote"),
    false,
  );

  async function openPage(hash = "#place/garden") {
    const page = await browser.newPage({
      viewport: { width: 375, height: 812 },
      reducedMotion: "reduce",
    });
    t.after(() => page.close());
    page.setDefaultTimeout(8000);
    await page.addInitScript(
      (value) => sessionStorage.setItem("qq-unified-token", value),
      token,
    );
    await page.goto(base + "/home-space/" + hash);
    return page;
  }

  await t.test(
    "waters via an idempotent retry and harvests from the same URL at 375px",
    async () => {
      const page = await openPage("#world");
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const mapPreview = page.locator('.astral-island[data-place-id="garden"]');
      await mapPreview
        .locator('[data-plot="1"] > use[href$="-sprout"]')
        .waitFor({ state: "attached" });
      assert.equal(
        await mapPreview.locator('[data-plot="1"] > image').count(),
        0,
      );
      await mapPreview.click();
      const dry = scenePlot(page, 1);
      const mature = scenePlot(page, 2);
      await dry
        .locator('[data-plot-badge="缺水"]')
        .waitFor({ state: "attached" });
      await dry
        .locator('[data-plot-badge="有便签"]')
        .waitFor({ state: "attached" });
      await mature
        .locator('[data-plot-badge="可收成"]')
        .waitFor({ state: "attached" });
      assert.equal(
        (await page.locator("#astral-place").textContent()).includes(note),
        false,
      );

      const writes = [];
      await page.route("**" + gardenApi + "/act", async (route) => {
        writes.push(route.request().postDataJSON());
        if (writes.length === 1) {
          const response = await route.fetch();
          assert.equal(response.status(), 200);
          await route.abort();
        } else await route.continue();
      });
      await dry.press("Enter");
      const watering = gardenPanel(page, 1);
      await watering.getByText(/水分 10 \/ 100/).waitFor();
      for (const control of await watering.getByRole("button").all()) {
        const { width, height } = await control.boundingBox();
        assert.ok(width >= 44 && height >= 44);
      }
      assert.equal(
        await page.evaluate(() => window.document.documentElement.scrollWidth),
        375,
      );
      assert.equal(
        await watering.evaluate(
          (dialog) => dialog.scrollWidth <= dialog.clientWidth,
        ),
        true,
      );
      const captures = process.env.XINGYU_SCREENSHOT_DIR;
      if (captures) {
        await mkdir(captures, { recursive: true });
        await page.screenshot({
          path: join(captures, "5.1-astral-garden-mobile.png"),
        });
      }

      await watering.getByRole("button", { name: "浇水" }).click();
      await watering
        .getByText("暂时无法确认花圃操作结果。", { exact: false })
        .waitFor();
      await watering.getByRole("button", { name: "重试" }).click();
      await watering
        .getByRole("status")
        .getByText("浇水完成", { exact: true })
        .waitFor();
      await watering.getByText(/水分 45 \/ 100/).waitFor();
      assert.deepEqual(writes[0], writes[1]);
      await dry
        .locator('[data-plot-badge="缺水"]')
        .waitFor({ state: "detached" });
      await watering.press("Escape");
      await watering.waitFor({ state: "detached" });
      await page.locator('#astral-place [data-plot="1"]:focus').waitFor();
      await mature.press("Enter");
      const harvesting = gardenPanel(page, 2);
      await harvesting.getByRole("button", { name: "收成" }).click();
      await harvesting
        .getByRole("status")
        .getByText("收成完成", { exact: true })
        .waitFor();
      await mature
        .locator('[data-plot-badge="可收成"]')
        .waitFor({ state: "detached" });
      assert.deepEqual(
        writes.map(({ action }) => action.kind),
        ["water", "water", "harvest"],
      );
      assert.equal(page.url(), base + "/home-space/#place/garden");
      assert.deepEqual(errors, []);
    },
  );

  for (const [operation, status] of [
    [gardenApi, 401],
    [gardenApi + "/act", 403],
  ]) {
    await t.test(`clears the dialog and world on ${status}`, async () => {
      const page = await openPage();
      await page.route("**" + operation, (route) =>
        route.fulfill({ status, json: { error: "UNAUTHORIZED" } }),
      );
      const plot = scenePlot(page, 1);
      await plot.press("Enter");
      const dialog = gardenPanel(page, 1);
      if (status === 403)
        await dialog.getByRole("button", { name: "浇水" }).click();
      await page.getByRole("link", { name: "前往管理台登录" }).waitFor();
      assert.equal(
        await page.locator("[data-astral-garden-dialog]").count(),
        0,
      );
      assert.equal(await page.locator(".astral-island").count(), 0);
    });
  }

  await t.test(
    "a garden photo loads and decodes the actual crop artwork",
    async () => {
      const context = await browser.newContext();
      const responses = [];
      context.on("response", (response) => {
        if (response.url().includes("/garden-art/plant-"))
          responses.push(response.status());
      });
      try {
        const photo = await drawAstralPhoto(
          context,
          astralGardenPlace(runtime),
        );
        assert.deepEqual(
          photo.subarray(0, 8),
          Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        );
        assert.deepEqual(responses, [200]);
      } finally {
        await context.close();
      }
    },
  );
});
