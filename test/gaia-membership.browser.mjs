import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright-core";
import { config, fixture } from "./helpers.mjs";
import { createServer } from "../src/server.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";

const cleanups = [];
const cfg = config(2);
cfg.mode = "isolated";
const { runtime } = fixture({ after: (fn) => cleanups.push(fn) }, { cfg });
runtime.initializeRuntime();
const token = randomBytes(32).toString("hex");
const app = createServer({ runtime, token });
const port = await app.listen();
const browser = await chromium.launch({
  executablePath: findScreenshotBrowser(),
  headless: true,
});
try {
  const page = await browser.newPage({ viewport: { width: 375, height: 850 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("http://127.0.0.1:" + port + "/?view=settings");
  await page.locator("#token").fill(token);
  await page.locator("#login-button").click();
  const button = page.getByRole("button", { name: "加入世界与自主生活" });
  await page.locator("summary").filter({ hasText: "模拟世界" }).click();
  for (const [access, life, staminaTier] of [
    ["observe", false, "balanced"],
    ["act", true, "relaxed"],
    ["act", false, "relaxed"],
    ["leave", false, "relaxed"],
    ["observe", false, "relaxed"],
  ]) {
    await button.click();
    const dialog = page.locator("#editor");
    assert(
      await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
    );
    assert.equal(await page.locator('[name="worldEnabled"]').count(), 0);
    assert.match(await dialog.innerText(), /世界正在运行/);
    await page.locator('[name="access-agent-0"]').selectOption(access);
    await page.locator('[name="life-agent-0"]').setChecked(life);
    await page.locator('[name="tier-agent-0"]').selectOption(staminaTier);
    const response = page.waitForResponse(
      (r) =>
        r.url().endsWith("/api/gaia/membership") &&
        r.request().method() === "PUT",
    );
    await page.getByRole("button", { name: "保存配置" }).click();
    const result = await (await response).json();
    assert.equal(result.membership.residents[0].access, access);
    assert.equal(result.membership.residents[0].life, life);
    assert.equal(result.membership.residents[0].staminaTier, staminaTier);
    assert.equal(result.membership.residents[1].access, "leave");
    await page.locator("#editor").waitFor({ state: "hidden" });
  }
  assert.deepEqual(errors, []);
  console.log(
    "5/5 membership changes confirmed by the real console and admin API",
  );
} finally {
  await browser.close();
  await app.close();
  for (const cleanup of cleanups.reverse()) await cleanup();
}
