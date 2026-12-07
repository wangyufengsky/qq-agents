/* global document, innerWidth */
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { fixture, config } from "./helpers.mjs";
import { seedArchivedVisit } from "./fixtures/home-social-archive.mjs";
import { createServer } from "../src/server.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";

const cleanup = [],
  cfg = config(3);
for (const agent of cfg.agents) {
  agent.home.enabled = true;
  agent.subject.enabled = true;
  agent.subject.offlineReview = true;
  agent.subject.reviewInSilence = true;
}
const f = fixture({ after: (fn) => cleanup.push(fn) }, { cfg });
const first = seedArchivedVisit(f.runtime);
first.append("访问甲的合成对话正文");
const second = seedArchivedVisit(f.runtime, {
  hostId: "agent-2",
  guestId: "agent-0",
});
second.append("访问乙的合成对话正文");
const firstVisit = first.id,
  secondVisit = second.id,
  db = first.db;
const memory = f.store.bind("agent-0");
memory.append({
  dedupe: "record-menu-fixture",
  conversation: "private:30000",
  kind: "message.received",
  senderId: "30000",
  body: "只出现在记忆页的合成经历",
  occurredAt: new Date().toISOString(),
  observedAt: new Date().toISOString(),
});
for (let i = 0; i < 7; i++)
  memory.diaryWrite({ title: "归档试写 " + i, body: "合成正文" }, "ai-diary", {
    conversation: "@subject",
  });
memory.diaryWrite({ title: "只出现在日记页的合成标题", body: "合成日记全文" });
const app = createServer({
  runtime: f.runtime,
  token: "synthetic-record-menu-token",
});
const base = `http://127.0.0.1:${await app.listen()}`;
const browser = await chromium.launch({
  executablePath: findScreenshotBrowser(),
  headless: true,
});
try {
  const context = await browser.newContext({
    viewport: { width: 375, height: 900 },
  });
  const page = await context.newPage(),
    errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(base + "/?view=memory&agentId=agent-0");
  await page.locator("#token").fill("synthetic-record-menu-token");
  await page.locator("#login-button").click();
  await page
    .locator("#memory-results")
    .getByText("只出现在记忆页的合成经历", { exact: true })
    .first()
    .waitFor();
  assert.equal(
    await page
      .locator("#memory-results")
      .getByText("只出现在日记页的合成标题", { exact: true })
      .count(),
    0,
  );
  for (const name of ["memory", "diary", "visits"])
    assert.equal(await page.locator(`[data-page="${name}"]`).count(), 1);
  await page.locator(".atlas-all summary").click();
  await page.locator('[data-page="diary"]').click();
  await page
    .locator("#memory-results")
    .getByText("只出现在日记页的合成标题", { exact: true })
    .waitFor();
  assert.equal(
    await page
      .locator("#memory-results")
      .getByText("只出现在记忆页的合成经历", { exact: true })
      .count(),
    0,
  );
  await page.locator("#memory-query").fill("找不到的日记内容");
  await page.locator("#search-memory").click();
  await page
    .locator("#memory-results")
    .getByText("没有匹配记录。", { exact: true })
    .waitFor();
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth,
    ),
    false,
    "RECORD_MENUS_MOBILE_OVERFLOW",
  );
  await page.locator(".atlas-all summary").click();
  await page.locator('[data-page="visits"]').click();
  await page.locator(`[data-letter-id="${firstVisit}"]`).waitFor();
  assert.equal(await page.locator("[data-letter-id]").count(), 2);
  await page.locator(`[data-letter-id="${firstVisit}"]`).click();
  await page.getByText("访问甲的合成对话正文", { exact: true }).waitFor();
  assert.equal(
    db.prepare("SELECT count(*) n FROM habitat_social_read_cursors").get().n,
    0,
  );
  await page.locator('[data-role="agent-2"]').click();
  await page.locator(`[data-letter-id="${secondVisit}"]`).waitFor();
  assert.equal(
    await page.getByText("访问甲的合成对话正文", { exact: true }).count(),
    0,
  );
  assert.equal(
    await page.locator(`[data-letter-id="${firstVisit}"]`).count(),
    0,
  );
  assert.equal(await page.locator("[data-letter-id]").count(), 1);
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth,
    ),
    false,
    "VISITS_MOBILE_OVERFLOW",
  );
  await page.goto(base + "/?view=diary&agentId=agent-1");
  await page
    .locator('[data-page="diary"][aria-selected="true"]')
    .waitFor({ state: "attached" });
  assert.match(
    await page.locator('[data-role="agent-1"]').getAttribute("class"),
    /primary/,
  );
  await page.goto(base + "/?view=atlas&agentId=agent-0");
  await page.locator(".atlas-portrait img").waitFor();
  assert.equal(
    await page.locator(".atlas-recent .home-latest-meta").textContent(),
    "最近",
  );
  await page.locator('.atlas-map [data-role-destination="subject"]').click();
  await page
    .locator("#subject-paging button")
    .first()
    .waitFor({ state: "attached" });
  await page.getByRole("link", { name: "主人格会话 ↗" }).click();
  await page
    .locator('[data-transcript-scope="subject"][aria-pressed="true"]')
    .waitFor();
  await page.locator("[data-atlas-back]").click();
  await page.locator("#subject-search").waitFor();
  await page.locator("[data-atlas-back]").click();
  await page.locator('.atlas-map [data-role-destination="diary"]').click();
  await page.locator("#memory-source").selectOption("@subject");
  await page.locator("#search-memory").click();
  await page.locator("#memory-next:enabled").waitFor();
  await page.locator("#memory-next").click();
  await page.waitForFunction(
    () =>
      document.querySelector("#memory-page-number")?.textContent === "第 2 页",
  );
  assert.equal(await page.locator(".mem-record").count(), 2);
  await page.locator('.atlas-trail [data-role-destination="atlas"]').click();
  await page.goBack();
  await page.waitForFunction(
    () =>
      document.querySelector("#memory-page-number")?.textContent === "第 2 页",
  );
  assert.equal(await page.locator("#memory-source").inputValue(), "@subject");
  await page.reload();
  await page.waitForFunction(
    () =>
      document.querySelector("#memory-page-number")?.textContent === "第 2 页",
  );
  assert.equal(await page.locator("#memory-source").inputValue(), "@subject");
  await page.goto(base + "/?view=transcripts&agentId=agent-0");
  await page
    .locator('[data-transcript-scope="world"][aria-pressed="true"]')
    .waitFor();
  await page.locator(".atlas-trail [data-role-destination=atlas]").click();
  await page.locator('.atlas-map [data-role-destination="subject"]').click();
  await page.getByRole("link", { name: "主人格会话 ↗" }).click();
  await page
    .locator('[data-transcript-scope="subject"][aria-pressed="true"]')
    .waitFor();
  await page.goBack();
  await page.locator("#subject-search").waitFor();
  await page.goBack();
  await page.locator(".atlas-portrait").waitFor();
  await page.goBack();
  await page
    .locator('[data-transcript-scope="world"][aria-pressed="true"]')
    .waitFor({ timeout: 4000 });
  assert.deepEqual(errors, []);
  await context.close();
  console.log(
    "record menus: separate queries, preserved filters and 375px layout passed",
  );
} finally {
  await browser.close();
  await app.close();
  for (const fn of cleanup.reverse()) await fn();
}
