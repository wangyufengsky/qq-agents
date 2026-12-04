/* global document, getComputedStyle */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright-core";
import { fixture } from "./helpers.mjs";
import { createServer } from "../src/server.mjs";

if (!process.env.CHROME_PATH) throw Error("CHROME_PATH_REQUIRED");
const cleanup = [];
const { runtime } = fixture({ after: (fn) => cleanup.push(fn) });
const token = "test-admin-token-placeholder";
const server = createServer({ runtime, token });
const origin = "http://127.0.0.1:" + (await server.listen());
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH,
});

function contrast(foreground, background) {
  const luminance = (values) =>
    values
      .map((value) => {
        const channel = value / 255;
        return channel <= 0.04045
          ? channel / 12.92
          : ((channel + 0.055) / 1.055) ** 2.4;
      })
      .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
  const colors = [luminance(foreground), luminance(background)];
  return (Math.max(...colors) + 0.05) / (Math.min(...colors) + 0.05);
}

try {
  const output = process.env.HOME_PERFORMANCE_OUTPUT;
  if (output) await fs.mkdir(output, { recursive: true });
  for (const [width, reducedMotion] of [
    [1440, "no-preference"],
    [375, "reduce"],
    [390, "reduce"],
  ]) {
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      reducedMotion,
    });
    await page.addInitScript(
      (credential) => sessionStorage.setItem("qq-unified-token", credential),
      token,
    );
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(origin + "/home-space/#place/living");
    const guide = page.getByRole("button", {
      name: "打开参观小册",
      exact: true,
    });
    await page.keyboard.press("Tab");
    await guide.focus();
    const appearance = await guide.evaluate((button) => {
      const channels = (color) => color.match(/[\d.]+/g).map(Number);
      function background(node) {
        if (!node) return [255, 255, 255];
        const [r, g, b, a = 1] = channels(
          getComputedStyle(node).backgroundColor,
        );
        if (a === 1) return [r, g, b];
        return background(node.parentElement).map(
          (channel, i) => channel * (1 - a) + [r, g, b][i] * a,
        );
      }
      const style = getComputedStyle(button);
      return {
        foreground: channels(style.color).slice(0, 3),
        background: background(button),
        outline: parseFloat(style.outlineWidth),
        label: button.textContent.trim(),
      };
    });
    assert.ok(appearance.outline >= 2 && appearance.label);
    assert.ok(contrast(appearance.foreground, appearance.background) >= 4.5);
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "参观小册" });
    await dialog.getByRole("button", { name: "后一页 →" }).click();
    const animation = await dialog
      .locator(".guide-page")
      .evaluate((node) => getComputedStyle(node).animationName);
    assert.equal(animation, reducedMotion === "reduce" ? "none" : "turn-leaf");
    assert.ok(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
    );
    if (output)
      await dialog.screenshot({
        path: path.join(output, `astral-guide-${width}.png`),
      });
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
  await server.close();
  for (const fn of cleanup.reverse()) await fn();
}
