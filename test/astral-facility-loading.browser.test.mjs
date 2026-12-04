/* global document, window */
import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import { createServer } from "../src/server.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { config, fixture } from "./helpers.mjs";

test("Astral opens every facility and directory panel without loading the paper entry", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const cfg = config(1);
  cfg.gaia = { avatarRoles: ["agent-0"] };
  cfg.agents[0].home = { enabled: true, publishing: true };
  cfg.agents[0].subject.enabled = true;
  const { runtime } = fixture(t, { cfg });
  runtime.syncGaia();
  const token = "test-admin-token-placeholder";
  const server = createServer({ runtime, token, allowLive: true });
  const base = `http://127.0.0.1:${await server.listen()}`;
  t.after(() => server.close());
  const projection = await fetch(base + "/api/gaia/astral-world", {
    headers: { "x-admin-token": token },
  }).then((response) => response.json());
  const room = projection.places.find(
    ({ ownerAgentId }) => ownerAgentId === "agent-0",
  );
  assert.ok(room);
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());

  for (const width of [375, 1280]) {
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      reducedMotion: "reduce",
    });
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") pageErrors.push(message.text());
    });
    try {
      page.setDefaultTimeout(8000);
      await page.addInitScript(
        (credential) =>
          window.sessionStorage.setItem("qq-unified-token", credential),
        token,
      );
      const requested = new Set();
      page.on("request", (request) =>
        requested.add(new URL(request.url()).pathname),
      );
      await page.route("**/home-space/app.mjs", (route) => route.abort());
      const reader = page.locator("#astral-reader");
      const facilities = page.locator("#astral-place");
      async function assertFits(panel) {
        const bounds = await panel.boundingBox();
        assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width);
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth),
          width,
        );
      }
      async function openReader(action, content) {
        await facilities.locator(`[data-astral-facility="${action}"]`).click();
        await reader.locator(content).first().waitFor();
        await assertFits(reader);
      }
      async function closeReader() {
        await reader.getByRole("button", { name: "返回当前场景" }).click();
        await reader.waitFor({ state: "hidden" });
      }

      await page.goto(base + "/home-space/#place/living");
      await openReader("board", ".board-wall");
      await closeReader();
      await openReader("guide", ".guide-book");
      const guide = await reader.locator(".guide-book").evaluate((node) => {
        const { display, gridTemplateColumns } = window.getComputedStyle(node);
        return { display, gridTemplateColumns };
      });
      assert.equal(guide.display, "grid");
      assert.equal(
        guide.gridTemplateColumns.split(" ").length,
        width === 375 ? 1 : 2,
      );
      await closeReader();

      await facilities.locator('[data-astral-facility="edit"]').click();
      const editor = page.locator("#astral-furniture");
      await editor
        .locator('#astral-editor [data-home-editor="object-strip"] svg')
        .first()
        .waitFor();
      await assertFits(editor);
      await editor.getByRole("button", { name: "关闭布置" }).click();

      await page.goto(
        base + "/home-space/#place/" + encodeURIComponent(room.id),
      );
      for (const [action, content] of [
        ["intro", ".home-text-card"],
        ["works", ".home-text-card"],
        ["gifts", ".gift-shelf"],
        ["letters", ".letter-kicker"],
      ]) {
        await openReader(action, content);
        await closeReader();
      }

      await page.goto(base + "/home-space/#place/study");
      await facilities.locator('[data-instance="shelf"]').press("Enter");
      await reader.getByLabel("搜书名或作者").waitFor();
      await assertFits(reader);
      await closeReader();

      const directory = page.locator("#astral-home-directory");
      for (const [action, content] of [
        ["habitat", ".habitat-controls select"],
        ["social", ".social-settings-fold"],
        ["desktop", ".desktop-settings"],
      ]) {
        if ((await directory.getAttribute("open")) === null)
          await directory.locator("summary").click();
        await directory
          .locator(`[data-astral-directory-action="${action}"]`)
          .click();
        await reader.locator(content).first().waitFor();
        if (action === "social") {
          await reader.getByText("实例社交设置", { exact: true }).click();
          await reader.getByRole("button", { name: "读取当前设置" }).click();
          await reader.locator(".social-settings").waitFor();
        }
        await assertFits(reader);
        await closeReader();
      }

      assert.ok(requested.has("/home-space/astral-facility.mjs"));
      assert.equal(requested.has("/home-space/app.mjs"), false);
      assert.equal(requested.has("/home-preview/paper-board.mjs"), false);
      assert.equal(await page.locator("#paper-home").isVisible(), false);
      assert.equal(
        await page.evaluate(() => {
          const ids = [...document.querySelectorAll("[id]")].map(
            (node) => node.id,
          );
          return ids.length === new Set(ids).size;
        }),
        true,
      );
    } catch (error) {
      t.diagnostic(JSON.stringify({ width, pageErrors }));
      throw error;
    } finally {
      await page.close();
    }
  }
});
