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
    const home = origin + "/home-space/";
    const world = await page.request.get(origin + "/api/gaia/astral-world", {
      headers: { "x-admin-token": token },
    });
    assert.equal(world.status(), 200);
    const room = (await world.json()).places.find(
      ({ ownerAgentId }) => ownerAgentId === "agent-1",
    );
    assert.ok(room);
    await page.goto(home + "#room/agent-1");
    await page.waitForURL(home + "#place/" + encodeURIComponent(room.id));
    await page
      .locator("#astral-place")
      .getByRole("heading", { name: room.name, exact: true })
      .waitFor();
    await page.getByRole("button", { name: "查看作品", exact: true }).click();
    const reader = page.locator("#astral-reader");
    await reader.getByRole("button", { name: "礼物", exact: true }).click();

    await page
      .locator(".gift-shelf")
      .getByRole("heading", { name: "手作压花书签" })
      .waitFor();
    assert.match(
      await page.locator(".gift-shelf-card").first().innerText(),
      /向日葵/,
    );
    await reader.getByRole("button", { name: "返回当前场景" }).click();

    const directory = page.locator("#astral-home-directory");
    await directory.locator("summary").click();
    await directory.getByRole("button", { name: "居民所在地" }).click();
    const resident = reader.getByRole("combobox", {
      name: "观察哪位居民所在的地点",
    });
    await resident.selectOption("agent-1");
    await page
      .getByText("封存后养成的合成花 · 已送达", { exact: true })
      .waitFor();
    await reader.getByRole("button", { name: "返回当前场景" }).click();

    await page.goto(home + "#living");
    await page.waitForURL(home + "#place/living");
    const edit = page.getByRole("button", { name: "布置空间", exact: true });
    const furniture = page.getByRole("dialog", { name: "室内布置" });
    await edit.click();
    await furniture.getByLabel("配色").selectOption("rose");
    const saved = page.waitForResponse(
      (response) =>
        response.url().includes("/api/home/scene") &&
        response.request().method() === "PUT",
    );
    await furniture.getByRole("button", { name: "保存布置" }).click();
    assert.equal((await saved).status(), 200);
    await page.reload();
    await edit.click();
    const palette = furniture.getByLabel("配色");
    await palette.waitFor();
    assert.equal(await palette.inputValue(), "rose");
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
