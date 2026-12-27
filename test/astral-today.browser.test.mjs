/* global document, window, getComputedStyle */
import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { createServer } from "../src/server.mjs";
import { addPage } from "../src/gaia/astral-town.mjs";
import { astralToday, todayQuery } from "../src/gaia/astral-today.mjs";
import { sharedChromium, newTestPage } from "./fixtures/shared-chromium.mjs";
import { config, fixture } from "./helpers.mjs";
const browserFor = sharedChromium(test);

function setup(t) {
  const cfg = config(2);
  cfg.gaia = { avatarRoles: cfg.agents.map((a) => a.id) };
  const { runtime } = fixture(t, {
    cfg,
    clock: () => new Date(1000),
    run: () => assert.fail("unexpected inference"),
  });
  runtime.initializeRuntime();
  const db = runtime.gaia.worldFor("agent-0").db;
  const append = (n) =>
    addPage(db, 1000, "test:" + n, "garden", "花园的第 " + n + " 株野花");
  const read = (args = {}) => astralToday(runtime, todayQuery.parse(args));
  return { runtime, db, append, read };
}

test("today uses stable source cursors, never publishes drafts, and groups public activity receipts", (t) => {
  const { runtime, db, append, read } = setup(t);
  const act = (action, requestId, args) =>
    runtime.gaia.societyActFor("agent-0", { action, requestId, ...args });
  const created = act("activity.create", "test-party", {
    kind: "gathering",
    access: "public",
    durationMs: 5000,
    capacity: 2,
  });
  assert.equal(created.status, "succeeded");
  const draft = act("exhibition.create", "test-draft", {
    theme: "私人展览草稿",
    placeId: "garden",
    recipient: "agent-1",
  });
  assert.equal(draft.status, "succeeded");
  const live = read();
  assert.equal(live.activities.length, 1);
  assert.doesNotMatch(
    JSON.stringify(live),
    /私人展览草稿|requestId|avatar_id|generation/,
  );
  const go = (action, prior) =>
    act(action, action, {
      target: prior.target,
      expectedVersion: prior.version,
    });
  const started = go("activity.start", created);
  const ended = go("activity.end", started);
  assert.equal(ended.status, "succeeded");
  const history = read();
  assert.equal(history.activities.length, 0);
  assert.equal(history.entries.length, 1);
  assert.deepEqual(
    history.entries[0].evidence.map((e) => e.seq),
    [created, started, ended].map((x) => x.eventSeq),
  );
  for (let n = 1; n <= 25; n++) append(n);
  const first = read();
  assert.equal(first.entries.length, 20);
  append(26);
  const next = read({
    throughPage: first.throughPage,
    throughEvent: first.throughEvent,
    ...first.next,
  });
  assert.equal(next.entries.length, 6);
  assert.equal(next.next, null);
  assert.equal(
    new Set([...first.entries, ...next.entries].map((e) => e.key)).size,
    26,
  );
  assert.equal(
    read({ sincePage: first.throughPage, sinceEvent: first.throughEvent })
      .entries.length,
    1,
  );
  assert.deepEqual(read({ place: "living" }).entries, []);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM astral_town_chronicle").get().n,
    26,
  );
});

test("today is read-only and restores position, clears on denial and commits only a completed window", async (t) => {
  const browser = await browserFor(t);
  if (!browser) return;
  const { runtime, append, read } = setup(t);
  const token = "test-admin-token-placeholder";
  const app = createServer({ runtime, token, allowLive: true });
  const base = "http://127.0.0.1:" + (await app.listen());
  t.after(() => app.close());
  assert.notEqual((await fetch(base + "/api/gaia/astral-today")).status, 200);
  for (let n = 1; n <= 22; n++) append(n);
  const page = await newTestPage(t, browser, {
    viewport: { width: 1200, height: 850 },
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(8000);
  await page.addInitScript(
    (value) => window.sessionStorage.setItem("qq-unified-token", value),
    token,
  );
  await page.goto(base + "/home-space/");
  const link = page.getByRole("link", { name: "今日", exact: true });
  await link.click();
  const next = page.getByRole("button", { name: "下一页", exact: true });
  await next.waitFor();
  const marker = () =>
    page.evaluate(
      (id) => window.localStorage.getItem("gaia:today:admin:" + id),
      read().worldId,
    );
  assert.equal(await marker(), null);
  const timeline = page.locator("#today-changes");
  assert.equal(await timeline.locator("summary").count(), 20);
  const directory = process.env.XINGYU_SCREENSHOT_DIR;
  if (directory)
    await page.screenshot({ path: join(directory, "gaia-today-wide.png") });
  const summary = timeline.locator("summary").nth(10);
  await summary.focus();
  await page.keyboard.press("Enter");
  await timeline.getByRole("link", { name: "地点往事" }).click();
  await page.getByRole("heading", { name: /花园的往事/ }).waitFor();
  await page.goBack();
  await timeline.locator("details[open] summary").waitFor();
  assert.equal(
    await summary.evaluate((node) => node === document.activeElement),
    true,
  );
  assert.equal(await marker(), null);
  await page.setViewportSize({ width: 360, height: 780 });
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
    true,
  );
  await page.evaluate(() => window.scrollTo(0, 0));
  if (directory)
    await page.screenshot({ path: join(directory, "gaia-today-narrow.png") });
  await page.route("**/api/gaia/astral-today?*", (r) => r.abort(), {
    times: 1,
  });
  await next.click();
  await page.getByText("连接中断，恢复后重新核验。").waitFor();
  assert.equal(await marker(), null);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.getByRole("button", { name: "上一页", exact: true }).waitFor();
  assert.equal(await timeline.locator("summary").count(), 2);
  assert.equal(JSON.parse(await marker()).sincePage, 22);
  await page.getByRole("link", { name: "星图漫游" }).click();
  await link.click();
  await page.getByText("安静的一天，没有新的公开变化。").waitFor();
  await page.getByRole("link", { name: /全部往事/ }).click();
  await next.waitFor();
  await page.route("**/api/gaia/astral-today?*", (r) =>
    r.fulfill({ status: 403, json: { error: "UNAUTHORIZED" } }),
  );
  await next.click();
  await page.getByText("登录已失效或当前没有权限。").waitFor();
  assert.equal(await timeline.locator("summary").count(), 0);
  assert.deepEqual(errors, []);
});

test("Continuum shows a quiet invitation only in the aside and updates the same place after acceptance", async (t) => {
  const browser = await browserFor(t);
  if (!browser) return;
  const { runtime } = setup(t);
  const start = runtime.gaia.societyActFor("agent-0", {
    requestId: "quiet",
    action: "exhibition.create",
    theme: "微光与花",
    seriesName: "四季展",
    recipient: "agent-1",
    placeId: "living",
    fromMs: 900000,
  });
  const token = "test-admin-token-placeholder";
  const app = createServer({ runtime, token, allowLive: true });
  const base = "http://127.0.0.1:" + (await app.listen());
  t.after(() => app.close());
  const page = await newTestPage(t, browser, {
    viewport: { width: 1200, height: 850 },
  });
  page.setDefaultTimeout(30000);
  await page.addInitScript(
    (value) => window.sessionStorage.setItem("qq-unified-token", value),
    token,
  );
  await page.goto(base + "/home-space/#place/living");
  const panel = page.locator("aside .astral-exhibitions");
  await panel.getByText(/等待伙伴回应/).waitFor();
  const subtitle = page.locator(".astral-place-subtitle");
  assert.doesNotMatch(await subtitle.innerText(), /微光与花/);
  const original = await panel.elementHandle();
  const agreed = runtime.gaia.societyActFor("agent-1", {
    requestId: "accept",
    action: "exhibition.respond",
    target: start.target,
    expectedVersion: 1,
    decision: "accept",
  });
  await subtitle.filter({ hasText: "已定档" }).waitFor();
  assert.ok(await original.evaluate((node) => node.isConnected));
  assert.match(await panel.innerText(), /四季展 · 第 1 届/);
  await page.getByRole("link", { name: "今日", exact: true }).click();
  await page
    .locator("#today-next")
    .getByText(/微光与花/)
    .first()
    .waitFor();
  assert.doesNotMatch(await page.locator("#today-now").innerText(), /微光与花/);
  runtime.agent("agent-0").tools.push("story_circle");
  const author = { key: runtime.home.generation("agent-0"), name: "策展人" };
  const story = (args) =>
    runtime.home.stories.perform(
      author,
      { ...args, requestId: "story-" + args.kind },
      1000,
    );
  const title = "月光花园";
  const { bookId } = story({ kind: "open", title, text: "一朵花" });
  const ending = story({ kind: "ending", bookId, revision: 1, text: "花开了" });
  story({
    kind: "publish",
    bookId,
    endingId: ending.id,
    revision: 1,
    title,
    synopsis: "短篇",
  });
  const added = runtime.gaia.societyActFor(
    "agent-0",
    {
      action: "exhibition.contribute",
      target: start.target,
      expectedVersion: agreed.version,
      requestId: "book",
      source: { kind: "book", id: bookId, publishedAt: 1000 },
    },
    { conversation: "@world" },
  );
  assert.equal(added.status, "succeeded");
  runtime.clock = () => new Date(902000);
  runtime.syncGaia();
  await page
    .locator("#today-now")
    .getByText(/微光与花/)
    .first()
    .waitFor();
  assert.doesNotMatch(
    await page.locator("#today-next").innerText(),
    /微光与花/,
  );
  const now = page.locator("#today-now");
  await now.getByText(/月光花园 · 策展人/).waitFor();
  const show = runtime.gaia.observeFor("agent-0", { conversation: "@world" })
    .society.exhibitions[0];
  const artist = "agent-1";
  runtime.agent(artist).tools.push("story_circle");
  const perform = (action, params) => {
    const result = runtime.gaia.societyActFor(
      artist,
      { action, requestId: "artist-" + action, ...params },
      { conversation: "@world" },
    );
    assert.equal(result.status, "succeeded", result.reason);
    return result;
  };
  const work = perform("exhibition.derive", {
    target: show.id,
    expectedVersion: show.version,
    entryId: show.entries[0].id,
    title: "花瓣信",
    description: "写给春天",
  });
  runtime.gaia.societyActFor("agent-0", {
    action: "exhibition.withdraw",
    requestId: "remove",
    target: show.id,
    expectedVersion: show.version,
    contributionId: show.entries[0].id,
  });
  await now.getByText("此处暂空 · 展品已收起").waitFor();
  assert.doesNotMatch(await now.innerText(), /月光花园|策展人/);
  const placed = perform("item.place", {
    target: work.target,
    expectedVersion: work.version,
    placement: "public",
  });
  const next = perform("exhibition.create", {
    placeId: runtime.gaia.observeFor(artist).place.id,
    theme: "花语",
  });
  const contributed = perform("exhibition.contribute", {
    target: next.target,
    expectedVersion: next.version,
    source: { kind: "item", id: work.target, version: placed.version },
  });
  const entry = runtime.gaia
    .observeFor(artist)
    .society.exhibitions.find((x) => x.id === next.target).entries[0];
  const arranged = perform("exhibition.arrange", {
    target: next.target,
    expectedVersion: contributed.version,
    selection: [{ id: entry.id, required: true }],
  });
  perform("exhibition.open", {
    target: next.target,
    expectedVersion: arranged.version,
  });
  await now
    .getByText(
      "花瓣信 · " + runtime.agent(artist).name + "（灵感源自 策展人 的展品）",
    )
    .waitFor();
  assert.doesNotMatch(await now.innerText(), /月光花园/);
});

test("Forge displays two independent pieces and routes each to its own history", async (t) => {
  const browser = await browserFor(t);
  if (!browser) return;
  const { runtime } = setup(t);
  const world = runtime.gaia.worldFor("agent-0");
  const pieces = [];
  const recipe = runtime.gaia.societyActFor("agent-0", {
    action: "template.create",
    requestId: "share",
    name: "庭院花架",
    description: "手磨木架",
    sharedWith: ["agent-1"],
  });
  for (const who of ["agent-0", "agent-1"]) {
    const act = (action, prior, extra = {}) => {
      const r = runtime.gaia.societyActFor(who, {
        requestId: action,
        action,
        ...(prior && { target: prior.target, expectedVersion: prior.version }),
        ...extra,
      });
      assert.equal(r.status, "succeeded", r.reason);
      return r;
    };
    if (who === "agent-1")
      for (const target of ["hall", "living"])
        assert.equal(
          world.act(who, {
            action: "move",
            target,
            expectedVersion: world.observe(who).avatar.version,
            requestId: target,
          }).status,
          "succeeded",
        );
    const name = who === "agent-0" ? "庭院花架" : "窗边花架";
    const [visible] = runtime.gaia.observeFor(who).society.templates;
    const piece = act(
      "item.place",
      act(
        "template.craft",
        { target: visible.id, version: visible.version },
        { name },
      ),
      {
        placement: "public",
      },
    );
    if (who === "agent-1")
      assert.equal(
        runtime.gaia.societyActFor("agent-0", {
          action: "template.delete",
          requestId: "delete",
          target: recipe.target,
          expectedVersion: 1,
        }).status,
        "succeeded",
      );
    act("item.use", piece);
    pieces.push({
      place: world.observe(who).place.id,
      name,
      id: piece.target,
      who,
      version: piece.version,
    });
  }
  const token = "test-admin-token-placeholder";
  const app = createServer({ runtime, token, allowLive: true });
  const base = "http://127.0.0.1:" + (await app.listen());
  t.after(() => app.close());
  const page = await newTestPage(t, browser, {
    viewport: { width: 1200, height: 850 },
  });
  page.setDefaultTimeout(30000);
  await page.addInitScript(
    (value) => window.sessionStorage.setItem("qq-unified-token", value),
    token,
  );

  for (const { place, name, id, who, version } of pieces) {
    await page.goto(base + "/home-space/#place/" + place);
    const button = page.locator("aside .astral-pieces button");
    await button.waitFor();
    if (place === "living") {
      const panel = await page.locator("aside .astral-pieces").elementHandle();
      const placePiece = (placement, expectedVersion) =>
        runtime.gaia.societyActFor(who, {
          action: "item.place",
          target: id,
          requestId: placement,
          placement,
          expectedVersion,
        });
      const stored = placePiece("stored", version);
      await button.waitFor({ state: "detached" });
      assert.equal(placePiece("public", stored.version).status, "succeeded");
      await button.waitFor();
      assert.ok(await panel.evaluate((node) => node.isConnected));
    }
    assert.equal(
      await page.locator("aside button").filter({ hasText: name }).count(),
      1,
    );
    await button.click();
    const reader = page.locator("#astral-reader");
    await reader.getByText(/手磨木架/).waitFor();
    assert.match(
      await reader.innerText(),
      who === "agent-0" ? /按自己的做法制成/ : /分享的做法制成/,
    );
    assert.doesNotMatch(await reader.innerText(), /已删除|失效/);
    await reader.getByText("看看这件物件的往事").click();
    await page
      .locator("#today-changes")
      .getByText(new RegExp("用了一下「" + name + "」"))
      .first()
      .waitFor();
    assert.ok(page.url().endsWith("#today/item/" + encodeURIComponent(id)));
  }
});

test("Genesis visitor explores, solves, replays and suspends in the hall", async (t) => {
  const browser = await browserFor(t);
  if (!browser) return;
  const { runtime, db, read } = setup(t);
  const { hunt } = await import("./fixtures/hall-game.mjs");
  const place = runtime.gaia.worldFor("agent-0").observe("agent-0").place.id;
  runtime.gaia.societyActFor("agent-0", {
    action: "game.create",
    requestId: "new",
    ...hunt,
    puzzles: [
      ...hunt.puzzles,
      {
        id: "star",
        prompt: "哪颗星？",
        hint: "沿着星轨找",
        choices: ["北星", "南星"],
        correctAnswer: "北星",
      },
    ],
  });
  const token = "test-admin-token-placeholder";
  const app = createServer({ runtime, token, allowLive: true });
  const base = "http://127.0.0.1:" + (await app.listen());
  t.after(() => app.close());
  const page = await newTestPage(t, browser, {
    viewport: { width: 1200, height: 850 },
  });
  page.setDefaultTimeout(30000);
  await page.addInitScript(
    (value) => window.sessionStorage.setItem("qq-unified-token", value),
    token,
  );
  await page.goto(base + "/home-space/#place/" + place);
  const click = (name) =>
    page.getByRole("button", { name, exact: true }).click();
  await click("进入游玩");
  const dialog = page.getByRole("dialog", { name: "展厅寻宝" });
  assert.notEqual(
    await dialog.evaluate((node) => getComputedStyle(node).backgroundColor),
    "rgba(0, 0, 0, 0)",
  );
  assert.doesNotMatch(await dialog.innerText(), /secret-|hidden-/);
  await click("查看线索 · 木匣");
  await dialog.getByText(/先去看看/).waitFor();
  assert.doesNotMatch(await dialog.innerText(), /小提示/);
  await click("查看线索 · 小灯");
  await dialog.getByText(/hidden-lamp/).waitFor();
  assert.doesNotMatch(await dialog.innerText(), /secret-|hidden-box/);
  await click("查看线索 · 木匣");
  await dialog.getByText(/hidden-box/).waitFor();
  const input = dialog.getByRole("textbox");
  await input.fill("wrong-marker");
  await click("试试看");
  await dialog.getByText(/差一点/).waitFor();
  assert.match(await dialog.innerText(), /想想夜色/);
  assert.doesNotMatch(await dialog.innerText(), /沿着星轨找/);
  await input.fill("secret-moon");
  await page.waitForResponse((r) => r.url().includes("/api/gaia/astral-world"));
  assert.equal(await input.inputValue(), "secret-moon");
  await click("试试看");
  await dialog.getByText(/已解开/).waitFor();
  await click("北星");
  await dialog.getByText(/secret-ending/).waitFor();
  assert.match(JSON.stringify(read()), /展厅寻宝通关/);
  await click("重玩一局");
  await dialog.getByRole("textbox").waitFor();
  await click("回到展厅");
  await page.waitForFunction(
    () => document.activeElement.textContent === "接着玩",
  );
  await click("暂时停用");
  await click("恢复开放");
  await click("接着玩");
  await dialog.getByRole("textbox").waitFor();
  await click("回到展厅");
  const game = db.prepare("SELECT id,revision FROM hall_games").get();
  runtime.gaia.societyActFor("agent-0", {
    action: "game.update",
    requestId: "revise",
    target: game.id,
    expectedVersion: game.revision,
    ending: "新结局",
  });
  await page.getByRole("button", { name: /有新版/ }).waitFor();
  assert.doesNotMatch(
    JSON.stringify(db.prepare("SELECT * FROM hall_game_human_requests").all()),
    /secret-|hidden-|wrong-marker|acceptedAnswers/,
  );
});

test("Industry shows the commissioned piece and its public history without private terms", async (t) => {
  const browser = await browserFor(t);
  if (!browser) return;
  const { runtime, read } = setup(t);
  const { astralWorld } = await import("../src/gaia/astral-world.mjs");
  const a = "agent-0",
    b = "agent-1";
  const act = (who, action, prior, extra) => {
    const r = runtime.gaia.societyActFor(who, {
      action,
      requestId: action,
      ...(prior && { target: prior.target, expectedVersion: prior.version }),
      ...extra,
    });
    assert.equal(r.status, "succeeded", r.reason);
    return r;
  };
  const item = act(
    b,
    "template.craft",
    act(b, "template.create", null, { name: "晨光花架", description: "松木" }),
  );
  const order = act(a, "commission.create", null, {
    recipient: b,
    title: "私下约请",
    note: "私密约定",
    exchange: { kind: "coins", amount: 45 },
  });
  const offered = act(
    b,
    "commission.fulfill",
    act(b, "commission.respond", order, { decision: "accept" }),
    { itemId: item.target },
  );
  assert.equal(offered.commissionStatus, "delivered");
  const done = act(a, "commission.respond", offered, { decision: "confirm" });
  assert.equal(done.commissionStatus, "fulfilled");
  const placed = act(
    a,
    "item.place",
    { ...item, version: 2 },
    { placement: "public" },
  );
  act(b, "item.use", placed);
  assert.doesNotMatch(
    JSON.stringify([astralWorld(runtime), read()]),
    /私下约请|私密约定|society.commission|personalCoins|recentCoins|balanceAfter/,
  );
  const token = "test-admin-token-placeholder";
  const app = createServer({ runtime, token, allowLive: true });
  const base = "http://127.0.0.1:" + (await app.listen());
  t.after(() => app.close());
  const page = await newTestPage(t, browser);
  await page.addInitScript(
    (v) => window.sessionStorage.setItem("qq-unified-token", v),
    token,
  );
  await page.goto(base + "/home-space/#place/garden");
  await page
    .locator("aside .astral-pieces button")
    .filter({ hasText: "晨光花架" })
    .click();
  await page.locator("#astral-reader").getByText("看看这件物件的往事").click();
  await page
    .locator("#today-changes")
    .getByText(/用了一下「晨光花架」/)
    .first()
    .waitFor();
  assert.doesNotMatch(
    await page.locator("body").innerText(),
    /私下约请|私密约定/,
  );
  await page.goto(base + "/home-space/");
  const directory = page.locator("#astral-home-directory");
  if ((await directory.getAttribute("open")) === null)
    await directory.locator("summary").click();
  await directory.locator('[data-astral-directory-action="habitat"]').click();
  const reader = page.locator("#astral-reader");
  await reader.getByText("我的委托").waitFor();
  await reader.getByText(/私下约请.*已完成.*45 枚个人金币/).waitFor();
  await reader.getByText("个人钱包 · 255 枚金币").waitFor();
  await reader.getByText(/最近收支/).click();
  await reader.getByText(/委托结算.*-45 枚.*余额 255/).waitFor();
  await reader.getByText(/初次领取.*300 枚/).waitFor();
  assert.doesNotMatch(await reader.innerText(), /私密约定/);
});

test("Civilization keeps the place mounted and opens the archive from the venue and today", async (t) => {
  const browser = await browserFor(t);
  if (!browser) return;
  const { runtime } = setup(t);
  const who = "agent-0";
  const act = (action, extra) => {
    const result = runtime.gaia.societyActFor(who, {
      requestId: action,
      action,
      ...extra,
    });
    assert.equal(result.status, "succeeded", result.reason);
    return result;
  };
  const item = act("template.craft", {
    target: act("template.create", { name: "小花架", description: "春天" })
      .target,
    expectedVersion: 1,
  });
  const placed = act("item.place", {
    target: item.target,
    expectedVersion: item.version,
    placement: "public",
  });
  const { target } = act("exhibition.create", {
    theme: "第一场",
    seriesName: "四时",
    placeId: "garden",
  });
  act("exhibition.contribute", {
    target,
    expectedVersion: 1,
    source: { kind: "item", id: item.target, version: placed.version },
  });
  const entry = runtime.gaia.observeFor(who).society.exhibitions[0].entries[0];
  act("exhibition.arrange", {
    target,
    expectedVersion: 2,
    selection: [{ id: entry.id, required: true }],
  });
  act("exhibition.open", { target, expectedVersion: 3 });
  act("exhibition.series_update", {
    target,
    expectedVersion: 1,
    editionId: target,
    editionVersion: 4,
    purpose: "记住花期",
    conventions: ["留一朵花"],
  });
  const token = "test-admin-token-placeholder";
  const app = createServer({ runtime, token, allowLive: true });
  const base = "http://127.0.0.1:" + (await app.listen());
  t.after(() => app.close());
  const page = await newTestPage(t, browser);
  await page.addInitScript(
    (v) => window.sessionStorage.setItem("qq-unified-token", v),
    token,
  );
  await page.goto(base + "/home-space/#place/garden");
  const panel = page.locator("aside .astral-exhibitions");
  await panel.getByText("系列传承").click();
  const dialog = page.locator("dialog.astral-series");
  await dialog.getByText("记住花期", { exact: true }).waitFor();
  await panel.evaluate((node) => (node.dataset.original = "yes"));
  act("exhibition.close", { target, expectedVersion: 4 });
  act("exhibition.series_conclude", {
    target,
    expectedVersion: 2,
    editionId: target,
    editionVersion: 5,
    closingNote: "来年再相见",
  });
  await panel.getByText("曾在此办过的系列").waitFor();
  assert.equal(await panel.getAttribute("data-original"), "yes");
  assert.ok(await dialog.isVisible());
  await dialog.getByText("关闭").click();
  await panel.locator("summary").click();
  await panel.getByText("四时").click();
  await dialog.getByText(/来年再相见/).waitFor();
  if (process.env.GAIA_SERIES_SCREENSHOTS)
    await page.screenshot({
      path: join(process.env.GAIA_SERIES_SCREENSHOTS, "archive.png"),
    });
  await dialog.getByText("关闭").click();
  await page.goto(base + "/home-space/#today");
  const row = page
    .locator("#today-changes details")
    .filter({ hasText: "联展系列「四时」圆满收官啦" });
  await row.locator("summary").click();
  await row.getByText("系列传承").click();
  await dialog.getByText(/已圆满收官/).waitFor();
  await dialog.getByText("关闭").click();
  await page.goto(base + "/home-space/");
  const directory = page.locator("#astral-home-directory");
  if ((await directory.getAttribute("open")) === null)
    await directory.locator("summary").click();
  await directory.locator('[data-astral-directory-action="habitat"]').click();
  const reader = page.locator("#astral-reader");
  await reader.getByText(/四时.*已归档/).waitFor();
  const facts = await reader.innerText();
  assert.match(facts, /系列 · 更新约定/);
  assert.match(facts, /展览 · 更新（/);
  assert.doesNotMatch(facts, /(展览|委托|造物做法) · 更新约定/);
  assert.doesNotMatch(await reader.innerText(), /记住花期|留一朵花/);
  if (process.env.GAIA_SERIES_SCREENSHOTS)
    await page.screenshot({
      path: join(process.env.GAIA_SERIES_SCREENSHOTS, "habitat.png"),
    });
});

for (const scenario of ["pieces", "removed", "four", "rebook", "history"])
  test(
    "Civilization removes canceled archive content on paging: " + scenario,
    async (t) => {
      const browser = await browserFor(t);
      if (!browser) return;
      const { runtime } = setup(t);
      let request = 0;
      const who = "agent-0";
      const act = (action, extra) => {
        const result = runtime.gaia.societyActFor(who, {
          action,
          requestId: "archive-" + ++request,
          ...extra,
        });
        assert.equal(result.status, "succeeded", result.reason);
        return result;
      };
      function arrange(theme, count, extra) {
        const { target } = act("exhibition.create", {
          theme,
          placeId: "garden",
          ...extra,
        });
        for (let i = 1; i <= count; i++) {
          const item = act("template.craft", {
            target: act("template.create", {
              name: theme + i,
              description: "夜色",
            }).target,
            expectedVersion: 1,
          });
          const placed = act("item.place", {
            target: item.target,
            expectedVersion: 1,
            placement: "public",
          });
          act("exhibition.contribute", {
            target,
            expectedVersion: i,
            source: { kind: "item", id: item.target, version: placed.version },
          });
        }
        const { entries } = runtime.gaia
          .observeFor(who)
          .society.exhibitions.find((x) => x.id === target);
        return act("exhibition.arrange", {
          target,
          expectedVersion: count + 1,
          selection: entries.map(({ id }) => ({ id, required: false })),
        });
      }
      const whole = scenario === "removed";
      const cross = ["four", "rebook"].includes(scenario);
      const history = scenario === "history";
      const extra = { fromMs: 900000 };
      let root;
      for (let i = 0; i < (whole ? 0 : cross ? 3 : 1); i++) {
        const previous = arrange(
          "春灯" + i,
          1,
          i
            ? {
                continuedFrom: extra.continuedFrom,
                expectedVersion: extra.expectedVersion,
              }
            : {},
        );
        root ??= previous.target;
        const opened = act("exhibition.open", {
          target: previous.target,
          expectedVersion: previous.version,
        });
        extra.continuedFrom = opened.target;
        extra.expectedVersion = opened.version;
      }
      const show = arrange("冬灯", cross || history ? 6 : 8, extra);
      if (history)
        for (let i = 1; i <= 4; i++)
          act("exhibition.series_update", {
            target: root,
            editionId: show.target,
            editionVersion: show.version,
            expectedVersion: i,
            purpose: "改约" + i,
          });
      const token = "test-admin-token-placeholder";
      const app = createServer({ runtime, token, allowLive: true });
      const base = "http://127.0.0.1:" + (await app.listen());
      t.after(() => app.close());
      const page = await newTestPage(t, browser);
      await page.addInitScript(
        (v) => window.sessionStorage.setItem("qq-unified-token", v),
        token,
      );
      await page.goto(base + "/home-space/#place/garden");
      await page
        .locator("aside .astral-exhibitions")
        .getByText("系列传承")
        .first()
        .click();
      const dialog = page.locator("dialog.astral-series");
      await dialog.getByText(/冬灯6/).waitFor();
      const archive = async (cursor) => {
        const query = new URLSearchParams({
          id: root ?? show.target,
          ...(cursor && { cursor }),
        });
        const result = await fetch(base + "/api/gaia/astral-series?" + query, {
          headers: { "x-admin-token": token },
        });
        assert.equal(result.status, 200);
        return result.json();
      };
      const initial = await archive();
      assert.ok(initial.nextCursor);
      const next = await archive(initial.nextCursor);
      if (history) assert.equal(next.series.conventionHistory.length, 1);
      else if (cross) assert.equal(next.series.editions[0].edition, 1);
      else assert.equal(next.series.editions[0].entries.length, 2);
      act("exhibition.close", {
        target: show.target,
        expectedVersion: show.version,
      });
      if (scenario === "rebook")
        act("exhibition.create", {
          ...extra,
          theme: "重办新展",
          fromMs: 990000,
        });
      const response = page.waitForResponse(
        (r) =>
          r.url().includes("astral-series?") && r.url().includes("cursor="),
      );
      await dialog.getByText(history ? "加载更早改动" : "加载更早届次").click();
      if (whole) {
        assert.equal((await response).status(), 404);
        await dialog.waitFor({ state: "detached" });
      } else {
        const result = await (await response).json();
        assert.equal(result.restart, true);
        assert.equal(result.series, undefined);
        const reload = dialog.getByText("展品有变化，重新查看");
        await reload.waitFor();
        assert.doesNotMatch(await dialog.innerText(), /冬灯|已办|改约/);
        await reload.click();
        await dialog
          .getByText(scenario === "rebook" ? /重办新展/ : /春灯01/)
          .waitFor();
        await dialog
          .getByText(
            "已办 " + (scenario === "rebook" ? 4 : cross ? 3 : 1) + " 届",
          )
          .waitFor();
        assert.doesNotMatch(await dialog.innerText(), /冬灯|已办 2 届/);
      }
      if (process.env.GAIA_SERIES_SCREENSHOTS)
        await page.screenshot({
          path: join(
            process.env.GAIA_SERIES_SCREENSHOTS,
            scenario + "-reread.png",
          ),
        });
    },
  );
