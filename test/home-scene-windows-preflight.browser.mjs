import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import { drawAstralPhoto } from "../src/home/astral-photo.mjs";
import { defaultLayout } from "../src/home/layout.mjs";
import { renderOwnedHomeImage } from "../src/home/scene-view.mjs";

test("first owned Chrome launch renders a real PNG and cleans up", async (t) => {
  const elapsed = (started) => Math.round(performance.now() - started);
  const launch = chromium.launch.bind(chromium);
  t.mock.method(chromium, "launch", async (options) => {
    assert.equal(options.timeout, 15_000);
    const started = performance.now();
    const browser = await launch(options);
    t.diagnostic(
      JSON.stringify({
        launchMs: elapsed(started),
        version: browser.version(),
      }),
    );
    return browser;
  });
  const place = {
    kind: "room",
    ownerArt: "cat",
    layout: defaultLayout("room"),
  };
  let cleanupStarted;
  const png = await renderOwnedHomeImage(
    async (context) => {
      const started = performance.now();
      const image = await drawAstralPhoto(context, place);
      cleanupStarted = performance.now();
      t.diagnostic(
        JSON.stringify({ imageMs: elapsed(started), bytes: image.length }),
      );
      return image;
    },
    { viewportSize: { width: 960, height: 800 } },
  );
  t.diagnostic(JSON.stringify({ cleanupMs: elapsed(cleanupStarted) }));
  assert.equal(chromium.launch.mock.callCount(), 1);
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(16), 960);
  assert.ok(Math.abs(png.readUInt32BE(20) - (960 * 266) / 350) < 2);
});
