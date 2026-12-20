import { readFileSync } from "node:fs";
import { createSocietyItem } from "../src/gaia/society-items.mjs";
import { defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { installWorldPack } from "../src/gaia/world-packs.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { adminUsePiece } from "../src/gaia/astral-world.mjs";
import { seedGenesisPlant } from "./fixtures/gaia-genesis-plant.mjs";
import { createServer } from "../src/server.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { scopedCatalog } from "../src/tools/catalog.mjs";
import { sharedChromium, newTestPage } from "./fixtures/shared-chromium.mjs";
import { config, context, fixture } from "./helpers.mjs";
const browserForTest = sharedChromium(test);

const [a, b, c] = ["agent-0", "agent-1", "agent-2"];
const flowers = {
  name: "花架",
  description: "四季花",
  interaction: {
    label: "换一页",
    effect: "花香来了",
    pages: ["桃花", "荷花", "菊花"],
  },
};
const ref = ({ target, version }) => ({ target, expectedVersion: version });

function setup(t, clock = () => new Date(100)) {
  const cfg = config(3);
  cfg.gaia.avatarRoles = [a, b, c];
  for (const agent of cfg.agents) {
    agent.home.enabled = true;
    agent.tools.push(...GAIA_TOOLS);
  }
  const { runtime } = fixture(t, { cfg, clock });
  runtime.initializeRuntime();
  const actor = (id) => context(runtime, id, "@world");
  const act = (who, action, params = {}) =>
    runtime.callModelTool(
      typeof who === "string" ? actor(who) : who,
      "gaia_act",
      { action, requestId: randomUUID(), ...params },
    );
  const read = async (who) =>
    (
      await runtime.callModelTool(
        typeof who === "string" ? actor(who) : who,
        "gaia_observe",
        { detail: "l1", focus: "society" },
      )
    ).society;
  const place = async (who, template) => {
    const made = await act(who, "template.craft", ref(template));
    return act(who, "item.place", { ...ref(made), placement: "public" });
  };
  return { runtime, act, actor, read, place };
}

test("Forge copies a public recipe with credit and turns just one page on one object", async (t) => {
  const { runtime, act, read, actor, place } = setup(t);
  const specs = scopedCatalog(runtime, actor(a), {
    names: ["gaia_act", "gaia_observe"],
  }).tools;
  const spec = specs.find((s) => s.name === "gaia_act");
  for (const name of ["template.remix", "template.preview", "pages"]) {
    assert.ok(spec.description.includes(name), name);
    assert.ok(JSON.stringify(spec.inputSchema).includes(name), name);
  }
  assert.match(
    specs.find((s) => s.name === "gaia_observe").description,
    /work\.page/,
  );
  const original = await act(a, "template.create", {
    ...flowers,
    visibility: "public",
  });
  const interaction = {
    ...flowers.interaction,
    pages: ["春日合照", "夏日晚霞", "秋日山林"],
  };
  const copy = await act(b, "template.remix", {
    ...ref(original),
    name: "照片架",
    interaction,
  });
  const mine = (await read(b)).templates.find((x) => x.id === copy.target);
  assert.equal(mine.visibility, "private");
  assert.equal(mine.derivedFrom.originalAuthorName, runtime.agent(a).name);
  assert.equal((await act(c, "template.remix", ref(copy))).status, "rejected");
  assert.equal(
    (await act(b, "template.preview", { ...ref(copy), page: 2 })).preview.text,
    "夏日晚霞",
  );
  const one = await place(b, copy),
    two = await place(b, copy);
  await act(b, "template.update", {
    ...ref(copy),
    interaction: flowers.interaction,
  });
  const nearby = async (ctx) =>
    (await runtime.callModelTool(ctx, "gaia_observe", { detail: "l0" })).seen
      .works;
  const local = (await nearby(actor(c))).find((i) => i.id === one.target);
  assert.deepEqual(local.draft, { action: "item.use", ...ref(one) });
  assert.equal(local.remix, undefined);
  const params = { ...local.draft, requestId: "one-click" };
  const clicked = await act(c, "item.use", params);
  assert.equal(clicked.page, 2);
  assert.match(clicked.feedback, /夏日晚霞/);
  assert.deepEqual(await act(c, "item.use", params), clicked);
  runtime.gaia.close();
  const view = await read(a);
  const saved = view.items.find((i) => i.id === one.target);
  assert.equal(saved.work.page, 2);
  assert.equal(saved.work.interaction.pages[1], "夏日晚霞");
  assert.equal(
    saved.work.derivedFrom.originalAuthorName,
    runtime.agent(a).name,
  );
  assert.equal(view.items.find((i) => i.id === two.target).work.page, 1);
  assert.equal(
    view.templates.find((i) => i.id === original.target).name,
    "花架",
  );
  assert.equal((await act(a, "item.use", ref(one))).page, 3);
  assert.equal((await act(a, "item.use", ref(one))).page, 1);
});

test("previewing does not spend wood or retain access after a recipe is withdrawn", async (t) => {
  const { runtime, actor, act } = setup(t);
  const materials = [
    { packId: "flower-stand", packVersion: 1, material: "wood", count: 1 },
  ];
  const source = await act(a, "template.create", {
    ...flowers,
    materials,
    sharedWith: [b],
  });
  const before = await act(b, "template.preview", ref(source));
  assert.equal(before.preview.text, "桃花");
  assert.equal(
    (await act(b, "template.craft", ref(source))).status,
    "rejected",
  );
  assert.equal(
    (await act(b, "template.remix", ref(source))).status,
    "rejected",
  );
  const reader = actor(b);
  const pending = await runtime.callTool(
    reader,
    "gaia_act",
    { action: "template.preview", requestId: randomUUID(), ...ref(source) },
    { deferInput: true },
  );
  await act(a, "template.update", { ...ref(source), sharedWith: [] });
  assert.deepEqual(await runtime.directToolOutput(reader, pending), {
    status: "withheld",
  });
  await assert.rejects(
    runtime.callModelTool(reader, "gaia_action_status", {
      requestId: before.requestId,
    }),
    { message: "GAIA_ACTION_NOT_FOUND" },
  );
});

test("a rejected page does not disable a fixed craft or the following read in that turn", async (t) => {
  const { actor, act, read } = setup(t);
  const template = await act(a, "template.create", {
    ...flowers,
    visibility: "public",
  });
  const guarded = actor(b);
  guarded.privateRead.add("operations:fixture");
  await assert.rejects(
    act(guarded, "template.remix", {
      ...ref(template),
      interaction: flowers.interaction,
    }),
    { message: "HOME_SOURCE_DENIED" },
  );
  const made = await act(guarded, "template.craft", ref(template));
  assert.equal(made.status, "succeeded");
  assert.ok(
    (await read(guarded)).items.some(
      (i) => i.id === made.target && i.work.page === 1,
    ),
  );
  assert.ok(guarded.privateRead.has("operations:fixture"));
});

test("a human turns the displayed page on Astral and a resident reads it", async (t) => {
  const browser = await browserForTest(t);
  if (!browser) return;
  const { runtime, act, place, read } = setup(t);
  const caption = "菊花沿着河岸开了一路，最后一朵挨着桥头的路灯。".repeat(6);
  const recipe = await act(a, "template.create", {
    ...flowers,
    interaction: { ...flowers.interaction, pages: ["桃花", "荷花", caption] },
  });
  const piece = await place(a, recipe);
  const token = "test-admin-token-placeholder";
  const app = createServer({ runtime, token, allowLive: true });
  t.after(() => app.close());
  const base = "http://127.0.0.1:" + (await app.listen());
  const page = await newTestPage(t, browser, {
    viewport: { width: 390, height: 844 },
    reducedMotion: "reduce",
  });
  await page.addInitScript(
    (value) => sessionStorage.setItem("qq-unified-token", value),
    token,
  );
  await page.goto(base + "/home-space/#place/garden");
  await page
    .locator('[data-astral-facility="' + piece.target + '"]')
    .first()
    .click({ timeout: 12000 });
  const panel = page.locator("#astral-reader");
  await panel.getByText("桃花", { exact: true }).waitFor({ timeout: 8000 });
  const response = page.waitForResponse(
    (r) => r.url().endsWith("/api/gaia/astral-item"),
    { timeout: 8000 },
  );
  await panel.getByRole("button", { name: "换一页", exact: true }).click();
  const use = await response;
  await panel.getByText("荷花", { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(
    await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    true,
  );
  if (process.env.XINGYU_SCREENSHOT_DIR)
    await page.screenshot({
      path: process.env.XINGYU_SCREENSHOT_DIR + "/page-object.png",
    });
  const replay = await fetch(use.url(), {
    method: "POST",
    headers: { "x-admin-token": token, "content-type": "application/json" },
    body: use.request().postData(),
  });
  assert.deepEqual(await replay.json(), await use.json());
  assert.equal(
    (await read(c)).items.find((i) => i.id === piece.target).work.page,
    2,
  );
  await page.setViewportSize({ width: 320, height: 704 });
  const turn = panel.getByRole("button", { name: "换一页", exact: true });
  await turn.click({ timeout: 5000 });
  await panel.getByText(caption, { exact: true }).waitFor({ timeout: 5000 });
  const bounds = await turn.boundingBox();
  assert.ok(
    bounds && bounds.y + bounds.height <= 704 && bounds.x + bounds.width <= 320,
  );
  await act(a, "item.place", { ...ref(piece), placement: "stored" });
  const stale = await fetch(use.url(), {
    method: "POST",
    headers: { "x-admin-token": token, "content-type": "application/json" },
    body: JSON.stringify({
      ...use.request().postDataJSON(),
      requestId: randomUUID(),
    }),
  });
  assert.notEqual((await stale.json()).status, "succeeded");
});

test("a visitor's retry keeps completed world deadlines and turns the page once", async (t) => {
  const { runtime, act, place } = setup(t);
  const piece = await place(a, await act(a, "template.create", flowers));
  const world = runtime.gaia.publicWorld();
  seedGenesisPlant(world);
  world.batchSize = 1;
  const now = world.clock();
  world.clock = () => now + 5000;
  const input = { ...ref(piece), placeId: "garden", requestId: randomUUID() };
  assert.throws(() => adminUsePiece(runtime, input), /GAIA_BACKLOG_PENDING/);
  const plant = () =>
    JSON.parse(
      world.db.prepare("SELECT state FROM entities WHERE id='plant'").get()
        .state,
    );
  assert.equal(plant().stage, "sprout");
  const clicked = adminUsePiece(runtime, input);
  assert.equal(plant().stage, "flower");
  assert.equal(clicked.page, 2);
  assert.deepEqual(adminUsePiece(runtime, input), clicked);
});

test("visitors at the garden shelf turn their own page and a withdrawn exhibit disappears", async (t) => {
  const browser = await browserForTest(t);
  if (!browser) return;
  let now = 100;
  const { runtime, act, place, read, actor } = setup(t, () => new Date(now));
  const manifest = JSON.parse(
    readFileSync(
      new URL("../src/gaia/packs/flower-stand.json", import.meta.url),
    ),
  );
  installWorldPack(runtime.gaia.worldFor(a), manifest);
  runtime.home.garden.initialize(runtime.now(), defaultGardenSettings());
  for (const who of [a, b])
    assert.equal(
      (
        await act(who, "materials.claim", {
          packId: manifest.packId,
          version: 1,
        })
      ).status,
      "succeeded",
    );
  const design = await act(b, "construct.design", {
    name: "花园一角",
    purpose: "看看月光下的花草",
    templateRevision: 3,
    at: [5, 4],
  });
  let p = design;
  for (const who of [a, b])
    p = await act(who, "construct.sponsor", {
      target: p.target,
      wood: 1,
      durationMs: 300000,
    });
  for (const who of [a, c])
    p = await act(who, "construct.vote", { ...ref(p), vote: "yes" });
  assert.equal(p.result, "adopted");
  let first;
  for (const [who, name] of [
    [a, "月光"],
    [c, "林间"],
  ]) {
    const piece = await place(
      who,
      await act(who, "template.create", {
        ...flowers,
        name,
        description: "在画布上种一朵花。",
      }),
    );
    const post = (await read(who)).availableActions.find(
      (x) => x.action === "shelf.submit" && x.source.id === piece.target,
    );
    assert.ok(post);
    const submitted = await act(who, post.action, post);
    assert.equal(submitted.status, "succeeded");
    first ??= submitted;
  }
  const token = "test-admin-token-placeholder";
  const app = createServer({ runtime, token, allowLive: true });
  t.after(() => app.close());
  const base = "http://127.0.0.1:" + (await app.listen());
  const page = await newTestPage(t, browser, {
    viewport: { width: 390, height: 844 },
    reducedMotion: "reduce",
  });
  await page.addInitScript(
    (value) => sessionStorage.setItem("qq-unified-token", value),
    token,
  );
  await page.goto(base + "/home-space/#place/garden");
  const shelf = page.locator(".astral-shelf");
  const icon = page.locator(
    '#astral-place [data-facility="display-shelf"][role="button"]',
  );
  await icon.first().click();
  await shelf.getByText("月光", { exact: true }).waitFor();
  assert.ok(
    await shelf.evaluate(
      (el) =>
        el === el.ownerDocument.activeElement &&
        el.scrollWidth <= el.clientWidth + 1,
    ),
  );
  await shelf.getByRole("button", { name: "下一件" }).click();
  await shelf.getByText("林间", { exact: true }).waitFor();
  assert.equal((await read(c)).shelf.entries[0].title, "月光");
  createSocietyItem(
    { db: runtime.gaia.layoutDatabase() },
    {
      id: "neighbor-table",
      itemType: "table",
      place: "garden",
      portable: false,
    },
  );
  await page.evaluate(() => globalThis.dispatchEvent(new Event("online")));
  await page
    .locator('#astral-place [data-instance="neighbor-table"]')
    .waitFor({ state: "attached" });
  assert.equal(await shelf.locator("strong").textContent(), "林间");
  await shelf.scrollIntoViewIfNeeded();
  if (process.env.XINGYU_SCREENSHOT_DIR)
    await page.screenshot({
      path: process.env.XINGYU_SCREENSHOT_DIR + "/public-shelf.png",
    });
  await shelf.getByRole("button", { name: "打开摆件" }).click();
  const reader = page.locator("#astral-reader");
  await reader.getByText("桃花", { exact: true }).waitFor();
  await reader.getByRole("button", { name: "换一页" }).click();
  await reader.getByText("荷花", { exact: true }).waitFor();
  await reader.getByRole("button", { name: "返回当前场景" }).click();
  await shelf.getByText("林间", { exact: true }).waitFor();
  assert.equal((await read(c)).shelf.entries[0].title, "月光");
  await page.reload();
  await shelf.getByText("月光", { exact: true }).waitFor();
  const change = async (who, reason) => {
    const { shelf } = await read(who);
    return act(who, "proposal.create", {
      target: shelf.id,
      expectedVersion: shelf.version,
      durationMs: 300000,
      shelfMode: shelf.rule.shelfMode === "daily" ? "submission" : "daily",
      reason,
    });
  };
  const vote = async (who, p) =>
    act(who, "proposal.vote", { ...ref(p), vote: "yes" });
  const guarded = actor(b);
  guarded.privateRead.add("operations:fixture");
  await assert.rejects(change(guarded, "仅作受限测试"), {
    message: "HOME_SOURCE_DENIED",
  });
  const daily = await change(c, "让后来的画也有机会");
  const voted = await vote(guarded, daily);
  assert.equal(voted.result, "open");
  assert.equal((await vote(a, voted)).result, "adopted");
  assert.equal((await read(guarded)).shelf.rule.shelfMode, "daily");
  assert.ok(guarded.privateRead.has("operations:fixture"));
  await page.evaluate(() => globalThis.dispatchEvent(new Event("online")));
  await shelf.getByText(/首展 · 每日轮展.*让后来的画也有机会/).waitFor();
  now += 86400000;
  runtime.syncGaia();
  const clock = () => runtime.gaia.worldFor(a).clockState();
  for (let i = 0; i < 100 && clock().logicalMs < clock().targetMs; i++)
    runtime.syncGaia();
  assert.equal(clock().logicalMs, clock().targetMs);
  await page.evaluate(() => globalThis.dispatchEvent(new Event("online")));
  await shelf.getByText("2 / 2", { exact: true }).waitFor();
  assert.equal(await shelf.locator("strong").textContent(), "月光");
  await page.reload();
  await shelf.getByText("林间", { exact: true }).waitFor();
  if (process.env.XINGYU_SCREENSHOT_DIR) {
    await shelf.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: process.env.XINGYU_SCREENSHOT_DIR + "/shelf-rotation.png",
    });
  }
  // This visitor has never turned the page. A vote changes the next visit only.
  const plain = await change(a, "想顺着投稿读故事");
  assert.equal((await vote(c, await vote(a, plain))).result, "adopted");
  await page.evaluate(() => globalThis.dispatchEvent(new Event("online")));
  await shelf.getByText(/首展 · 按投稿顺序.*想顺着投稿读故事/).waitFor();
  await shelf.getByText(/上次决定 · 每日轮展.*让后来的画也有机会/).waitFor();
  assert.equal(await shelf.locator("strong").textContent(), "林间");
  await page.reload();
  await shelf.getByText("月光", { exact: true }).waitFor();
  await shelf.getByText(/上次决定 · 每日轮展.*让后来的画也有机会/).waitFor();
  assert.ok(await shelf.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  if (process.env.XINGYU_SCREENSHOT_DIR) {
    await shelf.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: process.env.XINGYU_SCREENSHOT_DIR + "/shelf-rule.png",
    });
  }
  await act(a, "shelf.withdraw", { target: first.target });
  await page.evaluate(() => globalThis.dispatchEvent(new Event("online")));
  await shelf.getByText("林间", { exact: true }).waitFor();
  assert.equal(await shelf.getByText("月光", { exact: true }).count(), 0);
  assert.ok(await shelf.getByRole("button", { name: "下一件" }).isHidden());

  const seats = (await read(b)).availableActions.find(
    (x) => x.action === "proposal.create" && x.target === "neighbor-table",
  );
  assert.equal((await act(b, seats.action, seats)).status, "succeeded");
  await page.goto(base + "/home-space/");
  const directory = page.locator("#astral-home-directory");
  if ((await directory.getAttribute("open")) === null)
    await directory.locator("summary").click();
  await directory.locator('[data-astral-directory-action="habitat"]').click();
  await reader.getByText("社区提案", { exact: true }).waitFor();
  await reader
    .getByText("花园一角 · 公共展架 · 按投稿顺序", { exact: true })
    .waitFor();
  assert.match(await reader.innerText(), /展架投稿 · 已撤回/);
  const proposals = reader
    .locator("h4", { hasText: "社区提案" })
    .locator("xpath=following-sibling::ul[1]");
  assert.match(await proposals.innerText(), /设施使用名额 3.*征集中/);
  assert.match(
    await proposals.innerText(),
    /展架首展 · 每日轮展.*让后来的画也有机会.*已采纳/,
  );
  assert.match(
    await proposals.innerText(),
    /展架首展 · 按投稿顺序.*想顺着投稿读故事.*已采纳/,
  );
  if (process.env.XINGYU_SCREENSHOT_DIR) {
    await proposals.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: process.env.XINGYU_SCREENSHOT_DIR + "/shelf-decisions.png",
    });
  }
});

test("a public work points to its own reusable recipe while it is visible", async (t) => {
  const { act, runtime, actor, place } = setup(t);
  const source = await act(a, "template.create", {
    ...flowers,
    visibility: "public",
  });
  const piece = await place(a, source);
  const nearby = async (ctx) =>
    (
      await runtime.callModelTool(ctx, "gaia_observe", { detail: "l0" })
    ).seen.works.find((i) => i.id === piece.target);
  const guard = actor(b);
  guard.allowedTools = ["gaia_observe"];
  assert.equal((await nearby(guard)).draft, undefined);
  assert.equal((await nearby(guard)).remix, undefined);
  const { remix } = await nearby(actor(b));
  assert.deepEqual(remix, { action: "template.remix", ...ref(source) });
  assert.equal((await act(b, remix.action, remix)).status, "succeeded");
  await act(a, "template.update", { ...ref(source), visibility: "private" });
  assert.equal((await nearby(actor(b))).remix, undefined);
});
