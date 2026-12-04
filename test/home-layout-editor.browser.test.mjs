/* global window */
import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import { createServer } from "../src/server.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { fixture } from "./helpers.mjs";

test("the Astral furniture editor persists and undoes a draft, confirms closing and clears on denied access", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const { runtime } = fixture(t);
  const token = "test-admin-token-placeholder";
  const server = createServer({ runtime, token, allowLive: true });
  const base = "http://127.0.0.1:" + (await server.listen());
  t.after(() => server.close());
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(() => browser.close());

  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(
    (value) => window.sessionStorage.setItem("qq-unified-token", value),
    token,
  );
  await page.goto(base + "/home-space/#place/living");
  const dialog = page.locator("#astral-furniture");
  const strips = dialog.locator('[data-home-editor="object-strip"]');
  const palette = dialog.getByLabel("配色");
  const save = dialog.getByRole("button", { name: "保存布置" });
  const editorEntry = page.locator(
    '#astral-place [data-astral-facility="edit"]',
  );
  const close = dialog.getByRole("button", { name: "关闭布置" });

  await editorEntry.click();
  await strips.locator("svg").first().waitFor();
  assert.equal(await strips.locator("img").count(), 0);
  assert.equal(
    await dialog.getByRole("checkbox", { name: "隐藏", exact: true }).count(),
    1,
  );
  await palette.selectOption("blue");
  assert.equal(await save.isEnabled(), true);
  const layoutEndpoint = "**/api/home/scene?*";
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  let writes = 0;
  const delayReload = async (route) => {
    if (route.request().method() === "GET") {
      waiting.resolve();
      await release.promise;
      await route.abort("connectionreset");
      return;
    }
    writes++;
    await route.continue();
  };
  await page.route(layoutEndpoint, delayReload);
  try {
    await save.click();
    await waiting.promise;
    assert.equal(runtime.home.read("living").layout.palette, "blue");
    assert.equal(
      await palette.evaluate((node) => Boolean(node.closest("[inert]"))),
      true,
    );
    assert.equal(await save.isDisabled(), true);
  } finally {
    release.resolve();
  }
  const retry = dialog.getByRole("button", { name: "重试", exact: true });
  await retry.waitFor();
  assert.equal(await save.isDisabled(), true);
  assert.equal(writes, 1);
  await page.unroute(layoutEndpoint, delayReload);
  const method = page.waitForRequest(
    (request) => new URL(request.url()).pathname === "/api/home/scene",
  );
  await retry.click();
  assert.equal((await method).method(), "GET");
  await dialog.getByText("布置已保存。", { exact: true }).waitFor();
  assert.equal(
    await palette.evaluate((node) => Boolean(node.closest("[inert]"))),
    false,
  );
  assert.equal(runtime.home.read("living").layout.palette, "blue");

  await dialog.locator("summary").click();
  await dialog.getByRole("button", { name: "撤销最近一次保存" }).click();
  await dialog.getByText("已生成撤销后的新版本。", { exact: true }).waitFor();
  assert.equal(runtime.home.read("living").layout.palette, "cream");
  await palette.selectOption("rose");
  let confirmation;
  page.once("dialog", async (message) => {
    confirmation = message.message();
    await message.dismiss();
  });
  await close.click();
  assert.match(confirmation, /放弃尚未保存/);
  assert.equal(await dialog.isVisible(), true);
  page.once("dialog", (message) => message.accept());
  await close.click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(runtime.home.read("living").layout.palette, "cream");

  await editorEntry.click();
  await strips.locator("svg").first().waitFor();
  await page.route(layoutEndpoint, async (route) => {
    if (route.request().method() === "PUT")
      await route.fulfill({
        status: 403,
        json: { error: "HOME_WRITE_DENIED" },
      });
    else await route.continue();
  });
  await palette.selectOption("blue");
  await save.click();
  await dialog.waitFor({ state: "hidden" });
  await page.locator("#astral-gate").waitFor();
  assert.equal(await strips.locator("svg").count(), 0);
  assert.equal(await dialog.locator(".astral-furniture-preview").count(), 0);
  assert.equal(runtime.home.read("living").layout.palette, "cream");
  assert.deepEqual(errors, []);
});
