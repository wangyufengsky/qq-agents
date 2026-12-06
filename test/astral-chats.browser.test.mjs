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
  assert.equal(await rows.first().getAttribute("data-key"), "place:admin-room");
  assert.equal(await rows.nth(1).getAttribute("data-key"), "place:garden");
  const garden = rows.and(chatPage.locator('[data-key="place:garden"]'));
  await garden.getByText("先前的合成消息").waitFor();
  assert.equal(await garden.locator("time").count(), 1);
  await garden.locator(".astral-present").waitFor();
  await garden.locator(".astral-unread").waitFor();

  const search = chatPage.getByRole("searchbox", { name: "搜索会话" });
  await search.fill("先前的合成");
  assert.equal(await rows.count(), 1);
  await search.fill("");
  await chatPage.getByRole("button", { name: "串门", exact: true }).click();
  await chatPage.getByText("没有匹配的会话。").waitFor();
  await chatPage.getByRole("button", { name: "场所", exact: true }).click();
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
  const garden = chatPage.locator('[data-key="place:garden"]');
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

function seedVisit(f) {
  const service = f.runtime.home.social,
    db = service.db;
  const id = randomUUID(),
    invitation = randomUUID();
  const host = service.identity("agent-0").generation,
    guest = service.identity("agent-1").generation;
  const now = f.now();
  db.prepare(
    `INSERT INTO habitat_social_invitations
    (id,host_agent_id,host_generation,guest_agent_id,guest_generation,initiator_generation,recipient_generation,room_id,audience,requested_scope,status,policy_revision,created_at,expires_at)
    VALUES(?,'agent-0',?,'agent-1',?,?,?,'room-fixture','[]',?,'accepted',1,?,?)`,
  ).run(
    invitation,
    host,
    guest,
    host,
    guest,
    JSON.stringify({ scope: ["layout"], selectedItems: [] }),
    now,
    now + 86400000,
  );
  db.prepare(
    `INSERT INTO habitat_social_visits
    (id,invitation_id,host_agent_id,host_generation,guest_agent_id,guest_generation,room_id,pair_key,status,policy_revision,started_at,expires_at)
    VALUES(?,?,'agent-0',?,'agent-1',?,'room-fixture',?,'active',1,?,?)`,
  ).run(id, invitation, host, guest, id, now, now + 86400000);
  const append = (body) =>
    service.store.transaction((now) => {
      const message = randomUUID(),
        sequence = service.store.nextSequence(id);
      db.prepare(
        `INSERT INTO habitat_social_messages
      (id,visit_id,author_agent_id,author_generation,sequence,body,source_labels,audience,created_at)
      VALUES(?,?,'agent-0',?,?,?,'[]','[]',?)`,
      ).run(message, id, host, sequence, body, now);
      db.prepare(
        "UPDATE habitat_social_visits SET revision=revision+1 WHERE id=?",
      ).run(id);
      return message;
    });
  return {
    id,
    message: append("浏览器合成私聊正文"),
    host,
    db,
    append,
    policyRevision: service.policy().revision,
  };
}

test("an open private visit keeps its lease when the directory drops its oldest entry", async (t) => {
  const f = await launch(t);
  if (!f) return;
  const { page, chatPage } = f;
  const oldest = seedVisit(f);
  const body = "目录最早会话的合成正文";
  oldest.append(body);
  for (let index = 1; index < 100; index++) {
    f.advance(1000);
    seedVisit(f);
  }

  const start = f.now();
  await page.clock.install({ time: new Date(start) });
  await page.clock.pauseAt(new Date(start + 1000));
  f.advance(1000);
  async function advance(ms) {
    f.advance(ms);
    await page.clock.runFor(ms);
  }

  await f.gotoHash("#chat");
  await chatPage.getByRole("button", { name: "串门", exact: true }).click();
  const rows = chatPage.locator("#astral-chat-directory > li");
  const oldRow = rows.and(chatPage.locator(`[data-key="visit:${oldest.id}"]`));
  await oldRow.waitFor();
  assert.equal(await rows.count(), 100);
  assert.equal(
    await rows.last().getAttribute("data-key"),
    "visit:" + oldest.id,
  );
  const reading = page.waitForResponse("**/api/home-social/read");
  await oldRow.getByRole("link").click();
  const read = await reading;
  assert.equal(read.status(), 200);
  const { auditId } = await read.json();
  const text = chatPage.getByText(body, { exact: true });
  await text.waitFor();

  const newest = seedVisit(f);
  const refresh = page.waitForResponse("**/api/gaia/chats");
  await advance(10_000);
  const result = await refresh;
  assert.equal(result.status(), 200);
  assert.equal((await result.json()).visits.length, 100);
  const newRow = rows.and(chatPage.locator(`[data-key="visit:${newest.id}"]`));
  await newRow.waitFor();
  assert.equal(await rows.count(), 100);
  assert.equal(await oldRow.count(), 0);
  assert.equal(await text.isVisible(), true);

  const renewing = page.waitForResponse("**/api/home-social/lease-renew");
  await advance(5000);
  const renewal = await renewing;
  assert.equal(renewal.status(), 200);
  assert.deepEqual(renewal.request().postDataJSON(), {
    kind: "visit",
    id: oldest.id,
    auditId,
  });
  assert.equal(Object.hasOwn(await renewal.json(), "messages"), false);
  assert.equal(await text.isVisible(), true);
  assert.equal(
    oldest.db
      .prepare(
        "SELECT count(*) AS n FROM habitat_social_admin_access_audit WHERE action='read'",
      )
      .get().n,
    1,
  );
  assert.deepEqual(f.errors, []);
});

test("social chat renews privately, hides when backgrounded, rereads on expiry and drops late responses", async (t) => {
  const f = await launch(t);
  if (!f) return;
  const { page, chatPage } = f;
  const visit = seedVisit(f);
  const start = f.now();
  await page.clock.install({ time: new Date(start) });
  await page.clock.pauseAt(new Date(start + 1000));
  f.advance(1000);
  await page.addInitScript(() => {
    Object.defineProperty(document, "hidden", {
      get: () => window.simulateHidden ?? false,
    });
  });
  await f.gotoHash("#chat");
  const entry = chatPage.getByRole("link", { name: /角色0 · 角色1/ });
  await entry.click();
  const text = chatPage.getByText("浏览器合成私聊正文", { exact: true });
  await text.waitFor();
  const audit = () =>
    visit.db
      .prepare(
        "SELECT count(*) AS n FROM habitat_social_admin_access_audit WHERE action='read'",
      )
      .get().n;
  assert.equal(audit(), 1);
  const advance = async (ms) => {
    f.advance(ms);
    await page.clock.runFor(ms);
  };
  const hidden = (state) =>
    page.evaluate((value) => {
      window.simulateHidden = value;
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
  for (let index = 0; index < 2; index++) {
    const renewing = page.waitForResponse("**/api/home-social/lease-renew");
    await advance(15_000);
    assert.equal((await renewing).status(), 200);
    await text.waitFor();
  }
  await advance(1000);
  assert.equal(audit(), 1);
  const node = await text.elementHandle();
  await hidden(true);
  assert.equal(await text.isVisible(), false);
  assert.equal(await text.count(), 1);
  await advance(5000);
  await hidden(false);
  await text.waitFor();
  assert.equal(
    await text.evaluate((element, old) => element === old, node),
    true,
  );
  assert.equal(audit(), 1);

  await hidden(true);
  await advance(30_001);
  assert.equal(await text.count(), 0);
  const rereading = page.waitForResponse("**/api/home-social/read");
  await hidden(false);
  assert.equal((await rereading).status(), 200);
  await text.waitFor();
  assert.equal(audit(), 2);

  const another = await f.browser.newPage();
  await another.goto(f.base + "/home-space/");
  const hiddenStatus = await another.evaluate(
    async ({ token, message, policyRevision }) => {
      const response = await fetch("/api/home-social/moderate", {
        method: "POST",
        headers: { "x-admin-token": token, "content-type": "application/json" },
        body: JSON.stringify({
          requestId: crypto.randomUUID(),
          policyRevision,
          action: "hide-message",
          targetId: message,
          expectedRevision: 1,
        }),
      });
      return response.status;
    },
    {
      token: f.token,
      message: visit.message,
      policyRevision: visit.policyRevision,
    },
  );
  assert.equal(hiddenStatus, 200);
  await another.close();
  const hiddenRead = page.waitForResponse("**/api/home-social/read");
  await advance(15_000);
  assert.equal((await hiddenRead).status(), 200);
  await chatPage.getByText("正文已由管理员隐藏。").waitFor();
  assert.equal(await text.count(), 0);

  const delayed = Promise.withResolvers(),
    allow = Promise.withResolvers();
  await page.route("**/api/home-social/read", async (route) => {
    const response = await route.fetch();
    delayed.resolve();
    await allow.promise;
    await route.fulfill({ response });
  });
  await chatPage.getByRole("button", { name: "返回往来列表" }).click();
  await entry.click();
  await delayed.promise;
  await f.goto("garden");
  await chatPage.waitFor({ state: "hidden" });
  const released = page.waitForResponse("**/api/home-social/read");
  allow.resolve();
  await released;
  await f.gotoHash("#chat/place/garden");
  await chatPage.locator('.astral-chat[data-chat-place="garden"]').waitFor();
  assert.equal(await chatPage.locator(".social-message").count(), 0);
  assert.deepEqual(f.errors, []);
});

test("a privately paged history stays put after an append and rereads the same page after remote moderation", async (t) => {
  const f = await launch(t);
  if (!f) return;
  const { page, chatPage } = f,
    visit = seedVisit(f),
    start = f.now();
  const messages = [visit.message];
  for (let i = 2; i <= 35; i++)
    messages.push(visit.append("合成历史页消息 " + i));
  const id = randomUUID();
  visit.db
    .prepare(
      `INSERT INTO habitat_social_windows
    (id,visit_id,proposer_generation,status,terms_revision,terms,effective_limits,policy_revision,created_at,expires_at,started_at,deadline)
    VALUES(?,?,?,'active','fixture-terms','{}','{}',1,?,?,?,?)`,
    )
    .run(
      id,
      visit.id,
      visit.host,
      start,
      start + 60_000,
      start,
      start + 25_000,
    );
  await page.clock.install({ time: new Date(start) });
  await page.clock.pauseAt(new Date(start + 1000));
  f.advance(1000);
  const reads = () =>
    visit.db
      .prepare(
        "SELECT count(*) AS n FROM habitat_social_admin_access_audit WHERE action='read'",
      )
      .get().n;
  const renew = async () => {
    const response = page.waitForResponse("**/api/home-social/lease-renew");
    f.advance(15_000);
    await page.clock.runFor(15_000);
    const result = await response;
    assert.equal(result.status(), 200);
    return result.json();
  };
  async function openSecondPage(target) {
    const drawer = target.locator("#astral-chat-page");
    await target.locator("#astral-chat-open").click();
    await drawer.getByRole("link", { name: /角色0 · 角色1/ }).click();
    await drawer
      .getByRole("button", { name: "下一页消息（重新核验权限）", exact: true })
      .click();
    await drawer.getByText("合成历史页消息 35", { exact: true }).waitFor();
    return drawer;
  }
  await f.goto();
  await openSecondPage(page);
  const rows = chatPage.locator(".social-message .social-body");
  const original = await rows.allTextContents();
  assert.deepEqual(
    original,
    [31, 32, 33, 34, 35].map((i) => "合成历史页消息 " + i),
  );
  const oldRow = await rows.first().elementHandle();
  assert.equal(reads(), 2);
  visit.append("合成历史页消息 36");
  const appended = await renew();
  assert.equal(appended.latestSequence, 36);
  assert.equal(Object.hasOwn(appended, "messages"), false);
  assert.equal(
    await rows.first().evaluate((node, old) => node === old, oldRow),
    true,
  );
  assert.deepEqual(await rows.allTextContents(), original);
  assert.equal(reads(), 2);

  const readNew = chatPage.getByRole("button", {
    name: "读取新消息",
    exact: true,
  });
  const continuation = page.waitForResponse("**/api/home-social/read");
  await readNew.click();
  const continued = await continuation;
  assert.equal(continued.status(), 200);
  assert.equal(continued.request().method(), "POST");
  await chatPage.getByText("合成历史页消息 36", { exact: true }).waitFor();
  assert.deepEqual(await rows.allTextContents(), [
    ...original,
    "合成历史页消息 36",
  ]);
  assert.equal(reads(), 3);
  assert.equal(await readNew.isVisible(), false);

  const other = await f.browser.newPage();
  await other.addInitScript(
    (value) => sessionStorage.setItem("qq-unified-token", value),
    f.token,
  );
  await other.goto(f.base + "/home-space/");
  await openSecondPage(other);
  const moderated = await other.evaluate(
    async ({ token, message, policyRevision }) => {
      const result = await fetch("/api/home-social/moderate", {
        method: "POST",
        headers: { "x-admin-token": token, "content-type": "application/json" },
        body: JSON.stringify({
          action: "hide-message",
          requestId: crypto.randomUUID(),
          targetId: message,
          expectedRevision: 1,
          policyRevision,
        }),
      });
      return result.status;
    },
    {
      token: f.token,
      message: messages[31],
      policyRevision: visit.policyRevision,
    },
  );
  assert.equal(moderated, 200);
  await other.close();
  const beforeRefresh = reads();
  const read = page.waitForResponse("**/api/home-social/read");
  const changed = await renew();
  assert.notEqual(changed.pageVersion, appended.pageVersion);
  assert.equal(changed.window.state, "expired");
  assert.equal((await read).status(), 200);
  await chatPage.getByText("正文已由管理员隐藏。", { exact: true }).waitFor();
  await chatPage.getByText(/已到期 · 截止/).waitFor();
  const latest = [
    ...original.with(1, "正文已由管理员隐藏。"),
    "合成历史页消息 36",
  ];
  assert.deepEqual(await rows.allTextContents(), latest);
  assert.ok(
    await chatPage.getByRole("button", { name: "从首条重新读取" }).isVisible(),
  );
  assert.equal(reads(), beforeRefresh + 1);
  const renewed = await renew();
  assert.equal(renewed.window.state, "expired");
  assert.deepEqual(await rows.allTextContents(), latest);
  assert.equal(reads(), beforeRefresh + 1);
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

test("visit deep links wait for the directory and release private detail on routing away", async (t) => {
  const f = await launch(t);
  if (!f) return;
  const { page, chatPage } = f;
  const visit = seedVisit(f);
  const expired = seedVisit(f);
  expired.db
    .prepare(
      "UPDATE habitat_social_visits SET status='ended',ended_at=? WHERE id=?",
    )
    .run(
      f.now() - (f.runtime.config.homeSocial.retentionDays + 1) * 86_400_000,
      expired.id,
    );
  let reads = 0;
  page.on("request", (req) => {
    if (req.url().endsWith("/api/home-social/read")) reads++;
  });
  const pending = Promise.withResolvers();
  await page.route(
    "**/api/gaia/chats",
    async (route) => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      const directory = await response.json();
      assert.equal(
        JSON.stringify(directory).includes("浏览器合成私聊正文"),
        false,
      );
      await pending.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await f.gotoHash("#chat/visit/" + visit.id);
  await chatPage.getByText("正在读取会话目录…").waitFor();
  assert.equal(reads, 0);
  pending.resolve();
  await chatPage.getByText("浏览器合成私聊正文", { exact: true }).waitFor();
  assert.equal(reads, 1);
  assert.equal(await chatPage.locator("textarea").count(), 0);
  await chatPage
    .getByRole("button", { name: "隐藏这条消息（管理操作）" })
    .waitFor();
  await f.gotoHash("#chat/visit/" + expired.id);
  await chatPage.getByText("这次串门已失效或不在当前可用目录中。").waitFor();
  assert.equal(reads, 1);
  assert.equal(
    await page.getByText("浏览器合成私聊正文", { exact: true }).count(),
    0,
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

test("returning from a narrow visit reopens the directory and restores its row or toggle", async (t) => {
  const f = await launch(t, { width: 375, height: 812 });
  if (!f) return;
  const { page, chatPage } = f;
  const visit = seedVisit(f);
  const another = seedVisit(f);
  const start = f.now();
  await page.clock.install({ time: new Date(start) });
  await page.clock.pauseAt(new Date(start + 1000));
  f.advance(1000);
  await f.gotoHash("#chat/visit/" + visit.id);
  const back = chatPage.getByRole("button", { name: "返回往来列表" });
  const toggle = chatPage.getByRole("button", { name: "会话目录" });
  const row = chatPage.locator('a[href="#chat/visit/' + visit.id + '"]');
  await back.waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  await back.click();
  await page.waitForURL("**/#chat");
  await row.waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.equal(
    await row.evaluate((node) => node === document.activeElement),
    true,
  );

  await row.click();
  await back.waitFor();
  visit.db
    .prepare(
      "UPDATE habitat_social_visits SET status='ended',ended_at=? WHERE id=?",
    )
    .run(
      f.now() - (f.runtime.config.homeSocial.retentionDays + 1) * 86_400_000,
      visit.id,
    );
  f.advance(10_000);
  await page.clock.runFor(10_000);
  await row.waitFor({ state: "detached" });
  await back.click();
  await page.waitForURL("**/#chat");
  await chatPage.getByRole("searchbox").waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.equal(
    await toggle.evaluate((node) => node === document.activeElement),
    true,
  );
  const next = chatPage.locator('a[href="#chat/visit/' + another.id + '"]');
  await next.click();
  await page.waitForURL("**/#chat/visit/" + another.id);
  await back.waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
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
