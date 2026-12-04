/* global document */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright-core";
import { fixture, config, context as turnContext } from "./helpers.mjs";
import { createServer } from "../src/server.mjs";
if (!process.env.CHROME_PATH) throw Error("CHROME_PATH_REQUIRED");
const cleanup = [],
  cfg = config();
cfg.gaia = { avatarRoles: cfg.agents.map(({ id }) => id) };
for (const a of cfg.agents) {
  a.subject.enabled = true;
  a.home = { enabled: true, publishing: true, maxWritesPerDay: 20 };
}
const f = fixture({ after: (fn) => cleanup.push(fn) }, { cfg });
f.runtime.syncGaia();
f.runtime.gaia.worldFor("agent-0");
const ctx = turnContext(f.runtime, "agent-0", "@subject");
const call = (n, a = {}) => f.runtime.executeTool(ctx, n, a);
let request = 0;
async function publish(body, slot = "intro") {
  const v = await call("room_read");
  return call("room_publish", {
    identityGeneration: v.identityGeneration,
    requestId: "browser-" + ++request,
    slot,
    expectedItemRevision: v.items.find((i) => i.slot === slot).itemRevision,
    title: "合成介绍",
    body,
    source: "original-text",
  });
}
const token = "test-admin-token-placeholder",
  app = createServer({ runtime: f.runtime, token });
const base = `http://127.0.0.1:${await app.listen()}`;
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH,
  headless: true,
});
const checks = [],
  errors = [];
function check(name, value) {
  assert.ok(value, name);
  checks.push(name);
}
try {
  const browserContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
    }),
    page = await browserContext.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("dialog", (d) => d.accept());
  await page.goto(base + "/home-space/");
  await page.evaluate(
    (t) => sessionStorage.setItem("qq-unified-token", t),
    token,
  );
  const response = await page.request.get(base + "/api/gaia/astral-world", {
    headers: { "x-admin-token": token },
  });
  assert.equal(response.status(), 200);
  const room = (await response.json()).places.find(
    ({ ownerAgentId }) => ownerAgentId === "agent-0",
  );
  assert.ok(room);
  async function open(action = "查看介绍卡") {
    await page.goto(base + "/home-space/#place/" + encodeURIComponent(room.id));
    await page.reload();
    await page
      .locator("#astral-place")
      .getByRole("button", { name: action, exact: true })
      .click();
  }
  const payload =
    '<img src=x onerror="document.body.dataset.injected=1"> 合成正文';
  await publish(payload);
  await open();
  await page.waitForFunction(
    (s) =>
      document.getElementById("astral-reader-content").textContent.includes(s),
    payload,
  );
  check(
    "published text renders literally",
    (await page.locator("#astral-reader-content img").count()) === 0 &&
      !(await page.locator("body").getAttribute("data-injected")),
  );
  for (const width of [375, 390, 1440]) {
    await page.setViewportSize({ width, height: 950 });
    check(
      `reader fits ${width}px`,
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth + 1,
      ),
    );
  }
  await page.locator('[data-slot="intro"] .item-management summary').click();
  await page.getByRole("button", { name: "隐藏此内容", exact: true }).click();
  await page.waitForFunction(() =>
    document
      .getElementById("astral-reader-content")
      .textContent.includes("已被管理员隐藏"),
  );
  check(
    "admin hide removes original body",
    !(await page.locator("#astral-reader-content").textContent()).includes(
      payload,
    ),
  );
  const moderate = page.locator('[data-slot="intro"] .item-management');
  check(
    "the changed card remains expanded after moderation",
    await moderate.evaluate((details) => details.open),
  );
  await page
    .getByRole("button", { name: "解除隐藏限制（不恢复正文）", exact: true })
    .click();
  await page.waitForFunction(() =>
    document
      .getElementById("astral-reader-content")
      .textContent.includes("已撤回"),
  );
  check(
    "release does not restore text",
    f.runtime.home.rooms.display("agent-0").items[0].body === undefined,
  );
  await publish("RETRACT_ME");
  await open();
  await page.waitForFunction(() =>
    document
      .getElementById("astral-reader-content")
      .textContent.includes("RETRACT_ME"),
  );
  const view = await call("room_read");
  await call("room_retract", {
    identityGeneration: view.identityGeneration,
    slot: "intro",
    expectedItemRevision: view.items[0].itemRevision,
    requestId: "browser-retract",
  });
  await page.waitForFunction(
    () =>
      !document
        .getElementById("astral-reader-content")
        .textContent.includes("RETRACT_ME"),
    null,
    { timeout: 16000 },
  );
  check("open reader drops retracted text on poll", true);

  await page.setViewportSize({ width: 390, height: 780 });
  await publish("未改动的正文应保留当前阅读位置。\n".repeat(55), "work-2");
  await open("查看作品");
  const unchangedCard = page.locator('[data-slot="work-2"]');
  await unchangedCard.getByText(/未改动的正文/).waitFor();
  await page
    .locator("#astral-reader")
    .evaluate((dialog) =>
      Promise.all(
        dialog.getAnimations().map((animation) => animation.finished),
      ),
    );
  const beforeReading = await unchangedCard.evaluate((card) => {
    const scroller = card.closest("dialog");
    const details = card.querySelector("details");
    details.open = true;
    scroller.scrollTop = 90;
    details.querySelector("summary").focus({ preventScroll: true });
    globalThis.readingCard = card;
    return {
      top: card.getBoundingClientRect().top,
      position: scroller.scrollTop,
    };
  });
  assert.ok(beforeReading.position > 0);
  await publish("写下刚寄来的内容，放在之前。\n".repeat(39), "work-1");
  await page
    .locator('[data-slot="work-1"]')
    .getByText(/写下刚寄来的内容/)
    .waitFor({ timeout: 16000 });
  const afterReading = await unchangedCard.evaluate((card) => ({
    same: card === globalThis.readingCard,
    detailsOpen: card.querySelector("details").open,
    focus: document.activeElement === card.querySelector("summary"),
    position: card.closest("dialog").scrollTop,
    top: card.getBoundingClientRect().top,
  }));
  assert.deepEqual(afterReading, {
    same: true,
    detailsOpen: true,
    focus: true,
    position: afterReading.position,
    top: afterReading.top,
  });
  assert.ok(
    Math.abs(afterReading.top - beforeReading.top) <= 1,
    `reading card moved from ${beforeReading.top} to ${afterReading.top}`,
  );
  check(
    "publishing a preceding card preserves identity, focus and reading position",
    true,
  );
  const output = process.env.XINGYU_SCREENSHOT_DIR;
  if (output) {
    await mkdir(output, { recursive: true });
    await page.screenshot({
      path: path.join(output, "astral-reader-incremental.png"),
    });
  }
  await publish("DISABLE_ME");
  await open();
  await page.waitForFunction(() =>
    document
      .getElementById("astral-reader-content")
      .textContent.includes("DISABLE_ME"),
  );
  f.runtime.agent("agent-0").home.publishing = false;
  await page.waitForFunction(
    () =>
      document
        .getElementById("astral-reader-content")
        .textContent.includes("这里暂时安静"),
    null,
    { timeout: 16000 },
  );
  check(
    "publishing switch clears open text",
    !(await page.locator("#astral-reader-content").textContent()).includes(
      "DISABLE_ME",
    ),
  );
  f.runtime.agent("agent-0").home.publishing = true;
  await open();
  await page.waitForFunction(() =>
    document
      .getElementById("astral-reader-content")
      .textContent.includes("DISABLE_ME"),
  );
  const readerProjection = (url) =>
    url.pathname === "/api/gaia/astral-world" &&
    url.searchParams.get("paperReader") === "intro";
  const checked = await page.waitForResponse(
    (response) =>
      readerProjection(new URL(response.url())) && response.status() === 304,
    { timeout: 26000 },
  );
  check(
    "matching reader gets a real no-store 304 and keeps the authorized text visible",
    checked.headers()["cache-control"] === "no-store" &&
      (await page.locator("#astral-reader-content").textContent()).includes(
        "DISABLE_ME",
      ),
  );
  // A successful plain overview cannot stand in for the current reader.
  const held = [];
  await page.route(readerProjection, async (route) => {
    const response = await route.fetch();
    held.push({ route, response });
  });
  await page.waitForRequest(
    (request) => readerProjection(new URL(request.url())),
    { timeout: 16000 },
  );
  const ordinary = await page.evaluate(async (credential) => {
    const response = await fetch("/api/home/overview", {
      headers: { "x-admin-token": credential },
      cache: "no-store",
    });
    return {
      status: response.status,
      scoped: Object.hasOwn(await response.json(), "paperProjection"),
    };
  }, token);
  assert.deepEqual(ordinary, { status: 200, scoped: false });
  check(
    "brief network interruption keeps still-authorized text visible",
    (await page.locator("#astral-reader-content").textContent()).includes(
      "DISABLE_ME",
    ),
  );
  await page.getByText(/内容验证已到期/).waitFor({ timeout: 9500 });
  check(
    "the reader expires independently despite a successful plain overview",
    !(await page.locator("#astral-reader-content").textContent()).includes(
      "DISABLE_ME",
    ),
  );
  for (const { route, response } of held)
    await route.fulfill({ response }).catch(() => {});
  await page.unroute(readerProjection);
  check(
    "late response cannot revive expired display",
    !(await page.locator("#astral-reader-content").textContent()).includes(
      "DISABLE_ME",
    ),
  );
  await open();
  await page.waitForFunction(() =>
    document
      .getElementById("astral-reader-content")
      .textContent.includes("DISABLE_ME"),
  );
  await page.evaluate(() => sessionStorage.removeItem("qq-unified-token"));
  await page.waitForFunction(
    () => document.getElementById("astral-place").hidden,
    null,
    { timeout: 16000 },
  );
  check(
    "login loss clears published text",
    !(await page.locator("body").textContent()).includes("DISABLE_ME"),
  );
  check("no browser script errors", errors.length === 0);
  check(
    "no QQ sends or model jobs",
    [...f.runtime.transports.values()].every((v) => !v.sent.length) &&
      f.runtime.jobs.size === 0,
  );
  console.log(JSON.stringify({ checks, errors }, null, 2));
} finally {
  await browser.close();
  await app.close();
  for (const fn of cleanup.reverse()) await fn();
}
