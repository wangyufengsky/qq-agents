/* global document, window */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { createServer } from "../src/server.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { config, fixture } from "./helpers.mjs";

test("old paper bookmarks resolve to authorized Astral places, facilities and focus", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const cfg = config(4);
  cfg.gaia = { avatarRoles: cfg.agents.map(({ id }) => id) };
  const { runtime } = fixture(t, { cfg });
  runtime.syncGaia();
  runtime.gaia.worldFor("agent-0");
  const token = "test-admin-token-placeholder";
  const server = createServer({ runtime, token });
  const base = `http://127.0.0.1:${await server.listen()}`;
  t.after(() => server.close());
  const response = await fetch(base + "/api/gaia/astral-world", {
    headers: { "x-admin-token": token },
  });
  assert.equal(response.status, 200);
  const graph = await response.json();
  const room = graph.places.find(
    ({ ownerAgentId }) => ownerAgentId === "agent-0",
  );
  assert.ok(room);
  assert.notEqual(room.id, room.ownerAgentId);

  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1040, height: 760 },
  });
  page.setDefaultTimeout(8000);
  await page.addInitScript(
    ({ base, token }) => {
      if (window.location.origin === base)
        sessionStorage.setItem("qq-unified-token", token);
    },
    { base, token },
  );
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const paperLoads = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/home-space/app.mjs")
      paperLoads.push(request.url());
  });
  const home = base + "/home-space/";
  const paper = page.locator("#paper-home");
  const place = page.locator("#astral-place");
  const roomHash = "#place/" + encodeURIComponent(room.id);
  async function go(url, destination) {
    await page.goto("about:blank");
    await page.goto(url);
    await page.waitForURL(home + destination);
    await place.waitFor();
    assert.equal(await paper.count(), 0);
  }

  await go(home + "#living", "#place/living");
  await go(home + "#hall/2", "?page=2#place/hall");
  await page
    .getByRole("navigation", { name: "门廊分页" })
    .getByText("第 2 / 2 页")
    .waitFor();
  assert.equal(
    await place.locator('[data-instance="door-agent-3"]').count(),
    1,
  );
  assert.equal(
    await place.locator('[data-instance="door-agent-0"]').count(),
    0,
  );
  await page.getByRole("link", { name: "上一页" }).click();
  await page.waitForURL(home + "?page=1#place/hall");
  await place.locator('[data-instance="door-agent-0"]').waitFor();
  await page.goBack();
  await page.waitForURL(home + "?page=2#place/hall");
  await place.locator('[data-instance="door-agent-3"]').waitFor();

  const evidence = process.env.XINGYU_SCREENSHOT_DIR;
  if (evidence) await mkdir(evidence, { recursive: true });
  await go(home + "?open=edit#hall/2", "?page=2#place/hall");
  const furniture = page.getByRole("dialog", { name: "室内布置" });
  const preview = furniture.locator(".astral-furniture-preview");
  await preview.locator('[data-instance="sign-agent-3"]').waitFor();
  if (evidence)
    await furniture.screenshot({
      path: path.join(evidence, "8.2-hall-page-2-editor.png"),
    });
  assert.equal(
    await preview.locator('[data-instance="sign-agent-0"]').count(),
    0,
  );
  const furnitureObjects = furniture.locator(
    '[data-home-editor="object-select"]',
  );
  assert.equal(
    await furnitureObjects.locator('[value="door-agent-3"]').count(),
    1,
  );
  assert.equal(
    await furnitureObjects.locator('[value="door-agent-0"]').count(),
    0,
  );
  await furniture.getByLabel("配色").selectOption("rose");
  await furniture.getByRole("button", { name: "保存布置" }).click();
  await furniture.getByText("布置已保存。").waitFor();

  await go(home + "#room/agent-0", roomHash);
  assert.equal(await place.locator("h1").textContent(), room.name);
  const conversationHash = "#chat/place/" + encodeURIComponent(room.id);
  await page.goto(home + conversationHash);
  const conversation = page.locator("#astral-chat-pane");
  await conversation
    .getByRole("heading", { name: room.name, exact: true })
    .waitFor();
  assert.equal(new URL(page.url()).hash, conversationHash);
  await conversation.getByRole("link", { name: "进入实景" }).click();
  await page.waitForURL(home + roomHash);
  await place.waitFor();

  for (const focus of ["desk", "shelf"]) {
    await go(home + "#study/" + focus, "?focus=" + focus + "#place/study");
    await page.waitForFunction(
      (focus) => document.activeElement.dataset.instance === focus,
      focus,
    );
  }
  const projection = "**/api/gaia/astral-world";
  await page.route(
    projection,
    async (route) => {
      const response = await route.fetch();
      const world = await response.json();
      const study = world.places.find(({ id }) => id === "study");
      for (const object of study.sceneObjects)
        if (["desk", "shelf"].includes(object.id)) object.hidden = true;
      await route.fulfill({ response, json: world });
    },
    { times: 2 },
  );
  for (const [focus, action] of [
    ["desk", "write-story"],
    ["shelf", "read-story"],
  ]) {
    await go(home + "#study/" + focus, "?focus=" + focus + "#place/study");
    await page.waitForFunction(
      (action) => document.activeElement.dataset.astralFacility === action,
      action,
    );
  }

  for (const [url, destination, name] of [
    [base + "/?view=board", "#place/living", "客厅留言板"],
    [home + "?open=board", "#place/living", "客厅留言板"],
    [home + "?open=board#living", "#place/living", "客厅留言板"],
    [home + "?open=guide", "#place/living", "参观小册"],
    [home + "?open=edit", "#place/living", "室内布置"],
    [home + "?open=intro#room/agent-0", roomHash, "介绍卡"],
    [home + "?open=works#room/agent-0", roomHash, "作品展示"],
    [home + "?open=gifts#room/agent-0", roomHash, "礼物展示"],
    [home + "?open=letters#room/agent-0", roomHash, /的信件/],
  ]) {
    await go(url, destination);
    await page.getByRole("dialog", { name }).waitFor();
  }
  assert.equal(
    await page
      .getByRole("link", { name: "在管理台查看访问归档" })
      .getAttribute("href"),
    "/?view=visits&agentId=agent-0",
  );

  await page.goto(home + "stories/?shelf=library");
  await page.getByRole("link", { name: "返回书房" }).click();
  await page.waitForURL(home + "?focus=shelf#place/study");
  await page.waitForFunction(
    () => document.activeElement.dataset.instance === "shelf",
  );

  await page.goto(home + "#world");
  const directory = page.locator("#astral-home-directory");
  for (const width of [1040, 375]) {
    await page.setViewportSize({ width, height: 760 });
    await directory.locator("summary").click();
    if (evidence)
      await page.screenshot({
        path: path.join(evidence, `8.1-astral-directory-${width}.png`),
      });
    assert.equal(
      await directory.getByRole("button", { name: "往来管理" }).count(),
      0,
    );
    for (const name of ["居民所在地", "桌面小窝设置"]) {
      const trigger = directory.getByRole("button", { name });
      await trigger.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name });
      await dialog.waitFor();
      assert.equal(await paper.count(), 0);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await page.waitForFunction(
        (node) =>
          document.activeElement === node && node.getClientRects().length,
        await trigger.elementHandle(),
      );
    }
    await directory.locator("summary").click();
  }
  await t.test(
    "reader cancellation releases the directory before native close",
    async () => {
      await directory.locator("summary").click();
      const first = directory.getByRole("button", { name: "居民所在地" });
      const next = directory.getByRole("button", { name: "桌面小窝设置" });
      await first.press("Enter");
      await page.getByRole("dialog", { name: "居民所在地" }).waitFor();
      const beforeClose = await first.evaluate(
        async (trigger, next) => {
          const facility = await import("/home-space/astral-facility.mjs");
          const dialog = document.getElementById("astral-reader");
          let cancelled = false;
          let closed = false;
          dialog.addEventListener("cancel", () => (cancelled = true), {
            once: true,
          });
          dialog.addEventListener("close", () => (closed = true), {
            once: true,
          });
          // Resolve the warmed module in a microtask so the open runs before native close.
          const load = window.loadOptionalModule;
          window.loadOptionalModule = async () => facility;
          try {
            dialog.requestClose();
            const focusRestored = document.activeElement === trigger;
            next.focus();
            next.click();
            return { cancelled, closed, focusRestored };
          } finally {
            window.loadOptionalModule = load;
          }
        },
        await next.elementHandle(),
      );
      assert.deepEqual(beforeClose, {
        cancelled: true,
        closed: false,
        focusRestored: true,
      });
      const nextDialog = page.getByRole("dialog", { name: "桌面小窝设置" });
      await nextDialog.waitFor();
      await page.keyboard.press("Escape");
      await nextDialog.waitFor({ state: "hidden" });
    },
  );
  assert.deepEqual(errors, []);

  await page.goto(home + "?open=intro");
  await page.waitForURL(home + "#world");
  await page
    .locator("#astral-announcement")
    .getByText("这个书签没有可用的居民房间。")
    .waitFor();
  assert.equal(await page.getByRole("dialog").count(), 0);

  await page.goto(home + "?open=intro#room/agent-missing");
  await page.waitForURL(home + "#world");
  await page.locator("#astral-world").waitFor();
  assert.equal(await place.isVisible(), false);
  assert.equal(await page.getByRole("dialog").count(), 0);

  await page.evaluate(() => {
    sessionStorage.removeItem("qq-unified-token");
    window.dispatchEvent(new Event("online"));
  });
  await directory.waitFor({ state: "hidden" });
  assert.deepEqual(paperLoads, []);
});
