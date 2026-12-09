import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import { drawAstralPhoto } from "../src/home/astral-photo.mjs";
import { defaultLayout } from "../src/home/layout.mjs";
import { renderOwnedHomeImage } from "../src/home/scene-view.mjs";

test("first owned Chrome launch renders a real PNG and cleans up", async (t) => {
  let stage = "setup";
  let started = performance.now();
  let failed = false;
  const sample = (fields) =>
    t.diagnostic(
      JSON.stringify({
        [stage + "Ms"]: Math.round(performance.now() - started),
        ...fields,
      }),
    );
  const advance = (next, fields) => {
    sample(fields);
    stage = next;
    started = performance.now();
  };
  const fail = (error) => {
    if (!failed) sample({ failedStage: stage });
    failed = true;
    throw error;
  };
  const launch = chromium.launch.bind(chromium);
  t.mock.method(chromium, "launch", async (options) => {
    advance("launch");
    try {
      assert.equal(options.timeout, 15_000);
      const browser = await launch(options);
      const close = browser.close.bind(browser);
      t.mock.method(browser, "close", (...args) => {
        // Context setup can fail before draw is called. Stop timing the
        // failed phase when production starts closing the browser.
        if (stage !== "cleanup") {
          if (!failed) sample({ failedStage: stage });
          failed = true;
          stage = "cleanup";
          started = performance.now();
        }
        return close(...args);
      });
      advance("context", { version: browser.version() });
      return browser;
    } catch (error) {
      fail(error);
    }
  });
  try {
    const place = {
      kind: "room",
      ownerArt: "cat",
      layout: defaultLayout("room"),
    };
    const png = await renderOwnedHomeImage(
      async (context) => {
        advance("image");
        try {
          const image = await drawAstralPhoto(context, place);
          advance("cleanup", { bytes: image.length });
          return image;
        } catch (error) {
          fail(error);
        }
      },
      { viewportSize: { width: 960, height: 800 } },
    );
    advance("validation");
    assert.equal(chromium.launch.mock.callCount(), 1);
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(png.readUInt32BE(16), 960);
    assert.ok(Math.abs(png.readUInt32BE(20) - (960 * 266) / 350) < 2);
  } catch (error) {
    if (failed && stage === "cleanup") sample();
    fail(error);
  }
});
