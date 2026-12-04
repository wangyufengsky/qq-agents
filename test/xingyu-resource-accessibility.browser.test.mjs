/* global document, window */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { createServer } from "../src/server.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { config, fixture } from "./helpers.mjs";

const coreAssets = [
  "/garden-art/workspace.js",
  "/garden-art/art.css",
  "/garden-weather-ui.js",
  "/garden-ui.js",
  "/garden.css",
];

async function openProjection(t) {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const cfg = config(2);
  cfg.desktopHome.enabled = true;
  cfg.gaia = { avatarRoles: ["agent-0", "agent-1"] };
  const { runtime } = fixture(t, { cfg });
  runtime.syncGaia();
  runtime.gaia.worldFor("agent-0");
  runtime.home.garden.initialize(runtime.now());
  const token = randomUUID();
  const server = createServer({ runtime, token, allowLive: true });
  const base = `http://127.0.0.1:${await server.listen()}`;
  t.after(() => server.close());

  const response = await fetch(base + "/api/gaia/astral-world", {
    headers: { "x-admin-token": token },
  });
  assert.equal(response.status, 200);
  const { places } = await response.json();
  const room = places.find(({ kind }) => kind === "room");
  const garden = places.find(({ kind }) => kind === "garden");
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 375, height: 812 },
    isMobile: true,
    hasTouch: true,
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(8000);
  await page.addInitScript(
    (value) => window.sessionStorage.setItem("qq-unified-token", value),
    token,
  );
  const errors = [];
  const requests = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) =>
    requests.push(new URL(request.url()).pathname),
  );
  return { base, errors, garden, page, requests, room };
}

async function checkMobile(page, selector) {
  assert.deepEqual(
    await page.evaluate(() => [
      document.documentElement.clientWidth,
      document.documentElement.scrollWidth,
    ]),
    [375, 375],
    page.url(),
  );
  const visible = page.locator(selector).filter({ visible: true });
  assert.ok((await visible.count()) > 0, selector);
  const tooSmall = await visible.evaluateAll((nodes) =>
    nodes.flatMap((node) => {
      const { height, width } = node.getBoundingClientRect();
      return height < 44 || width < 44
        ? [{ text: node.textContent.trim(), width, height }]
        : [];
    }),
  );
  assert.deepEqual(tooSmall, [], selector);
}

async function audit(page, name, t) {
  const path = process.env.XINGYU_AXE_PATH;
  if (!path) return;
  await page.evaluate(await readFile(path, "utf8"));
  const { version, violations } = await page.evaluate(async () => {
    const findings = await window.axe.run();
    return {
      version: findings.testEngine.version,
      violations: findings.violations
        .filter(({ impact }) => ["serious", "critical"].includes(impact))
        .map(({ id, impact, nodes }) => ({
          id,
          impact,
          nodes: nodes.map(({ target, failureSummary }) => ({
            target,
            failureSummary,
          })),
        })),
    };
  });
  t.diagnostic(
    `axe-core ${version}, ${name}: ${violations.length} serious or critical`,
  );
  assert.deepEqual(violations, [], name);
}

async function capture(page, name) {
  const directory = process.env.XINGYU_SCREENSHOT_DIR;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: join(directory, name + ".png") });
}

test("landing, console, and ordinary rooms defer garden assets; the garden works at 375px", async (t) => {
  const projection = await openProjection(t);
  if (!projection) return;
  const { base, errors, garden, page, requests, room } = projection;
  const noGardenRequests = () =>
    assert.deepEqual(
      requests.filter((path) => path.startsWith("/garden")),
      [],
    );

  await page.goto(base + "/");
  await page.waitForURL("**/home-space/");
  await page.locator("#astral-world").waitFor();
  noGardenRequests();
  await checkMobile(page, ".astral-map-toolbar button, .astral-header nav a");
  await audit(page, "星图", t);
  await capture(page, "world-mobile");

  requests.length = 0;
  await page.goto(base + "/?view=overview");
  await page.locator("#content").waitFor();
  noGardenRequests();
  await checkMobile(
    page,
    "body > aside nav button, body > main .header-actions button",
  );
  await audit(page, "管理台首页", t);

  requests.length = 0;
  await page.goto(base + "/home-space/#place/" + encodeURIComponent(room.id));
  await page.locator("#astral-place .astral-stage > svg").waitFor();
  noGardenRequests();
  await audit(page, "普通房间", t);

  const intro = page.getByRole("button", { name: "查看介绍卡" });
  await intro.focus();
  await intro.press("Enter");
  const reader = page.getByRole("dialog", { name: "介绍卡" });
  await reader.locator(".home-text-card").first().waitFor();
  await reader.locator(".home-text-card").first().tap();
  assert.equal(await reader.isVisible(), true);
  const bounds = await reader.boundingBox();
  assert.ok(bounds.x > 2);
  await page.touchscreen.tap(2, bounds.y + 5);
  await reader.waitFor({ state: "hidden" });
  await page.waitForFunction(
    () =>
      document.activeElement.dataset.astralFacility === "intro" &&
      !document.getElementById("reader-content").hasChildNodes(),
  );

  await page.goto(base + "/home-space/#place/study");
  const storyRequest = Promise.withResolvers();
  const releaseStory = Promise.withResolvers();
  await page.route(
    "**/api/home-stories",
    async (route) => {
      storyRequest.resolve();
      await releaseStory.promise;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await page.locator('#astral-place [data-instance="shelf"]').press("Enter");
    await storyRequest.promise;
    const library = page.getByRole("dialog", { name: "故事书架" });
    const workspace = library.locator("#story-workspace");
    assert.equal(await workspace.getAttribute("aria-busy"), "true");
    releaseStory.resolve();
    await library.getByLabel("搜书名或作者").waitFor();
    assert.equal(await workspace.getAttribute("aria-busy"), null);
    await library.getByRole("button", { name: "返回当前场景" }).click();
  } finally {
    releaseStory.resolve();
  }

  requests.length = 0;
  await page.goto(base + "/home-space/#place/" + encodeURIComponent(garden.id));
  await page.locator("#astral-place .astral-stage > svg").waitFor();
  assert.ok(requests.includes("/garden-art/art.css"), requests.join(", "));
  assert.ok(!requests.includes("/garden-weather-ui.js"), requests.join(", "));
  await audit(page, "星屿花园岛", t);

  requests.length = 0;
  await page.getByRole("link", { name: "打开花园" }).click();
  await page.locator("#garden-page .garden-workspace").waitFor();
  const consoleGarden = page.url();
  assert.equal(new URL(consoleGarden).searchParams.get("view"), "garden");
  assert.deepEqual(
    requests.filter((path) => coreAssets.includes(path)).sort(),
    [...coreAssets].sort(),
  );
  t.diagnostic(
    "garden console requests: " +
      requests.filter((path) => path.startsWith("/garden")).join(", "),
  );
  await checkMobile(
    page,
    "body > main .header-actions button, #garden-page .garden-nav button, #garden-page .garden-plot, #garden-page .garden-inspector button",
  );
  await audit(page, "控制台花园", t);
  await capture(page, "garden-mobile");

  requests.length = 0;
  await page.locator('nav [data-section="home"]').click();
  await page.waitForURL("**/?view=overview");
  await page.goBack();
  await page.waitForURL(consoleGarden);
  await page.locator("#garden-page .garden-workspace").waitFor();
  assert.deepEqual(
    requests.filter((path) => coreAssets.includes(path)),
    [],
  );
  t.diagnostic(
    "same-document garden return: " +
      requests.filter((path) => path.startsWith("/garden")).join(", "),
  );
  assert.deepEqual(errors, []);
});

test("a delayed garden mount cannot replace another page, and a failed asset retries on the same garden URL", async (t) => {
  const projection = await openProjection(t);
  if (!projection) return;
  const { base, errors, page, requests } = projection;
  await page.route("**/garden-art/art.css", (route) => route.abort(), {
    times: 1,
  });
  const release = Promise.withResolvers();
  const weather = "**/garden-weather-ui.js";
  const blocked = page.waitForRequest(weather);
  await page.route(weather, async (route) => {
    await release.promise;
    await route.abort();
  });
  await page.goto(base + "/?view=garden", { waitUntil: "domcontentloaded" });
  try {
    await blocked;
    await page.locator("#garden-page[aria-busy=true]").waitFor();
    await page.locator('nav [data-section="home"]').click();
    await page.waitForURL("**/?view=overview");
    const failure = page.waitForEvent("requestfailed", {
      predicate: (request) =>
        new URL(request.url()).pathname === "/garden-weather-ui.js",
    });
    release.resolve();
    await failure;
    await page.unroute(weather);
    assert.equal(await page.locator("#garden-page").count(), 0);

    await page.route(
      "**/garden-weather-ui.js?retry=*",
      (route) => route.abort(),
      { times: 1 },
    );
    await page.goBack();
    await page.waitForURL("**/?view=garden");
    const status = page.locator("[data-garden-status]");
    await status.getByText("花园工作台加载失败。", { exact: false }).waitFor();
    assert.equal(await status.getByRole("button", { name: "重试" }).count(), 1);
    await status.getByRole("button", { name: "重试" }).evaluate((button) => {
      button.click();
      button.click();
    });
    await page.locator("#garden-page .garden-workspace").waitFor();
    assert.equal(await status.getByRole("button", { name: "重试" }).count(), 0);
    assert.equal(
      requests.filter((path) => path === "/garden-art/art.css").length,
      2,
    );
    assert.equal(
      requests.filter((path) => path === "/garden-art/workspace.js").length,
      1,
    );
    assert.equal(
      requests.filter((path) => path === "/garden-weather-ui.js").length,
      3,
    );
    assert.deepEqual(errors, []);
  } finally {
    release.resolve();
  }
});
