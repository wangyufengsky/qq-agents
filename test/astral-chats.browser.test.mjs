/* global document, window, getComputedStyle, KeyboardEvent */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { PORCH } from "../src/gaia/resident-signals.mjs";
import { createServer } from "../src/server.mjs";
import { config, fixture } from "./helpers.mjs";
import { seedArchivedVisit } from "./fixtures/home-social-archive.mjs";

async function launch(t, viewport = { width: 1280, height: 860 }) {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  let now = Date.now();
  const cfg = config(2);
  cfg.gaia.avatarRoles = cfg.agents.map(({ id }) => id);
  const { runtime, store } = fixture(t, { cfg, clock: () => new Date(now) });
  runtime.initializeRuntime();
  const token = randomUUID(),
    server = createServer({ runtime, token });
  const base = "http://127.0.0.1:" + (await server.listen());
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
  page.setDefaultTimeout(12_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(
    (key) => sessionStorage.setItem("qq-unified-token", key),
    token,
  );
  const goto = (place) =>
    page.goto(base + "/home-space/" + (place ? "#place/" + place : ""));
  const gotoHash = (hash) => page.goto(base + "/home-space/" + hash);
  const send = (placeId, text) =>
    runtime.desktopVisits.publishAstralMessage({
      placeId,
      text,
      requestId: randomUUID(),
    });
  const chatPage = page.locator("#astral-chat-page");
  const floating = page.locator("#astral-chat-window");
  return {
    browser,
    page,
    chatPage,
    floating,
    base,
    token,
    runtime,
    store,
    errors,
    goto,
    gotoHash,
    send,
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
  };
}

test("directory defaults to the desk, pins it above active places, and filters by search", async (t) => {
  const f = await launch(t);
  if (!f) return;
  const { page, chatPage } = f;
  f.send("garden", "先前的合成消息");
  await f.gotoHash("#chat");
  await chatPage.locator('[data-chat-place="admin-room"]').waitFor();
  const rows = chatPage.locator("#astral-chat-directory > li");
  assert.equal(await rows.first().getAttribute("data-key"), "admin-room");
  assert.equal(await rows.nth(1).getAttribute("data-key"), "garden");
  const garden = rows.and(chatPage.locator('[data-key="garden"]'));
  await garden.getByText("先前的合成消息").waitFor();
  assert.equal(await garden.locator("time").count(), 1);
  await garden.locator(".astral-present").waitFor();
  await garden.locator(".astral-unread").waitFor();

  const search = chatPage.getByRole("searchbox", { name: "搜索会话" });
  await search.fill("先前的合成");
  assert.equal(await rows.count(), 1);
  await search.fill("");
  assert.equal(await chatPage.locator("#astral-chat-filter").count(), 0);
  const room = rows.locator('a[href^="#chat/place/room%3A"]').first();
  const roomId = decodeURIComponent(
    (await room.getAttribute("href")).slice("#chat/place/".length),
  );
  await room.click();
  const conversation = chatPage.locator(
    "[data-chat-place=" + JSON.stringify(roomId) + "]",
  );
  await conversation.getByText("这里还没有消息。").waitFor();
  const input = conversation.getByRole("textbox", { name: "管理员发言" });
  await input.fill("空房留言");
  const [published] = await Promise.all([
    page.waitForResponse("**/api/gaia/chats/send"),
    conversation.getByRole("button", { name: "发言", exact: true }).click(),
  ]);
  assert.equal(published.status(), 200);
  assert.equal((await published.json()).delivery.placeMode, "empty");
  await conversation.getByText("已留言", { exact: true }).waitFor();
  await conversation
    .locator(".is-admin")
    .getByText("空房留言", { exact: true })
    .waitFor();
  assert.deepEqual(f.errors, []);
});

test("room conversation is non-modal and carries its draft and mention into the full page", async (t) => {
  const f = await launch(t);
  if (!f) return;
  const { page, chatPage, floating } = f;
  const writes = [];
  page.on("request", (request) => {
    if (request.method() === "POST")
      writes.push([new URL(request.url()).pathname, request.postDataJSON()]);
  });
  const world = f.runtime.gaia.publicWorld();
  const peer = "agent-1";
  world.publishResidentSpeech(world.residentPresence(peer), {
    text: "来自居民的合成现场消息",
    requestId: randomUUID(),
  });
  await f.goto("garden");
  const preview = page.locator(".astral-chat-preview");
  await preview.getByText("来自居民的合成现场消息").waitFor();
  await preview.locator(".astral-unread").waitFor();
  const resident = page.locator('#astral-place [data-resident-id="agent-1"]');
  await resident.click();
  const input = floating.getByRole("textbox", { name: "管理员发言" });
  await input.waitFor();
  assert.equal(
    await floating.evaluate((node) => node.matches(":modal")),
    false,
  );
  assert.ok(page.url().endsWith("#place/garden"));
  assert.equal(
    await input.evaluate((node) => node === document.activeElement),
    true,
  );
  await floating
    .getByRole("button", { name: "取消点名 角色1", exact: true })
    .waitFor();
  await page.locator("#astral-home-directory summary").click();
  assert.equal(
    await page.locator("#astral-home-directory").evaluate((node) => node.open),
    true,
  );
  await page.locator("#astral-home-directory summary").click();
  await floating
    .locator(".is-resident")
    .getByText("来自居民的合成现场消息")
    .waitFor();
  if (process.env.XINGYU_SCREENSHOT_DIR)
    await page.screenshot({
      path: path.join(process.env.XINGYU_SCREENSHOT_DIR, "chat-floating.png"),
    });
  await page.keyboard.press("Escape");
  await floating.waitFor({ state: "hidden" });
  assert.equal(
    await resident.evaluate((node) => node === document.activeElement),
    true,
  );

  await resident.press("Space");
  await input.waitFor();
  const title = floating.getByRole("heading");
  const box = await title.boundingBox();
  await page.mouse.move(box.x + 20, box.y + 10);
  await page.mouse.down();
  await page.mouse.move(2, 2);
  await page.mouse.up();
  const corner = await floating.boundingBox();
  assert.deepEqual([corner.x, corner.y], [0, 0]);
  await title.evaluate((node) => node.scrollIntoView());
  const moved = await title.boundingBox();
  await page.mouse.move(moved.x + 20, moved.y + 10);
  await page.mouse.down();
  await page.mouse.move(1278, 858);
  await page.mouse.up();
  const opposite = await floating.boundingBox();
  assert.ok(opposite.x + opposite.width <= 1280);
  assert.ok(opposite.y + opposite.height <= 860);
  assert.deepEqual(writes, []);

  await input.fill("半句草稿");
  await floating.getByRole("link", { name: "展开全屏" }).click();
  await page.waitForURL("**/#chat/place/garden");
  await floating.waitFor({ state: "hidden" });
  const fullInput = chatPage.getByRole("textbox", { name: "管理员发言" });
  assert.equal(await fullInput.inputValue(), "半句草稿");
  await chatPage.locator('a[href="#chat/place/living"]').click();
  await chatPage.locator('[data-chat-place="living"]').waitFor();
  assert.equal(await fullInput.inputValue(), "");
  await chatPage.locator('a[href="#chat/place/garden"]').click();
  await chatPage.locator('[data-chat-place="garden"]').waitFor();
  assert.equal(await fullInput.inputValue(), "半句草稿");
  await chatPage
    .getByRole("button", { name: "取消点名 角色1", exact: true })
    .waitFor();
  const member = chatPage
    .locator("#astral-chat-context li")
    .filter({ hasText: "角色1" });
  assert.equal(
    await member.getByRole("link", { name: "档案" }).getAttribute("href"),
    "/?view=atlas&agentId=agent-1",
  );
  assert.equal(
    await member.getByRole("button").getAttribute("aria-pressed"),
    "true",
  );
  if (process.env.XINGYU_SCREENSHOT_DIR)
    await page.screenshot({
      path: path.join(process.env.XINGYU_SCREENSHOT_DIR, "chat-desktop.png"),
    });

  for (const options of [{ isComposing: true }, { keyCode: 229 }]) {
    const prevented = await fullInput.evaluate(
      (node, init) =>
        !node.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            bubbles: true,
            cancelable: true,
            ...init,
          }),
        ),
      options,
    );
    assert.equal(prevented, false);
  }
  await fullInput.press("End");
  await fullInput.press("Shift+Enter");
  await fullInput.press("End");
  await fullInput.press("a");
  assert.equal(await fullInput.inputValue(), "半句草稿\na");
  assert.deepEqual(writes, []);

  const receipt = page.waitForResponse("**/api/gaia/chats/send");
  await fullInput.press("Enter");
  const { worldReceipt, delivery } = await (await receipt).json();
  await chatPage
    .getByText("已发表 · 当时在场 " + delivery.deliveredCount + " 人")
    .waitFor();
  await chatPage
    .locator('[data-event="' + worldReceipt.eventSeq + '"]')
    .waitFor();
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0][1].mentions, [peer]);
  assert.deepEqual(delivery.wakeTargets, [peer]);
  assert.equal(
    world
      .placeChat("garden", { limit: 20 })
      .messages.filter(({ text }) => text === "半句草稿\na").length,
    1,
  );

  await chatPage.getByRole("link", { name: "进入实景" }).click();
  await page.waitForURL("**/#place/garden");
  await resident.press("Enter");
  await floating
    .getByRole("button", { name: "取消点名 角色1", exact: true })
    .click();
  await floating.getByRole("button", { name: "关闭现场对话" }).click();
  assert.equal(
    await resident.evaluate((node) => node === document.activeElement),
    true,
  );
  await resident.press("Enter");
  await floating.waitFor();
  await resident.evaluate((node) => node.remove());
  await page.keyboard.press("Escape");
  await floating.waitFor({ state: "hidden" });
  assert.equal(
    await page
      .locator('[data-chat-member="agent-1"]')
      .evaluate((node) => node === document.activeElement),
    true,
  );
  assert.deepEqual(f.errors, []);
});

test("older history, in-flight retry and unread stay with their own conversation", async (t) => {
  const f = await launch(t);
  if (!f) return;
  const { page, chatPage, floating } = f;
  await page.addInitScript(() => {
    Object.defineProperty(document, "hidden", {
      get: () => window.simulateHidden ?? false,
    });
  });
  const world = f.runtime.gaia.publicWorld();
  const hidden = (value) =>
    page.evaluate((value) => {
      window.simulateHidden = value;
      document.dispatchEvent(new Event("visibilitychange"));
    }, value);
  for (let i = 1; i <= 55; i++) {
    f.advance(1000);
    f.send("garden", "合成历史 " + i);
  }
  const afters = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.pathname === "/api/gaia/chats/messages" &&
      url.searchParams.get("placeId") === "garden" &&
      !url.searchParams.has("before")
    )
      afters.push(url.searchParams.get("after"));
  });
  await f.goto("garden");
  const preview = page.locator(".astral-chat-preview");
  await preview.locator(".astral-unread").waitFor();
  assert.deepEqual(afters, []);
  await preview.getByRole("button").click();
  await floating.getByText("合成历史 55", { exact: true }).waitFor();
  await preview.locator(".astral-unread").waitFor({ state: "hidden" });
  await floating.getByRole("button", { name: "加载更早消息" }).click();
  await floating.getByText("合成历史 1", { exact: true }).waitFor();
  await floating.getByRole("link", { name: "展开全屏" }).click();

  const flow = chatPage.locator(".astral-chat-flow");
  await flow.getByText("合成历史 55", { exact: true }).waitFor();
  await flow.evaluate((node) => {
    node.scrollTop = 150;
  });
  await page.waitForFunction(
    () => document.querySelector(".astral-chat-flow").scrollTop === 150,
  );
  await chatPage.locator('a[href="#chat/place/living"]').click();
  await chatPage.locator('[data-chat-place="living"]').waitFor();
  await chatPage.locator('a[href="#chat/place/garden"]').click();
  await chatPage.locator('[data-chat-place="garden"]').waitFor();
  assert.equal(await flow.evaluate((node) => node.scrollTop), 150);
  assert.equal(afters.filter((after) => after === null).length, 1);
  const garden = chatPage.locator('[data-key="garden"]');
  const dot = garden.locator(".astral-unread");
  await hidden(true);
  f.advance(1000);
  f.send("garden", "上翻期间新消息");
  await hidden(false);
  await flow.getByText("上翻期间新消息", { exact: true }).waitFor();
  await dot.waitFor();
  assert.equal(await flow.evaluate((node) => node.scrollTop), 150);
  await flow.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  await dot.waitFor({ state: "hidden" });

  const backlog = Array.from(
    { length: 105 },
    (_, i) => f.send("garden", "合成积压 " + i).worldReceipt.eventSeq,
  );
  await flow.getByText("合成积压 104", { exact: true }).waitFor();
  assert.deepEqual(
    await flow
      .locator("li")
      .evaluateAll((rows) =>
        rows.slice(-105).map((row) => Number(row.dataset.event)),
      ),
    backlog,
  );
  assert.ok(afters.includes(String(backlog[49])));
  assert.ok(afters.includes(String(backlog[99])));

  await hidden(true);
  const unseen = f.send("living", "后台期间新消息").worldReceipt.eventSeq;
  await chatPage.locator('a[href="#chat/place/living"]').click();
  await chatPage.locator('[data-chat-place="living"]').waitFor();
  assert.equal(
    await chatPage.locator('[data-event="' + unseen + '"]').count(),
    0,
  );
  await hidden(false);
  await chatPage.locator('[data-event="' + unseen + '"]').waitFor();
  await chatPage.locator('a[href="#chat/place/garden"]').click();

  await chatPage
    .locator("#astral-chat-context")
    .getByRole("button", { name: "角色1", exact: true })
    .click();
  const action = world
    .observe("agent-1")
    .availableActions.find(
      ({ action, target }) => action === "move" && target === PORCH,
    );
  assert.ok(action);
  assert.equal(
    world.act("agent-1", { ...action, requestId: randomUUID() }).status,
    "succeeded",
  );
  await chatPage
    .getByRole("button", { name: /取消点名 角色1.*已离场/ })
    .waitFor();
  const requests = [];
  await page.route("**/api/gaia/chats/send", async (route) => {
    requests.push(route.request().postDataJSON());
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    if (requests.length === 1) await route.abort();
    else await route.fulfill({ response });
  });
  const input = chatPage.getByRole("textbox", { name: "管理员发言" });
  await input.fill("回执丢失后的合成发言");
  await input.press("Enter");
  await chatPage.getByText(/保留原文可重试/).waitFor();
  await chatPage.locator('a[href="#chat/place/living"]').click();
  await chatPage.locator('[data-chat-place="living"]').waitFor();
  await chatPage.locator('a[href="#chat/place/garden"]').click();
  await chatPage.locator('[data-chat-place="garden"]').waitFor();
  assert.equal(await input.inputValue(), "回执丢失后的合成发言");
  await input.press("Enter");
  await chatPage.getByText("已发表 · 当时在场 1 人").waitFor();
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(
    world
      .placeChat("garden", { limit: 10 })
      .messages.filter(({ text }) => text === "回执丢失后的合成发言").length,
    1,
  );
  assert.deepEqual(f.errors, []);
});

test("a successful 304 clears a temporary chat polling error and keeps the message", async (t) => {
  const f = await launch(t);
  if (!f) return;
  const { page } = f;
  const seq = f.send("garden", "持续显示的现场消息").worldReceipt.eventSeq;
  let failed = false;
  await page.route("**/api/gaia/chats/messages?*", async (route) => {
    const request = route.request();
    if (
      !failed &&
      new URL(request.url()).searchParams.get("after") === String(seq) &&
      request.headers()["if-none-match"]
    ) {
      failed = true;
      await route.fulfill({
        status: 503,
        json: { error: "FIXTURE_CONNECTION_FAILURE" },
      });
      return;
    }
    await route.continue();
  });
  await f.goto("garden");
  await page.getByRole("button", { name: "打开现场对话" }).click();
  const chat = page.locator("#astral-chat-window");
  const message = chat.getByText("持续显示的现场消息", { exact: true });
  await message.waitFor();
  const old = await message.elementHandle();
  const error = chat.getByText("暂时无法读取现场对话。", { exact: true });
  await error.waitFor();
  const response = await page.waitForResponse(
    (r) =>
      r.status() === 304 &&
      new URL(r.url()).searchParams.get("after") === String(seq),
  );
  assert.equal(response.status(), 304);
  await error.waitFor({ state: "hidden" });
  assert.equal(
    await message.evaluate((node, prior) => node === prior, old),
    true,
  );
  assert.deepEqual(f.errors, []);
});

test("expanding the room chat keeps the first visible message through wrapping changes", async (t) => {
  const f = await launch(t);
  if (!f) return;
  const { page, chatPage, floating } = f;
  for (let index = 1; index <= 24; index++)
    f.send(
      "garden",
      index + " " + "长消息重新换行后应保留原来的阅读位置。".repeat(9),
    );
  await f.goto("garden");
  const open = page.getByRole("button", { name: "打开现场对话" });
  await open.click();
  const roomFlow = floating.locator(".astral-chat-flow");
  const fullFlow = chatPage.locator(".astral-chat-flow");
  const expand = floating.getByRole("link", { name: "展开全屏" });
  await roomFlow.locator("li").nth(23).waitFor();

  const readAnchor = (list) => {
    const { top } = list.getBoundingClientRect();
    const row = Array.from(list.children).find(
      (message) => message.getBoundingClientRect().bottom > top,
    );
    return [row.dataset.event, row.getBoundingClientRect().top - top];
  };
  const [oldWidth, oldTop] = await roomFlow.evaluate((list) => {
    const row = list.children[7];
    list.scrollTop +=
      row.getBoundingClientRect().top - list.getBoundingClientRect().top + 9;
    return [list.clientWidth, list.scrollTop];
  });
  const before = await roomFlow.evaluate(readAnchor);
  await expand.click();
  await fullFlow.locator("li").nth(23).waitFor();
  const [newWidth, newTop] = await fullFlow.evaluate((list) => [
    list.clientWidth,
    list.scrollTop,
  ]);
  assert.ok(newWidth > oldWidth);
  const after = await fullFlow.evaluate(readAnchor);
  assert.equal(after[0], before[0]);
  assert.ok(
    Math.abs(after[1] - before[1]) <= 1,
    JSON.stringify({ before, after }),
  );
  await fullFlow.evaluate((list, top) => {
    list.scrollTop = top;
  }, oldTop);
  assert.notEqual((await fullFlow.evaluate(readAnchor))[0], before[0]);
  await fullFlow.evaluate((list, top) => {
    list.scrollTop = top;
  }, newTop);

  await chatPage.getByRole("link", { name: "进入实景" }).click();
  await open.click();
  const atBottom = (list) =>
    list.scrollHeight - list.scrollTop - list.clientHeight <= 1;
  await roomFlow.evaluate((list) => {
    list.scrollTop = list.scrollHeight;
  });
  assert.ok(await roomFlow.evaluate(atBottom));
  await expand.click();
  await fullFlow.locator("li").nth(23).waitFor();
  assert.ok(await fullFlow.evaluate(atBottom));
  assert.deepEqual(f.errors, []);
});

test("a modal reader defers reading latest messages until its close and the timeline is at the bottom", async (t) => {
  const f = await launch(t);
  if (!f) return;
  const { page, floating } = f;
  for (let index = 1; index <= 14; index++)
    f.send("garden", index + " " + "用来上翻的合成历史消息。".repeat(5));
  await f.goto("garden");
  const unread = page.locator("#astral-chat-dot");
  await unread.waitFor();
  await page.getByRole("button", { name: "打开现场对话" }).click();
  await unread.waitFor({ state: "hidden" });
  const flow = floating.locator(".astral-chat-flow");
  const directory = page.locator("#astral-home-directory");
  const reader = page.locator("#astral-reader");
  async function openReader() {
    if (!(await directory.evaluate((node) => node.open)))
      await directory.locator("summary").click();
    await directory.getByRole("button", { name: "居民所在地" }).click();
    await reader.waitFor();
    assert.equal(await reader.evaluate((node) => node.matches(":modal")), true);
  }
  const settlePaint = () =>
    page.evaluate(
      () =>
        new Promise((resolve) =>
          window.requestAnimationFrame(() =>
            window.requestAnimationFrame(resolve),
          ),
        ),
    );
  const close = reader.locator('[data-home-reader="reader-back"]');
  await openReader();
  const release = Promise.withResolvers();
  let hold = false;
  await page.route("**/api/gaia/chats/messages?*", async (route) => {
    if (hold) await release.promise;
    await route.continue();
  });
  f.send("garden", "读者打开时的新消息");
  await flow.getByText("读者打开时的新消息", { exact: true }).waitFor();
  await settlePaint();
  assert.equal(await unread.isVisible(), true);
  hold = true;
  try {
    await close.click();
    await reader.waitFor({ state: "hidden" });
    await unread.waitFor({ state: "hidden" });
  } finally {
    release.resolve();
    hold = false;
  }

  await flow.evaluate((list) => {
    list.scrollTop = 0;
  });
  await openReader();
  const latest = f.send("garden", "上翻时的另一条新消息").worldReceipt.eventSeq;
  await flow.locator('[data-event="' + latest + '"]').waitFor();
  await close.click();
  await reader.waitFor({ state: "hidden" });
  await settlePaint();
  assert.equal(await unread.isVisible(), true);
  await flow.evaluate((list) => {
    list.scrollTop = list.scrollHeight;
  });
  await unread.waitFor({ state: "hidden" });
  assert.deepEqual(f.errors, []);
});

test("a narrow room uses the full-page chat with readable touch targets", async (t) => {
  const f = await launch(t, { width: 375, height: 812 });
  if (!f) return;
  const { page, chatPage, floating } = f;
  await f.goto("garden");
  const member = page.locator('[data-chat-member="agent-0"]');
  await member.click();
  await page.waitForURL("**/#chat/place/garden");
  assert.equal(await floating.isVisible(), false);
  await chatPage
    .getByRole("button", { name: "取消点名 角色0", exact: true })
    .waitFor();
  assert.equal(
    await chatPage
      .getByRole("textbox", { name: "管理员发言" })
      .evaluate((node) => node === document.activeElement),
    true,
  );
  const layout = await chatPage.evaluate((node) => ({
    columns: getComputedStyle(node).gridTemplateColumns.trim().split(/\s+/u)
      .length,
    controls: Array.from(node.querySelectorAll("button, textarea"))
      .filter((control) => control.getClientRects().length)
      .map((control) => control.getBoundingClientRect().height),
    horizontalOverflow:
      document.documentElement.scrollWidth >
      document.documentElement.clientWidth + 1,
  }));
  assert.equal(layout.columns, 1);
  assert.equal(layout.horizontalOverflow, false);
  assert.ok(
    layout.controls.every((height) => height >= 44),
    JSON.stringify(layout.controls),
  );
  const menu = chatPage.getByRole("button", { name: "会话目录" });
  assert.equal(await menu.getAttribute("aria-expanded"), "false");
  if (process.env.XINGYU_SCREENSHOT_DIR)
    await page.screenshot({
      path: path.join(process.env.XINGYU_SCREENSHOT_DIR, "chat-mobile.png"),
    });
  await menu.click();
  await chatPage.getByRole("searchbox").waitFor();
  await chatPage.locator('a[href="#chat/place/living"]').click();
  await chatPage.locator('[data-chat-place="living"]').waitFor();
  assert.equal(await menu.getAttribute("aria-expanded"), "false");
  assert.deepEqual(f.errors, []);
});

test("the conversation directory falls back to its first place when the desk is absent", async (t) => {
  const f = await launch(t);
  if (!f) return;
  let expected;
  await f.page.route(
    "**/api/gaia/chats",
    async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      data.places = data.places.filter(({ id }) => id !== "admin-room");
      expected = data.places[0].id;
      await route.fulfill({ response, json: data });
    },
    { times: 1 },
  );
  await f.gotoHash("#chat");
  const conversation = f.chatPage.locator(".astral-chat");
  await conversation.waitFor();
  assert.equal(await conversation.getAttribute("data-chat-place"), expected);
  assert.deepEqual(f.errors, []);
});

test("old visit bookmarks link to the console without requesting private detail", async (t) => {
  const f = await launch(t);
  if (!f) return;
  const visit = seedArchivedVisit(f.runtime);
  visit.append("旧书签合成正文");
  const archiveRequests = [];
  f.page.on("request", (req) => {
    if (new URL(req.url()).pathname.startsWith("/api/home-social/"))
      archiveRequests.push(req.url());
  });
  const listing = f.page.waitForResponse("**/api/gaia/chats");
  await f.gotoHash("#chat/visit/" + visit.id);
  const { chatPage, page } = f;
  await chatPage.getByText("旧串门记录已归档，请前往管理台查看。").waitFor();
  assert.equal(
    await chatPage
      .getByRole("link", { name: "查看访问归档" })
      .getAttribute("href"),
    "/?view=visits",
  );
  assert.deepEqual((await (await listing).json()).visits, []);
  assert.equal(
    await page.locator('[data-astral-directory-action="social"]').count(),
    0,
  );
  assert.equal(await chatPage.locator("textarea").count(), 0);
  assert.equal(await page.getByText("旧书签合成正文").count(), 0);
  assert.deepEqual(archiveRequests, []);
  await f.gotoHash("#chat");
  await chatPage.locator('[data-chat-place="admin-room"]').waitFor();
  assert.deepEqual(f.errors, []);
});

test("the second resident’s room opens the console archive for that resident", async (t) => {
  const f = await launch(t);
  if (!f) return;
  const { page, runtime, base, token } = f;
  const owner = "agent-1";
  runtime.gaia.worldFor(owner);
  const graph = await fetch(base + "/api/gaia/astral-world", {
    headers: { "x-admin-token": token },
  });
  assert.equal(graph.status, 200);
  const room = (await graph.json()).places.find(
    ({ ownerAgentId }) => ownerAgentId === owner,
  );
  assert.ok(room);
  await f.goto(encodeURIComponent(room.id));
  await page.getByRole("button", { name: "查看信件" }).click();
  const overview = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/home-social/overview",
  );
  await page.getByRole("link", { name: "在管理台查看访问归档" }).click();
  const response = await overview;
  assert.equal(response.status(), 200);
  const url = new URL(response.url());
  assert.equal(url.searchParams.get("agentId"), owner);
  assert.equal(url.searchParams.get("kind"), "visit");
  assert.equal(new URL(page.url()).searchParams.get("agentId"), owner);
  assert.equal(new URL(page.url()).searchParams.get("view"), "visits");
  assert.deepEqual(f.errors, []);
});

test("console archive pages audit access, preserve tombstones and clear lease text", async (t) => {
  const f = await launch(t, { width: 390, height: 860 });
  if (!f) return;
  const { page, base, runtime, token } = f;
  const at = f.now();
  const { id, db, append } = seedArchivedVisit(runtime);
  append("访问档案第一页的合成正文");
  append("隐藏的合成正文", { hidden: at });
  append("撤回的合成正文", { retracted: at });
  for (let i = 4; i <= 30; i++) append("同页合成正文 " + i);
  append("访问档案第二页的合成正文");
  for (let i = 0; i < 20; i++) seedArchivedVisit(runtime, { at: at - i - 1 });

  await page.clock.install({ time: new Date(at) });
  await page.goto(base + "/?view=visits&agentId=agent-0");
  const login = page.locator("#token");
  if (await login.isVisible()) {
    await login.fill(token);
    await page.locator("#login-button").click();
  }
  const archive = page.locator("#visits-records");
  const row = archive.locator('[data-letter-id="' + id + '"]');
  await row.waitFor();
  assert.equal(await archive.locator("[data-letter-id]").count(), 20);
  await archive.getByRole("button", { name: "下一页信件" }).click();
  await archive.getByRole("button", { name: "返回第一页信件" }).click();
  await row.click();
  const first = archive.getByText("访问档案第一页的合成正文", { exact: true });
  await first.waitFor();
  await archive.getByText("正文已由管理员隐藏。", { exact: true }).waitFor();
  await archive.getByText("作者已撤回正文。", { exact: true }).waitFor();
  assert.doesNotMatch(
    await archive.textContent(),
    /隐藏的合成正文|撤回的合成正文|进行中|管理操作|读取新消息/,
  );
  await archive.getByRole("button", { name: "继续读下一页" }).click();
  const last = archive.getByText("访问档案第二页的合成正文", { exact: true });
  await last.waitFor();
  assert.equal(await first.count(), 0);
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS count FROM habitat_social_admin_access_audit WHERE authorized=1 AND action='read'",
      )
      .get().count,
    2,
  );
  assert.equal(
    db
      .prepare("SELECT count(*) AS count FROM habitat_social_read_cursors")
      .get().count,
    0,
  );

  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await last.waitFor({ state: "hidden" });
  await page.clock.fastForward(31_000);
  assert.equal(await last.count(), 0);
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await archive.getByText("正文授权已到期，请重新读取。").waitFor();
  assert.equal(await last.count(), 0);
  assert.deepEqual(f.errors, []);
});

test("console role and backend editors omit old social settings", async (t) => {
  const f = await launch(t);
  if (!f) return;
  const { page, base, token } = f;
  await page.goto(base + "/?view=agents&agentId=agent-0");
  const login = page.locator("#token");
  if (await login.isVisible()) {
    await login.fill(token);
    await page.locator("#login-button").click();
  }
  await page.locator('[data-do="edit-agent"][data-id="agent-0"]').click();
  const editor = page.locator("#editor");
  await editor.locator('[name="homeEnabled"]').waitFor({ state: "attached" });
  assert.equal(await editor.locator('[name="homeSocialEnabled"]').count(), 0);
  assert.doesNotMatch(
    await editor.textContent(),
    /小窝往来|允许主体自主参与小窝社交/,
  );
  await page.goto(base + "/?view=links");
  await page.locator('[data-do="edit-backend"][data-id="fixture"]').click();
  await editor.locator('[name="type"]').waitFor({ state: "attached" });
  assert.equal(await editor.locator('[name="socialProfile"]').count(), 0);
  assert.doesNotMatch(await editor.textContent(), /小窝社交|token 硬预算/);
  assert.deepEqual(f.errors, []);
});
