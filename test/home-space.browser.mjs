/* global document */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { fixture, config, context } from "./helpers.mjs";
import { installWorldPack } from "../src/gaia/world-packs.mjs";
import { performGardenAction } from "../src/home/garden-console.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { createServer } from "../src/server.mjs";
if (!process.env.CHROME_PATH) throw Error("CHROME_PATH_REQUIRED");
const output =
  process.env.HOME_SPACE_OUTPUT ||
  (await fs.mkdtemp(path.join(os.tmpdir(), "qq-home-space-")));
await fs.mkdir(output, { recursive: true });
const cleanup = [],
  cfg = config(7);
cfg.agents[1].paused = true;
cfg.gaia = { avatarRoles: ["agent-0"] };
cfg.desktopHome.activityRoles = ["agent-0"];
cfg.agents[0].tools.push(...GAIA_TOOLS);
const f = fixture({ after: (fn) => cleanup.push(fn) }, { cfg });
f.runtime.transports.get("qq-2").connected = false;
f.runtime.syncGaia();
const world = f.runtime.gaia.worldFor("agent-0");
f.runtime.home.garden.initialize(f.runtime.now());
const plant = performGardenAction(
  f.runtime,
  {
    kind: "admin",
    id: "administrator",
  },
  {
    requestId: "astral-world-plant",
    action: { kind: "plant", plot: 1, cropId: "clover" },
  },
);
const manifest = JSON.parse(
  await fs.readFile(
    new URL("../src/gaia/packs/rose.json", import.meta.url),
    "utf8",
  ),
);
installWorldPack(world, manifest);
const resident = context(f.runtime);
const scene = await f.runtime.callTool(resident, "gaia_observe", {});
const propose = scene.availableActions.find(
  (draft) => draft.action === "construct.propose",
);
assert.ok(propose);
const petition = await f.runtime.callTool(resident, "gaia_act", {
  ...propose,
  requestId: "inspect-pavilion",
});
assert.equal(petition.status, "succeeded");
const token = "test-admin-token-placeholder",
  app = createServer({ runtime: f.runtime, token, allowLive: true });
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
async function request(url, body) {
  const r = await fetch(base + url, {
    method: body ? "POST" : "GET",
    headers: { "x-admin-token": token, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  assert.equal(r.status, 200);
  return r.json();
}
try {
  const context = await browser.newContext({
      viewport: { width: 1440, height: 1100 },
      reducedMotion: "reduce",
    }),
    page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("dialog", (d) => d.accept());
  await page.goto(base + "/home-space/#living");
  await page.locator("#astral-gate").getByText(/请先/).waitFor();
  check(
    "unauthenticated page has no residents",
    !(await page.locator("body").textContent()).includes("角色0"),
  );
  await page.evaluate(
    (t) => sessionStorage.setItem("qq-unified-token", t),
    token,
  );
  await page.goto(base + "/home-space/#world");
  await page.reload();
  const directory = page.locator("#astral-home-directory");
  await directory.locator("summary").click();
  await directory.getByRole("button", { name: "居民所在地" }).click();
  await page.getByRole("heading", { name: "花园", exact: true }).waitFor();
  check(
    "world inspector renders the bound avatar and committed plant",
    (await page.locator("#astral-reader-content select").inputValue()) ===
      "agent-0" &&
      (await page
        .locator(
          `#astral-reader-content [data-entity-id="garden-plant:${plant.plantId}"]`,
        )
        .isVisible()),
  );
  check(
    "world inspector renders local shared facilities",
    await page
      .getByRole("listitem")
      .filter({ hasText: "长椅 · 使用中 0/2" })
      .isVisible(),
  );
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await page.getByRole("heading", { name: "花园", exact: true }).waitFor();
  check(
    "shared world renderer shows the committed building proposal by its pack label",
    await page
      .getByRole("listitem")
      .filter({ hasText: "玫瑰花亭 · 征集中" })
      .isVisible(),
  );
  await page.locator("#astral-close-reader").click();
  await page.goto(base + "/home-space/#place/living");
  const post = await request("/api/board/post", {
    title: "合成验收便签",
    body: "浏览留言不唤醒角色。",
    requestId: "browser-seed-post",
  });
  const boardReads = world.db.prepare(
    "SELECT * FROM habitat_board_reads ORDER BY agent_id",
  );
  const reads = boardReads.all();
  await page.getByRole("button", { name: "打开留言板", exact: true }).click();
  await page.locator(`[data-board-open="${post.id}"]`).click();
  await page.locator("[data-board-compose] textarea").fill("合成管理员评论");
  await page.locator("[data-board-compose] button[type=submit]").click();
  await page.waitForFunction(() =>
    document
      .querySelector(".board-replies")
      ?.textContent.includes("合成管理员评论"),
  );
  await page.locator("[data-board-pin]").click();
  await page.waitForFunction(
    () =>
      document.querySelector("[data-board-pin]")?.textContent === "取消置顶",
  );
  check(
    "full board works while disabled for agents",
    !f.runtime.config.board.enabled &&
      (await request(`/api/board/post?id=${post.id}`)).total === 1,
  );
  assert.deepEqual(boardReads.all(), reads);
  check(
    "board browsing leaves agent cursors and jobs alone",
    f.runtime.jobs.size === 0,
  );
  await page.screenshot({
    path: path.join(output, "board-desktop.png"),
    fullPage: true,
  });
  check("no browser script errors", errors.length === 0);
  console.log(JSON.stringify({ checks, output }, null, 2));
} finally {
  await browser.close();
  await app.close();
  for (const fn of cleanup.reverse()) await fn();
}
