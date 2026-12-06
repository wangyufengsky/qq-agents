/* global document, innerWidth */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { WORLD } from "../src/core/world-scope.mjs";
import { createDesktopRoomHost } from "../src/home/desktop-host.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { createServer } from "../src/server.mjs";
import { config, fixture, settle } from "./helpers.mjs";

test("admin and full-screen world records display only their permitted content", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const agentId = "agent-0";
  const cfg = config(1);
  cfg.agents[0].model = "fixture-world-model";
  cfg.agents[0].behavior.imageInput.enabled = true;
  cfg.gaia.avatarRoles = [agentId];
  cfg.desktopHome.enabled = true;
  cfg.desktopHome.observeDesktop = true;
  const session = { backend: "codex", id: randomUUID() };
  const marker = "世界受限素材·合成样本";
  const speech = "已提交的合成世界发言";
  const ordinary = "普通回合的合成原生输出";
  const browserOutput = "公开浏览器的合成观察";
  let now = Date.now();
  let phase;
  let log;
  const { root, runtime, store } = fixture(t, {
    cfg,
    createDesktopHost: createDesktopRoomHost,
    clock: () => new Date(now),
    run: async ({ callTool, saveSession, onBackendTurn, onUsage }) => {
      saveSession(session);
      onBackendTurn({ turnId: phase });
      onUsage({
        contextTokens: 1234,
        capacityTokens: 10000,
        source: "measured",
      });
      let output = ordinary;
      if (phase === "browser") {
        const observed = await callTool("desktop_browser_control", {
          action: "observe",
          grantId: randomUUID(),
        });
        output = observed.summary;
      } else if (phase === "denied") {
        await assert.rejects(
          callTool("desktop_screen_view", {}),
          /GAIA_WORLD_PRIVATE_UNAVAILABLE/,
        );
        output = "能力不可用后的普通原生输出";
      } else if (phase === "empty") {
        assert.deepEqual(
          await callTool("desktop_native_control", { type: "grants" }),
          { grants: [] },
        );
        output = "空授权列表后的普通原生输出";
      } else if (phase === "private") {
        const frame = await callTool("desktop_screen_view", {});
        output = frame.summary;
        await assert.rejects(
          callTool("gaia_say", { requestId: "private", text: output }),
          /GAIA_WORLD_PRIVATE_UNAVAILABLE/,
        );
      } else {
        const receipt = await callTool("gaia_say", {
          requestId: "public",
          text: speech,
        });
        assert.equal(receipt.status, "succeeded");
      }
      const record = (type, payload) =>
        JSON.stringify({
          timestamp: new Date(now).toISOString(),
          type,
          payload,
        });
      appendFileSync(
        log,
        [
          record("event_msg", { type: "task_started", turn_id: phase }),
          record("response_item", {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: output }],
          }),
          record("event_msg", { type: "task_complete" }),
        ].join("\n") + "\n",
      );
      if (phase === "public") throw Error("fixture failure after publication");
    },
  });
  const home = path.join(root, "codex", agentId, "home", "sessions");
  mkdirSync(home, { recursive: true });
  log = path.join(home, "rollout-" + session.id + ".jsonl");
  const adapter = runtime.backendConnections.adapter(runtime.agent(agentId));
  adapter.worldPrivateToolResults = true;
  adapter.config = { vision: true };
  runtime.initializeRuntime();
  runtime.transports.get("qq-0").connected = false;
  const m = store.bind(agentId);
  const oldScopes = [
    ["chat", "group:20000", "群 20000"],
    ["desktop", "@desktop", "桌面小窝"],
    ["subject", "@subject", "主人格"],
  ];
  for (const [scope, conversation] of oldScopes)
    m.identity.put("model_turns", {
      id: scope,
      conversation,
      startedAt: now - 10000,
      endedAt: now - 9000,
      status: "completed-no-send",
      backendSession: { backend: "codex", id: randomUUID() },
    });
  for (const conversation of [
    "group:20000",
    "private:30000",
    "@subject",
    "@desktop",
  ])
    m.setState(conversation, {
      ...m.state(conversation),
      lifecycle: { status: "active" },
    });

  const token = randomUUID();
  const server = createServer({ runtime, token });
  const base = "http://127.0.0.1:" + (await server.listen());
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 900 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(
    (key) => sessionStorage.setItem("qq-unified-token", key),
    token,
  );
  const transcripts = base + "/?view=transcripts&agentId=" + agentId;
  const scope = (key) =>
    page.locator(`[data-transcript-scope="${key}"][aria-pressed="true"]`);
  for (const suffix of ["", "&scope=invalid"]) {
    await page.goto(transcripts + suffix);
    await scope("world").waitFor();
    await page.getByText("还没有本机会话记录。").waitFor();
    assert.equal(await page.locator(".transcript-option").count(), 0);
  }
  assert.deepEqual(
    (await page.locator(".transcript-scopes button").allTextContents()).slice(
      0,
      3,
    ),
    ["世界会话", "QQ 渠道", "主人格"],
  );
  for (const [key, , label] of oldScopes) {
    await page.goto(transcripts + "&scope=" + key);
    await scope(key).waitFor();
    await page
      .locator("[data-transcript-title]")
      .getByText(label, { exact: true })
      .waitFor();
  }

  await page.goto(base + "/?view=overview");
  const role = page.locator(".home-role");
  await role
    .locator(".home-role-head")
    .getByText(/fixture-world-model/)
    .waitFor();
  const channels = role.locator(".home-channels > div");
  assert.equal(await channels.count(), 2);
  await channels
    .nth(0)
    .getByText("星屿居民 · 可活动", { exact: true })
    .waitFor();
  await channels
    .nth(1)
    .getByText(/未连接 · 白名单 2 个群 · 1 位私聊对象/)
    .waitFor();
  assert.doesNotMatch(
    await role.locator(".home-role-head").innerText(),
    /未连接|暂不发言/,
  );
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth,
    ),
    false,
  );

  const world = runtime.gaia.worldFor(agentId);
  const move = (target, requestId) => {
    const action = world
      .observe(agentId)
      .availableActions.find(
        (item) => item.action === "move" && item.target === target,
      );
    assert.equal(
      world.act(agentId, { ...action, requestId }).status,
      "succeeded",
    );
  };
  move("hall", "fixture-hall");
  const host = runtime.desktopVisits;
  const client = randomUUID();
  const command = (action, data, options) =>
    host.command({ client, action, data }, options);
  const syncDesk = () =>
    command(
      "sync",
      { visible: true, dragged: [], desktopCaptureProtocol: 1 },
      { worldDoorProtocol: 1 },
    ).worldDoor;
  const { connectionId, version } = syncDesk();
  command("door-mode", { mode: "always", connectionId, version });
  const requestId = randomUUID();
  host.worldDoor.request(agentId, { requestId, kind: "enter" });
  command("world-door-confirm", {
    requestId,
    connectionId,
    version: version + 1,
  });
  const view = t.mock.method(host.fullDesktop, "view", async () => ({
    summary: marker,
  }));
  const browse = t.mock.method(host.browser, "run", async () => ({
    summary: browserOutput,
  }));
  const run = async (nextPhase) => {
    phase = nextPhase;
    now += 6000;
    syncDesk();
    assert.ok(
      runtime.worldResidents.wake(agentId, {
        kind: "fixture-owner-interaction",
      }),
    );
    runtime.worldResidents.tick();
    await settle(runtime);
    return m.identity.get("model_turns", m.state(WORLD).lastTurnId);
  };
  const browserTurn = await run("browser");
  assert.equal(browse.mock.callCount(), 1);
  assert.equal(browserTurn.restrictedWorldRead, false);
  adapter.worldPrivateToolResults = false;
  const deniedTurn = await run("denied");
  assert.equal(deniedTurn.restrictedWorldRead, false);
  assert.equal(
    deniedTurn.status,
    "completed-no-send",
    JSON.stringify(deniedTurn.toolCalls),
  );
  assert.equal(view.mock.callCount(), 0);
  adapter.worldPrivateToolResults = true;
  const emptyTurn = await run("empty");
  assert.equal(emptyTurn.restrictedWorldRead, false);
  assert.equal(
    emptyTurn.status,
    "completed-no-send",
    JSON.stringify(emptyTurn.toolCalls),
  );
  const privateTurn = await run("private");
  assert.equal(view.mock.callCount(), 1);
  assert.equal(privateTurn.restrictedWorldRead, true);
  assert.equal(privateTurn.status, "completed-no-send");
  assert.equal(privateTurn.worldSpeech, undefined);
  assert.deepEqual(world.administratorRoom().messages, []);
  command("leave", { requestId: randomUUID(), connectionId, agentId });
  move("garden", "fixture-garden");
  const publicTurn = await run("public");
  assert.equal(publicTurn.restrictedWorldRead, false);
  assert.equal(publicTurn.status, "failed");
  assert.equal(publicTurn.worldSpeech.text, speech);
  assert.equal(publicTurn.backendSession.id, privateTurn.backendSession.id);
  for (const status of ["interrupted", "running"]) {
    now += 6000;
    m.identity.put("model_turns", {
      id: status,
      conversation: WORLD,
      backendSession: session,
      startedAt: now,
      status,
      worldSpeech: publicTurn.worldSpeech,
    });
  }

  await page.goto(transcripts);
  const turns = page.locator(".transcript-turn");
  await turns.nth(0).getByText(browserOutput, { exact: true }).waitFor();
  await turns
    .nth(1)
    .getByText("能力不可用后的普通原生输出", { exact: true })
    .waitFor();
  await turns
    .nth(1)
    .getByText("GAIA_WORLD_PRIVATE_UNAVAILABLE", { exact: true })
    .waitFor();
  await turns
    .nth(2)
    .getByText("空授权列表后的普通原生输出", { exact: true })
    .waitFor();
  await turns
    .nth(3)
    .getByText("desktop_screen_view", { exact: true })
    .waitFor();
  await turns
    .nth(3)
    .getByText(/1,234 tokens/)
    .waitFor();
  assert.equal(await turns.nth(3).locator(".transcript-delivered").count(), 0);
  await turns.nth(4).getByText(ordinary, { exact: true }).waitFor();
  for (const [index, label] of [
    [4, "回合失败"],
    [5, "已中断"],
    [6, "进行中"],
  ]) {
    const row = turns.nth(index);
    await row
      .locator(".transcript-turn-head")
      .getByText(label, { exact: true })
      .waitFor();
    const delivered = row.locator(".transcript-delivered");
    await delivered.getByText("已发表", { exact: true }).waitFor();
    await delivered.getByText(speech, { exact: true }).waitFor();
  }
  assert.doesNotMatch(
    await page.locator(".transcript-workspace").innerHTML(),
    new RegExp(marker),
  );

  const mindScript = Promise.withResolvers();
  await page.route(
    "**/mind-ui.js",
    async (route) => {
      await mindScript.promise;
      await route.continue();
    },
    { times: 1 },
  );
  await page.addInitScript(() => {
    const fetch = globalThis.fetch;
    globalThis.fetch = (url, options) => {
      if (url === "/api/config")
        document.documentElement.dataset.mindLoaded = String(
          typeof globalThis.renderMind === "function",
        );
      return fetch(url, options);
    };
  });
  const mindResponse = page.waitForResponse("**/api/mind?agentId=" + agentId);
  try {
    await page.goto(base + "/?view=sessions&agentId=" + agentId, {
      waitUntil: "commit",
    });
    await page.waitForFunction(() => typeof globalThis.enter === "function");
  } finally {
    mindScript.resolve();
  }
  const mind = await mindResponse;
  assert.equal(mind.status(), 200);
  assert.equal(
    await page.locator("html").getAttribute("data-mind-loaded"),
    "true",
  );
  const rows = page.locator("#mind-body .mind-title");
  await page.locator('#mind-body .mind-title[title="@world"]').waitFor();
  assert.deepEqual((await rows.allTextContents()).slice(0, 2), [
    "世界会话",
    "主人格",
  ]);
  for (const conversation of [
    WORLD,
    "@subject",
    "group:20000",
    "private:30000",
  ])
    assert.equal(
      await page.locator(`[data-reset-session="${conversation}"]`).count(),
      1,
    );
  assert.equal(
    await page.locator('[data-reset-session="@desktop"]').count(),
    0,
  );

  await page.goto(base + "/home-space/#chat/place/garden");
  const worldChat = page.locator("#astral-chat-page");
  await worldChat
    .locator(".astral-chat-bubble")
    .getByText(speech, { exact: true })
    .waitFor();
  const directory = worldChat.locator("#astral-chat-directory");
  await directory
    .getByText(speech, { exact: true })
    .waitFor({ state: "attached" });
  assert.doesNotMatch(await worldChat.innerHTML(), new RegExp(marker));
  assert.deepEqual(errors, []);
});
