/* global document, window */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { saveAstralTopology } from "../src/gaia/astral-topology.mjs";
import { installWorldPack } from "../src/gaia/world-packs.mjs";
import {
  astralCurrentPublicIsland,
  savePublicBlueprint,
} from "../src/gaia/astral-world.mjs";
import { homeSceneView } from "../src/home/scene-view.mjs";
import { assertHomeSceneMedia } from "../src/home/scene-media.mjs";
import { homeDefinitions } from "../src/tools/home.mjs";
import { mediaLease } from "../src/tools/media-lease.mjs";
import { MediaAssetStore } from "../src/multimodal/asset-store.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { context, config, fixture } from "./helpers.mjs";
import { astralDesignGuide } from "../public/home-space/astral-blueprint.mjs";
import { loadAstralContent } from "../src/gaia/astral-content.mjs";
import { createServer } from "../src/server.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { HOUR, defaultGardenSettings } from "../src/home/garden-rules.mjs";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);

function setup(t, count = 2, clock) {
  const cfg = config(count);
  cfg.gaia = { avatarRoles: cfg.agents.map(({ id }) => id) };
  for (const a of cfg.agents) {
    a.home.enabled = true;
    a.home.publishing = true;
    a.home.sceneView.enabled = true;
    a.subject.enabled = true;
    a.tools.push(
      ...GAIA_TOOLS,
      "room_scene_view",
      "media_list",
      "sticker_read",
    );
  }
  const f = fixture(t, { cfg, clock });
  f.runtime.media = new MediaAssetStore(path.join(f.root, "media"));
  f.runtime.initializeRuntime();
  const world = f.runtime.gaia.worldFor("agent-0");
  for (const id of cfg.gaia.avatarRoles.slice(1)) f.runtime.gaia.worldFor(id);
  const ctx = context(f.runtime, "agent-0");
  return { ...f, world, ctx };
}

async function act({ runtime, ctx }, action, target) {
  const view = await runtime.callTool(ctx, "gaia_observe", {});
  const command = view.availableActions.find(
    (entry) => entry.action === action && (!target || entry.target === target),
  );
  assert.ok(command, action + " " + (target ?? ""));
  const result = await runtime.callTool(ctx, "gaia_act", {
    ...command,
    requestId: randomUUID(),
  });
  assert.equal(result.status, "succeeded");
  return result;
}

function newIsland(runtime, name) {
  return saveAstralTopology(runtime, {
    action: "create-island",
    from: "garden",
    name,
    requestId: randomUUID(),
  }).placeId;
}

const args = { type: "current", style: "astral" };
const image = (result) => JSON.parse(result.content[0].text);

test("publishing the pixel market drives the live scene and the current-island PNG", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const noon = new Date("2026-06-15T12:00:00.000Z");
  let now = +noon - 8 * HOUR;
  const f = setup(t, 5, () => new Date(now));
  const garden = defaultGardenSettings();
  garden.weather.fallback = "sun";
  for (const [id, entry] of Object.entries(garden.weather.entries))
    entry.enabled = id === "sun";
  f.runtime.home.garden.initialize(f.runtime.now(), garden);
  const placeId = newIsland(f.runtime, "潮汐市集");
  const blueprint = loadAstralContent().blueprints.get("tide-market");
  f.world.db
    .prepare(
      "INSERT INTO entities(id,place_id,kind,version,state) VALUES('sample-craft',?,'item',1,'{}')",
    )
    .run(placeId);
  f.world.db.exec(
    "INSERT INTO society_items(id,placement,item_type,use_limit,portable) VALUES('sample-craft','public','craft',2,0)",
  );
  const token = "test-admin-token-placeholder";
  const app = createServer({ runtime: f.runtime, token });
  const base = "http://127.0.0.1:" + (await app.listen());
  t.after(() => app.close());
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  now = +noon;
  for (const { id } of f.runtime.config.agents)
    await act({ ...f, ctx: context(f.runtime, id) }, "move", placeId);
  const page = await browser.newPage({
    viewport: { width: 1600, height: 1000 },
    reducedMotion: "reduce",
  });
  await page.clock.setFixedTime(noon);
  await page.addInitScript(
    (value) => window.sessionStorage.setItem("qq-unified-token", value),
    token,
  );
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(() => {
    if (errors.length) t.diagnostic(errors.join("\n"));
  });
  page.setDefaultTimeout(8000);
  const bad = structuredClone(blueprint);
  bad.objects.find(({ id }) => id === "paw").at = [9, 0];
  const update = (draft) =>
    fetch(base + "/api/gaia/astral-blueprint", {
      method: "PUT",
      headers: { "x-admin-token": token, "content-type": "application/json" },
      body: JSON.stringify({
        placeId,
        expectedRevision: 0,
        requestId: randomUUID(),
        blueprint: draft,
      }),
    });
  const rejected = await update(bad);
  assert.equal(rejected.status, 400);
  assert.equal((await rejected.json()).layout.ok, false);
  const marketUrl = base + "/home-space/#place/" + encodeURIComponent(placeId);
  await page.goto(marketUrl);
  const launcher = page.locator("[data-astral-design-trigger]");
  const loadTemplate = page.getByRole("button", {
    name: "载入内置样板：潮汐市集",
  });
  const editor = page.locator(".astral-design");
  const field = page.getByRole("textbox", { name: "星屿图纸 JSON" });
  const templateUrl = /astral-blueprint-templates\?id=tide-market$/;
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    const gate = Promise.withResolvers();
    window.releaseAstralTemplate = gate.resolve;
    window.fetch = async (url, options) => {
      if (
        typeof url !== "string" ||
        !url.endsWith("astral-blueprint-templates?id=tide-market")
      )
        return fetch(url, options);
      // Deliver the original response after the editor has closed.
      window.fetch = fetch;
      const response = await fetch(url, { ...options, signal: undefined });
      await gate.promise;
      return response;
    };
  });
  await launcher.click();
  const previousField = await field.elementHandle();
  const requested = page.waitForResponse(templateUrl);
  await loadTemplate.click();
  assert.equal((await requested).status(), 200);
  await editor.getByRole("button", { name: "关闭", exact: true }).click();
  await page.goto(base + "/home-space/#place/living");
  await page.getByRole("heading", { name: "公共客厅", exact: true }).waitFor();
  await launcher.click();
  await field.fill("另一个场所的草稿");
  await page.evaluate(() => window.releaseAstralTemplate());
  assert.equal(await field.inputValue(), "另一个场所的草稿");
  assert.equal(await previousField.evaluate((node) => node.value), "");
  page.once("dialog", (prompt) => prompt.accept());
  await editor.getByRole("button", { name: "关闭", exact: true }).click();

  await page.goto(marketUrl);
  await launcher.click();
  await field.fill(JSON.stringify(bad));
  await page.getByRole("button", { name: "预览图纸" }).click();
  await page.getByText(/受影响的格子.*\(9, 0\)/).waitFor();
  await page
    .locator('.astral-design-preview [data-kind="blocked"] [data-cell="9,0"]')
    .waitFor();
  await loadTemplate.click();
  await editor.getByText("预览已更新。", { exact: true }).waitFor();
  await page.locator(".astral-design-preview canvas").waitFor();
  assert.deepEqual(JSON.parse(await field.inputValue()), blueprint);
  assert.equal(
    astralCurrentPublicIsland(f.runtime, f.ctx.agentId).place.blueprintRevision,
    0,
  );
  await editor.getByRole("button", { name: "重新读取当前版本" }).click();
  await editor.getByText("已恢复当前已保存的图纸。", { exact: true }).waitFor();
  assert.equal(await field.inputValue(), "");
  await loadTemplate.click();
  await editor.getByText("预览已更新。", { exact: true }).waitFor();
  await page.getByRole("button", { name: "保存图纸" }).click();
  const canvas = page.locator("#astral-place .astral-stage canvas");
  await page.waitForFunction(
    () => document.querySelector("#astral-place canvas")?.width === 960,
  );
  assert.equal(await canvas.evaluate((node) => node.height), 576);
  const diy = page.locator(".astral-diy-panel");
  await diy.getByText("岛屿布置", { exact: true }).click();
  await diy.getByRole("button", { name: "朝海长椅" }).click();
  await diy.getByText("预览就绪。").waitFor();
  await page
    .locator('.astral-tile-overlay[data-kind="candidate"] span')
    .first()
    .waitFor();
  const selected = page.locator(
    '.astral-tile-overlay[data-kind="selected"] [data-cell]',
  );
  assert.equal(await selected.getAttribute("data-cell"), "2,8");
  const competitor = await fetch(base + "/api/gaia/astral-diy", {
    method: "POST",
    headers: { "x-admin-token": token, "content-type": "application/json" },
    body: JSON.stringify({
      placeId,
      command: {
        action: "astral.diy",
        operation: "place",
        kind: "warm-lamp",
        at: [2, 8],
        expectedRevision: 1,
        requestId: randomUUID(),
      },
    }),
  });
  const otherPlacement = await competitor.json();
  assert.equal(otherPlacement.status, "succeeded");
  assert.deepEqual(otherPlacement.at, [2, 8]);
  const renamePalette = async (before, after) => {
    const latest = astralCurrentPublicIsland(f.runtime, f.ctx.agentId).place;
    const drawing = structuredClone(latest.blueprint);
    drawing.palette.find(({ id }) => id === before).id = after;
    const { blueprintRevision } = savePublicBlueprint(f.runtime, {
      placeId,
      expectedRevision: latest.blueprintRevision,
      requestId: randomUUID(),
      blueprint: drawing,
    });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    return blueprintRevision;
  };
  await renamePalette("wood", "wood-local");
  await diy.getByText(/图纸已变化，草稿仍保留/).waitFor();
  assert.equal(
    await diy.getByRole("button", { name: "发布布置" }).isEnabled(),
    false,
  );
  const repreview = page.waitForResponse(
    (response) =>
      response.url() === base + "/api/gaia/astral-diy" &&
      response.request().method() === "POST",
  );
  await diy.getByRole("button", { name: "用当前图纸重新预览" }).click();
  const revised = await repreview;
  const { command: revisedCommand } = revised.request().postDataJSON();
  assert.equal(revisedCommand.at, "sea");
  assert.equal(revisedCommand.expectedRevision, 3);
  assert.equal((await revised.json()).status, "preview");
  await diy.getByText("预览就绪。").waitFor();
  const recommended = await selected.getAttribute("data-cell");
  assert.notEqual(recommended, "2,8");
  await diy.getByRole("button", { name: "发布布置" }).click();
  await page.waitForFunction(
    () => !document.querySelector(".astral-diy-panel").open,
  );
  await diy.getByText("岛屿布置", { exact: true }).click();
  await diy.getByRole("button", { name: "自绘店招与小旗" }).click();
  await diy.getByLabel("插槽").selectOption("shop.sign:seed-shop");
  await diy.getByRole("button", { name: "颜色 f", exact: true }).click();
  const pixel = diy.getByRole("button", {
    name: "第 1 列，第 1 行",
    exact: true,
  });
  await pixel.click();
  const color = await pixel.evaluate((cell) => cell.style.backgroundColor);
  await renamePalette("wood-dark", "wood-dark-local");
  await diy.getByText(/图纸已变化，草稿仍保留/).waitFor();
  assert.equal(
    await pixel.evaluate((cell) => cell.style.backgroundColor),
    color,
  );
  await diy.getByRole("button", { name: "预览画稿" }).click();
  await diy.getByText("预览就绪。").waitFor();
  await diy.getByRole("button", { name: "发布布置" }).click();
  await page.waitForFunction(
    () => !document.querySelector(".astral-diy-panel").open,
  );
  const revision = await renamePalette("gold", "gold-local");
  const placed = astralCurrentPublicIsland(f.runtime, f.ctx.agentId).place;
  assert.equal(placed.blueprintRevision, 7);
  assert.equal(placed.blueprintRevision, revision);
  const bench = placed.blueprint.objects.find(
    ({ ref }) => ref === "diy-sea-bench",
  );
  assert.equal(bench.at.join(","), recommended);
  assert.deepEqual(
    placed.blueprint.objects.find(({ id }) => id === otherPlacement.target).at,
    [2, 8],
  );
  const board = placed.surfaces.find(({ id }) => id === "shop.sign:seed-shop");
  assert.equal(board.pixels[0], "f.......");
  await page.reload();
  await canvas.waitFor();
  const scene = page.locator("#astral-place .astral-pixel-scene");
  await scene.locator("[data-npc-id='seed-keeper']").click();
  const card = page.locator(".astral-npc-card");
  await card.getByText("营业中 · 潮汐市集", { exact: true }).waitFor();
  await canvas.evaluate((node) => (node.dataset.fixtureCanvas = "same-node"));
  await card.getByRole("button", { name: "留一包" }).click();
  await card.getByText("蓝雨绣球 · 已留货").waitFor();
  assert.equal(await canvas.getAttribute("data-fixture-canvas"), "same-node");
  await card.getByRole("button", { name: "取预留" }).click();
  await card.getByText("蓝雨绣球 · 已结清").waitFor();
  await card.getByRole("button", { name: "关闭常驻角色卡" }).click();
  const facility = scene.getByRole("button", { name: "手作台" });
  await facility.locator("use").waitFor();
  await facility.click();
  await page.getByRole("heading", { name: "手作台" }).waitFor();
  await page.getByRole("button", { name: "返回当前场景" }).click();
  const people = scene.locator("[data-resident-id]");
  assert.equal(await people.count(), 5);
  for (const person of await people.all()) {
    const name = await person.getAttribute("aria-label");
    await person.click();
    await page.getByRole("button", { name: "取消点名 " + name }).waitFor();
    await page.getByRole("button", { name: "关闭现场对话" }).click();
  }
  assert.ok(
    (await people.nth(4).evaluate((node) => parseFloat(node.style.top))) >
      (await people.nth(0).evaluate((node) => parseFloat(node.style.top))),
  );
  const stagePixels = await scene.screenshot();
  const readPixels = (node) =>
    [
      [0, 0],
      [1, 0],
      [2, 2],
      [300, 205],
      [430, 153],
    ].map(([x, y]) =>
      Array.from(node.getContext("2d").getImageData(x, y, 1, 1).data),
    );
  const basePixels = await canvas.evaluate(readPixels);
  const diyPixels = (node, { benchAt, signAt }) =>
    [
      [benchAt[0] * 16 + 2, benchAt[1] * 16 + 4],
      [signAt[0] * 16 - 8, signAt[1] * 16 - 11],
    ].map(([x, y]) =>
      Array.from(node.getContext("2d").getImageData(3 * x, 3 * y, 3, 3).data),
    );
  const sampleAt = { benchAt: bench.at, signAt: board.at };
  const liveDiyPixels = await canvas.evaluate(diyPixels, sampleAt);
  assert.ok(
    liveDiyPixels.every((sample) =>
      sample.every((channel, i) => channel === sample[i % 4]),
    ),
  );
  const facilityPixels = (node) =>
    Array.from(node.getContext("2d").getImageData(35, 495, 70, 49).data);
  const baseFacilityPixels = await canvas.evaluate(facilityPixels);
  assert.deepEqual(basePixels[0], basePixels[2]);
  assert.equal(basePixels[0][3], 255);
  await page.setViewportSize({ width: 1280, height: 880 });
  await page.waitForFunction(
    () => document.querySelector("#astral-place canvas")?.width === 640,
  );
  const mobile = await browser.newPage({
    viewport: { width: 375, height: 812 },
    deviceScaleFactor: 2,
  });
  const night = new Date("2026-06-15T22:00:00.000Z");
  await mobile.clock.setFixedTime(night);
  mobile.setDefaultTimeout(8000);
  await mobile.addInitScript(
    (value) => window.sessionStorage.setItem("qq-unified-token", value),
    token,
  );
  await mobile.goto(page.url());
  const small = mobile.locator("#astral-place .astral-stage canvas");
  const bounds = await small.boundingBox();
  assert.ok(bounds.width <= 375 && bounds.width >= 280);
  assert.equal(await small.evaluate((node) => node.width), bounds.width * 2);
  assert.equal(
    await mobile.evaluate(() => document.documentElement.scrollWidth),
    375,
  );
  await mobile.setViewportSize({ width: 320, height: 812 });
  await mobile.waitForFunction(() => {
    const node = document.querySelector("#astral-place .astral-pixel-scene");
    return (
      node &&
      node.parentElement.clientWidth < 320 &&
      node.getBoundingClientRect().width === node.parentElement.clientWidth
    );
  });

  const shot = await f.runtime.callTool(f.ctx, "room_scene_view", {
    ...args,
    viewport: "mobile",
  });
  assert.equal(image(shot).imageAvailable, true);
  assert.deepEqual(image(shot).place.facilities, [
    { id: "sample-craft", kind: "craft", label: "手作台" },
  ]);
  assert.equal(image(shot).place.blueprint, undefined);
  assert.equal(image(shot).place.blueprintRevision, revision);
  const receiptBytes = Buffer.byteLength(shot.content[0].text);
  assert.ok(receiptBytes < 4000);
  t.diagnostic(`pixel photo receipt: ${receiptBytes} UTF-8 bytes`);
  const data = shot.content[1].data;
  const captured = Buffer.from(data, "base64");
  assert.equal(captured.readUInt32BE(16), 960);
  assert.ok(captured.readUInt32BE(20) >= 576);
  now = +night + 3 * HOUR;
  f.runtime.syncGaia();
  const nightShot = await homeSceneView(f.runtime, f.ctx, args);
  assert.equal(image(nightShot).imageAvailable, true);
  const nightPng = Buffer.from(nightShot.content[1].data, "base64");
  assert.notDeepEqual(nightPng, captured);
  assert.equal(nightPng.readUInt32BE(16), 960);
  const directory = process.env.XINGYU_SCREENSHOT_DIR;
  if (directory) {
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "tide-market-photo.png"), captured);
    await writeFile(path.join(directory, "tide-market-night.png"), nightPng);
    await mobile.screenshot({
      path: path.join(directory, "tide-market-mobile.png"),
    });
  }
  const decoder = await browser.newPage();
  await decoder.evaluate(
    async (sources) => {
      for (const source of sources) {
        const png = document.createElement("img");
        png.src = "data:image/png;base64," + source;
        await png.decode();
        const canvas = document.createElement("canvas");
        canvas.width = png.width;
        canvas.height = png.height;
        canvas.getContext("2d").drawImage(png, 0, 0);
        document.body.append(canvas);
      }
    },
    [data, stagePixels.toString("base64")],
  );
  assert.deepEqual(
    await decoder.locator("canvas").first().evaluate(readPixels),
    basePixels,
  );
  assert.deepEqual(
    await decoder.locator("canvas").first().evaluate(diyPixels, sampleAt),
    liveDiyPixels,
  );
  const painted = await decoder
    .locator("canvas")
    .last()
    .evaluate(facilityPixels);
  const photographed = await decoder
    .locator("canvas")
    .first()
    .evaluate(facilityPixels);
  // Subpixel SVG antialiasing differs slightly between the two page origins.
  // Both must paint the same recognizable silhouette over the bare sea tile.
  const isPainted = (sample, i) =>
    Math.abs(sample[i] - baseFacilityPixels[i]) +
      Math.abs(sample[i + 1] - baseFacilityPixels[i + 1]) +
      Math.abs(sample[i + 2] - baseFacilityPixels[i + 2]) >
    20;
  let combined = 0,
    overlap = 0;
  for (let i = 0; i < painted.length; i += 4) {
    const live = isPainted(painted, i),
      photo = isPainted(photographed, i);
    if (live || photo) combined++;
    if (live && photo) overlap++;
  }
  assert.ok(
    combined > 100 && overlap / combined > 0.85,
    `facility overlap ${overlap}/${combined}`,
  );
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const observed = await f.runtime.callTool(f.ctx, "gaia_observe", {
    detail: "full",
  });
  const moved = await f.runtime.callTool(f.ctx, "gaia_act", {
    action: "move",
    target: "避雨茶摊",
    expectedVersion: observed.avatar.version,
    requestId: randomUUID(),
  });
  assert.equal(moved.status, "succeeded");
  const located = await f.runtime.callTool(f.ctx, "gaia_observe", {});
  assert.equal(located.here.anchor, "tea-stall");
  f.world.publishResidentSpeech(f.world.residentPresence("agent-0"), {
    requestId: randomUUID(),
    text: "我已经到茶摊了。",
  });
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  const moving = page.locator(".astral-pixel-scene[data-astral-moving]");
  await moving.waitFor();
  await scene
    .locator(".astral-pixel-bubbles")
    .getByText("我已经到茶摊了。")
    .waitFor();
  await moving.waitFor({ state: "detached" });
  assert.equal(await canvas.getAttribute("data-fixture-canvas"), "same-node");
  saveAstralTopology(f.runtime, {
    action: "connect",
    from: placeId,
    to: "garden",
    requestId: randomUUID(),
    route: { kind: "boardwalk", fromAnchorId: "pier" },
  });
  await page.locator("[data-astral-design-trigger]").click();
  page.once("dialog", (confirm) => confirm.accept());
  await page.getByRole("button", { name: "清除图纸" }).click();
  await page.getByText("航路仍引用锚点「pier」。请保留该锚点。").waitFor();
  await page.getByRole("dialog").getByRole("button", { name: "关闭" }).click();
  await page.evaluate(
    async ({ token, placeId }) => {
      const projection = await fetch("/api/gaia/astral-world", {
        headers: { "x-admin-token": token },
      }).then((response) => response.json());
      const place = projection.places.find(({ id }) => id === placeId);
      // Both merchants use the same tea stall anchor on rainy afternoons.
      const npcs = place.npcs
        .filter(({ offer }) => offer)
        .map((npc) => ({
          ...npc,
          at: [13, 4],
          state: "trade",
          anchor: "tea-stall",
        }));
      const { updateAstralSceneActivity } =
        await import("/home-space/astral-scene.mjs");
      updateAstralSceneActivity(
        document.querySelector("#astral-place .astral-pixel-scene"),
        {
          ...place,
          weather: "drizzle",
          npcs,
        },
      );
    },
    { token, placeId },
  );
  const seed = scene.locator("[data-npc-id='seed-keeper']");
  const pastry = scene.locator("[data-npc-id='pastry-chef']");
  assert.notEqual(
    await seed.evaluate((node) => node.style.left),
    await pastry.evaluate((node) => node.style.left),
  );
  for (const [hotspot, label] of [
    [seed, "花籽杂货铺掌柜"],
    [pastry, "暖炉点心师"],
  ]) {
    await hotspot.click();
    await card.getByText(label, { exact: true }).waitFor();
    await card.getByRole("button", { name: "关闭常驻角色卡" }).click();
  }
  await diy.getByText("岛屿布置", { exact: true }).click();
  await diy.getByRole("button", { name: "暖光路灯" }).click();
  await diy.getByText("预览就绪。").waitFor();
  await diy.getByRole("button", { name: "发布布置" }).click();
  await page.waitForFunction(
    () => !document.querySelector(".astral-diy-panel").open,
  );
  const lamp = astralCurrentPublicIsland(
    f.runtime,
    f.ctx.agentId,
  ).place.blueprint.objects.find(({ ref }) => ref === "diy-warm-lamp");
  await diy.getByText("岛屿布置", { exact: true }).click();
  await diy.getByLabel("已摆放的摆件").selectOption(lamp.id);
  const movePreview = page.waitForRequest(
    (request) =>
      request.url().endsWith("/api/gaia/astral-diy") &&
      request.postDataJSON().command.operation === "move",
  );
  await diy.getByRole("button", { name: "挪动", exact: true }).click();
  assert.equal((await movePreview).postDataJSON().command.at, "path");
  await diy.getByText("预览就绪。").waitFor();
  assert.deepEqual(errors, []);
});

test("current island photos are local at capture and remain shareable as historical photos", async (t) => {
  const f = setup(t);
  const placeId = newIsland(f.runtime, "星砂岛");
  newIsland(f.runtime, "不在本地的岛");
  savePublicBlueprint(f.runtime, {
    placeId,
    expectedRevision: 0,
    requestId: randomUUID(),
    blueprint: astralDesignGuide.example,
  });
  await assert.rejects(
    homeSceneView(f.runtime, f.ctx, args),
    /HOME_SOURCE_DENIED/,
  );
  await act(f, "move", placeId);

  const capture = await homeSceneView(
    f.runtime,
    f.ctx,
    args,
    async (snapshot) => {
      assert.deepEqual(
        snapshot.place.residents.map(({ id }) => id),
        ["agent-0"],
      );
      assert.deepEqual(snapshot.place.blueprint, astralDesignGuide.example);
      assert.equal(snapshot.place.facilities.length, 0);
      assert.doesNotMatch(JSON.stringify(snapshot), /不在本地的岛|roomContent/);
      return png;
    },
  );
  const authorized = image(capture);
  assert.equal(authorized.place.id, placeId);
  assert.equal(authorized.place.blueprint, undefined);
  assert.equal(
    authorized.placePath,
    "/home-space/#place/" + encodeURIComponent(placeId),
  );
  assert.equal(capture[mediaLease](), true);
  const meta = f.runtime.media.metadata(f.ctx.agentId, authorized.mediaId);
  assert.equal(meta.homeScene.placeType, "current");
  assert.equal(meta.homeScene.islandSource.placeId, placeId);
  assert.equal(meta.homeScene.layoutRevision, 1);
  assert.equal(meta.homeScene.tagline, null);
  await act(f, "move", "garden");
  assert.equal(capture[mediaLease](), false);
  const read = await f.runtime.callTool(f.ctx, "sticker_read", {
    mediaId: authorized.mediaId,
  });
  assert.equal(read[mediaLease](), true);
  assert.equal(
    (
      await f.runtime.callTool(f.ctx, "qq_send", {
        requestId: "island-photo",
        mediaId: authorized.mediaId,
      })
    ).status,
    "sent",
  );
  f.world.db
    .prepare("UPDATE places SET access='private' WHERE id=?")
    .run(placeId);
  assert.equal(read[mediaLease](), false);
  await assert.rejects(
    f.runtime.callTool(f.ctx, "sticker_read", { mediaId: authorized.mediaId }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.equal(
    (
      await f.runtime.callTool(f.ctx, "qq_send", {
        requestId: "ordinary-after-island",
        text: "收到",
      })
    ).status,
    "sent",
  );
});

test("current island selection normalizes the legacy style while keeping local authorization", async (t) => {
  const f = setup(t);
  const schema = homeDefinitions.room_scene_view[1];
  assert.match(schema.shape.viewport.description, /960/);
  assert.equal(schema.safeParse({ ...args, placeId: "garden" }).success, false);
  assert.equal(schema.safeParse({ ...args, style: "paper" }).success, true);
  assert.equal(
    schema.safeParse({ ...args, style: "paper", page: 2 }).success,
    false,
  );
  assert.equal(schema.safeParse({ ...args, page: 2 }).success, false);
  const placeId = newIsland(f.runtime, "星砂岛");
  await act(f, "move", placeId);
  const result = await homeSceneView(
    f.runtime,
    f.ctx,
    { ...args, style: "paper" },
    async (scene) => {
      assert.equal(scene.style, "astral");
      assert.equal(scene.place.id, placeId);
      return png;
    },
  );
  const photo = result.content ? JSON.parse(result.content[0].text) : result;
  assert.equal(photo.imageAvailable, true);
  assert.equal(photo.style, "astral");
  assert.equal(photo.requestedStyle, "paper");
  assert.match(photo.notice, /style=paper.*星屿/);
  assert.equal(photo.mediaId, undefined);
});

test("leaving and returning to the same island while the renderer runs invalidates the capture", async (t) => {
  const f = setup(t);
  const placeId = newIsland(f.runtime, "星砂岛");
  await act(f, "move", placeId);
  await assert.rejects(
    homeSceneView(f.runtime, f.ctx, args, async () => {
      await act(f, "move", "garden");
      await act(f, "move", placeId);
      return png;
    }),
    /HOME_REVISION_CONFLICT/,
  );
});

test("a world-pack-built public venue has the same local capture path", async (t) => {
  const f = setup(t);
  const pack = JSON.parse(
    await readFile(new URL("../src/gaia/packs/rose.json", import.meta.url)),
  );
  installWorldPack(f.world, pack);
  const proposed = await act(f, "construct.propose");
  const peer = { ...f, ctx: context(f.runtime, "agent-1") };
  await act(f, "construct.vote", proposed.target);
  await act(peer, "construct.vote", proposed.target);
  const view = await f.runtime.callTool(f.ctx, "gaia_observe", {});
  const venue = view.exits.find(({ id }) => id.startsWith("pack-space:"));
  assert.ok(venue);
  await act(f, "move", venue.id);
  const result = image(
    await homeSceneView(f.runtime, f.ctx, args, async () => png),
  );
  assert.equal(result.place.id, venue.id);
  assert.equal(result.place.name, venue.label);
});

test("putting identical PNG bytes retains every island restriction even with a common room photo", async (t) => {
  const f = setup(t);
  let now = f.runtime.now();
  f.runtime.clock = () => new Date(now);
  const first = newIsland(f.runtime, "第一岛");
  const second = newIsland(f.runtime, "第二岛");
  await act(f, "move", first);
  const atFirst = image(
    await homeSceneView(f.runtime, f.ctx, args, async () => png),
  );
  await act(f, "move", "garden");
  await act(f, "move", second);
  now += 6000;
  const atSecond = image(
    await homeSceneView(f.runtime, f.ctx, args, async () => png),
  );
  now += 6000;
  const hall = image(
    await homeSceneView(f.runtime, f.ctx, { type: "hall" }, async () => png),
  );
  assert.equal(atFirst.mediaId, atSecond.mediaId);
  assert.equal(atFirst.mediaId, hall.mediaId);
  const meta = f.runtime.media.metadata(f.ctx.agentId, hall.mediaId);
  assert.equal(meta.homeScene.placeType, "hall");
  const subject = context(f.runtime, f.ctx.agentId, "@subject");
  const initial = await f.runtime.executeTool(subject, "room_read", {});
  const generation = initial.identityGeneration;
  await f.runtime.executeTool(subject, "room_publish", {
    identityGeneration: generation,
    requestId: "island-metadata-door-sign",
    slot: "tagline",
    expectedItemRevision: 0,
    title: "门牌",
    body: "星屿合成门牌",
    source: "original-text",
  });
  now += 6000;
  const own = image(
    await homeSceneView(f.runtime, f.ctx, { type: "room" }, async () => png),
  );
  assert.equal(own.mediaId, hall.mediaId);
  const merged = f.runtime.media.metadata(f.ctx.agentId, own.mediaId);
  assert.ok(merged.homeScene.tagline);
  assert.deepEqual(
    merged.homeScene.islandSources,
    meta.homeScene.islandSources,
  );

  assert.deepEqual(
    meta.homeScene.islandSources.map(({ placeId }) => placeId),
    [first, second],
  );
  const read = await f.runtime.callTool(f.ctx, "sticker_read", {
    mediaId: hall.mediaId,
  });
  assert.equal(read[mediaLease](), true);
  f.world.db
    .prepare("UPDATE places SET access='private' WHERE id=?")
    .run(first);
  assert.equal(read[mediaLease](), false);
  assert.throws(
    () => assertHomeSceneMedia(f.runtime, f.ctx, merged, { sharing: true }),
    /HOME_SOURCE_DENIED/,
  );
  f.world.db.prepare("UPDATE places SET access='public' WHERE id=?").run(first);
  assert.equal(read[mediaLease](), true);
  await f.runtime.executeTool(subject, "room_read", {});
  await f.runtime.executeTool(subject, "room_retract", {
    identityGeneration: generation,
    requestId: "island-metadata-withdraw-sign",
    slot: "tagline",
    expectedItemRevision: 1,
  });
  assert.equal(read[mediaLease](), false);
});
