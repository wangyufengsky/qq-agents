/* global document, window */
import test, { after } from "node:test";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { desktopResourcePath } from "../desktop/home/resource-protocol.mjs";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { habitatClientView } from "../src/gaia/client-view.mjs";
import { createSocietyItem } from "../src/gaia/society-items.mjs";
import { requireActor, state } from "../src/gaia/society-state.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, context, fixture } from "./helpers.mjs";

const source = fileURLToPath(new URL("../desktop/home/", import.meta.url));
const server = createServer(async (request, response) => {
  const path = desktopResourcePath(`nest://app${request.url}`, source);
  if (!path) {
    response.writeHead(404).end();
    return;
  }
  try {
    const data = await readFile(path);
    const type = path.endsWith(".js")
      ? "text/javascript"
      : path.endsWith(".css")
        ? "text/css"
        : path.endsWith(".html")
          ? "text/html"
          : path.endsWith(".woff2")
            ? "font/woff2"
            : "image/webp";
    response.writeHead(200, { "content-type": type }).end(data);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
after(() => new Promise((resolve) => server.close(resolve)));
const pageUrl = (query) =>
  `http://127.0.0.1:${server.address().port}/desktop/home/index.html?${query}`;

test("the desktop panel drops the old messages and guests when its room closes", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const room = {
    live: true,
    framework: true,
    connected: true,
    roles: [
      {
        id: "fish",
        name: "小鱼",
        color: "mint",
        state: "here",
        available: true,
      },
    ],
    messages: [
      { id: 1, actor: "owner", text: "上一间房间", now: 1 },
      { id: 2, actor: "fish", text: "上一间的回复", now: 2 },
    ],
    nextRefill: null,
    budget: 5,
    maxTurns: 6,
    notice: "",
  };
  await page.addInitScript((data) => {
    window.nest = {
      onRoom: (update) => (window.testRoom = update),
      onSection() {},
      get: async () => ({ data, section: window.testSection ?? "visits" }),
      setSection: (section) => (window.testSection = section),
      attach: async () => {
        if (window.testSection !== "chat") return "unavailable";
        window.testAttachmentCalls = (window.testAttachmentCalls ?? 0) + 1;
        return "cancelled";
      },
    };
  }, room);
  await page.goto(pageUrl("type=panel"));
  await page.getByRole("button", { name: "来访" }).waitFor();
  await page.getByRole("button", { name: "聊天" }).click();
  await page.getByText("上一间的回复", { exact: true }).waitFor();
  const thread = page.getByRole("log", { name: "聊天记录" });
  const push = (data) => page.evaluate((next) => window.testRoom(next), data);
  await push({
    ...room,
    connected: false,
    roles: [],
    messages: [],
  });
  assert.equal(await thread.locator(".message").count(), 0);
  assert.equal(await page.locator(".guest").count(), 0);
  assert.equal(await thread.locator(".empty").count(), 1);
  const attach = page.locator(".attach");
  assert.equal(await attach.isEnabled(), false);
  await push({
    ...room,
    attachmentInput: { text: true, image: false },
    messages: [
      { id: 1, actor: "owner", text: "新房间", now: 3 },
      {
        id: 2,
        actor: "admin",
        text: "",
        now: 4,
        attachments: [
          {
            id: "fixture-attachment",
            name: "<资料>.txt",
            mimeType: "text/plain",
            bytes: 8,
          },
        ],
      },
    ],
  });
  assert.equal(await thread.locator(".message").count(), 2);
  assert.equal(await thread.getByText("新房间", { exact: true }).count(), 1);
  assert.equal(
    await thread.getByText("附件 · <资料>.txt", { exact: true }).count(),
    1,
  );
  assert.equal(await attach.isEnabled(), true);
  await page.getByRole("button", { name: "附件和窗口任务" }).click();
  await attach.click();
  assert.equal(await page.evaluate(() => window.testAttachmentCalls), 1);
});

test("the desktop panel exposes each authorization only while eligible", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const room = {
    live: true,
    framework: true,
    connected: true,
    roles: [
      {
        id: "fish",
        name: "小鱼",
        color: "mint",
        state: "here",
        available: true,
      },
    ],
    messages: [],
    budget: 5,
    maxTurns: 6,
  };
  await page.addInitScript((data) => {
    window.nest = {
      onRoom: (update) => (window.testRoom = update),
      onSection() {},
      get: async () => ({ data, section: "chat" }),
      screenView: async () => {
        window.testScreenCalls = (window.testScreenCalls ?? 0) + 1;
        return "cancelled";
      },
      nativeControl: async () => {
        window.testNativeCalls = (window.testNativeCalls ?? 0) + 1;
        return "cancelled";
      },
      observation: async () => window.testObservationResult,
    };
  }, room);
  await page.goto(pageUrl("type=panel"));
  const push = (data) => page.evaluate((next) => window.testRoom(next), data);
  await page.getByRole("button", { name: /小窝工具/ }).click();
  const authorize = page.locator(".screen-view-button");
  const authorizeNative = page.locator(".native-control button.secondary");
  const authorizeObservation = page.locator(".observation button");
  const retention = page.locator("#observation-retention-notice");
  const ineligible = page.locator(".observation-ineligible");
  assert.equal(await authorize.isVisible(), false);
  assert.equal(await authorizeNative.isVisible(), false);
  assert.equal(await authorizeObservation.isVisible(), false);
  await push({
    ...room,
    observation: {
      eligible: [],
      grantedAgentId: null,
      ineligible: [{ id: "fish", reason: "image" }],
    },
    observationEnded: "unsupported",
  });
  assert.equal(await authorizeObservation.isVisible(), false);
  assert.equal(await retention.isVisible(), false);
  assert.match(await ineligible.textContent(), /小鱼.*后端不支持图片输入/);
  assert.equal(
    await page.locator("#chat .observation-ended").isVisible(),
    false,
  );
  await push({
    ...room,
    roles: [...room.roles, { ...room.roles[0], id: "dragon", name: "小龙" }],
    observation: {
      eligible: ["fish"],
      grantedAgentId: null,
      ineligible: [{ id: "dragon", reason: "activity" }],
    },
  });
  assert.equal(await retention.isVisible(), true);
  assert.match(await retention.textContent(), /模型服务.*自身规则保留/);
  assert.match(await ineligible.textContent(), /小龙.*未开启自主活动/);
  await page.evaluate(() => (window.testObservationResult = "permission"));
  await authorizeObservation.click();
  await page.getByText(/录制屏幕.*辅助功能/).waitFor();
  await page.evaluate(() => (window.testObservationResult = "missing-helper"));
  await authorizeObservation.click();
  await page.getByText(/缺少 agent-desktop.*重新打开桌面小窝/).waitFor();
  await push({
    ...room,
    screenView: { eligible: ["fish"], grantedAgentId: null },
  });
  await authorize.click();
  assert.equal(await page.evaluate(() => window.testScreenCalls), 1);
  assert.equal(await authorizeNative.isVisible(), false);
  await push({
    ...room,
    screenView: { eligible: ["fish"], grantedAgentId: "fish" },
    nativeControl: { eligible: ["fish"], grantedAgentId: null },
  });
  const revoke = page.getByRole("button", { name: "撤销屏幕授权" });
  assert.equal(await revoke.isVisible(), true);
  await revoke.click();
  assert.equal(await page.evaluate(() => window.testScreenCalls), 2);
  await authorizeNative.click();
  assert.equal(await page.evaluate(() => window.testNativeCalls), 1);
  await push({
    ...room,
    nativeControl: { eligible: ["fish"], grantedAgentId: "fish" },
  });
  const revokeNative = page.getByRole("button", { name: "撤销窗口控制" });
  assert.equal(await revoke.isVisible(), false);
  await revokeNative.click();
  assert.equal(await page.evaluate(() => window.testNativeCalls), 2);
  await push({ ...room, connected: false });
  assert.equal(await revokeNative.isVisible(), false);
});

test("the header tools remain interactive outside the chat tab", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 430, height: 574 } });
  await page.addInitScript(() => {
    window.nest = {
      onRoom() {},
      onSection() {},
      get: async () => ({
        section: "visits",
        data: {
          live: true,
          framework: true,
          connected: true,
          roles: [
            {
              id: "fish",
              name: "小鱼",
              color: "mint",
              state: "here",
              available: true,
            },
          ],
          messages: [],
          observationReviewAvailable: true,
          browserControl: { eligible: ["fish"] },
        },
      }),
      browserControl() {},
      observationReview: async () => ({ records: [] }),
    };
  });
  await page.goto(pageUrl("type=panel"));
  const tools = page.getByRole("button", { name: "小窝工具" });
  const sheet = page.getByRole("dialog", { name: "小窝工具" });
  await tools.click();
  assert.equal(
    await sheet.isVisible(),
    true,
    "opening tools on Visits must show the modal, which blocks other controls",
  );
  await sheet.getByRole("button", { name: "关闭面板" }).click();
  await page.getByRole("button", { name: "观察", exact: true }).click();
  await tools.click();
  await sheet.getByRole("button", { name: "授权访问站点" }).click();
  const browserPermission = page.getByRole("dialog", {
    name: "授权隔离浏览器",
  });
  assert.equal(await browserPermission.isVisible(), true);
  await browserPermission.getByRole("button", { name: "取消" }).click();
  await page.keyboard.press("Escape");
  assert.equal(await sheet.isVisible(), false);
  assert.equal(
    await tools.evaluate((node) => node === document.activeElement),
    true,
  );
  await page.getByRole("button", { name: "聊天" }).click();
});

test("site authorization requires an explicit role and origin and follows the room", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const room = {
    live: true,
    framework: true,
    connected: true,
    roomEpoch: "room",
    roles: [
      {
        id: "fish",
        name: "小鱼",
        color: "mint",
        state: "here",
        available: true,
      },
    ],
    messages: [],
    budget: 5,
    maxTurns: 6,
  };
  await page.addInitScript((data) => {
    window.testBrowserCalls = [];
    window.nest = {
      onRoom: (update) => (window.testRoom = update),
      onSection() {},
      get: async () => ({ data, section: "chat" }),
      browserControl: async (selection) => {
        window.testBrowserCalls.push(selection ?? null);
        return selection ? "granted" : "revoked";
      },
    };
  }, room);
  await page.goto(pageUrl("type=panel"));
  const push = (data) => page.evaluate((next) => window.testRoom(next), data);
  await page.getByRole("button", { name: /小窝工具/ }).click();
  const authorize = page.getByRole("button", { name: "授权访问站点" });
  const dialog = page.getByRole("dialog", { name: "授权隔离浏览器" });
  assert.equal(await authorize.isVisible(), false);
  const eligible = {
    ...room,
    browserControl: { eligible: ["fish"], grantedAgentId: null },
  };
  await push(eligible);
  await authorize.click();
  assert.equal(await dialog.getByLabel("角色").inputValue(), "");
  await push({ ...eligible, roomEpoch: "new-room" });
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(await page.evaluate(() => window.testBrowserCalls), []);
  await authorize.click();
  await dialog.getByLabel("角色").selectOption("fish");
  const origin = "https://example.com";
  await dialog.getByLabel("站点来源").fill(origin);
  await dialog.getByRole("button", { name: "继续" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(await page.evaluate(() => window.testBrowserCalls), [
    { agentId: "fish", origin },
  ]);
  await push({
    ...eligible,
    browserControl: {
      eligible: ["fish"],
      grantedAgentId: "fish",
      grantedOrigin: origin,
    },
  });
  assert.equal(await page.getByText(`小鱼 · ${origin}`).isVisible(), true);
  await page.getByRole("button", { name: "撤销站点授权" }).click();
  assert.equal(await page.evaluate(() => window.testBrowserCalls.at(-1)), null);
});

test("paper tabs and portraits replace the desktop budget display", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 430, height: 574 } });
  const roles = [
    ["fish", "小鱼", "teal", "here"],
    ["dragon", "小龙", "green", "home"],
    ["cat", "猫猫", "peach", "home"],
  ].map(([id, name, color, state]) => ({
    id,
    name,
    color,
    state,
    available: true,
  }));
  const data = {
    live: true,
    framework: true,
    connected: true,
    roles,
    messages: [],
    notice: "",
    budget: 5,
    maxTurns: 6,
    nextRefill: Date.now() + 3600_000,
    thinking: "fish",
  };
  await page.addInitScript((data) => {
    window.testActions = [];
    window.nest = {
      onRoom() {},
      onSection() {},
      get: async () => ({ data, section: "visits" }),
      act: (...args) => window.testActions.push(args),
    };
  }, data);
  await page.goto(pageUrl("type=panel"));
  assert.deepEqual(
    await page
      .locator(".guest-list .portrait img")
      .evaluateAll((images) => images.map((img) => img.getAttribute("src"))),
    ["art/fish-paper.webp", "art/dragon-paper.webp", "art/cat-paper.webp"],
  );
  const list = page.locator(".guest-list");
  await list.getByRole("button", { name: "邀请 · 小龙" }).click();
  assert.deepEqual(await page.evaluate(() => window.testActions), [
    ["invite", "dragon"],
  ]);
  const activities = page.getByRole("region", { name: "桌宠活动" });
  await activities.getByRole("button", { name: "停止动作 · 小鱼" }).click();
  await activities.getByRole("button", { name: "回到座位 · 小鱼" }).click();
  assert.deepEqual(await page.evaluate(() => window.testActions), [
    ["invite", "dragon"],
    ["body-stop", "fish"],
    ["body-seat", "fish"],
  ]);
  assert.equal(
    await activities
      .getByRole("button", { name: "停止动作 · 小龙" })
      .isVisible(),
    false,
  );
  const portraits = list.locator("img");
  assert.equal(await portraits.count(), 3);
  assert.ok(
    await portraits.evaluateAll((images) =>
      images.every(
        (img) => img.naturalWidth > 0 && img.src.endsWith("-paper.webp"),
      ),
    ),
  );
  await page.getByRole("button", { name: "聊天", exact: true }).click();
  assert.equal(
    await page.getByRole("log", { name: "聊天记录" }).isVisible(),
    true,
  );
  assert.equal(await page.getByText("小鱼正在想…").isVisible(), true);
  assert.equal(await page.getByText(/共用回合|后刷新/).count(), 0);
  assert.equal(
    await page.getByText("刷新设置", { exact: true }).isVisible(),
    false,
  );
  await page.getByRole("textbox", { name: "发到房间" }).fill("桌边试聊");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  assert.deepEqual(await page.evaluate(() => window.testActions.at(-1)), [
    "send",
    "桌边试聊",
  ]);
});

test("the observation page shows automatic results only while it is active", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 430, height: 574 } });
  const now = Date.now();
  const reply = {
    id: "observation-reply",
    agentId: "fish",
    text: "观察回复 <img src=x>",
    createdAt: now,
  };
  const saved = {
    id: "saved-observation",
    agentId: reply.agentId,
    summary: "观察文字摘要",
    createdAt: now,
    expiresAt: now + 86_400_000,
  };
  const room = {
    live: true,
    framework: true,
    connected: true,
    roomEpoch: "observation-room",
    observationRevision: "0:0",
    observationReviewAvailable: true,
    roles: [{ id: "fish", name: "小鱼", state: "here", available: true }],
    messages: [{ id: 1, actor: "admin", text: "房间消息", now }],
    observation: {
      eligible: ["fish"],
      grantedAgentId: "fish",
      target: "合成文档窗口",
      targetState: "ready",
      expiresAt: now + 5 * 60_000,
      remaining: 2,
    },
  };
  await page.addInitScript((room) => {
    let replies = [];
    let records = [];
    let summaryVersion = 0;
    let summaryLimitReached = false;
    window.resultCalls = [];
    window.replaceResults = (next) => {
      ({ replies, records, summaryLimitReached } = next);
      summaryVersion++;
    };
    window.nest = {
      onRoom: (update) => (window.testRoom = update),
      onSection() {},
      get: async () => ({ data: room, section: "chat" }),
      observationReview: async (action, data) => {
        window.resultCalls.push([action, data]);
        if (action === "list") return { records };
        if (action === "delete") {
          records = records.filter(({ id }) => id !== data.id);
          summaryVersion++;
          return { deleted: true };
        }
        return { replies, summaryVersion, summaryLimitReached };
      },
    };
  }, room);
  await page.goto(pageUrl("type=panel"));
  const tab = page.getByRole("button", { name: "观察", exact: true });
  const results = page.getByRole("region", { name: "观察记录" });
  const thread = page.getByRole("log", { name: "聊天记录" });
  const push = (next) => page.evaluate((data) => window.testRoom(data), next);
  await tab.waitFor();
  assert.deepEqual(await page.evaluate(() => window.resultCalls), []);
  await tab.click();
  await results.getByText("暂无观察回复。").waitFor();
  assert.match(
    await results.locator(".results-scope").textContent(),
    /小鱼.*合成文档窗口.*剩余 2 次/,
  );
  await results.getByText("已保存的观察摘要").click();
  await results.getByText("暂无已保存的摘要。").waitFor();
  const callsBeforePush = await page.evaluate(() => window.resultCalls.length);

  await page.evaluate((next) => window.replaceResults(next), {
    replies: [
      reply,
      { ...reply, id: "earlier-observation", text: "前一条回复" },
    ],
    records: [saved],
    summaryLimitReached: true,
  });
  await page.waitForTimeout(2100);
  assert.equal(
    await page.evaluate(() => window.resultCalls.length),
    callsBeforePush,
  );
  await push({ ...room, observationRevision: "1:1" });
  await results.getByText(reply.text, { exact: true }).waitFor();
  await results.getByText("前一条回复").waitFor();
  await results.getByText(saved.summary, { exact: true }).waitFor();
  await results.getByText(/摘要已达到保存上限/).waitFor();
  assert.equal(await results.locator("img, script").count(), 0);
  assert.equal(
    await results.getByRole("button", { name: /发布|保存|丢弃/ }).count(),
    0,
  );
  await page.evaluate(() => {
    const hasFocus = document.hasFocus;
    document.hasFocus = () => false;
    window.dispatchEvent(new Event("blur"));
    document.hasFocus = hasFocus;
  });
  assert.equal(await results.locator(".results-text").count(), 0);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await results.getByText(reply.text, { exact: true }).waitFor();
  await results.getByRole("button", { name: "删除摘要" }).click();
  await results.getByText("暂无已保存的摘要。").waitFor();
  assert.deepEqual(
    await page.evaluate(() =>
      window.resultCalls.filter(
        ([action]) => !["status", "list"].includes(action),
      ),
    ),
    [["delete", { id: saved.id, agentId: saved.agentId }]],
  );

  await push({
    ...room,
    observation: { ...room.observation, targetState: "minimized" },
    observationEnded: "target-minimized",
  });
  await results
    .getByText("窗口最小化、被遮挡或覆盖范围暂无法核验，取帧已暂停。")
    .waitFor();
  await page.getByRole("button", { name: "聊天", exact: true }).click();
  await thread.getByText("房间消息").waitFor();
  assert.doesNotMatch(await thread.textContent(), /观察回复|观察文字摘要/);
  assert.equal(await results.locator(".results-text").count(), 0);
});

test("three active guests keep the illustrated board separate from full-width activity", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 430, height: 574 } });
  const room = {
    live: true,
    framework: true,
    connected: true,
    interactionsAvailable: true,
    roles: [
      { id: "fish", name: "小鱼" },
      { id: "dragon", name: "小龙" },
      { id: "cat", name: "小猫" },
    ].map((role) => ({
      ...role,
      state: "here",
      available: true,
      bodyControlAvailable: true,
      bodyStatus: { state: "idle" },
    })),
    messages: [],
    notice: "",
  };
  await page.addInitScript((data) => {
    window.nest = {
      onRoom: (update) => (window.testRoom = update),
      onSection() {},
      get: async () => ({ data, section: "visits" }),
      act() {},
    };
  }, room);
  await page.goto(pageUrl("type=panel"));
  const board = page.locator(".guest-list");
  const push = (data) => page.evaluate((next) => window.testRoom(next), data);
  await board.getByRole("button", { name: "请回家 · 小龙" }).waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const before = await board.boundingBox();
  const at = Date.UTC(2026, 0, 2, 12);
  await push({
    ...room,
    roles: room.roles.map((role) => ({
      ...role,
      bodyStatus: {
        state: "waiting",
        pose: "stand",
        facing: "left",
        reason: "target-blocked",
        at,
        until: at + 120_000,
      },
    })),
  });
  assert.equal((await board.boundingBox()).height, before.height);
  assert.equal(await board.locator(".guest-detail, .guest-recent").count(), 0);
  const activity = page.locator(".guest-activity").filter({ hasText: "小龙" });
  const recent = activity.getByText(/落点被占用或位于禁停区/);
  await recent.waitFor();
  const activityBox = await activity.boundingBox();
  assert.ok(activityBox.y >= before.y + before.height);
  const stop = activity.getByRole("button", { name: "停止动作 · 小龙" });
  await stop.scrollIntoViewIfNeeded();
  assert.ok(await stop.isVisible());
  await page.setViewportSize({ width: 330, height: 574 });
  assert.equal(
    await page
      .locator("#visits")
      .evaluate((node) => node.scrollWidth > node.clientWidth),
    false,
  );
  await push({ ...room, roles: [] });
  assert.equal(await board.isVisible(), false);
  assert.equal(await activity.count(), 0);
});

test("the visit panel uses confirmed body state and announces each manual interruption once", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 430, height: 574 } });
  const role = {
    id: "fish",
    name: "小鱼",
    color: "teal",
    state: "here",
    available: true,
    activity: "move",
  };
  const room = {
    live: true,
    framework: true,
    connected: true,
    roles: [{ ...role, bodyStatus: { state: "idle" } }],
    messages: [],
    notice: "",
    observation: {
      eligible: [role.id],
      grantedAgentId: role.id,
      target: "合成文档窗口",
      expiresAt: Date.UTC(2026, 0, 2, 12, 15),
      remaining: 2,
    },
  };
  await page.addInitScript((data) => {
    window.testActions = [];
    window.nest = {
      onRoom: (update) => (window.testRoom = update),
      onSection() {},
      get: async () => ({ data, section: "visits" }),
      act: (...args) => window.testActions.push(args),
    };
  }, room);
  await page.goto(pageUrl("type=panel"));
  const push = (data) => page.evaluate((next) => window.testRoom(next), data);
  const state = page.locator(".guest-state");
  const detail = page.locator(".guest-detail");
  const recent = page.locator(".guest-recent");
  const announcement = page.locator(".body-announcement");
  const zoneEditor = page.getByRole("button", { name: "设置桌宠禁停区" });
  const stop = page.getByRole("button", { name: "停止动作 · 小鱼" });
  await state.waitFor();
  assert.equal(await state.textContent(), "在桌边");
  assert.equal(await detail.isVisible(), false);
  assert.equal(await zoneEditor.isVisible(), false);

  const put = (bodyStatus, other = {}, options = {}) =>
    push({ ...room, ...options, roles: [{ ...role, ...other, bodyStatus }] });
  const at = Date.UTC(2026, 0, 2, 12);
  await put({ state: "waiting", until: at });
  assert.equal(await state.textContent(), "等待自主活动");
  assert.match(await detail.textContent(), /^至 \d{2}:\d{2}$/);
  await put({ state: "observing" });
  assert.equal(await state.textContent(), "正在观察桌面");
  assert.match(await detail.textContent(), /合成文档窗口.*许可至.*剩余 2 次/);
  await put(
    { state: "observing" },
    {},
    {
      observation: {
        eligible: [role.id],
        grantedAgentId: null,
        target: "批量窗口",
        windowGrants: [
          { agentId: role.id, grantId: "window", expiresAt: at, remaining: 3 },
        ],
      },
    },
  );
  assert.match(await detail.textContent(), /批量窗口.*许可至.*剩余 3 次/);
  await put({ state: "qq" });
  assert.equal(await state.textContent(), "QQ 优先处理");
  assert.equal(await detail.isVisible(), false);
  await put(
    { state: "paused", reason: "rest" },
    { state: "home", available: false },
  );
  assert.equal(await state.textContent(), "休息时段 · 已暂停");
  await put({ state: "paused", stateReason: "rest", reason: "completed", at });
  assert.equal(await state.textContent(), "休息时段 · 已暂停");
  assert.match(await recent.textContent(), /动作已完成$/);
  await put({ state: "moving", pose: "stand", facing: "left" });
  assert.equal(await state.textContent(), "正在移动");
  assert.equal(await detail.textContent(), "站立 · 面向左侧");
  await stop.focus();
  await put({ state: "idle", reason: "manual-control" });
  assert.equal(await announcement.textContent(), "");
  assert.equal(await recent.isVisible(), false);

  await announcement.evaluate((node) => {
    window.testAnnouncements = [];
    new window.MutationObserver(() =>
      window.testAnnouncements.push(node.textContent),
    ).observe(node, { childList: true });
  });
  const interrupted = { state: "idle", reason: "manual-control", at };
  await put(interrupted);
  await put(interrupted);
  await put({ ...interrupted, state: "waiting", until: at + 120_000 });
  assert.deepEqual(await page.evaluate(() => window.testAnnouncements), [
    "已停止小鱼的移动",
  ]);
  assert.match(
    await recent.textContent(),
    /^最近 · \d{2}:\d{2} · 拖动已打断移动$/,
  );
  assert.equal(
    await stop.evaluate((node) => node === node.ownerDocument.activeElement),
    true,
  );
  await page.keyboard.press("Enter");
  assert.deepEqual(await page.evaluate(() => window.testActions), [
    ["body-stop", "fish"],
  ]);
  const nextStop = { ...interrupted, at: at + 1 };
  await push({
    ...room,
    roles: [
      { ...role, bodyStatus: nextStop },
      { ...role, id: "dragon", name: "小龙", bodyStatus: nextStop },
    ],
  });
  assert.deepEqual(await page.evaluate(() => window.testAnnouncements), [
    "已停止小鱼的移动",
    "已停止小鱼的移动。已停止小龙的移动",
  ]);

  await put(
    { state: "idle", reason: "target-blocked", at },
    {},
    { bodyZones: true },
  );
  assert.match(
    await recent.textContent(),
    /落点被占用或位于禁停区，请重新选择/,
  );
  const unreachable = {
    state: "idle",
    reason: "target-unreachable",
    at: at + 2,
  };
  await put(unreachable, {}, { bodyZones: true });
  await put(unreachable, {}, { bodyZones: true });
  assert.match(await recent.textContent(), /没有可通行的路线/);
  assert.deepEqual(
    (await page.evaluate(() => window.testAnnouncements)).slice(2),
    ["小鱼无法到达。没有可通行的路线，请重新选择落点。"],
  );
  await zoneEditor.focus();
  await page.keyboard.press("Enter");
  assert.deepEqual(await page.evaluate(() => window.testActions.at(-1)), [
    "body-zones",
  ]);
  const observationWarning = page.locator("#visits .observation-ended");
  await put(
    { state: "idle", reason: "permission", at },
    {},
    { observationEnded: "target-unavailable" },
  );
  assert.match(
    await recent.textContent(),
    /请在管理台检查该角色的桌宠控制权限/,
  );
  assert.match(
    await observationWarning.textContent(),
    /选择其他窗口并重新授权/,
  );
  await put(
    { state: "idle", reason: "private diagnostic", at },
    {},
    { observationEnded: "permission" },
  );
  assert.equal(await recent.isVisible(), false);
  assert.match(await observationWarning.textContent(), /在系统设置中恢复权限/);
  await put({ state: "idle" }, {}, { observationEnded: "unsupported" });
  assert.match(
    await observationWarning.textContent(),
    /在管理台检查角色的后端/,
  );

  const notice = "与管理台断开，正在重连。若持续断开，请确认管理台正在运行。";
  await put(
    { state: "moving" },
    {},
    { connected: false, connectionLost: true, notice },
  );
  assert.equal(await state.textContent(), "连接中断");
  assert.equal(await page.locator(".room-notice").textContent(), notice);
  assert.equal(
    await page.getByRole("button", { name: "请回家 · 小鱼" }).isEnabled(),
    false,
  );
  assert.equal(await stop.isEnabled(), true);
  assert.equal(await observationWarning.isVisible(), false);
  await page.getByRole("button", { name: "聊天", exact: true }).click();
  assert.equal(await page.locator(".turn-status").textContent(), notice);
  assert.equal(
    await page.getByRole("textbox", { name: "发到房间" }).isEnabled(),
    false,
  );
});

test("resident controls are local and a window task stays bound to its selected grant", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 430, height: 574 } });
  page.setDefaultTimeout(4500);
  const role = {
    id: "fish",
    name: "小鱼",
    color: "mint",
    state: "here",
    available: true,
    bodyControlAvailable: true,
  };
  const room = {
    framework: true,
    connected: true,
    interactionsAvailable: true,
    roles: [role],
    messages: [],
    notice: "",
  };
  await page.addInitScript((data) => {
    window.testActions = [];
    window.nest = {
      onRoom: (update) => (window.testRoom = update),
      onSection() {},
      get: async () => ({ data, section: "visits" }),
      act: (...args) => window.testActions.push(args),
      follow: async (...args) => {
        window.testActions.push(["follow", ...args]);
        return "started";
      },
    };
  }, room);
  await page.goto(pageUrl("type=panel"));
  const push = (update) =>
    page.evaluate((data) => window.testRoom(data), update);
  const resident = page.locator(".guest-activity").filter({ hasText: "小鱼" });
  await resident.getByText("桌宠互动", { exact: true }).click();
  await resident.getByRole("button", { name: "标记当前停留点" }).click();
  await resident.getByRole("button", { name: "跟随鼠标" }).click();
  assert.equal(
    await resident.getByRole("button", { name: "跟随窗口" }).isVisible(),
    false,
  );
  await push({
    ...room,
    roles: [
      {
        ...role,
        place: "unavailable",
        follow: { mode: "pointer", until: 120_000 },
      },
    ],
  });
  await resident.getByText("常用停留点不可用", { exact: false }).waitFor();
  assert.equal(
    await resident.getByRole("button", { name: "去常用停留点" }).isEnabled(),
    false,
  );
  await resident.getByRole("button", { name: "停止跟随" }).click();
  await push({
    ...room,
    roles: [{ ...role, state: "home", place: "unavailable" }],
  });
  await resident.getByRole("button", { name: "清除停留点" }).click();
  assert.equal(
    await resident.getByRole("button", { name: "标记当前停留点" }).isVisible(),
    false,
  );

  await push(room);
  await page.getByRole("button", { name: "聊天", exact: true }).click();
  const scope = page.getByRole("combobox", { name: "发送方式" });
  const message = page.getByRole("textbox", { name: "发到房间" });
  const send = page.getByRole("button", { name: "发送", exact: true });
  assert.equal(await scope.isVisible(), false);
  await message.fill("桌边消息");
  await send.click();

  const authorized = { ...room, windowTaskScreenAgentId: role.id };
  await push({ ...authorized, windowTaskScreenGrantId: "grant-a" });
  const chooseTask = async () => {
    await page
      .getByRole("button", { name: "附件和窗口任务" })
      .click({ timeout: 5000 });
    await page.getByRole("button", { name: "窗口任务", exact: true }).click();
    await scope.selectOption("screen", { timeout: 5000 });
    await page.getByRole("button", { name: "带入输入框" }).click();
  };
  await chooseTask();
  await message.fill("请查看窗口内容");
  await push({ ...authorized, windowTaskScreenGrantId: "grant-b" });
  assert.equal(await send.isEnabled(), false);
  await message.press("Enter");
  await page.getByText("窗口授权已变化。", { exact: false }).waitFor();
  await page.locator(".task-clear").click();
  await chooseTask();
  await send.click();
  assert.equal(await page.locator("#window-task-scope").inputValue(), "");
  await push({
    ...authorized,
    windowTaskScreenGrantId: "grant-b",
    windowTaskStatus: {
      id: "task-a",
      agentId: role.id,
      scope: "screen",
      stage: "approaching",
    },
  });
  await page.getByRole("button", { name: "取消窗口任务" }).click();
  assert.deepEqual(await page.evaluate(() => window.testActions), [
    ["body-mark-place", "fish"],
    ["follow", "fish", "pointer"],
    ["follow", "fish", "stop"],
    ["body-clear-place", "fish"],
    ["send", "桌边消息"],
    [
      "window-task",
      {
        agentId: "fish",
        scope: "screen",
        grantId: "grant-b",
        text: "请查看窗口内容",
      },
    ],
    ["window-task-stop", "task-a"],
  ]);
});

test("floating door distinguishes clicks from dragging", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 100, height: 118 } });
  await page.addInitScript(() => {
    window.testActions = [];
    window.nest = {
      onRoom() {},
      get: async () => ({ data: { roles: [] } }),
      act: (action) => window.testActions.push(action),
    };
  });
  await page.goto(pageUrl("type=door"));
  const door = page.getByRole("button", { name: "打开小窝的门" });
  await door.click();
  await page.mouse.move(40, 45);
  await page.mouse.down();
  await page.mouse.move(65, 65);
  await page.mouse.up();
  assert.deepEqual(await page.evaluate(() => window.testActions), [
    "page-visible",
    "open",
    "drag-start",
    "drag-move",
    "drag-end",
  ]);
  await door.focus();
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => window.testActions.at(-1)), "open");
});

test("floating resident replays six short actions with a still hold and respects reduced motion", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 194, height: 156 },
    reducedMotion: "reduce",
  });
  const room = {
    roles: [{ id: "resident", name: "小鱼", art: "fish", activity: "idle" }],
    bubbles: {},
  };
  await page.addInitScript((data) => {
    window.nest = {
      onRoom: (update) => (window.testRoom = update),
      onFacing: (update) => (window.testFacing = update),
      onMotion: (update) => (window.testMotion = update),
      onMotionSpeed: (update) => (window.testMotionSpeed = update),
      act: (action, data) => {
        if (action === "motion-preference") window.testReducedMotion = data;
        if (action === "page-visible") window.testPageVisibility.push(data);
      },
      get: async () => ({ data }),
    };
    window.testPageVisibility = [];
  }, room);
  await page.goto(pageUrl("type=sprite&id=resident"));
  const artButton = page.locator(".sprite-button");
  const sprite = artButton.locator(".sprite-rest");
  const body = artButton.locator(".sprite-body");
  const pose = artButton.locator(".sprite-pose");
  const walk = artButton.locator(".sprite-walk");
  assert.equal(await page.evaluate(() => window.testReducedMotion), true);
  await page.evaluate(() => window.testFacing("left"));
  assert.equal(await artButton.getAttribute("data-facing"), "left");
  await page.evaluate((next) => window.testRoom(next), {
    ...room,
    roles: [{ ...room.roles[0], bodyStatus: { state: "idle", pose: "sit" } }],
  });
  assert.equal(await artButton.getAttribute("data-pose"), "sit");
  assert.match(await artButton.getAttribute("aria-label"), /坐下/);
  assert.equal(await sprite.getAttribute("src"), "art/actions/fish-idle.webp");
  assert.equal(
    await pose.evaluate((node) => window.getComputedStyle(node).scale),
    "1 0.88",
  );
  assert.equal(
    await body.evaluate((node) => window.getComputedStyle(node).scale),
    "-1 1",
  );
  await page.evaluate((next) => window.testRoom(next), {
    ...room,
    roles: [{ ...room.roles[0], bodyStatus: { state: "idle", pose: "look" } }],
  });
  assert.equal(await artButton.getAttribute("data-pose"), "look");
  assert.equal(
    await pose.evaluate((node) => window.getComputedStyle(node).rotate),
    "4deg",
  );
  assert.equal(await sprite.getAttribute("src"), "art/actions/fish-stand.webp");
  await page.evaluate((next) => window.testRoom(next), {
    ...room,
    roles: [{ ...room.roles[0], bodyStatus: { state: "idle", pose: "sit" } }],
  });
  for (const art of ["fish", "dragon", "cat"]) {
    for (const activity of [
      "qq",
      "chat",
      "observe",
      "control",
      "idle",
      "sleep",
    ]) {
      await page.evaluate((next) => window.testRoom(next), {
        ...room,
        roles: [{ ...room.roles[0], art, activity }],
      });
      assert.equal(
        await sprite.getAttribute("src"),
        `art/actions/${art}-${activity}.webp`,
      );
      assert.equal(
        await sprite.evaluate(async (img) => {
          await img.decode();
          return img.naturalWidth;
        }),
        320,
      );
    }
  }
  const button = page.locator(".sprite-button");
  await page.evaluate((next) => window.testRoom(next), {
    ...room,
    roles: [
      {
        ...room.roles[0],
        bodyStatus: {
          state: "idle",
          gesture: { id: "owner-pet", kind: "pet" },
        },
      },
    ],
  });
  assert.equal(await button.getAttribute("data-gesture"), "pet");
  assert.equal(await page.locator(".sprite-petting").isVisible(), true);
  assert.equal(await page.locator(".sprite-pet-face").isVisible(), true);
  assert.equal(await page.locator(".pet-eye").count(), 2);

  assert.equal(
    await page
      .locator(".sprite-petting")
      .evaluate((node) => window.getComputedStyle(node).animationName),
    "none",
  );
  await page.evaluate((next) => window.testRoom(next), room);
  assert.equal(
    await button.evaluate(
      (node) => node.getAnimations({ subtree: true }).length,
    ),
    0,
  );
  await page.evaluate(() => window.testMotion("moving"));
  assert.equal(
    await walk.evaluate((node) => window.getComputedStyle(node).animationName),
    "none",
  );
  assert.equal(await sprite.isVisible(), true);
  await page.evaluate(() => window.testMotion("still"));
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.waitForFunction(() => window.testReducedMotion === false);
  const animate = (state) =>
    page.evaluate((state) => window.testMotion(state), state);
  const animations = () =>
    artButton.evaluate((node) =>
      node
        .getAnimations({ subtree: true })
        .map(({ animationName }) => animationName),
    );
  await page.evaluate((next) => window.testRoom(next), {
    ...room,
    roles: [
      {
        ...room.roles[0],
        bodyStatus: {
          state: "idle",
          gesture: { id: "owner-pet-motion", kind: "pet" },
        },
      },
    ],
  });
  assert((await animations()).includes("paper-pet-lid"));
  assert((await animations()).includes("paper-petting-hand"));

  for (const art of ["fish", "dragon", "cat"]) {
    await page.evaluate(
      ({ data, appearance }) =>
        window.testRoom({
          ...data,
          roles: [
            {
              ...data.roles[0],
              art: appearance,
              bodyStatus: {
                state: "idle",
                gesture: { id: "pet-" + appearance, kind: "pet" },
              },
            },
          ],
        }),
      { data: room, appearance: art },
    );
    const eyes = await page.locator(".pet-eye").evaluateAll((nodes) =>
      nodes.map((eye) => {
        const animations = eye.getAnimations({ subtree: true });
        return [0, 269, 450, 960].map((time) => {
          for (const animation of animations) {
            animation.pause();
            animation.currentTime = time;
          }
          const iris = window.getComputedStyle(eye, "::after");
          const lid = window.getComputedStyle(eye.firstElementChild);
          return {
            center: iris.transformOrigin.split(" ").map(parseFloat),
            lidPosition: [parseFloat(lid.left), parseFloat(lid.top)],
            openness: Number(iris.scale.split(" ").at(-1)),
            lidOpacity: lid.opacity,
          };
        });
      }),
    );
    assert.equal(eyes.length, 2);
    for (const [open, squint, closed, reopened] of eyes) {
      assert.deepEqual(open.center, squint.center);
      assert.deepEqual(open.center, closed.center);
      assert.deepEqual(open.center, reopened.center);
      assert(
        open.center.every(
          (point, i) => Math.abs(point - closed.lidPosition[i]) < 0.02,
        ),
      );
      assert.equal(open.openness, 1);
      assert(squint.openness > closed.openness && squint.openness < 1);
      assert(closed.openness < 0.15);
      assert.equal(closed.lidOpacity, "1");
      assert.equal(reopened.openness, 1);
      assert.equal(reopened.lidOpacity, "0");
    }
    assert(
      eyes[0][0].center[0] < eyes[1][0].center[0] &&
        eyes[0][0].center[1] > eyes[1][0].center[1],
    );
    await page.evaluate((next) => window.testRoom(next), room);
  }
  await page.evaluate((next) => window.testRoom(next), room);
  assert.equal(await page.locator(".sprite-pet-face").isVisible(), false);

  const motionTiming = (state) =>
    body.evaluate((node, state) => {
      window.testMotion(state);
      const animation = node
        .getAnimations()
        .find(({ animationName }) => animationName);
      const { duration, iterations } = animation.effect.getTiming();
      return [animation.animationName, duration, iterations];
    }, state);
  assert.deepEqual(await motionTiming("moving"), ["paper-start", 150, 1]);
  const travelPeriods = new Set();
  for (const art of ["fish", "dragon", "cat"]) {
    await page.evaluate((next) => window.testRoom(next), {
      ...room,
      roles: [{ ...room.roles[0], art }],
    });
    const { name, period } = await walk.evaluate((node) => {
      const style = window.getComputedStyle(node);
      return { name: style.animationName, period: style.animationDuration };
    });
    assert.equal(name, "paper-travel");
    travelPeriods.add(period);
    assert.deepEqual(
      await walk.locator("img").evaluateAll(async (imgs) =>
        Promise.all(
          imgs.map(async (img) => {
            await img.decode();
            return [img.getAttribute("src"), img.naturalWidth];
          }),
        ),
      ),
      [
        [`art/actions/${art}-stride.webp`, 320],
        [`art/actions/${art}-step.webp`, 320],
      ],
    );
    assert.equal(
      await sprite.getAttribute("src"),
      `art/actions/${art}-stand.webp`,
    );
  }
  assert.equal(travelPeriods.size, 3);
  const gait = await walk.evaluate((node) => {
    const results = [];
    for (const speed of [80, 190, 300, 530, 750, 1100]) {
      window.testMotionSpeed(speed);
      results.push(node.getAnimations()[0].effect.getTiming().duration);
    }
    return results;
  });
  assert.ok(gait.slice(1, 5).every((period, index) => period < gait[index]));
  assert.equal(gait[4], gait[5]);
  const feet = await walk.evaluate((node) => {
    const frames = [...node.querySelectorAll("img")];
    const animations = frames.map((frame) => frame.getAnimations()[0]);
    const period = animations[0].effect.getTiming().duration;
    return [0, period * 0.75].map((time) => {
      for (const animation of animations) {
        animation.pause();
        animation.currentTime = time;
      }
      return frames.map((frame) => window.getComputedStyle(frame).opacity);
    });
  });
  assert.deepEqual(feet, [
    ["1", "0"],
    ["0", "1"],
  ]);
  assert.deepEqual(await motionTiming("still"), ["paper-stop", 160, 1]);
  assert.equal(await walk.isVisible(), false);
  const gesture = artButton.locator(".sprite-gesture");
  const pushGesture = (id, kind) =>
    page.evaluate(
      ({ id, kind, room }) =>
        window.testRoom({
          ...room,
          roles: [
            {
              ...room.roles[0],
              bodyStatus: {
                state: "idle",
                pose: "stand",
                gesture: { id, kind },
              },
            },
          ],
        }),
      { id, kind, room },
    );
  await pushGesture("jump-1", "jump");
  assert.equal(await artButton.getAttribute("data-gesture"), "jump");
  assert.deepEqual(
    await gesture.evaluate((node) => {
      const action = node.getAnimations()[0];
      return [action.animationName, action.effect.getTiming().iterations];
    }),
    ["paper-jump", 1],
  );
  await gesture.evaluate((node) => node.getAnimations()[0].finished);
  await pushGesture("jump-1", "jump");
  assert.equal(await artButton.getAttribute("data-gesture"), null);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForFunction(() => window.testReducedMotion === true);
  await pushGesture("land-1", "land");
  assert.match(await artButton.getAttribute("aria-label"), /站立.*落地/);
  assert.equal(await artButton.getAttribute("data-gesture"), "land");
  assert.equal(
    await gesture.evaluate((node) => node.getAnimations().length),
    0,
  );
  assert.equal(
    await artButton.evaluate(
      (node) => window.getComputedStyle(node, "::after").content,
    ),
    '"落地"',
  );
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.waitForFunction(() => window.testReducedMotion === false);
  await pushGesture("land-1", "land");
  assert.equal(await artButton.getAttribute("data-gesture"), null);
  await pushGesture("climb-1", "climb");
  assert.equal(await artButton.getAttribute("data-gesture"), "climb");
  await animate("moving");
  await page.mouse.move(90, 100);
  await page.mouse.down();
  await page.mouse.move(107, 110);
  assert.equal(await artButton.getAttribute("data-dragging"), "true");
  assert.deepEqual(await animations(), []);
  assert.equal(await walk.isVisible(), false);
  assert.equal(await sprite.isVisible(), true);
  await animate("suspended");
  await page.mouse.up();
  assert.deepEqual(await animations(), []);
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new window.Event("visibilitychange"));
    document.dispatchEvent(new window.Event("visibilitychange"));
    window.testMotion("moving");
  });
  assert.deepEqual(await animations(), []);
  assert.deepEqual(await page.evaluate(() => window.testPageVisibility), [
    true,
    false,
  ]);
  await page.evaluate(() => {
    window.testMotion("still");
    window.testRoom({
      roles: [
        {
          id: "resident",
          name: "小鱼",
          art: "fish",
          bodyStatus: { state: "idle", pose: "sit" },
        },
      ],
    });
    window.getComputedStyle(document.querySelector(".sprite-pose")).scale;
    delete document.hidden;
    document.dispatchEvent(new window.Event("visibilitychange"));
  });
  assert.deepEqual(await page.evaluate(() => window.testPageVisibility), [
    true,
    false,
    true,
  ]);
  const poseState = (posture) =>
    pose.evaluate(
      (node, next) => {
        window.testRoom(next);
        return node
          .getAnimations()
          .map(({ animationName, transitionProperty, effect }) => [
            animationName ?? transitionProperty,
            effect.getTiming().duration,
            effect.getTiming().iterations,
          ]);
      },
      {
        ...room,
        roles: [
          { ...room.roles[0], bodyStatus: { state: "idle", pose: posture } },
        ],
      },
    );
  assert.ok(
    (await poseState("stand")).some(
      ([name, duration]) => name === "scale" && duration === 180,
    ),
  );
  assert.equal(await sprite.getAttribute("src"), "art/actions/fish-stand.webp");
  assert.ok(
    (await poseState("look")).some(
      ([name, duration, count]) =>
        name === "paper-look" && duration === 410 && count === 1,
    ),
  );
  await pose.evaluate((node) =>
    Promise.all(node.getAnimations().map(({ finished }) => finished)),
  );
  assert.ok(
    (await poseState("sit")).some(
      ([name, duration]) => name === "scale" && duration === 180,
    ),
  );
  assert.equal(await sprite.getAttribute("src"), "art/actions/fish-idle.webp");
  const turn = await body.evaluate(
    (node, next) => {
      window.testRoom(next);
      return node
        .getAnimations()
        .find(({ transitionProperty }) => transitionProperty === "scale")
        ?.effect.getTiming().duration;
    },
    {
      ...room,
      roles: [
        { ...room.roles[0], bodyStatus: { state: "idle", facing: "right" } },
      ],
    },
  );
  assert.equal(turn, 140);
  await body.evaluate((node) =>
    Promise.all(node.getAnimations().map((animation) => animation.finished)),
  );
  assert.equal(
    await body.evaluate((node) => window.getComputedStyle(node).scale),
    "1",
  );
  await pose.evaluate((node) =>
    Promise.all(
      node
        .getAnimations()
        .filter(({ transitionProperty }) => transitionProperty)
        .map((animation) => animation.finished),
    ),
  );
  for (const activity of [
    "qq",
    "chat",
    "observe",
    "control",
    "idle",
    "sleep",
  ]) {
    const state = { ...room, roles: [{ ...room.roles[0], activity }] };
    const timing = await button.evaluate((node, state) => {
      window.testRoom(state);
      const cycles = () =>
        node
          .getAnimations({ subtree: true })
          .filter(({ animationName }) => animationName);
      const animations = cycles();
      const period = animations[0]?.effect.getTiming().duration;
      for (const animation of animations) animation.pause();
      const frame = (time) => {
        for (const animation of animations) animation.currentTime = time;
        return [...node.querySelectorAll("span, img")].map((part) => {
          const { transform, opacity } = window.getComputedStyle(part);
          return [transform, opacity];
        });
      };
      const samples = [180, 340, 560, 740, 960, 1200];
      const first = samples.map(frame);
      const rest = [2000, period / 2, period - 100].map(frame);
      const next = samples.map((time) => frame(period + time));
      frame(period / 2);
      window.testRoom(state);
      const current = cycles();
      const sameCycle =
        current.length === animations.length &&
        current.every(
          (animation) =>
            animations.includes(animation) &&
            animation.currentTime === period / 2,
        );
      for (const animation of animations) animation.play();
      return { period, first, rest, next, sameCycle };
    }, state);
    assert.ok(timing.period >= 5000, activity);
    assert.ok(
      new Set(timing.first.map((frame) => JSON.stringify(frame))).size > 1,
      activity,
    );
    assert.deepEqual(
      timing.rest,
      [timing.rest[0], timing.rest[0], timing.rest[0]],
      activity,
    );
    assert.ok(
      timing.first.some(
        (frame) => JSON.stringify(frame) !== JSON.stringify(timing.rest[0]),
      ),
      activity,
    );
    assert.deepEqual(timing.next, timing.first, activity);
    assert.equal(timing.sameCycle, true, activity);
  }
});

test("one confirmation grants multiple separate targets and displays each observation outcome", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 430, height: 574 } });
  const room = {
    framework: true,
    live: true,
    connected: true,
    messages: [],
    roomEpoch: "room",
    roles: [
      { id: "fish", name: "小鱼", color: "teal", state: "here" },
      { id: "dragon", name: "小龙", color: "green", state: "here" },
    ],
    screenView: { eligible: ["fish", "dragon"], grants: [] },
    observation: {
      eligible: ["fish", "dragon"],
      displays: [],
      displayLimits: { minutes: 9, attempts: 2 },
    },
  };
  await page.addInitScript((data) => {
    window.testActions = [];
    const change = (policy, list) => async (action, value) => {
      if (action === "list")
        return {
          status: "listed",
          displays: [
            { id: "main", name: "内建显示器", number: 1, primary: true },
            { id: "external", name: "外接显示器", number: 2, primary: false },
          ],
        };
      window.testActions.push([action, value]);
      if (action === "grant") {
        for (const { agentId, display } of value.selections) {
          policy[list] = policy[list].filter(
            (grant) => grant.agentId !== agentId,
          );
          policy[list].push({
            agentId,
            grantId: agentId + "-grant",
            expiresAt: Date.now() + 9 * 60_000,
            target: display === "main" ? "内建显示器" : "外接显示器",
            remaining: 2,
            opportunity: agentId === "dragon" ? "declined" : "waiting",
          });
        }
      } else
        policy[list] = policy[list].filter(
          (grant) =>
            grant.agentId !== value?.agentId && action !== "revoke-all",
        );
      window.testRoom(data);
      return { status: action === "grant" ? "granted" : "revoked" };
    };
    window.testExpire = (agentId) => {
      data.observation.displays = data.observation.displays.filter(
        (grant) => grant.agentId !== agentId,
      );
      data.observation.displayHistory = [
        { agentId, state: "expired", opportunity: "waiting" },
      ];
      window.testRoom(data);
    };
    window.nest = {
      onRoom: (update) => (window.testRoom = update),
      onSection() {},
      get: async () => ({ data, section: "chat" }),
      displayObservation: change(data.observation, "displays"),
      screenView: change(data.screenView, "grants"),
    };
  }, room);
  await page.goto(pageUrl("type=panel"));
  const thread = page.getByRole("log");
  await thread.waitFor();
  const height = (await thread.boundingBox()).height;
  assert(height >= 340);
  await page.getByRole("button", { name: "小龙" }).click();
  assert.equal(
    await page.getByRole("textbox", { name: "发到房间" }).inputValue(),
    "@小龙 ",
  );
  await page.getByRole("button", { name: /小窝工具/ }).click();
  await page.getByRole("button", { name: "管理自主观察显示器" }).click();
  await page.getByRole("button", { name: "选择角色与显示器" }).click();
  const confirm = page.getByRole("button", { name: "确认授权" });
  assert.equal(await confirm.isEnabled(), false);
  await page.getByRole("checkbox", { name: "全选可授权角色" }).check();
  assert.equal(await confirm.isEnabled(), false);
  await page.getByLabel("统一目标").selectOption("main");
  await page.getByLabel("小鱼的查看目标").selectOption("external");
  assert.match(
    await page.locator(".display-limits").textContent(),
    /9 分钟.*2 次/,
  );
  await confirm.click();
  await page.getByText("她选择这次不看").waitFor();
  await page.getByText("等待空闲机会", { exact: true }).waitFor();
  await page.evaluate(() => window.testExpire("fish"));
  await page.getByText("授权已到期 · 到期前未轮到").waitFor();
  await page.getByRole("button", { name: "撤销小龙的显示器授权" }).click();
  await page.getByText("她选择这次不看").waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "‹ 小窝工具" }).click();
  await page.getByRole("button", { name: "管理查看屏幕" }).click();
  await page.getByRole("button", { name: "选择角色与查看目标" }).click();
  await page.getByRole("checkbox", { name: "全选可授权角色" }).check();
  await page.getByLabel("统一目标").selectOption("main");
  await confirm.click();
  await page.getByRole("button", { name: "撤销小鱼的看屏授权" }).click();
  await page.getByRole("button", { name: "撤销小龙的看屏授权" }).waitFor();
  await page.keyboard.press("Escape");
  assert.equal((await thread.boundingBox()).height, height);
  assert.deepEqual(await page.evaluate(() => window.testActions), [
    [
      "grant",
      {
        selections: [
          { agentId: "fish", display: "external" },
          { agentId: "dragon", display: "main" },
        ],
      },
    ],
    ["revoke", { agentId: "dragon", grantId: "dragon-grant" }],
    [
      "grant",
      {
        selections: [
          { agentId: "fish", display: "main" },
          { agentId: "dragon", display: "main" },
        ],
      },
    ],
    ["revoke", { agentId: "fish", grantId: "fish-grant" }],
  ]);
});

test("personal messages stay in their own panel and can be continued", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => {
    window.nest = {
      onRoom: (listener) => (window.pushRoom = listener),
      onSection() {},
      get: async () => ({
        data: {
          connected: true,
          roomEpoch: "epoch",
          roles: [
            { id: "fish", state: "here", bodyVisitId: "visit" },
            { id: "dragon", state: "here", bodyVisitId: "visit2" },
          ],
          messages: [],
          budget: 0,
          maxTurns: 0,
        },
        section: "chat",
      }),
      onPersonal: (listener) => (window.pushPersonal = listener),
      personal: async (_action, data) => {
        window.sentPersonal = data;
        if (window.delayPersonal)
          return new Promise((resolve) => (window.resolvePersonal = resolve));
        return { messages: [{ role: "assistant", text: "私密回复" }] };
      },
    };
  });
  await page.goto(pageUrl("type=panel"));
  await page.evaluate(() =>
    window.pushPersonal({
      target: { agentId: "fish", roomEpoch: "epoch", visitId: "visit" },
      name: "小鱼",
      pending: true,
    }),
  );
  await page.evaluate(() =>
    window.pushPersonal({
      target: { agentId: "fish", roomEpoch: "epoch", visitId: "visit" },
      name: "小鱼",
      messages: [{ role: "user", text: "独特私密标记" }],
    }),
  );
  const dialog = page.locator(".personal-dialog");
  await dialog.getByText("我：独特私密标记").waitFor();
  assert.equal(
    await page.locator(".thread").getByText("独特私密标记").count(),
    0,
  );
  await dialog.getByLabel("私密消息").fill("继续说");
  await dialog.getByRole("button", { name: "私密发送" }).click();
  await dialog.getByText("对方：私密回复").waitFor();
  assert.equal(await page.evaluate(() => window.sentPersonal.agentId), "fish");
  await dialog.getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "打开私密对话" }).click();
  await dialog.getByText("对方：私密回复").waitFor();
  await page.evaluate(() => {
    window.delayPersonal = true;
  });
  await dialog.getByLabel("私密消息").fill("等待的旧消息");
  await dialog.getByRole("button", { name: "私密发送" }).click();
  await page.evaluate(() =>
    window.pushPersonal({
      target: { agentId: "dragon", roomEpoch: "epoch", visitId: "visit2" },
      name: "小龙",
      pending: true,
    }),
  );
  await page.evaluate(() =>
    window.resolvePersonal({
      messages: [{ role: "assistant", text: "旧角色迟到结果" }],
    }),
  );
  assert.equal(await dialog.getByText("旧角色迟到结果").count(), 0);
  await page.evaluate(() =>
    window.pushPersonal({
      target: { agentId: "dragon", roomEpoch: "epoch", visitId: "visit2" },
      name: "小龙",
      messages: [{ role: "assistant", text: "新角色私密内容" }],
    }),
  );
  await dialog.getByText("新角色私密内容").waitFor();
  await page.evaluate(() =>
    window.pushRoom({
      connected: true,
      roomEpoch: "new-epoch",
      roles: [],
      messages: [],
      budget: 0,
      maxTurns: 0,
    }),
  );
  assert.equal(await dialog.getByText("新角色私密内容").count(), 0);
  assert.equal(await dialog.isVisible(), false);
  await page.evaluate(() =>
    window.pushPersonal({
      target: { agentId: "dragon", roomEpoch: "epoch", visitId: "visit2" },
      name: "小龙",
      messages: [{ role: "assistant", text: "离开后的迟到结果" }],
    }),
  );
  assert.equal(await dialog.getByText("离开后的迟到结果").count(), 0);
});

test("a public bubble can be replied to inline and remains in recent activity after the floating bubble closes", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const entry = {
    actor: "fish",
    bubbleId: "public-bubble",
    text: "桌边见闻",
    canReply: true,
  };
  const snapshot = {
    connected: true,
    framework: true,
    roomEpoch: "first-room",
    roles: [
      {
        id: "fish",
        name: "小鱼",
        state: "here",
        available: true,
        bodyVisitId: "visit",
        statusCard: { kind: "work-note", title: "工作笔记", ref: "card" },
      },
    ],
    messages: [],
    bubbles: { fish: entry },
    recentBubbles: [entry],
  };
  await page.addInitScript((data) => {
    window.testReplies = [];
    window.testCards = [];
    window.nest = {
      openStatusCard: async (target) => {
        window.testCards.push(target);
        return true;
      },
      onRoom: (update) => (window.testRoom = update),
      onSection() {},
      onMotion() {},
      onFacing() {},
      act() {},
      get: async () => ({ data, section: "visits" }),
      bubbleReply: async (action, target) => {
        window.testReplies.push({ action, target });
        return true;
      },
    };
  }, snapshot);

  await page.goto(pageUrl("type=sprite&id=fish"));
  await page.getByRole("button", { name: "查看当前协作内容" }).click();
  assert.deepEqual(await page.evaluate(() => window.testCards), [
    { roomEpoch: "first-room", visitId: "visit", ref: "card" },
  ]);
  await page.evaluate(() => {
    window.testCards = [];
  });
  await page.locator(".speech").click();
  const input = page.getByRole("textbox", { name: "回复公开气泡" });
  await input.fill("继续说");
  await input.press("Enter");
  await input.waitFor({ state: "hidden" });
  assert.deepEqual(
    await page.evaluate(() =>
      window.testReplies.filter(({ action }) => action !== "close"),
    ),
    [
      {
        action: "open",
        target: { roomEpoch: "first-room", bubbleId: entry.bubbleId },
      },
      {
        action: "send",
        target: {
          roomEpoch: "first-room",
          bubbleId: entry.bubbleId,
          text: "继续说",
        },
      },
    ],
  );
  await page.evaluate((data) => window.testRoom(data), {
    ...snapshot,
    bubbles: {},
  });
  await page.locator(".speech").waitFor({ state: "hidden" });
  assert.equal(
    await page.getByRole("button", { name: "查看当前协作内容" }).count(),
    0,
  );

  await page.goto(pageUrl("type=panel"));
  const recent = page.getByRole("region", { name: "最近动态" });
  await page.evaluate((data) => window.testRoom(data), {
    ...snapshot,
    bubbles: {},
  });
  await recent.getByText("桌边见闻").waitFor();
  await recent.getByRole("button", { name: "查看当前协作内容" }).click();
  assert.deepEqual(await page.evaluate(() => window.testCards), [
    {
      agentId: "fish",
      roomEpoch: "first-room",
      visitId: "visit",
      ref: "card",
    },
  ]);
  await recent.getByRole("button", { name: "回复", exact: true }).click();
  await recent.getByRole("textbox", { name: "回复公开气泡" }).waitFor();
  await page.evaluate((data) => window.testRoom(data), {
    ...snapshot,
    roomEpoch: "next-room",
    bubbles: {},
    recentBubbles: [],
  });
  await recent.waitFor({ state: "hidden" });
  assert.equal(await recent.getByText("桌边见闻").count(), 0);
});

test("floating status card opens with the current visit and leaves sprite gestures intact", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 194, height: 156 } });
  const room = {
    roomEpoch: "epoch-1",
    roles: [
      {
        id: "fish",
        name: "小鱼",
        art: "fish",
        state: "here",
        bodyVisitId: "visit-1",
        statusCard: { title: "今日记录", ref: "ref-1" },
      },
    ],
    bubbles: {},
  };
  await page.addInitScript((data) => {
    window.testActions = [];
    window.nest = {
      onRoom: (update) => (window.testRoom = update),
      onMotion() {},
      onMotionSpeed() {},
      onFacing() {},
      act: (action) => window.testActions.push(action),
      openStatusCard: async (target) => (window.testTarget = target),
      get: async () => ({ data }),
    };
  }, room);
  await page.goto(pageUrl("type=sprite&id=fish"));
  const sprite = page.locator(".sprite-button");
  await sprite.hover();
  const card = page.getByRole("button", { name: "打开状态卡：今日记录" });
  await card.click();
  assert.deepEqual(await page.evaluate(() => window.testTarget), {
    roomEpoch: "epoch-1",
    visitId: "visit-1",
    ref: "ref-1",
  });
  await sprite.click();
  assert.ok((await page.evaluate(() => window.testActions)).includes("pet"));
  await page.evaluate((next) => window.testRoom(next), { ...room, roles: [] });
  assert.equal(await page.locator(".status-card").isHidden(), true);
});

test("the desktop panel clears an opened status card when its resource is revoked during the same visit", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const role = {
    id: "fish",
    name: "小鱼",
    state: "here",
    bodyVisitId: "visit",
    statusCard: { title: "空闲日记", ref: "card" },
  };
  const room = {
    connected: true,
    framework: true,
    roomEpoch: "room",
    roles: [role],
    messages: [],
  };
  await page.addInitScript((data) => {
    window.nest = {
      onRoom: (update) => (window.testRoom = update),
      onStatusCard: (update) => (window.openCard = update),
      onSection() {},
      act() {},
      get: async () => ({ data, section: "chat" }),
    };
  }, room);
  await page.goto(pageUrl("type=panel"));
  const dialog = page.locator(".status-dialog");
  await page.evaluate(() =>
    window.openCard({
      title: "空闲日记",
      text: "只有打开之后才出现的正文",
      target: {
        agentId: "fish",
        roomEpoch: "room",
        visitId: "visit",
        ref: "card",
      },
    }),
  );
  await dialog.getByText("只有打开之后才出现的正文").waitFor();
  await page.evaluate((next) => window.testRoom(next), {
    ...room,
    roles: [{ ...role, statusCard: undefined }],
  });
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await dialog.getByText("只有打开之后才出现的正文").count(), 0);
});

test("window observation grants show the target and revoke action, with legacy and display compatibility", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const room = {
    live: true,
    framework: true,
    connected: true,
    roles: [
      {
        id: "fish",
        name: "小鱼",
        color: "mint",
        state: "here",
        available: true,
      },
      {
        id: "dragon",
        name: "小龙",
        color: "green",
        state: "here",
        available: true,
      },
    ],
    messages: [],
    observation: {
      eligible: ["fish", "dragon"],
      grantedAgentId: "legacy-stale",
      target: "文档窗口",
      windowGrants: [
        { agentId: "fish", grantId: "one", remaining: 3 },
        { agentId: "dragon", grantId: "two", remaining: 2 },
      ],
      displays: [],
    },
  };
  await page.addInitScript((data) => {
    window.nest = {
      onRoom: (update) => (window.testRoom = update),
      onSection() {},
      get: async () => ({ data, section: "chat" }),
      observation: async () => {
        window.testObservationCalls = (window.testObservationCalls ?? 0) + 1;
        data.observation.windowGrants = [];
        data.observation.grantedAgentId = null;
        window.testRoom(data);
        return "revoked";
      },
    };
  }, room);
  await page.goto(pageUrl("type=panel"));
  const tools = page.getByRole("button", { name: /小窝工具/ });
  await tools.waitFor();
  assert.equal(await tools.getAttribute("aria-label"), "小窝工具，当前有授权");
  await tools.click();
  const action = page.locator(".observation button");
  assert.equal(await action.textContent(), "撤销自主观察");
  assert.equal(
    await page.locator(".observation-target").textContent(),
    "文档窗口 · 2 位角色已授权",
  );
  assert.equal(
    await page.locator("#observation-retention-notice").isVisible(),
    false,
  );
  await action.click();
  assert.equal(await page.evaluate(() => window.testObservationCalls), 1);
  assert.equal(await action.textContent(), "授权自主观察窗口");
  assert.equal(await page.locator(".observation-target").isVisible(), false);
  assert.equal(await tools.getAttribute("aria-label"), "小窝工具");
  const push = (data) => page.evaluate((next) => window.testRoom(next), data);
  await push({
    ...room,
    observation: {
      eligible: ["fish"],
      grantedAgentId: "fish",
      target: "旧窗口",
      windowGrants: [],
    },
  });
  assert.equal(await action.textContent(), "撤销自主观察");
  assert.equal(
    await page.locator(".observation-target").textContent(),
    "旧窗口 · 1 位角色已授权",
  );
  await push({
    ...room,
    observation: {
      eligible: ["fish"],
      grantedAgentId: null,
      windowGrants: [],
      displays: [{ agentId: "fish", grantId: "display" }],
    },
  });
  assert.equal(await action.textContent(), "授权自主观察窗口");
  assert.equal(await tools.getAttribute("aria-label"), "小窝工具，当前有授权");
});

test("unified owner controls show global observation and explicit per-target grants", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => {
    window.ownerCalls = [];
    window.reviewCalls = [];
    window.nest = {
      getPetPreferences: async () => ({ spriteSize: 90, idleFrequency: 0 }),
      setPetPreference: (name, value) =>
        (window.preferenceChoice = [name, value]),
      onRoom() {},
      onSection() {},
      get: async () => ({
        section: "chat",
        data: {
          framework: true,
          connected: true,
          desktopUnified: true,
          desktopObservationEnabled: true,
          activityEnabled: true,
          companion: { mode: "presence", ready: false },
          observationReviewAvailable: true,
          frameReceipts: [
            { agentId: "fish", at: Date.now(), state: "model-submitted" },
          ],
          roomEpoch: "room",
          roles: [{ id: "fish", name: "小鱼", color: "mint", state: "here" }],
          messages: [],
          screenView: { eligible: ["fish"], grants: [] },
          observation: { eligible: ["fish"], displays: [] },
          nativeControl: {
            eligible: [],
            targetEligible: ["fish"],
            grants: [
              {
                agentId: "fish",
                title: "示例窗口",
                targetId: "window",
                grantId: "os-one",
              },
            ],
          },
          browserControl: {
            eligible: [],
            targetEligible: ["fish"],
            grants: [
              {
                agentId: "fish",
                targetStatus: "open",
                targetId: "tab",
                grantId: "tab-one",
              },
            ],
          },
        },
      }),
      companionMode: async () => false,
      observationReview: async (action) => {
        window.reviewCalls.push(action);
        return {
          records: [
            {
              id: "legacy-summary",
              agentId: "fish",
              summary: "旧窗口观察摘要",
              createdAt: Date.now(),
              expiresAt: Date.now() + 10_000,
            },
          ],
        };
      },
      nativeControl: async (input) => {
        window.ownerCalls.push(["native", input]);
        return "granted";
      },
      browserControl: async (input) => {
        window.ownerCalls.push(["browser", input]);
        return input.type === "grant" ? "granted" : "revoked";
      },
    };
  });
  await page.goto(pageUrl("type=panel"));
  await page.getByRole("button", { name: /小窝工具/ }).click();
  const slider = page.getByRole("slider", { name: "桌宠小人大小" });
  assert.equal(await slider.inputValue(), "90");
  await slider.press("ArrowRight");
  assert.deepEqual(await page.evaluate(() => window.preferenceChoice), [
    "spriteSize",
    95,
  ]);
  const frequency = page.getByRole("slider", { name: "空闲小动作频率" });
  await frequency.press("ArrowRight");
  assert.deepEqual(await page.evaluate(() => window.preferenceChoice), [
    "idleFrequency",
    1,
  ]);
  assert.equal(await frequency.getAttribute("aria-valuetext"), "2×");
  assert.equal(await slider.getAttribute("aria-valuetext"), "95%");
  await page.getByText("已授权所有在场角色查看全部显示器。").waitFor();
  await page.getByText("近期画面交付", { exact: true }).click();
  await page.getByText(/画面已提交模型/).waitFor();
  assert.equal(await page.locator(".blocked-applications").isVisible(), true);
  assert.equal(await page.locator(".companion-options").isVisible(), false);
  assert.equal(
    await page.getByRole("button", { name: "暂停自主活动" }).isVisible(),
    false,
  );
  assert.equal(
    await page.locator('[data-tab="observation"]').isVisible(),
    false,
  );
  assert.equal(await page.locator(".screen-view").isVisible(), false);
  assert.equal(await page.locator(".display-observation").isVisible(), false);
  assert.equal(await page.locator(".observation").isVisible(), false);
  await page.getByRole("button", { name: "选择角色与窗口" }).click();
  await page
    .getByRole("button", { name: "撤销 小鱼 · 示例窗口 的授权" })
    .click();
  await page.getByRole("button", { name: "授权独立标签页" }).click();
  const dialog = page.getByRole("dialog", { name: "授权独立网页标签页" });
  await dialog.getByRole("combobox", { name: "角色" }).selectOption("fish");
  await dialog.getByRole("button", { name: "授权", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: /撤销 小鱼 · 独立标签页/ }).click();
  assert.deepEqual(await page.evaluate(() => window.ownerCalls), [
    ["native", { type: "grant" }],
    ["native", { type: "revoke", grantId: "os-one" }],
    ["browser", { type: "grant", agentId: "fish" }],
    ["browser", { type: "revoke", grantId: "tab-one" }],
  ]);
  await page.getByRole("button", { name: "关闭面板" }).click();
  assert.deepEqual(await page.evaluate(() => window.reviewCalls), []);
});

test("the sprite loads its own atlas, follows the latched gait, and acknowledges named playback once", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    return t.skip("local Chromium unavailable");
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 194, height: 156 } });
  await page.clock.install();
  const room = {
    smallActions: true,
    roles: [
      {
        id: "resident",
        art: "cat",
        name: "猫",
        state: "here",
        bodyVisitId: "visit",
        bodyStatus: { state: "idle", pose: "sit" },
      },
    ],
    bubbles: {},
  };
  await page.addInitScript((data) => {
    window.acks = [];
    window.nest = {
      onRoom: (fn) => (window.pushRoom = fn),
      onMotion: (fn) => (window.motion = fn),
      onPetPreferences: (fn) => (window.updatePetPreferences = fn),
      onGait: (fn) => (window.gait = fn),
      act: (action, data) => {
        window.lastAction = action;
        if (action === "small-action-ended") window.acks.push(data);
      },
      get: async () => ({ data }),
    };
  }, room);
  await page.goto(pageUrl("type=sprite&id=resident"));
  const rendered = (state) =>
    page.locator('[data-pet-animation="' + state + '"]').waitFor();
  await rendered("idle");
  const canvas = page.locator(".pet-animation");
  const idleFrame = await canvas.boundingBox();
  assert.equal(await canvas.evaluate((el) => el.width), 640);
  const randomAction = page.waitForResponse((r) =>
    r.url().includes("/art/actions/cat/"),
  );
  await page.evaluate(() =>
    window.updatePetPreferences({ spriteSize: 100, idleFrequency: 2 }),
  );
  await page.clock.runFor(100);
  await page.clock.fastForward(8100);
  await randomAction;
  await rendered("small-action");
  assert.deepEqual(await canvas.boundingBox(), idleFrame);
  await page.evaluate(() => {
    window.gait("walk");
    window.motion("moving");
  });
  await rendered("walk");
  await page.evaluate(() => {
    window.gait("run");
  });
  await rendered("run");
  const width = await page
    .locator(".sprite-button")
    .evaluate((el) => el.getBoundingClientRect().width);
  await page.evaluate(() =>
    window.updatePetPreferences({ spriteSize: 125, idleFrequency: -2 }),
  );
  assert.equal(
    await page
      .locator('[data-pet-animation="run"]')
      .evaluate((el) => el.getBoundingClientRect().width),
    width * 1.25,
  );
  await page.evaluate(() => window.motion("still"));
  await rendered("idle");
  const speech = page.locator(".speech");
  await page.evaluate(
    (room) => window.pushRoom({ ...room, thinking: "resident" }),
    room,
  );
  assert.equal(await speech.innerText(), "正在想…");
  await page.evaluate(
    (room) =>
      window.pushRoom({
        ...room,
        bubbles: { resident: { id: 1, text: "我回来了" } },
      }),
    room,
  );
  assert.equal(await speech.innerText(), "我回来了");
  const short = await speech.boundingBox();
  await page.evaluate(
    (room) =>
      window.pushRoom({
        ...room,
        bubbles: {
          resident: {
            id: 2,
            // Force overflow even when the runner uses narrower fallback glyphs.
            text: "这段很长的消息会自然换行。".repeat(32),
          },
        },
      }),
    room,
  );
  const box = await speech.boundingBox();
  assert.ok(box.height > short.height + 30);
  assert.equal(
    await speech.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      return el.scrollTop > 0;
    }),
    true,
  );
  const x = box.x + box.width / 2,
    y = box.y + box.height - 5;
  const pet = await page.locator(".sprite-button").boundingBox();
  assert.ok(y > pet.y && y < pet.y + pet.height);
  await page.mouse.click(x, y);
  assert.equal(await page.evaluate(() => window.lastAction), "open");
  const next = {
    ...room,
    roles: [
      {
        ...room.roles[0],
        bodyStatus: {
          state: "idle",
          smallAction: { name: "悠闲哼歌", token: "request" },
        },
      },
    ],
  };
  await page.evaluate((data) => window.pushRoom(data), next);
  // Response headers can arrive well before the sprite sheet reaches the canvas.
  await rendered("small-action");
  assert.deepEqual(await page.evaluate(() => window.acks), []);
  await page.clock.runFor(11000);
  assert.deepEqual(await page.evaluate(() => window.acks), [
    { token: "request", ok: true },
  ]);
  await page.evaluate((data) => window.pushRoom(data), next);
  await page.clock.runFor(1000);
  assert.equal(await page.evaluate(() => window.acks.length), 1);
  await page.setViewportSize({ width: 560, height: 366 });
  await page.evaluate(() =>
    window.updatePetPreferences({ spriteSize: 300, idleFrequency: 0 }),
  );
  const large = await canvas.boundingBox();
  assert.equal(large.height, 315);
  assert.ok(large.x >= 0 && large.x + large.width <= 560.01);
  assert.ok(large.y >= 0 && large.y + large.height <= 366);
});

test("owner drags lift immediately, loop aloft, and land only on release", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    return t.skip("local Chromium unavailable");
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  for (const [art, lift, hold, land] of [
    ["fish", 12, [21, 51], [96, 106]],
    ["cat", 18, [21, 49], [90, 95]],
    ["dragon", 35, [43, 66], [72, 80]],
  ]) {
    const page = await browser.newPage();
    await page.clock.install();
    await page.addInitScript((art) => {
      const draw = window.CanvasRenderingContext2D.prototype.drawImage;
      window.dragFrames = [];
      window.CanvasRenderingContext2D.prototype.drawImage = function (...args) {
        if (args[0].src?.includes("/52cdbcb79a90.webp"))
          window.dragFrames.push(args[1] / 640 + (8 * args[2]) / 360);
        return draw.apply(this, args);
      };
      window.nest = {
        get: async () => ({
          data: {
            desktopUnified: true,
            smallActions: true,
            bubbles: {},
            roles: [
              {
                id: "resident",
                art,
                state: "here",
                bodyVisitId: "v",
                bodyStatus: { state: "idle" },
              },
            ],
          },
        }),
        onRoom: () => {},
        onOwnerDrag: (fn) => {
          window.confirmDrag = fn;
        },
        act(action) {
          if (action === "drag-start" || action === "drag-end")
            window.confirmDrag(action === "drag-start");
        },
      };
    }, art);
    await page.goto(pageUrl("type=sprite&id=resident"));
    const rendered = (state) =>
      page.locator('[data-pet-animation="' + state + '"]').waitFor();
    const button = page.locator(".sprite-button");
    await rendered("idle");
    async function drag() {
      const box = await button.boundingBox();
      const x = box.x + box.width / 2,
        y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 10, y);
      await rendered("drag");
    }
    await drag();
    assert.equal(await page.evaluate(() => window.dragFrames[0]), lift);
    await page.mouse.up();
    await rendered("landing");
    assert(
      await page.evaluate(
        (first) => window.dragFrames.includes(first),
        land[0],
      ),
    );
    await drag();
    await page.clock.fastForward(12000);
    await page.clock.runFor(300);
    const frames = await page.evaluate(() => window.dragFrames.slice(-3));
    assert(frames.every((frame) => frame >= hold[0] && frame <= hold[1]));
    assert(new Set(frames).size > 1);
    await page.mouse.up();
    await rendered("landing");
    await page.clock.runFor(1100);
    await rendered("idle");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await drag();
    assert.equal(await page.evaluate(() => window.dragFrames.at(-1)), hold[0]);
    await page.mouse.up();
    await rendered("idle");
    await page.close();
  }
});

test("the shared Habitat renderer shows only the selected resident's Society lists", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(pageUrl(""));
  const { installWorldPack, creationAct } =
    await import("../src/gaia/world-packs.mjs");
  const { default: stand } = await import(
    "../src/gaia/packs/flower-stand.json",
    { with: { type: "json" } }
  );
  const cfg = config(1);
  const who = cfg.agents[0].id;
  cfg.gaia = { avatarRoles: [who] };
  const { runtime } = fixture(t, { cfg });
  runtime.initializeRuntime();
  const world = runtime.gaia.worldFor(who);
  installWorldPack(world, stand);
  for (const action of ["materials.claim", "item.craft"])
    assert.equal(
      creationAct(world, who, {
        action,
        requestId: action,
        packId: stand.packId,
        version: 1,
        ...(action === "item.craft" && { recipeId: "flower-stand" }),
      }).status,
      "succeeded",
    );
  const { view } = habitatClientView(runtime, who);
  const native = view.society.items.find((i) => i.kind === "flower-stand");
  assert.equal(native.work.name, undefined);
  const standData = {
    native,
    model: view.creation.items.find((i) => i.id === native.id),
  };
  await page.evaluate(async ({ native, model }) => {
    const { openHabitat } = await import("/public/home-space/habitat.js");
    const root = document.createElement("section");
    root.id = "society-renderer-test";
    document.body.append(root);
    const base = {
      place: { id: "garden", label: "花园" },
      exits: [],
      residents: [],
      entities: [],
      services: [],
    };
    const planted = {
      id: "planted",
      kind: "created-item",
      label: "<b>春天的花</b>",
      state: { lifecycle: "planted", stage: "bud", displayed: false },
    };
    const stored = {
      id: "stored-work",
      kind: "created-item",
      label: "留在收藏里",
      state: { lifecycle: "crafted", stage: "bud", displayed: false },
    };
    const displayed = {
      id: "displayed",
      kind: "created-item",
      label: "窗边的花",
      state: { lifecycle: "harvested", stage: "bloom", displayed: true },
    };
    openHabitat(root, {
      residents: [
        { id: "a", name: "甲" },
        { id: "b", name: "乙" },
      ],
      current: () => true,
      read: async (resident, itemAfter) => ({
        available: true,
        view: {
          ...base,
          ...(resident === "b" && {
            place: { id: "room:b", label: "乙的房间" },
          }),
          entities: resident === "a" ? [planted] : [displayed],
          creation: {
            items: resident === "a" ? [planted, stored, model] : [displayed],
          },
          society: {
            itemPage: {
              nextAfter:
                resident === "a" && !itemAfter ? "item:next-page" : null,
            },
            activities: [],
            proposals: [],
            exhibitions:
              resident === "a"
                ? [
                    {
                      phase: "preparing",
                      theme: "投稿记录",
                      entries: [{ id: "mine", mine: true }],
                    },
                    {
                      phase: "preparing",
                      theme: "旧来源",
                      entries: [{ available: false }],
                    },
                    {
                      phase: "preparing",
                      theme: "<img src=x> 花展",
                      canRespond: true,
                      invited: true,
                      entries: [],
                    },
                    {
                      phase: "open",
                      theme: "山海",
                      vacantSlots: [1],
                      entries: [
                        {
                          available: true,
                          title: "<b>潮汐</b>",
                          derivedFrom: { originalAuthorName: null },
                          slot: 2,
                          authorName: "海风",
                          required: false,
                        },
                        {
                          available: true,
                          title: "未入选的稿件",
                          required: false,
                        },
                      ],
                      opening: { joined: 2, capacity: 5 },
                    },
                    { phase: "ended", theme: "春日", entries: [] },
                  ]
                : [],
            invitations:
              resident === "a"
                ? [
                    { kind: "care-circle", canAccept: false },
                    { kind: "gathering", canAccept: false, full: true },
                  ]
                : [],
            gifts:
              resident === "a"
                ? [
                    {
                      kind: "rose",
                      label: "<img src=x> 赠来的花",
                      outgoing: false,
                      status: "pending",
                      canAccept: false,
                    },
                    {
                      kind: "memento",
                      outgoing: false,
                      status: "declined",
                      canAccept: false,
                    },
                    {
                      kind: "outgoing-only",
                      outgoing: true,
                      status: "pending",
                      canAccept: false,
                    },
                  ]
                : [],
            items:
              resident === "a"
                ? [
                    native,
                    {
                      kind: "craft",
                      id: "stand",
                      placement: "public",
                      placeId: "garden",
                      work: {
                        name: "木花架",
                        creatorName: "海风",
                        description: "榫卯",
                        interaction: { label: "摆花" },
                      },
                    },
                    {
                      kind: "derivative",
                      id: "test-derivative",
                      owned: true,
                      placement: "stored",
                      work: {
                        name: "归帆",
                        creatorName: "夕阳",
                        derivedFrom: { originalAuthorName: "海风" },
                      },
                    },
                    {
                      kind: itemAfter ? "table" : "memento",
                      owned: true,
                      placement: "stored",
                      reserved: true,
                    },
                    {
                      id: "table",
                      kind: "table",
                      owned: false,
                      placement: "public",
                      placeId: "garden",
                      occupied: 1,
                      useLimit: 2,
                    },
                    {
                      id: "memento-public",
                      kind: "memento",
                      owned: false,
                      placement: "public",
                      placeId: "garden",
                      occupied: 0,
                      useLimit: 0,
                    },
                    {
                      id: "planted",
                      kind: "rose",
                      owned: true,
                      placement: "public",
                      placeId: "garden",
                      occupied: 0,
                      useLimit: 0,
                    },
                    {
                      id: "stored-work",
                      kind: "rose",
                      owned: true,
                      placement: "stored",
                    },
                  ]
                : [
                    {
                      id: "displayed",
                      kind: "rose",
                      owned: true,
                      placement: "stored",
                    },
                  ],
            history:
              resident === "a"
                ? [
                    {
                      seq: 8,
                      type: "society.item.used",
                      relation: "public",
                    },
                    {
                      seq: 7,
                      type: "society.item.canceled",
                      relation: "participant",
                    },
                  ]
                : [],
          },
        },
      }),
    });
  }, standData);
  const panel = page.locator("#society-renderer-test");
  await panel.getByText("收到的活动邀请").waitFor();
  assert.equal(await panel.getByText("共同照料 · 到场后可接受").count(), 1);
  assert.equal(await panel.getByText("邻里聚会 · 暂时满员").count(), 1);
  assert.equal(await panel.getByText("<img src=x> 花展 · 受邀").count(), 1);
  assert.equal(
    await panel.getByText("投稿记录 · 我的投稿", { exact: true }).count(),
    1,
  );
  assert.equal(
    await panel.getByText("旧来源 · 来源已变化", { exact: true }).count(),
    1,
  );
  assert.doesNotMatch(
    await panel.innerText(),
    /灵感源自 null|灵感源自 undefined/,
  );
  assert.match(
    await panel.innerText(),
    /山海 · 开幕活动 2\/5 人\s*此处暂空 · 展品已收起\s*<b>潮汐<\/b> · 海风/,
  );
  assert.equal(
    await panel
      .getByText("归帆 · 夕阳（灵感源自 海风 的展品） · 已收起")
      .count(),
    1,
  );
  assert.equal(await panel.getByText("往届展览").count(), 1);
  assert.equal(await panel.getByText("未入选的稿件").count(), 0);
  assert.equal(await panel.getByText("收到的礼物").count(), 1);
  assert.equal(
    await panel.getByText("<img src=x> 赠来的花 · 暂不可接受，可婉拒").count(),
    1,
  );
  assert.equal(
    await panel.getByText("纪念物 · 婉拒", { exact: true }).count(),
    1,
  );
  assert.equal(await panel.getByText("outgoing-only").count(), 0);
  assert.equal(await panel.getByText("拥有的物品").count(), 1);
  assert.equal(
    await panel.getByText("木花架 · 已收起", { exact: true }).count(),
    1,
  );
  await panel.getByText(/木花架 · 海风 · 榫卯 · 摆花/).waitFor();
  await panel.getByText(/物品 · 使用摆件/).waitFor();
  assert.equal(await panel.getByText("纪念物 · 赠送中").count(), 1);
  assert.equal(await panel.getByText("共用桌 · 使用中 1/2").count(), 1);
  assert.equal(await panel.getByText("纪念物 · 公开放置").count(), 1);
  assert.equal(
    await panel.getByText("<b>春天的花</b> · 已种植 · 花苞").count(),
    1,
  );
  assert.equal(await panel.getByText("留在收藏里 · 已收起").count(), 1);
  assert.equal(await panel.getByText(/使用中 0\/0/).count(), 0);
  assert.equal(await panel.locator("b, img").count(), 0);

  assert.equal(
    await panel.getByText("#7 物品 · 已取消（本人参与）").count(),
    1,
  );
  assert.equal(
    await panel.getByRole("button", { name: "上一页物品" }).isDisabled(),
    true,
  );
  await panel.getByRole("button", { name: "下一页物品" }).click();
  await panel.getByText("共用桌 · 赠送中").waitFor();
  assert.equal(
    await panel.getByRole("button", { name: "下一页物品" }).isDisabled(),
    true,
  );
  await panel.getByRole("button", { name: "上一页物品" }).click();
  await panel.getByText("纪念物 · 赠送中").waitFor();
  await panel.getByRole("combobox").selectOption("b");
  await panel.getByRole("heading", { name: "乙的房间" }).waitFor();
  assert.equal(await panel.getByText("窗边的花 · 已陈列").count(), 1);
  assert.equal(
    await panel
      .getByText(/春天的花|留在收藏里|赠来的花|花展|山海|往届展览/)
      .count(),
    0,
  );
  for (const title of [
    "收到的活动邀请",
    "收到的礼物",
    "拥有的物品",
    "近期共同事实",
  ])
    assert.equal(await panel.getByText(title).count(), 0);
});

test("the shared Habitat renderer starts at the new location and drops a stale resident refresh", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const cfg = config(2);
  const [first, second] = cfg.agents.map(({ id }) => id);
  cfg.gaia = { avatarRoles: [first, second] };
  cfg.agents[0].tools.push(...GAIA_TOOLS);
  const { runtime } = fixture(t, { cfg });
  runtime.initializeRuntime();
  const actor = context(runtime, first);
  const world = runtime.gaia.boundWorld(first);
  const owner = requireActor(world.db, first);
  for (let i = 0; i < 13; i++) {
    createSocietyItem(state(world), {
      id: "item:z-" + String(i).padStart(2, "0"),
      itemType: "memento",
      owner,
    });
  }
  createSocietyItem(state(world), {
    id: "item:a-living",
    itemType: "memento",
    place: "living",
  });

  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  const requests = [];
  let slow;
  await page.exposeFunction("readFixtureHabitat", async (agentId, after) => {
    const snapshot = habitatClientView(runtime, agentId, after);
    requests.push([agentId, snapshot.view.place.id, after ?? null]);
    if (slow && agentId === first) {
      const gate = slow;
      slow = undefined;
      gate.started();
      await gate.release;
    }
    return snapshot;
  });
  await page.goto(pageUrl(""));
  await page.evaluate(
    async (residents) => {
      const { openHabitat } = await import("/public/home-space/habitat.js");
      const root = document.createElement("section");
      root.id = "moving-habitat";
      document.body.append(root);
      openHabitat(root, {
        residents,
        current: () => true,
        read: async (agentId, after) => {
          const snapshot = await window.readFixtureHabitat(agentId, after);
          window.completedFixtureHabitatReads =
            (window.completedFixtureHabitatReads || 0) + 1;
          return snapshot;
        },
      });
    },
    cfg.agents.map(({ id, name }) => ({ id, name })),
  );

  const panel = page.locator("#moving-habitat");
  const next = panel.getByRole("button", { name: "下一页物品" });
  const previous = panel.getByRole("button", { name: "上一页物品" });
  const refresh = panel.getByRole("button", { name: "刷新" });
  await next.click();
  await previous.click();
  await next.click();
  // The controls are replaced after the asynchronous page read. Wait until
  // that page has rendered before moving the resident in the world.
  await previous.waitFor();
  assert.equal(await previous.isEnabled(), true);
  const [resident, oldPlace, cursor] = requests.at(-1);
  assert.equal(resident, first);
  assert.equal(oldPlace, "garden");
  assert.ok(cursor);
  for (const target of ["hall", "living"]) {
    const current = await runtime.callTool(actor, "gaia_observe", {});
    const move = current.availableActions.find(
      (draft) => draft.action === "move" && draft.target === target,
    );
    assert.equal(
      (
        await runtime.callTool(actor, "gaia_act", {
          ...move,
          requestId: "renderer-move-" + target,
        })
      ).status,
      "succeeded",
    );
  }
  await refresh.click();
  const living = habitatClientView(runtime, first).view.place.label;
  await panel.getByRole("heading", { name: living, exact: true }).waitFor();
  await panel.getByText("纪念物 · 使用中 0/2", { exact: true }).waitFor();
  assert.deepEqual(requests.slice(-2), [
    [first, "living", cursor],
    [first, "living", null],
  ]);
  assert.equal(await previous.isDisabled(), true);
  await next.click();
  await previous.click();
  await panel.getByText("纪念物 · 使用中 0/2").waitFor();

  const pending = Promise.withResolvers();
  const gate = Promise.withResolvers();
  t.after(gate.resolve);
  slow = { started: pending.resolve, release: gate.promise };
  await refresh.click();
  await pending.promise;
  await panel.getByRole("combobox").selectOption(second);
  const garden = habitatClientView(runtime, second).view.place.label;
  await panel.getByRole("heading", { name: garden, exact: true }).waitFor();
  const completed = await page.evaluate(
    () => window.completedFixtureHabitatReads,
  );
  gate.resolve();
  await page.waitForFunction(
    (previous) => window.completedFixtureHabitatReads > previous,
    completed,
  );
  assert.equal(
    await panel.getByRole("heading", { name: garden, exact: true }).count(),
    1,
  );
  assert.deepEqual(requests.at(-1), [second, "garden", null]);
});

test("取消来访邀请只向当前门牌发送本次邀请的拒绝", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const connectionId = randomUUID();
  const requestId = randomUUID();
  const version = 4;
  const room = {
    live: true,
    connected: true,
    framework: true,
    desktopUnified: true,
    roles: [
      {
        id: "fish",
        name: "小鱼",
        color: "mint",
        state: "invited",
        available: true,
      },
    ],
    messages: [],
    maxTurns: 6,
    budget: 5,
    nextRefill: null,
    worldDoor: {
      connectionId,
      version,
      mode: "welcome",
      online: true,
      requests: [
        { id: requestId, agentId: "fish", kind: "invite", status: "offered" },
      ],
    },
  };
  await page.addInitScript((data) => {
    window.testActions = [];
    window.nest = {
      get: async () => ({ data, section: "visits" }),
      onRoom: (update) => (window.testRoom = update),
      onSection() {},
      act: (...args) => window.testActions.push(args),
    };
  }, room);
  await page.goto(pageUrl("type=panel"));
  const cancel = page.getByRole("button", { name: "取消邀请 · 小鱼" });
  await cancel.click();
  assert.deepEqual(await page.evaluate(() => window.testActions), [
    ["knock-answer", { requestId, accept: false, connectionId, version }],
  ]);
  await page.evaluate((next) => window.testRoom(next), {
    ...room,
    worldDoor: { ...room.worldDoor, version: version + 1, requests: [] },
  });
  await cancel.click();
  assert.equal(await page.evaluate(() => window.testActions.length), 1);
});
