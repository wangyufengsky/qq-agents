/* global location, window */
import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import { createServer } from "../src/server.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { config, fixture } from "./helpers.mjs";

test("leaving a pending Astral story library disposes it and reopening mounts it once", async (t) => {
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
  const token = "test-admin-token-placeholder";
  const app = createServer({ runtime, token, allowLive: true });
  const base = `http://127.0.0.1:${await app.listen()}`;
  t.after(() => app.close());
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: "reduce" });
  page.setDefaultTimeout(10000);
  await page.addInitScript(
    (credential) =>
      window.sessionStorage.setItem("qq-unified-token", credential),
    token,
  );

  const moduleRequested = Promise.withResolvers();
  const releaseModule = Promise.withResolvers();
  t.after(releaseModule.resolve);
  await page.route("**/home-space/stories.mjs", async (route) => {
    moduleRequested.resolve();
    await releaseModule.promise;
    await route.continue();
  });
  const storyReads = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/home-stories")
      storyReads.push(request.postDataJSON().kind);
  });

  await page.goto(base + "/home-space/#place/study");
  const shelf = page.locator('#astral-place [data-instance="shelf"]');
  await shelf.press("Enter");
  await moduleRequested.promise;
  const library = page.getByRole("dialog", { name: "故事书架" });
  await library.getByText("正在打开故事会…").waitFor();
  await library.getByRole("button", { name: "返回当前场景" }).click();
  await library.waitFor({ state: "hidden" });
  await page.locator('#astral-place [data-instance="shelf"]:focus').waitFor();
  await page.evaluate(() => (location.hash = "place/living"));
  await page.locator('#astral-place[data-place-id="living"]').waitFor();

  releaseModule.resolve();
  await page.evaluate(async () => {
    await import("/home-space/stories.mjs");
  });
  assert.deepEqual(storyReads, []);
  assert.equal(await page.locator("#astral-reader-content > *").count(), 0);
  assert.equal(await page.locator("#astral-reader-title").textContent(), "");

  await page.evaluate(() => (location.hash = "place/study"));
  await shelf.press("Enter");
  await library.getByLabel("搜书名或作者").waitFor();
  assert.deepEqual(storyReads, ["list"]);
  assert.equal(page.url(), base + "/home-space/#place/study");
});
