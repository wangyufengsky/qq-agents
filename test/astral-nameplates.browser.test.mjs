/* global document */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { createServer } from "../src/server.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { config, context, fixture } from "./helpers.mjs";

test("Astral rooms persist private door modes and render live nameplates, with non-Gaia rooms in the archive", async (t) => {
  let executablePath = process.env.CHROME_PATH;
  if (!executablePath) {
    try {
      executablePath = findScreenshotBrowser();
    } catch {
      t.skip("local Chromium unavailable");
      return;
    }
  }
  const cfg = config(3);
  cfg.gaia = { avatarRoles: ["agent-0", "agent-1"] };
  for (const agent of cfg.agents) {
    agent.subject.enabled = true;
    agent.home = { enabled: true, publishing: true, maxWritesPerDay: 20 };
  }
  const { runtime } = fixture(t, { cfg });
  runtime.syncGaia();
  runtime.gaia.worldFor("agent-0");

  const owner = "agent-1";
  const world = runtime.gaia.worldFor(owner);
  const roomId = world.db
    .prepare("SELECT room_id FROM avatars WHERE agent_id=?")
    .get(owner).room_id;
  for (const target of ["hall", roomId]) {
    const move = world
      .observe(owner)
      .availableActions.find(
        (entry) => entry.action === "move" && entry.target === target,
      );
    assert.equal(
      world.act(owner, { ...move, requestId: "room-nameplate-" + target })
        .status,
      "succeeded",
    );
  }
  const legacyOwner = "agent-2";
  const legacyRoomId = "home-room:" + legacyOwner;
  const ctx = context(runtime, owner, "@subject");
  const call = (name, args = {}) => runtime.executeTool(ctx, name, args);
  let operation = 0;
  async function change(kind, slot, args = {}) {
    const room = await call("room_read");
    return call("room_" + kind, {
      identityGeneration: room.identityGeneration,
      expectedItemRevision: room.items.find((item) => item.slot === slot)
        .itemRevision,
      requestId: "astral-display-" + ++operation,
      slot,
      ...args,
    });
  }
  const long = "门牌长句保持原文。".repeat(8);
  const memberText = "晨光书房";
  const intro = "这是一条合成的私房介绍。";
  const publish = (slot, body) =>
    change("publish", slot, {
      title: "合成验收文字",
      body,
      source: "original-text",
    });
  await publish("tagline", long);
  await publish("intro", intro);
  const member = context(runtime, "agent-0", "@subject");
  const memberRoom = await runtime.executeTool(member, "room_read", {});
  await runtime.executeTool(member, "room_publish", {
    identityGeneration: memberRoom.identityGeneration,
    expectedItemRevision: 0,
    requestId: "astral-member-display-fixture",
    slot: "tagline",
    title: "另一块验收门牌",
    body: memberText,
    source: "original-text",
  });

  const token = "test-admin-token-placeholder";
  const server = createServer({ runtime, token });
  const origin = "http://127.0.0.1:" + (await server.listen());
  t.after(() => server.close());
  const worldEndpoint = origin + "/api/gaia/astral-world";
  const home = origin + "/home-space/";
  const roomHash = "#place/" + encodeURIComponent(roomId);
  assert.equal((await fetch(worldEndpoint)).status, 401);
  const result = await fetch(worldEndpoint, {
    headers: { "x-admin-token": token },
  });
  assert.equal(result.status, 200);
  const { places, edges, homeRooms } = await result.json();
  assert.ok(places.some(({ ownerAgentId }) => ownerAgentId === "agent-0"));
  assert.equal(places.find(({ id }) => id === roomId).privateDoorMode, "open");
  assert.equal(
    homeRooms.find(({ id }) => id === legacyRoomId).ownerAgentId,
    legacyOwner,
  );
  assert.equal(
    Object.hasOwn(
      homeRooms.find(({ id }) => id === legacyRoomId),
      "privateDoorMode",
    ),
    false,
  );
  assert.ok(
    places.every(
      ({ id, ownerAgentId, residents }) =>
        id !== legacyRoomId &&
        ownerAgentId !== legacyOwner &&
        residents.every(({ id }) => id !== legacyOwner),
    ),
  );
  assert.ok(
    edges.every(({ from, to }) => from !== legacyRoomId && to !== legacyRoomId),
  );

  const browser = await chromium.launch({
    executablePath,
    headless: true,
  });
  t.after(() => browser.close());
  const errors = [];
  async function openPage(hash) {
    const page = await browser.newPage({
      viewport: { width: 375, height: 950 },
    });
    page.setDefaultTimeout(8000);
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript(
      (credential) => sessionStorage.setItem("qq-unified-token", credential),
      token,
    );
    await page.clock.install();
    await page.goto(home + hash);
    return page;
  }

  const hall = await openPage("#hall");
  await hall.waitForURL(home + "?page=1#place/hall");
  const room = await openPage("#room/" + owner);
  await room.waitForURL(home + roomHash);
  const legacy = await openPage("#room/" + legacyOwner);
  await legacy.waitForURL(origin + "/?view=atlas&agentId=" + legacyOwner);
  assert.equal(
    await legacy.getByRole("group", { name: "私房门牌" }).count(),
    0,
  );
  await legacy.close();
  const ownerName = runtime.agent(owner).name;
  const roomTitle = ownerName + "的房间";
  await room
    .locator("#astral-place")
    .getByRole("heading", { name: roomTitle })
    .waitFor();
  const ownerProfile = room.locator("#astral-place").getByRole("link", {
    name: "档案",
    exact: true,
  });
  assert.equal(
    await ownerProfile.getAttribute("href"),
    "/?view=atlas&agentId=" + owner,
  );
  assert.equal(
    await room.getByRole("button", { name: "打开现场对话" }).count(),
    1,
  );
  const doorEndpoint = origin + "/api/gaia/private-room-door";
  const doorHeaders = {
    "x-admin-token": token,
    "Content-Type": "application/json",
  };
  assert.equal(
    (
      await fetch(doorEndpoint, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          placeId: roomId,
          requestId: "unauthorized",
          mode: "dnd",
        }),
      })
    ).status,
    401,
  );
  const nonGaia = await fetch(doorEndpoint, {
    method: "PUT",
    headers: doorHeaders,
    body: JSON.stringify({
      placeId: legacyRoomId,
      requestId: "legacy-door",
      mode: "knock",
    }),
  });
  assert.equal(nonGaia.ok, false);
  const doorGroup = room.getByRole("group", { name: "私房门牌" });
  for (const [label, mode] of [
    ["需敲门", "knock"],
    ["勿扰", "dnd"],
    ["随时欢迎", "open"],
  ]) {
    const updated = room.waitForResponse(
      (response) => response.url() === doorEndpoint,
    );
    const button = doorGroup.getByRole("button", { name: label, exact: true });
    await button.click();
    assert.equal((await (await updated).json()).status, "succeeded");
    await doorGroup
      .getByRole("button", { name: label, exact: true, pressed: true })
      .waitFor();
    assert.equal(world.privateRoom(roomId).mode, mode);
  }
  await room.reload();
  await doorGroup
    .getByRole("button", { name: "随时欢迎", exact: true, pressed: true })
    .waitFor();
  const hallSign = '#astral-place [data-instance="sign-agent-1"]';
  const roomSign = '#astral-place [data-instance="nameplate"]';
  const screens = [
    { page: hall, sign: hallSign, layout: () => runtime.home.read("hall") },
    {
      page: room,
      sign: roomSign,
      layout: () => runtime.home.read("room", owner),
    },
  ];
  const tagline = (page, sign) =>
    page.locator(sign).locator("title[data-astral-tagline]");

  async function checkTagline(page, sign, expected) {
    const nameplate = page.locator(sign);
    await nameplate.waitFor();
    if (expected) {
      const text = nameplate.locator("text").filter({ hasText: expected });
      await text.waitFor();
      assert.equal(await text.textContent(), expected);
      assert.equal(await tagline(page, sign).textContent(), expected);
    } else {
      await tagline(page, sign).waitFor({ state: "detached" });
    }
  }
  const output = process.env.XINGYU_SCREENSHOT_DIR;
  if (output) await mkdir(output, { recursive: true });
  for (const width of [375, 390, 1440]) {
    for (const { page, sign } of screens) {
      await page.setViewportSize({ width, height: 950 });
      await checkTagline(page, sign, long);
      assert.ok(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth + 1,
        ),
      );
    }
    if (width === 375 && output) {
      await hall.screenshot({
        path: path.join(output, "9.3-hall-public-taglines.png"),
        fullPage: true,
      });
      await room.screenshot({
        path: path.join(output, "9.3-gaia-room-public-tagline.png"),
        fullPage: true,
      });
    }
  }
  await checkTagline(
    hall,
    '#astral-place [data-instance="sign-agent-0"]',
    memberText,
  );
  await hall.getByRole("button", { name: "布置空间", exact: true }).click();
  const furniture = hall.getByRole("dialog", { name: "室内布置" });
  const draft = furniture.locator(".astral-furniture-preview svg");
  await draft.waitFor();
  const draftText = await draft.textContent();
  assert.ok(!draftText.includes(memberText) && !draftText.includes(long));
  await furniture
    .getByRole("button", { name: "关闭布置", exact: true })
    .click();

  await room.getByRole("button", { name: "查看介绍卡", exact: true }).click();
  await room
    .getByRole("dialog", { name: "介绍卡" })
    .getByText(intro, { exact: true })
    .waitFor();
  await room.getByRole("button", { name: "返回当前场景", exact: true }).click();
  const map = await openPage("#world");
  await map.locator("#astral-world").waitFor();
  const islandPreviews = map.locator("#astral-plane");
  assert.ok(!(await islandPreviews.textContent()).includes(memberText));
  assert.ok(!(await islandPreviews.textContent()).includes(long));
  assert.equal(
    await map.locator(`[data-place-id="${legacyRoomId}"]`).count(),
    0,
  );
  assert.equal(
    await map
      .locator("#astral-residents")
      .getByText(runtime.agent(legacyOwner).name, { exact: true })
      .count(),
    0,
  );
  const directory = map.locator("#astral-home-directory");
  await directory.locator("summary").click();
  await directory.getByRole("button", { name: "居民所在地" }).click();
  const selector = map.getByRole("combobox", {
    name: "观察哪位居民所在的地点",
  });
  await selector.waitFor();
  assert.deepEqual(
    await selector
      .locator("option")
      .evaluateAll((options) => options.map(({ value }) => value)),
    ["agent-0", "agent-1"],
  );
  await map.getByRole("button", { name: "返回当前场景", exact: true }).click();

  await hall
    .locator('#astral-place [data-instance="door-agent-1"]')
    .press("Enter");
  await hall.waitForURL(home + roomHash);
  await hall
    .locator("#astral-place")
    .getByRole("heading", { name: roomTitle })
    .waitFor();
  assert.deepEqual(runtime.config.gaia.avatarRoles, ["agent-0", "agent-1"]);
  await hall.goBack();
  await hall.waitForURL(home + "?page=1#place/hall");
  await checkTagline(hall, hallSign, long);

  const marks = await Promise.all(
    screens.map(async ({ page, layout }) => ({
      timeOrigin: await page.evaluate(() => performance.timeOrigin),
      revision: layout().layoutRevision,
    })),
  );
  async function poll(expected, removed) {
    await Promise.all(
      screens.map(async ({ page, sign, layout }, index) => {
        await page.clock.runFor(10_001);
        await checkTagline(page, sign, expected);
        assert.equal(
          await page.evaluate(() => performance.timeOrigin),
          marks[index].timeOrigin,
        );
        assert.equal(layout().layoutRevision, marks[index].revision);
        if (removed)
          assert.equal(
            (await page.locator("#astral-place").innerHTML()).includes(removed),
            false,
          );
      }),
    );
    if (!expected) {
      const sign = hall.locator(hallSign);
      const label = sign.locator("text").filter({ hasText: ownerName });
      await label.waitFor();
      assert.equal(await label.textContent(), ownerName);
      assert.equal(await sign.getAttribute("aria-label"), ownerName);
      assert.equal(
        await hall
          .locator('#astral-place [data-instance="door-agent-1"]')
          .getAttribute("aria-label"),
        ownerName,
      );
    }
  }

  const updated = "已打开星屿时发布的新门牌";
  await publish("tagline", updated);
  await poll(updated, long);
  const mapPoll = map.waitForResponse(
    (response) => response.url() === worldEndpoint && response.status() === 200,
  );
  await map.clock.runFor(10_001);
  const mapView = await (await mapPoll).json();
  assert.equal(
    mapView.places.find(({ id }) => id === roomId).roomTagline,
    updated,
  );
  const mapText = await islandPreviews.textContent();
  assert.ok(
    !(
      mapText.includes(memberText) ||
      mapText.includes(long) ||
      mapText.includes(updated)
    ),
  );
  await map.close();
  await change("retract", "tagline");
  await poll(undefined, updated);
  const hidden = "即将被管理员隐藏的门牌";
  await publish("tagline", hidden);
  await poll(hidden);
  async function moderate(action) {
    const state = await call("room_read");
    runtime.home.rooms.moderate(owner, {
      identityGeneration: state.identityGeneration,
      requestId: "astral-display-admin-" + action,
      slot: "tagline",
      expectedItemRevision: state.items.find((item) => item.slot === "tagline")
        .itemRevision,
      action,
    });
  }
  await moderate("hide");
  await poll(undefined, hidden);
  await moderate("release");

  const expires = "海边来客";
  await publish("tagline", expires);
  await poll(expires);
  async function captureTagline(page, sign, text, filename) {
    const label = page.locator(sign).locator("text").filter({ hasText: text });
    await label.scrollIntoViewIfNeeded();
    const bounds = await label.boundingBox();
    const scroll = await page.evaluate(() => [
      globalThis.scrollX,
      globalThis.scrollY,
    ]);
    const cdp = await page.context().newCDPSession(page);
    try {
      const { data } = await cdp.send("Page.captureScreenshot", {
        format: "png",
        clip: {
          x: bounds.x + scroll[0] - 24,
          y: bounds.y + scroll[1] - 24,
          width: bounds.width + 48,
          height: bounds.height + 48,
          scale: 6,
        },
      });
      await writeFile(path.join(output, filename), Buffer.from(data, "base64"));
    } finally {
      await cdp.detach();
    }
  }
  if (output) {
    await captureTagline(
      hall,
      '#astral-place [data-instance="sign-agent-0"]',
      memberText,
      "9.3-hall-short-taglines-desktop.png",
    );
    await captureTagline(
      room,
      roomSign,
      expires,
      "9.3-gaia-room-short-tagline-desktop.png",
    );
  }
  const worldPath = "**/api/gaia/astral-world*";
  await Promise.all(
    screens.map(async ({ page, sign }) => {
      await page.route(worldPath, (route) =>
        route.abort("internetdisconnected"),
      );
      await page.clock.runFor(10_001);
      await page
        .locator(".home-connection-notice")
        .getByText(/连接不稳/)
        .waitFor();
      assert.equal(await tagline(page, sign).textContent(), expires);
      await page.clock.fastForward(45_001);
      await page
        .locator("#astral-gate")
        .getByText("连接验证已到期，请重新读取。")
        .waitFor();
      assert.equal(await page.locator("#astral-place").innerHTML(), "");
      await page.unroute(worldPath);
    }),
  );

  runtime.agent(owner).home.publishing = false;
  await room.reload();
  await room
    .locator("#astral-place")
    .getByRole("heading", { name: roomTitle })
    .waitFor();
  await checkTagline(room, roomSign);
  assert.equal(
    (await room.locator("#astral-place").textContent()).includes(expires),
    false,
  );
  await ownerProfile.click();
  await room.waitForURL(origin + "/?view=atlas&agentId=" + owner);
  assert.deepEqual(errors, []);
  assert.equal(runtime.jobs.size, 0);
});
