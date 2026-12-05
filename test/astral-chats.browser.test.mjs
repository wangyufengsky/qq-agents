/* global document, window, getComputedStyle */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { chromium } from "playwright-core";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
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
  const send = (placeId, text) =>
    runtime.desktopVisits.publishAstralMessage({
      placeId,
      text,
      requestId: randomUUID(),
    });
  const modal = page.getByRole("dialog", { name: "世界对话" });
  return {
    browser,
    page,
    modal,
    base,
    token,
    runtime,
    store,
    errors,
    goto,
    send,
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
  };
}

test("world chat surfaces, offline room directory, and one shared fast paginator per place", async (t) => {
  const f = await launch(t);
  if (!f) return;
  const { page, modal } = f;
  const first = f.send("garden", "先前的合成消息").worldReceipt.eventSeq;
  const afters = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.pathname === "/api/gaia/chats/messages" &&
      url.searchParams.get("placeId") === "garden"
    )
      afters.push(url.searchParams.get("after"));
  });
  await f.goto();
  await page.locator("#astral-chat-dot").waitFor({ state: "visible" });
  await page
    .locator("#astral-active-chats")
    .getByRole("button", { name: /花园/ })
    .waitFor();
  const response = page.waitForResponse("**/api/gaia/chats");
  await page.getByRole("button", { name: /世界对话/ }).click();
  const directory = await (await response).json();
  const room = directory.places.find(
    (place) => place.kind === "room" && !place.chatSummary,
  );
  assert.ok(room);
  await modal.getByRole("button", { name: new RegExp(room.name) }).click();
  await modal.getByText("这里还没有消息。").waitFor();
  await modal.getByRole("button", { name: "加入对话" }).click();
  await modal.getByRole("textbox", { name: "管理员发言" }).fill("空房留言");
  await modal.getByRole("button", { name: "发言", exact: true }).click();
  await modal.getByText("空房留言", { exact: true }).waitFor();
  await modal.getByRole("button", { name: "关闭世界对话" }).click();
  await f.goto("garden");
  const sidebar = page.locator("#astral-place .astral-chat");
  await sidebar.getByRole("heading", { name: "现场对话" }).waitFor();
  await sidebar.getByText("先前的合成消息", { exact: true }).waitFor();
  await sidebar.getByRole("button", { name: "在世界对话打开" }).click();
  await modal
    .locator(".astral-chat")
    .getByText("先前的合成消息", { exact: true })
    .waitFor();
  const seqs = [];
  for (let index = 1; index <= 105; index++)
    seqs.push(f.send("garden", "合成积压 " + index).worldReceipt.eventSeq);
  await modal.getByText("合成积压 105", { exact: true }).waitFor();
  assert.deepEqual(
    await modal
      .locator(".astral-chat-flow li")
      .evaluateAll((rows) => rows.map((row) => Number(row.dataset.event))),
    [first, ...seqs],
  );
  assert.equal(afters.filter((after) => after === null).length, 1);
  assert.equal(afters.filter((after) => Number(after) === first).length, 1);
  assert.equal(afters.filter((after) => Number(after) === seqs[49]).length, 1);
  assert.equal(afters.filter((after) => Number(after) === seqs[99]).length, 1);
  assert.deepEqual(f.errors, []);
});

test("join and observe are local while a mention chip publishes the selected audience", async (t) => {
  const f = await launch(t);
  if (!f) return;
  const { page, modal } = f;
  const writes = [];
  page.on("request", (request) => {
    if (request.method() === "POST")
      writes.push([new URL(request.url()).pathname, request.postDataJSON()]);
  });
  await f.goto("garden");
  const sidebar = page.locator("#astral-place .astral-chat");
  await sidebar.getByRole("button", { name: "在世界对话打开" }).click();
  await modal.getByRole("button", { name: "加入对话" }).waitFor();
  assert.equal(
    await modal.getByRole("textbox", { name: "管理员发言" }).count(),
    0,
  );
  await modal.getByRole("button", { name: "加入对话" }).click();
  await modal.getByRole("textbox", { name: "管理员发言" }).waitFor();
  await modal.getByRole("button", { name: "退回旁观" }).click();
  assert.equal(
    await modal.getByRole("textbox", { name: "管理员发言" }).count(),
    0,
  );
  assert.deepEqual(writes, []);
  const countHeard = () =>
    f.store.db
      .prepare("SELECT count(*) AS n FROM events WHERE kind='gaia.heard'")
      .get().n;
  assert.equal(countHeard(), 0);
  await modal.getByRole("button", { name: "加入对话" }).click();
  await modal.getByRole("button", { name: "@角色1", exact: true }).click();
  await modal
    .getByRole("textbox", { name: "管理员发言" })
    .fill("给第二位居民的消息");
  await modal.getByRole("button", { name: "发言", exact: true }).click();
  await modal
    .locator(".astral-chat-flow")
    .getByText("给第二位居民的消息", { exact: true })
    .waitFor();
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0], "/api/gaia/chats/send");
  assert.deepEqual(writes[0][1].mentions, ["agent-1"]);
  assert.equal(countHeard(), 0);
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
    VALUES(?,?,'agent-0',?,'agent-1',?,'room-fixture','browser-fixture-pair','active',1,?,?)`,
  ).run(id, invitation, host, guest, now, now + 86400000);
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
  const { page, modal } = f;
  const oldest = seedVisit(f);
  const body = "目录最早会话的合成正文";
  oldest.append(body);
  const end = oldest.db.prepare(
    "UPDATE habitat_social_visits SET status='ended',ended_at=? WHERE id=?",
  );
  end.run(f.now(), oldest.id);
  for (let index = 1; index < 100; index++) {
    f.advance(1000);
    end.run(f.now(), seedVisit(f).id);
  }

  const start = f.now();
  await page.clock.install({ time: new Date(start) });
  await page.clock.pauseAt(new Date(start + 1000));
  f.advance(1000);
  async function advance(ms) {
    f.advance(ms);
    await page.clock.runFor(ms);
  }

  await f.goto();
  await page.getByRole("button", { name: "世界对话", exact: true }).click();
  await modal.locator("#astral-chat-filter").selectOption("visit");
  const rows = modal.locator("#astral-chat-directory > li");
  const oldRow = rows.and(modal.locator(`[data-key="visit:${oldest.id}"]`));
  await oldRow.waitFor();
  assert.equal(await rows.count(), 100);
  assert.equal(
    await rows.last().getAttribute("data-key"),
    "visit:" + oldest.id,
  );
  const reading = page.waitForResponse("**/api/home-social/read");
  await oldRow.getByRole("button").click();
  const read = await reading;
  assert.equal(read.status(), 200);
  const { auditId } = await read.json();
  const text = modal.getByText(body, { exact: true });
  await text.waitFor();

  const newest = seedVisit(f);
  const refresh = page.waitForResponse("**/api/gaia/chats");
  await advance(10_000);
  const result = await refresh;
  assert.equal(result.status(), 200);
  assert.equal((await result.json()).visits.length, 100);
  const newRow = rows.and(modal.locator(`[data-key="visit:${newest.id}"]`));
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
  const { page, modal } = f;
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
  await f.goto();
  await page.getByRole("button", { name: "世界对话", exact: true }).click();
  const entry = modal.getByRole("button", { name: /角色0 · 角色1/ });
  await entry.click();
  const text = modal.getByText("浏览器合成私聊正文", { exact: true });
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
  await modal.getByText("正文已由管理员隐藏。").waitFor();
  assert.equal(await text.count(), 0);

  const delayed = Promise.withResolvers(),
    allow = Promise.withResolvers();
  await page.route("**/api/home-social/read", async (route) => {
    const response = await route.fetch();
    delayed.resolve();
    await allow.promise;
    await route.fulfill({ response });
  });
  await modal.getByRole("button", { name: "返回往来列表" }).click();
  await entry.click();
  await delayed.promise;
  await f.goto("garden");
  await modal.waitFor({ state: "hidden" });
  const released = page.waitForResponse("**/api/home-social/read");
  allow.resolve();
  await released;
  const side = page.locator("#astral-place .astral-chat");
  await side.getByRole("button", { name: "在世界对话打开" }).click();
  await modal.locator('.astral-chat[data-chat-place="garden"]').waitFor();
  assert.equal(await modal.locator(".social-message").count(), 0);
  assert.deepEqual(f.errors, []);
});

test("a privately paged history stays put after an append and rereads the same page after remote moderation", async (t) => {
  const f = await launch(t);
  if (!f) return;
  const { page, modal } = f,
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
    const drawer = target.getByRole("dialog", { name: "世界对话" });
    await target.getByRole("button", { name: "世界对话", exact: true }).click();
    await drawer.getByRole("button", { name: /角色0 · 角色1/ }).click();
    await drawer
      .getByRole("button", { name: "下一页消息（重新核验权限）", exact: true })
      .click();
    await drawer.getByText("合成历史页消息 35", { exact: true }).waitFor();
    return drawer;
  }
  await f.goto();
  await openSecondPage(page);
  const rows = modal.locator(".social-message .social-body");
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

  const readNew = modal.getByRole("button", {
    name: "读取新消息",
    exact: true,
  });
  const continuation = page.waitForResponse("**/api/home-social/read");
  await readNew.click();
  const continued = await continuation;
  assert.equal(continued.status(), 200);
  assert.equal(continued.request().method(), "POST");
  await modal.getByText("合成历史页消息 36", { exact: true }).waitFor();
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
  await modal.getByText("正文已由管理员隐藏。", { exact: true }).waitFor();
  await modal.getByText(/已到期 · 截止/).waitFor();
  const latest = [
    ...original.with(1, "正文已由管理员隐藏。"),
    "合成历史页消息 36",
  ];
  assert.deepEqual(await rows.allTextContents(), latest);
  assert.ok(
    await modal.getByRole("button", { name: "从首条重新读取" }).isVisible(),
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
  const chat = page.locator("#astral-place .astral-chat");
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

test("the narrow drawer has one column, no horizontal overflow and 44px touch controls", async (t) => {
  const f = await launch(t, { width: 375, height: 812 });
  if (!f) return;
  await f.goto("garden");
  await f.page.getByRole("button", { name: "世界对话", exact: true }).click();
  await f.modal.getByRole("button", { name: "加入对话" }).click();
  await f.modal.getByRole("button", { name: "@角色0", exact: true }).waitFor();
  const layout = await f.modal.evaluate((dialog) => {
    const grid = dialog.querySelector(".astral-chat-layout");
    return {
      columns: getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/u)
        .length,
      controls: Array.from(dialog.querySelectorAll("button, select, textarea"))
        .filter((node) => node.getClientRects().length)
        .map((node) => node.getBoundingClientRect().height),
      horizontalOverflow:
        dialog.scrollWidth > dialog.clientWidth + 1 ||
        document.documentElement.scrollWidth >
          document.documentElement.clientWidth + 1,
    };
  });
  assert.equal(layout.columns, 1);
  assert.equal(layout.horizontalOverflow, false);
  assert.ok(
    layout.controls.every((height) => height >= 44),
    JSON.stringify(layout.controls),
  );
  assert.deepEqual(f.errors, []);
});
