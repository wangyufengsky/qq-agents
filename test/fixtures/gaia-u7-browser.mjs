import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { findScreenshotBrowser } from "../../src/tools/public-screenshot.mjs";

export async function checkMigratedBrowser(origin, token) {
  const browser = await chromium.launch({
    executablePath: findScreenshotBrowser(),
    headless: true,
  });
  try {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 800 },
      reducedMotion: "reduce",
    });
    const errors = [];
    page.on("pageerror", ({ message }) => errors.push(message));
    await page.addInitScript(
      (key) => globalThis.sessionStorage.setItem("qq-unified-token", key),
      token,
    );
    const go = async (route) => {
      await page.goto(origin + "/home-space/#" + route);
      await page
        .locator(`#stage[data-route="#${route}"]:not([inert])`)
        .waitFor();
    };
    await go("room/agent-1");
    await page.locator("#entry-toggle").click();
    await page
      .locator("#scene-actions")
      .getByRole("button", { name: "查看作品展示" })
      .click();
    await page.getByRole("button", { name: "礼物", exact: true }).click();

    await page
      .locator(".gift-shelf")
      .getByRole("heading", { name: "手作压花书签" })
      .waitFor();
    assert.match(
      await page.locator(".gift-shelf-card").first().innerText(),
      /向日葵/,
    );
    await page.locator("#close-reader").click();

    await page.locator("#menu-toggle").click();
    await page.getByRole("button", { name: "居民所在地" }).click();
    const resident = page.getByRole("combobox", {
      name: "观察哪位居民所在的地点",
    });
    await resident.selectOption("agent-1");
    await page
      .getByText("封存后养成的合成花 · 已送达", { exact: true })
      .waitFor();
    await page.locator("#close-reader").click();

    await go("living");
    await page.locator("#edit-toggle").click();
    await page.locator("#palette").selectOption("rose");
    const saved = page.waitForResponse(
      (response) =>
        response.url().includes("/api/home/scene") &&
        response.request().method() === "PUT",
    );
    await page.getByRole("button", { name: "保存布置" }).click();
    assert.equal((await saved).status(), 200);
    await page.reload();
    await page.locator("#edit-toggle").click();
    assert.equal(await page.locator("#palette").inputValue(), "rose");
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
