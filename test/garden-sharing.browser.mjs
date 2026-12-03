/* global window */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { _electron, chromium } from "playwright-core";
import { desktopResourcePath } from "../desktop/home/resource-protocol.mjs";
import { runNativeSocial } from "../src/backends/native-social.mjs";
import { desktopToken } from "../src/home/desktop-auth.mjs";
import {
  gardenPlantSnapshot,
  gardenPublicSnapshot,
  renderGardenPlantSnapshot,
  renderGardenSnapshot,
} from "../src/home/garden-public.mjs";
import { performGardenAction } from "../src/home/garden-console.mjs";
import { createServer } from "../src/server.mjs";
import { MediaStore } from "../src/tools/media.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { DAY, HOUR, defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { fixedWeather } from "./garden-fixtures.mjs";
import { config, context, fixture } from "./helpers.mjs";

test("actual Chromium produces a shareable astral garden PNG and renders the desktop operator surface", async (t) => {
  const executablePath = findScreenshotBrowser();
  const cfg = config(1);
  cfg.desktopHome.enabled = true;
  let now = Date.UTC(2026, 0, 1);
  const f = fixture(t, { cfg, clock: () => new Date(now) });
  const { runtime } = f;
  runtime.initializeRuntime();
  runtime.media = new MediaStore(path.join(f.root, "media"));
  const admin = randomUUID(),
    client = randomUUID();
  const host = createServer({ runtime, token: admin, allowLive: true });
  t.after(() => host.close());
  const origin = `http://127.0.0.1:${await host.listen()}`;
  const garden = runtime.home.garden;
  const rules = defaultGardenSettings();
  rules.careMode = "classic";
  rules.weather = fixedWeather("storm");
  rules.events.rate = 1;
  for (const [id, event] of Object.entries(rules.events.entries))
    event.enabled = id === "thief";
  garden.initialize(now, rules);
  runtime.syncGaia();
  const callDesktop = (endpoint, body) =>
    fetch(origin + "/api/desktop-home/" + endpoint, {
      method: "POST",
      headers: {
        connection: "close",
        "content-type": "application/json",
        "x-desktop-home-token": desktopToken(admin),
      },
      body: JSON.stringify({ client, ...body }),
    }).then((r) => r.json());
  const opened = await callDesktop("client", { action: "sync", data: false });
  const roomEpoch = opened.room.roomEpoch;

  const source = fileURLToPath(new URL("../desktop/home/", import.meta.url));
  const testStatic = http.createServer(async (req, res) => {
    const file = desktopResourcePath("nest://app" + req.url, source);
    try {
      if (!file) throw Error("Not found");
      const body = await readFile(file);
      const type = file.endsWith(".js")
        ? "text/javascript"
        : file.endsWith(".html")
          ? "text/html"
          : file.endsWith(".css")
            ? "text/css"
            : "application/octet-stream";
      res.writeHead(200, { "content-type": type }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => testStatic.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    testStatic.closeAllConnections();
    return new Promise((resolve) => testStatic.close(resolve));
  });
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 430, height: 780 } });
  const pageErrors = [];
  page.on("pageerror", (error) =>
    pageErrors.push(error.stack || error.message),
  );
  await page.exposeFunction("gardenBridge", (epoch, action, journal) =>
    callDesktop("garden", { roomEpoch: epoch, action, journal }),
  );
  await page.exposeFunction("gardenImageBridge", (epoch, messageId) =>
    callDesktop("shared-image", { roomEpoch: epoch, messageId }),
  );
  await page.addInitScript((epoch) => {
    window.nest = {
      onRoom: (listener) => {
        window.pushGardenRoom = listener;
      },
      onSection() {},
      setSection() {},
      get: async () => ({
        data: {
          live: true,
          framework: true,
          connected: true,
          roomEpoch: epoch,
          roles: [],
          messages: [],
          budget: 5,
        },
        section: "visits",
      }),
      garden: (...args) => window.gardenBridge(...args),
      sharedImage: (...args) => window.gardenImageBridge(...args),
    };
  }, roomEpoch);
  await page.goto(
    `http://127.0.0.1:${testStatic.address().port}/desktop/home/index.html?type=panel`,
  );
  await page.getByRole("button", { name: "花园", exact: true }).click();
  const tiles = page.locator(".desktop-garden-tile");
  await tiles.first().getByText("空地", { exact: true }).waitFor();
  assert.equal(await tiles.count(), 9);
  const boardNote = page.locator('[data-garden-note="garden"]').locator("..");
  await boardNote.locator("summary").click();
  await boardNote.getByLabel("园艺小黑板").fill("记得看第二块地");
  await boardNote.getByRole("button", { name: "保存留言" }).click();
  await page
    .locator(".garden-note-text")
    .filter({ hasText: "记得看第二块地" })
    .waitFor();
  const detail = page.locator(".garden-inspector");
  await tiles.nth(1).click();
  const plotNote = page.locator('[data-garden-note="2"]').locator("..");
  await plotNote.locator("summary").click();
  await plotNote.getByLabel("地块便签").fill("下午搭棚");
  await plotNote.getByRole("button", { name: "保存留言" }).click();
  await page
    .locator(".garden-note-text")
    .filter({ hasText: "下午搭棚" })
    .waitFor();
  await detail.getByRole("button", { name: "搭棚", exact: true }).click();
  await detail.getByText("有棚", { exact: true }).waitFor();
  assert.equal(await tiles.nth(1).getAttribute("aria-pressed"), "true");
  await tiles.first().click();
  await detail.getByRole("button", { name: "播种", exact: true }).click();
  await tiles.first().getByText("野生三叶草", { exact: true }).waitFor();
  assert.equal(
    (
      await fetch(origin + "/api/home-garden", {
        headers: { "x-admin-token": admin },
      }).then((r) => r.json())
    ).plots[0].plant.cropId,
    "clover",
  );
  assert.deepEqual(pageErrors, []);

  now += DAY + HOUR;
  runtime.syncGaia();
  const renewed = await callDesktop("client", { action: "sync", data: false });
  await page.evaluate((room) => window.pushGardenRoom(room), {
    live: true,
    framework: true,
    connected: true,
    roomEpoch: renewed.room.roomEpoch,
    roles: [],
    messages: [],
    budget: 5,
  });
  await page
    .getByRole("button", { name: "刷新", exact: false })
    .first()
    .click();
  await page.getByText(/暴雨积水.*本日剩 23 花园小时.*否则枯萎/).waitFor();
  const ctx = context(runtime);
  const image = await runtime.callTool(ctx, "garden_read", { view: "image" });
  const payload = JSON.parse(image.content[0].text);
  const png = Buffer.from(image.content[1].data, "base64");
  assert.equal(payload.imageAvailable, true);
  assert.equal(payload.plots.length, 9);
  assert.equal(payload.plots[0].name, "野生三叶草");
  assert.equal(payload.weather.kind, "storm");
  assert.deepEqual(payload.event, {
    name: "小偷踩点",
    kind: "thief",
    status: "open",
  });
  assert.match(payload.text, /小偷踩点/);
  assert.equal(payload.plots[0].risk, "critical");
  assert.equal(payload.plots[1].sheltered, true);
  assert.match(payload.text, /暴雨.*本日剩 23 花园小时/);
  assert.equal(png.readUInt32BE(16), 960);
  assert.doesNotMatch(
    JSON.stringify(payload),
    /plant-clover|soil-normal|cropId|记得看第二块地|下午搭棚/,
  );
  const readArt = async (file) => {
    if (file === "soil-normal.webp") return Buffer.from("broken WebP");
    if (file.startsWith("plant-")) throw new Error("Missing plant sprite");
    return readFile(new URL("../public/garden-art/" + file, import.meta.url));
  };
  const degraded = await renderGardenSnapshot(
    gardenPublicSnapshot(garden.read(now), { running: true, now }),
    { executablePath, readArt },
  );
  assert.equal(degraded.readUInt32BE(16), 720);
  assert.notDeepEqual(degraded, png);
  assert.ok(png.readUInt32BE(20) > 300);
  assert.equal(
    (
      await runtime.callTool(ctx, "qq_send", {
        requestId: "actual-garden-png",
        text: payload.text,
        mediaId: payload.mediaId,
      })
    ).status,
    "sent",
  );
  const [receipt] = runtime.transports.get("qq-0").sent;
  assert.deepEqual(
    receipt.segments.map((x) => x.type),
    ["text", "image"],
  );
  rules.events.entries.thief.enabled = false;
  rules.events.entries.merchant.enabled = true;
  rules.events.entries.merchant.conditions = [];
  rules.events.entries.merchant.effect.giftOffers = [
    { giftId: "dried-fish", stock: 3 },
    { giftId: "catnip-candy", stock: 2 },
  ];
  garden.configure(now, garden.requireState().settingsRevision, rules);
  now += DAY;
  runtime.syncGaia();
  const next = await callDesktop("client", { action: "sync", data: false });
  await page.evaluate(
    (epoch) =>
      window.pushGardenRoom({
        live: true,
        framework: true,
        connected: true,
        roomEpoch: epoch,
        roles: [],
        messages: [],
        budget: 5,
      }),
    next.room.roomEpoch,
  );
  const panel = page.locator("#garden-panel");
  await panel.getByRole("button", { name: "刷新花园", exact: true }).click();
  await panel.getByRole("button", { name: "今日事件", exact: true }).click();
  await panel.getByRole("button", { name: "小礼物", exact: true }).click();
  const candy = panel.locator(".garden-merchant .garden-good", {
    hasText: "薄荷糖罐",
  });
  await candy.locator('img[src$="/gift-catnip-candy.webp"]').waitFor();
  await candy.getByText("选购").click();
  await candy.getByRole("button", { name: "确认购买" }).click();
  await panel.getByText("薄荷糖罐已收入我的物品栏，支出 15 元。").waitFor();
  await panel.getByRole("button", { name: "我的物品", exact: true }).click();
  const item = panel
    .locator('[data-garden-pane="items"] .garden-shelf > .garden-good')
    .filter({ hasText: "薄荷糖罐" });
  const sticker = 'img[src$="/gift-catnip-candy.webp"]';
  assert.ok(
    await item.locator(sticker).evaluate(async (img) => {
      await img.decode();
      return img.naturalWidth > 0;
    }),
  );
  await item.getByText("查看物品").click();
  await item.getByText("摆入展示栏").click();
  await item.getByLabel("展示格").selectOption("16");
  await item.getByLabel("公开说明").fill("花园里带回来的薄荷糖");
  await item.getByRole("button", { name: "确认展示" }).click();
  await panel
    .locator(".garden-display")
    .getByText("花园里带回来的薄荷糖")
    .waitFor();
  assert.ok(
    await panel
      .locator(".garden-display")
      .locator(sticker)
      .evaluate(async (img) => {
        await img.decode();
        return img.naturalWidth > 0;
      }),
  );
  const layout = await panel
    .locator(".garden-content")
    .evaluate((view) => view.scrollWidth <= view.clientWidth);
  assert.equal(layout, true);
  const desktop = runtime.desktopVisits;
  const live = desktop.live;
  const role = live.room.roles[0];
  live.room.members[role.id] = "invited";
  live.admit(role);
  const backend = runtime.backendConnections.adapter(runtime.agent(role.id));
  let received;
  backend.runDesktop = (params) =>
    runNativeSocial(backend, params, async () => {}, "desktop");
  backend.run = async (params) => {
    await params.beforeInputSubmitted();
    params.onInputSubmitted?.();
    params.saveSession(
      params.session ?? { backend: "codex", id: "fixture-desktop-plant-png" },
    );
    const result = await params.callTool("garden_read", {
      view: "plant_image",
      plot: 1,
    });
    received = result;
    const card = JSON.parse(result.content[0].text);
    await params.callTool("desktop_room_decide", {
      action: "say",
      text: "这是这株花的快照。",
      mediaId: card.mediaId,
    });
  };
  await callDesktop("client", { action: "send", data: "看看一号地的花。" });
  await live.foreground?.done;
  const card = JSON.parse(received.content[0].text);
  const plantPng = Buffer.from(received.content[1].data, "base64");
  assert.equal(card.modelImageAttached, true);
  assert.equal(card.name, "野生三叶草");
  assert.equal(card.plantId, garden.read(now).plots[0].plant.id);
  assert.doesNotMatch(JSON.stringify(card), /actorId|administrator/);
  assert.equal(plantPng.readUInt32BE(16), 500);
  const chat = await callDesktop("client", { action: "sync", data: false });
  const attachment = chat.room.messages.at(-1).attachments[0];
  assert.equal(attachment.id, card.mediaId);
  assert.doesNotMatch(
    JSON.stringify(chat.room),
    new RegExp(plantPng.toString("base64").slice(0, 20)),
  );
  await page.evaluate(
    (room) =>
      window.pushGardenRoom({
        ...room,
        live: true,
        framework: true,
        connected: true,
      }),
    chat.room,
  );
  await page.getByRole("button", { name: "聊天", exact: true }).click();
  await page.getByRole("button", { name: /查看图片 · 野生三叶草/ }).click();
  const dialog = page.getByRole("dialog", { name: "野生三叶草.png" });
  await dialog.waitFor();
  assert.equal(
    await dialog.getByRole("img").evaluate(async (img) => {
      await img.decode();
      return img.naturalWidth;
    }),
    500,
  );
  assert.equal(
    await dialog.getByRole("img").getAttribute("src"),
    "data:image/png;base64," + plantPng.toString("base64"),
  );
  await dialog.getByRole("button", { name: "关闭图片" }).click();
  await dialog.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "花园", exact: true }).click();
  await panel.locator(".garden-workspace").waitFor();

  for (const [id, event] of Object.entries(rules.events.entries))
    event.enabled = id === "rain-cat-shelter";
  garden.configure(now, garden.requireState().settingsRevision, rules);
  performGardenAction(
    runtime,
    { kind: "admin", id: "administrator" },
    {
      requestId: randomUUID(),
      action: { kind: "shelter", plot: 1 },
    },
  );
  const advance = async () => {
    now += DAY;
    runtime.syncGaia();
    const synced = await callDesktop("client", { action: "sync", data: false });
    await page.evaluate(
      (epoch) =>
        window.pushGardenRoom({
          live: true,
          framework: true,
          connected: true,
          roomEpoch: epoch,
          roles: [],
          messages: [],
          budget: 5,
        }),
      synced.room.roomEpoch,
    );
    await panel.getByRole("button", { name: "刷新花园", exact: true }).click();
  };
  await advance();
  await panel.getByRole("button", { name: "今日事件", exact: true }).click();
  const choices = panel.locator("[data-garden-ticket]");
  await choices
    .getByRole("button", { name: "轻轻请它去屋檐下", exact: true })
    .waitFor();
  const shelters = choices.getByLabel("选择遮雨棚");
  assert.deepEqual(await shelters.locator("option").allTextContents(), [
    "第 1 块棚",
    "第 2 块棚",
  ]);
  await shelters.selectOption({ label: "第 2 块棚" });
  await choices
    .getByRole("button", { name: "留一块棚给它躲雨", exact: true })
    .click();
  await choices.getByText("第 2 块地暂留给小猫。", { exact: true }).waitFor();
  assert.equal(
    await choices
      .getByRole("button", { name: "轻轻请它去屋檐下", exact: true })
      .count(),
    0,
  );
  await advance();
  await panel
    .locator(".garden-followups")
    .getByText(/小猫离开前/)
    .waitFor();
  assert.equal(garden.read(now).event.kind, "choice");

  rules.crops.mint.hours = 1;
  garden.configure(now, garden.requireState().settingsRevision, rules);
  const act = (action) =>
    performGardenAction(
      runtime,
      { kind: "admin", id: "administrator" },
      { requestId: randomUUID(), action },
    );
  const mint = act({
    kind: "plant",
    cropId: "mint",
    plot: 2,
    buyPrice: rules.crops.mint.seedPrice,
  });
  await advance();
  act({ kind: "harvest", plot: 2, plantId: mint.plantId });
  await page.setViewportSize({ width: 375, height: 780 });
  await panel.getByRole("button", { name: "刷新花园", exact: true }).click();
  await panel.getByRole("button", { name: "园角设施", exact: true }).click();
  const beforeRack = garden.read(now).balance;
  await panel
    .getByRole("button", { name: "建造 · 420 元", exact: true })
    .click();
  await panel
    .getByText("干花晾晒架已建成，支出 420 元。", { exact: true })
    .waitFor();
  assert.equal(garden.read(now).balance, beforeRack - 420);
  await panel.getByRole("button", { name: "手作台", exact: true }).click();
  const tea = panel.locator('[data-garden-recipe="craft-mint-tea"]');
  await tea.getByText("工本费 4 元 · 可食用", { exact: true }).waitFor();
  await tea.getByRole("button", { name: "制作", exact: true }).click();
  await panel
    .getByText("冰薄荷茶已收入我的物品栏，工本费 4 元。", { exact: true })
    .waitFor();
  assert.equal(garden.read(now).balance, beforeRack - 424);
  await panel.getByRole("button", { name: "植物图鉴", exact: true }).click();
  await panel
    .locator('[data-almanac-crop="mint"]')
    .getByText(/收成 1 次/)
    .waitFor();

  await panel.getByRole("button", { name: "我的物品", exact: true }).click();
  const teaItem = panel
    .locator(".garden-good")
    .filter({ hasText: "冰薄荷茶" })
    .filter({ visible: true });
  await teaItem.getByText("查看物品", { exact: true }).click();
  await teaItem.getByText("摆入展示栏", { exact: true }).click();
  await teaItem.getByLabel("展示格").selectOption("16");
  await teaItem.getByRole("button", { name: "确认展示" }).click();
  await panel
    .locator(".garden-display")
    .getByText("冰薄荷茶", { exact: true })
    .waitFor();
  await panel.getByRole("button", { name: "串门", exact: true }).click();
  const cabinet = panel
    .locator(".garden-visit-shelf")
    .filter({ hasText: "管理员的展示柜" });
  await cabinet.locator("summary").click();
  await cabinet.getByText(/原料.*薄荷盆栽/).waitFor();
  assert.equal(await cabinet.locator(".cabinet-cell").count(), 16);

  rules.crops.balsam.hours = 1;
  garden.configure(now, garden.requireState().settingsRevision, rules);
  act({
    kind: "plant",
    cropId: "balsam",
    plot: 2,
    buyPrice: rules.crops.balsam.seedPrice,
  });
  await advance();
  await panel.getByRole("button", { name: "花圃", exact: true }).click();
  const balsam = panel.locator('[data-plot="2"]');
  await balsam.getByText("跳跳凤仙", { exact: true }).waitFor();
  await balsam.click();
  const pods = garden.read(now).mysterySeeds.count;
  await detail.getByRole("button", { name: "轻碰弹籽荚", exact: true }).click();
  await detail.getByText("果荚已弹过籽", { exact: true }).waitFor();
  assert.equal(garden.read(now).mysterySeeds.count, pods + 1);
  assert.equal(
    await panel
      .locator(".garden-content")
      .evaluate((view) => view.scrollWidth > view.clientWidth),
    false,
  );
  assert.deepEqual(pageErrors, []);
});

test("native Electron garden tab reaches shared state through its focused panel IPC", async (t) => {
  const executablePath = process.env.QQ_TEST_ELECTRON;
  if (!executablePath) {
    t.skip("Set QQ_TEST_ELECTRON for the native desktop check");
    return;
  }
  const cfg = config(1);
  cfg.desktopHome.enabled = true;
  let now = Date.UTC(2026, 0, 1);
  const { runtime, root } = fixture(t, { cfg, clock: () => new Date(now) });
  runtime.initializeRuntime();
  const admin = randomUUID(),
    profile = path.join(root, "electron");
  await mkdir(profile);
  await writeFile(path.join(root, "desktop-home-token"), desktopToken(admin));
  const garden = runtime.home.garden;
  const settings = defaultGardenSettings();
  settings.weather = fixedWeather();
  settings.events.rate = 1;
  for (const [id, event] of Object.entries(settings.events.entries))
    event.weight = Number(id === "windmill-search");
  settings.crops.balsam.hours = 1;
  garden.initialize(now, settings);
  runtime.syncGaia();
  performGardenAction(
    runtime,
    { kind: "admin", id: "administrator" },
    {
      requestId: randomUUID(),
      action: {
        kind: "plant",
        plot: 2,
        cropId: "balsam",
        buyPrice: settings.crops.balsam.seedPrice,
      },
    },
  );
  now += 2 * HOUR;
  runtime.syncGaia();
  const server = createServer({ runtime, token: admin, allowLive: true });
  t.after(() => server.close());
  const port = await server.listen();
  let electron;
  try {
    electron = await _electron.launch({
      executablePath,
      args: [fileURLToPath(new URL("../desktop/home/", import.meta.url))],
      env: {
        ...process.env,
        DESKTOP_HOME_TRIAL_PROFILE: profile,
        DESKTOP_HOME_DATA_ROOT: root,
        DESKTOP_HOME_LIVE_ROOT: "",
        DESKTOP_HOME_PORT: String(port),
      },
    });
    const door = await electron.firstWindow();
    await door.locator(".door-button").click();
    let panel;
    for (let i = 0; i < 80 && !panel; i++) {
      panel = electron
        .windows()
        .find((value) => value.url().includes("type=panel"));
      if (!panel) await delay(100);
    }
    assert.ok(panel);
    await panel.getByRole("button", { name: "花园", exact: true }).click();
    const tile = panel.locator(".desktop-garden-tile").first();
    await tile.getByText("空地", { exact: true }).waitFor({ timeout: 8000 });
    const scrollArea = panel.locator("#garden-panel");
    const tabs = panel.locator(".tabs");
    const tabBounds = await tabs.boundingBox();
    await tile.hover();
    await panel.mouse.wheel(0, 4000);
    await panel.waitForFunction(
      () => {
        const pane = globalThis.document.querySelector("#garden-panel");
        return (
          pane.scrollTop > 0 &&
          pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 2
        );
      },
      null,
      { timeout: 5000 },
    );
    assert.deepEqual(await tabs.boundingBox(), tabBounds);
    await scrollArea.focus();
    await panel.keyboard.press("Home");
    await panel.waitForFunction(
      () => globalThis.document.querySelector("#garden-panel").scrollTop === 0,
    );
    const detail = panel.locator(".garden-inspector");
    await panel.locator(".garden-workspace-head .garden-coin-icon").waitFor();
    await detail.getByRole("button", { name: "搭棚", exact: true }).click();
    await detail.getByText("有棚", { exact: true }).waitFor();
    await detail.getByRole("button", { name: "播种", exact: true }).click();
    await tile
      .getByText("野生三叶草", { exact: true })
      .waitFor({ timeout: 8000 });
    await panel.waitForFunction(() => {
      const images = globalThis.document.querySelectorAll(
        ".desktop-garden-tile:first-child .garden-art-layer",
      );
      return (
        images.length === 4 &&
        Array.from(images).every((img) => img.complete && img.naturalWidth > 0)
      );
    });
    assert.equal(
      runtime.home.garden.read(runtime.now()).plots[0].plant.cropId,
      "clover",
    );
    const balsam = panel.locator('[data-plot="2"]');
    await balsam.getByText("跳跳凤仙", { exact: true }).waitFor();
    await balsam.click();
    await detail
      .getByRole("button", { name: "轻碰弹籽荚", exact: true })
      .click();
    await detail.getByText("果荚已弹过籽", { exact: true }).waitFor();
    assert.equal(garden.read(now).mysterySeeds.count, 1);

    await panel.getByRole("button", { name: "今日事件", exact: true }).click();
    const ticket = panel.locator("[data-garden-ticket]");
    await ticket.getByRole("heading", { name: "小风车找风" }).waitFor();
    const spot = ticket.getByLabel("选择地块");
    await spot.selectOption({ label: "第 3 块地" });
    await ticket
      .getByRole("button", { name: "插在 3 号地旁", exact: true })
      .click();
    await ticket.getByText(/小风车在 3 号地旁转了起来/).waitFor();
    await spot.selectOption({ label: "第 4 块地" });
    await ticket
      .getByRole("button", { name: "把风车挪到 4 号地", exact: true })
      .click();
    await ticket.getByText(/小风车在 4 号地旁转了起来.*最快/).waitFor();
  } finally {
    await electron?.close();
  }
});

test("native Electron independently chooses a real harvest and names a table dish", async (t) => {
  const executablePath = process.env.QQ_TEST_ELECTRON;
  if (!executablePath) {
    t.skip("Set QQ_TEST_ELECTRON for the native desktop check");
    return;
  }
  const cfg = config(1);
  cfg.desktopHome.enabled = true;
  let now = Date.UTC(2026, 0, 1);
  const { runtime, root } = fixture(t, { cfg, clock: () => new Date(now) });
  runtime.initializeRuntime();
  const admin = randomUUID(),
    profile = path.join(root, "electron");
  await mkdir(profile);
  await writeFile(path.join(root, "desktop-home-token"), desktopToken(admin));
  const garden = runtime.home.garden;
  const settings = defaultGardenSettings();
  settings.weather = fixedWeather();
  settings.events.rate = 1;
  for (const [id, event] of Object.entries(settings.events.entries))
    event.weight = Number(id === "mixed-menu");
  settings.crops.radish.hours = 1;
  garden.initialize(now, settings);
  runtime.syncGaia();
  const act = (action) =>
    performGardenAction(
      runtime,
      { kind: "admin", id: "administrator" },
      {
        requestId: randomUUID(),
        action,
      },
    );
  const { plantId } = act({
    kind: "plant",
    cropId: "radish",
    plot: 1,
    buyPrice: settings.crops.radish.seedPrice,
  });
  now += 3 * HOUR;
  runtime.syncGaia();
  act({ kind: "harvest", plot: 1, plantId });
  now += DAY;
  runtime.syncGaia();
  const server = createServer({ runtime, token: admin, allowLive: true });
  t.after(() => server.close());
  const port = await server.listen();
  const electron = await _electron.launch({
    executablePath,
    args: [fileURLToPath(new URL("../desktop/home/", import.meta.url))],
    env: {
      ...process.env,
      DESKTOP_HOME_TRIAL_PROFILE: profile,
      DESKTOP_HOME_DATA_ROOT: root,
      DESKTOP_HOME_LIVE_ROOT: "",
      DESKTOP_HOME_PORT: String(port),
    },
  });
  try {
    const door = await electron.firstWindow();
    await door.locator(".door-button").click();
    let panel;
    for (let i = 0; i < 80 && !panel; i++) {
      panel = electron
        .windows()
        .find((value) => value.url().includes("type=panel"));
      if (!panel) await delay(100);
    }
    assert.ok(panel);
    await panel.getByRole("button", { name: "花园", exact: true }).click();
    await panel.getByRole("button", { name: "今日事件", exact: true }).click();
    const ticket = panel.locator("[data-garden-ticket]");
    await ticket
      .getByRole("heading", {
        name: settings.events.entries["mixed-menu"].name,
        exact: true,
      })
      .waitFor();
    await ticket
      .getByLabel("选择一份收成")
      .getByText(/樱桃小萝卜/)
      .waitFor({ state: "attached" });
    await ticket
      .getByRole("button", { name: /做一道尝味小菜.*樱桃小萝卜/ })
      .click();
    const options = ticket.getByLabel("选择一种作物");
    const actualCrop = (await options.locator("option").allTextContents()).find(
      (name) => name === "樱桃小萝卜",
    );
    assert.ok(actualCrop);
    await options.selectOption({ label: actualCrop });
    await ticket.getByRole("button", { name: /尝尝看.*樱桃小萝卜/ }).click();
    await ticket.getByText(/今天用的是樱桃小萝卜/).waitFor();
    await ticket
      .getByRole("textbox", { name: "今天这道菜叫什么？" })
      .fill("小窝萝卜盏");
    await ticket
      .getByRole("button", { name: "给这桌菜起名", exact: true })
      .click();
    await ticket.getByText(/小窝萝卜盏/).waitFor();
  } finally {
    await electron.close();
  }
});

test("native Electron opens a real historic nine-grid cell and renders that day's flower card", async (t) => {
  const executablePath = process.env.QQ_TEST_ELECTRON;
  if (!executablePath) {
    t.skip("Set QQ_TEST_ELECTRON for the native desktop check");
    return;
  }
  const cfg = config(1);
  cfg.desktopHome.enabled = true;
  let now = Date.UTC(2026, 0, 1);
  const { runtime, root } = fixture(t, { cfg, clock: () => new Date(now) });
  runtime.initializeRuntime();
  const admin = randomUUID(),
    profile = path.join(root, "electron");
  await mkdir(profile);
  await writeFile(path.join(root, "desktop-home-token"), desktopToken(admin));
  const garden = runtime.home.garden;
  const settings = defaultGardenSettings();
  settings.weather = fixedWeather();
  settings.events.rate = 1;
  for (const [id, event] of Object.entries(settings.events.entries))
    event.weight = Number(id === "old-nine-plot-photo");
  settings.crops.radish.hours = 1;
  garden.initialize(now, settings);
  runtime.syncGaia();
  performGardenAction(
    runtime,
    { kind: "admin", id: "administrator" },
    {
      requestId: randomUUID(),
      action: {
        kind: "plant",
        plot: 1,
        cropId: "radish",
        buyPrice: settings.crops.radish.seedPrice,
      },
    },
  );
  now += DAY + 6 * HOUR;
  runtime.syncGaia();
  const server = createServer({ runtime, token: admin, allowLive: true });
  t.after(() => server.close());
  const port = await server.listen();
  const electron = await _electron.launch({
    executablePath,
    args: [fileURLToPath(new URL("../desktop/home/", import.meta.url))],
    env: {
      ...process.env,
      DESKTOP_HOME_TRIAL_PROFILE: profile,
      DESKTOP_HOME_DATA_ROOT: root,
      DESKTOP_HOME_LIVE_ROOT: "",
      DESKTOP_HOME_PORT: String(port),
    },
  });
  try {
    const door = await electron.firstWindow();
    await door.locator(".door-button").click();
    let panel;
    for (let i = 0; i < 80 && !panel; i++) {
      panel = electron
        .windows()
        .find((value) => value.url().includes("type=panel"));
      if (!panel) await delay(100);
    }
    assert.ok(panel);
    await panel.getByRole("button", { name: "花园", exact: true }).click();
    await panel.getByRole("button", { name: "今日事件", exact: true }).click();
    const ticket = panel.locator("[data-garden-ticket]");
    const grids = ticket.locator(".garden-photo-grid");
    await grids.first().waitFor();
    assert.deepEqual(
      await grids.evaluateAll((list) =>
        list.map((grid) => grid.children.length),
      ),
      [9, 9],
    );
    await grids
      .first()
      .getByRole("button", {
        name: "对照第 1 天第 1 格 · 樱桃小萝卜",
        exact: true,
      })
      .click();
    await ticket
      .getByRole("button", { name: "查看对照花卡", exact: true })
      .click();
    await ticket
      .locator("[data-garden-history-image]")
      .getByRole("img", { name: /樱桃小萝卜/ })
      .waitFor({ timeout: 30000 });
  } finally {
    await electron.close();
  }
});

test("Chromium renders distinct morning and afternoon flower cards with the same frame and no dedicated sticker", async (t) => {
  let now = Date.UTC(2026, 0, 1);
  const { runtime } = fixture(t, {
    cfg: config(1),
    clock: () => new Date(now),
  });
  runtime.initializeRuntime();
  const garden = runtime.home.garden;
  const settings = defaultGardenSettings();
  settings.weather = fixedWeather("cloud");
  settings.events.rate = 0;
  settings.crops["morning-glory"].hours = 4;
  garden.initialize(now, settings);
  runtime.syncGaia();
  const { plantId } = performGardenAction(
    runtime,
    { kind: "admin", id: "administrator" },
    {
      requestId: randomUUID(),
      action: {
        kind: "plant",
        plot: 1,
        cropId: "morning-glory",
        buyPrice: settings.crops["morning-glory"].seedPrice,
      },
    },
  );
  const executablePath = findScreenshotBrowser();
  const renderAt = async (elapsed) => {
    now = Date.UTC(2026, 0, 1) + elapsed * HOUR;
    runtime.syncGaia();
    const state = garden.observe(now);
    const detail = garden.plantHistory({ plantId }, { publicView: true });
    const card = gardenPlantSnapshot(state, detail, { running: true, now });
    // Keep the visible clock stamp fixed so only the flower's appearance
    // in the card details can make the rendered images different.
    const image = await renderGardenPlantSnapshot(
      { ...card, day: 1, time: "08:00" },
      {
        signal: AbortSignal.timeout(20000),
        executablePath,
      },
    );
    assert.equal(image.subarray(1, 4).toString("ascii"), "PNG");
    return { card, image };
  };
  const morning = await renderAt(8);
  const afternoon = await renderAt(14);
  assert.equal(morning.card.explorer.bloom, "open");
  assert.equal(afternoon.card.explorer.bloom, "rolled");
  assert.notDeepEqual(morning.image, afternoon.image);
});
