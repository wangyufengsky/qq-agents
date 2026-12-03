import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { _electron, chromium } from "playwright-core";
import { config, fixture } from "./helpers.mjs";
import { createDesktopRoomHost } from "../src/home/desktop-host.mjs";
import { desktopToken } from "../src/home/desktop-auth.mjs";
import { createServer } from "../src/server.mjs";

async function until(read) {
  const deadline = Date.now() + 15000;
  for (;;) {
    const result = await read();
    if (result) return result;
    if (Date.now() > deadline) throw Error("DESKTOP_TEST_STATE_TIMEOUT");
    await delay(50);
  }
}

test(
  "native knock, admission, speech and disconnect share the operator star map",
  { skip: !process.env.QQ_TEST_ELECTRON },
  async (t) => {
    const cfg = config(2);
    cfg.desktopHome.enabled = true;
    cfg.gaia.avatarRoles = ["agent-0", "agent-1"];
    const { runtime, root } = fixture(t, {
      cfg,
      createDesktopHost: createDesktopRoomHost,
    });
    const token = randomBytes(32).toString("hex");
    const profile = join(root, "electron");
    await mkdir(profile);
    await writeFile(join(root, "desktop-home-token"), desktopToken(token));
    const server = createServer({ runtime, token, allowLive: true });
    const port = await server.listen();
    const world = runtime.gaia.worldFor("agent-0");
    const move = world
      .observe("agent-0")
      .availableActions.find((a) => a.action === "move" && a.target === "hall");
    world.act("agent-0", { ...move, requestId: randomUUID() });
    const url = `http://127.0.0.1:${port}`;
    const operator = async () => {
      const response = await fetch(url + "/api/gaia/astral-world", {
        headers: { "x-admin-token": token },
      });
      assert.equal(response.status, 200);
      return (await response.json()).places.find((p) => p.id === "admin-room");
    };
    let app, browser;
    try {
      app = await _electron.launch({
        executablePath: process.env.QQ_TEST_ELECTRON,
        args: [fileURLToPath(new URL("../desktop/home", import.meta.url))],
        env: {
          ...process.env,
          DESKTOP_HOME_TRIAL_PROFILE: profile,
          DESKTOP_HOME_DATA_ROOT: root,
          DESKTOP_HOME_PORT: String(port),
          DESKTOP_HOME_LIVE_ROOT: "",
        },
      });
      const door = await app.firstWindow();
      await until(async () => (await operator()).door.online);
      await door.locator(".door-button").press("Enter");
      const panel = await until(() =>
        app.windows().find((w) => w.url().includes("type=panel")),
      );
      await panel.locator("#door-mode").selectOption("welcome");
      await until(
        () => runtime.desktopVisits.worldDoor.snapshot().mode === "welcome",
      );
      const id = randomUUID();
      runtime.desktopVisits.worldDoor.request("agent-0", {
        requestId: id,
        kind: "knock",
      });
      await panel.locator(".knock-accept").waitFor();
      assert.deepEqual((await operator()).residents, []);
      await panel.locator(".knock-accept").click();
      await until(
        () => world.residentPresence("agent-0").placeId === "admin-room",
      );
      await until(() =>
        app.windows().some((w) => w.url().includes("type=sprite")),
      );
      assert.deepEqual(
        (await operator()).residents.map((r) => r.id),
        ["agent-0"],
      );
      await panel.locator('[data-tab="chat"]').click();
      await panel.locator("#message").fill("门边的花开了");
      await panel.locator('.composer button[type="submit"]').click();
      await until(
        async () => (await operator()).messages.at(-1)?.text === "门边的花开了",
      );
      const eventSeq = (await operator()).messages.at(-1).eventSeq;
      await panel
        .locator(`.thread [data-message-id="world:${eventSeq}"]`)
        .getByText("门边的花开了")
        .waitFor();
      browser = await chromium.launch({
        executablePath: findScreenshotBrowser(),
        headless: true,
      });
      const map = await browser.newPage({
        viewport: { width: 375, height: 800 },
      });
      await map.addInitScript(
        (credential) => sessionStorage.setItem("qq-unified-token", credential),
        token,
      );
      await map.goto(url + "/home-space/#place/admin-room");
      await map
        .locator(`[data-event="${eventSeq}"]`)
        .getByText("门边的花开了")
        .waitFor();
      await map
        .getByRole("textbox", { name: "管理员发言" })
        .fill("我从星图看到了");
      await map.getByRole("button", { name: "发言", exact: true }).click();
      await panel.locator(".thread").getByText("我从星图看到了").waitFor();
      assert.equal(
        world.pendingResidentSignals(
          "agent-1",
          runtime.home.generation("agent-1"),
        ).heard.length,
        0,
      );
      await app.close();
      app = undefined;
      await until(() => world.residentPresence("agent-0").placeId === "hall");
      assert.deepEqual((await operator()).residents, []);
    } finally {
      await browser?.close();
      await app?.close();
      await server.close();
    }
  },
);
