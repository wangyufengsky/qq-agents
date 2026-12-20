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

function setup(t) {
  const cfg = config(3);
  cfg.gaia.avatarRoles = [a, b, c];
  for (const agent of cfg.agents) {
    agent.home.enabled = true;
    agent.tools.push(...GAIA_TOOLS);
  }
  const { runtime } = fixture(t, { cfg, clock: () => new Date(100) });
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
  const params = { ...ref(one), requestId: "one-click" };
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
