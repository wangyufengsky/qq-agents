/* global window */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { createServer } from "../src/server.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { config, fixture } from "./helpers.mjs";

async function capture(page, name) {
  const directory = process.env.XINGYU_SCREENSHOT_DIR;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: path.join(directory, name + ".png") });
}

test("saved wall art and furniture skins preserve Astral room interactions and owner authorization", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const cfg = config(1);
  const owner = "agent-0";
  cfg.gaia = { avatarRoles: [owner] };
  const { runtime } = fixture(t, { cfg });
  runtime.syncGaia();
  runtime.gaia.worldFor(owner);

  const token = "test-admin-token-placeholder";
  const server = createServer({ runtime, token });
  const base = "http://127.0.0.1:" + (await server.listen());
  t.after(() => server.close());
  const headers = { "x-admin-token": token };
  const worldResponse = await fetch(base + "/api/gaia/astral-world", {
    headers,
  });
  const room = (await worldResponse.json()).places.find(
    ({ ownerAgentId }) => ownerAgentId === owner,
  );
  assert.equal(room.ownerArt, "dragon");
  assert.equal(room.blueprint, undefined);

  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 880 },
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript((admin) => {
    window.sessionStorage.setItem("qq-unified-token", admin);
  }, token);
  await page.goto(base + "/home-space/#place/" + encodeURIComponent(room.id));
  const scene = page.locator("#astral-place .astral-stage > svg");
  await scene.locator('[data-ref="wall-stars"]').first().waitFor();

  const generation = runtime.home.generation(owner);
  const store = runtime.home.rooms.store;
  const previous = store.layout(generation);
  const blueprint = {
    version: 1,
    base: "room-shell",
    palette: { wall: "#aacfd4", paper: "#ded3a6" },
    definitions: [],
    anchors: [],
    objects: [
      {
        id: "pins",
        name: "靠窗的星星",
        ref: "wall-stars",
        surface: "wall-right",
        at: [0, 46],
        params: {
          width: 148,
          height: 46,
          count: 14,
          color: "$wall",
          accent: "$paper",
        },
      },
      {
        id: "light",
        name: "窗光",
        ref: "window-light",
        surface: "floor",
        at: [3.9, 3.1],
        params: { color: "$glow-cool" },
      },
    ],
    skins: { bed: "hammock", shelf: "open-shelf" },
  };
  store.saveLayout(
    generation,
    { ...previous.layout, astralBlueprint: blueprint },
    previous.layoutRevision,
    runtime.now(),
  );
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  const hammock = scene.locator('[data-instance="bed"][data-ref="hammock"]');
  await hammock.waitFor();
  const stars = scene.locator(
    '[data-instance="pins"][data-surface="wall-right"]',
  );
  assert.match(
    await stars.getAttribute("transform"),
    /^matrix\(1 0\.49324 0 1 0 -121\)$/,
  );
  assert.equal(await scene.locator("linearGradient").count(), 0);
  assert.equal(
    await page.locator("svg.astral-library linearGradient").count(),
    1,
  );
  const windowLight = scene.locator('[data-ref="window-light"] path[mask]');
  assert.equal(await windowLight.count(), 1);
  assert.equal(
    await windowLight.evaluate((node) => window.getComputedStyle(node).fill),
    "rgb(163, 211, 202)",
  );
  assert.equal(
    await scene.locator('[clip-path="url(#astral-shared-clip:floor)"]').count(),
    1,
  );
  assert.equal(await scene.locator('[data-ref="wall-stars"]').count(), 1);
  await capture(page, "wall-patterns-and-hammock");

  await scene.locator('[data-instance="shelf"][data-ref="open-shelf"]').click();
  const reader = page.getByRole("dialog", { name: "作品展示" });
  await reader.waitFor();
  await capture(page, "restyled-shelf-opens-works");
  await reader.getByRole("button", { name: "返回当前场景" }).click();
  await reader.waitFor({ state: "hidden" });

  const forbidden = await fetch(
    base + "/api/home/scene?type=room&agentId=" + owner,
    {
      headers: { ...headers, "content-type": "application/json" },
      method: "PUT",
      body: JSON.stringify({
        layout: { ...previous.layout, astralBlueprint: null },
        expectedRevision: previous.layoutRevision + 1,
      }),
    },
  );
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json()).error, "HOME_WRITE_DENIED");
  assert.deepEqual(store.layout(generation).layout.astralBlueprint, blueprint);
  assert.deepEqual(errors, []);
});
