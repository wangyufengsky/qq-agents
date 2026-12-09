import { chromium } from "playwright-core";
import { findScreenshotBrowser } from "../../src/tools/public-screenshot.mjs";

export function sharedChromium(test) {
  let launch, browser;
  test.after(() => browser?.close());
  return async (t) => {
    if (!launch) {
      let executablePath;
      try {
        executablePath = findScreenshotBrowser();
      } catch {
        t.skip("local Chromium unavailable");
        return;
      }
      launch = chromium
        .launch({ executablePath, headless: true })
        .then((value) => {
          browser = value;
          return value;
        });
    }
    return launch;
  };
}

export async function newTestContext(t, browser, options) {
  const context = await browser.newContext(options);
  t.after(() => context.close());
  return context;
}

export async function newTestPage(t, browser, options) {
  const context = await newTestContext(t, browser, options);
  return context.newPage();
}
