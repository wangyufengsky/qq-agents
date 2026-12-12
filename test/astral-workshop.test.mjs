/* global window */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { installWorldPack } from "../src/gaia/world-packs.mjs";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  copyWorkshopDraft,
  emptyWorkshopDraft,
} from "../public/home-space/astral-workshop-blueprint.mjs";
import { loadAstralContent } from "../src/gaia/astral-content.mjs";
import { astralBlueprintAt, marketPlace } from "../src/gaia/astral-npcs.mjs";
import { saveAstralTopology } from "../src/gaia/astral-topology.mjs";
import { adminAstralDiy } from "../src/gaia/astral-world.mjs";
import { createServer } from "../src/server.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import {
  sharedChromium,
  newTestPage,
  newTestContext,
} from "./fixtures/shared-chromium.mjs";
import { config, context, fixture } from "./helpers.mjs";

const browserForTest = sharedChromium(test);

const catalog = "/api/gaia/astral-blueprint-templates";
const topology = "/api/gaia/astral-topology";
const token = "test-admin-token-placeholder";
const headers = { "x-admin-token": token, "content-type": "application/json" };
const actor = "agent-0";
const create = (options) => ({
  action: "create-island",
  from: "garden",
  requestId: randomUUID(),
  name: "夹竹星岛",
  ...options,
});
const save = (options) => ({
  action: "save",
  expectedRevision: 0,
  requestId: randomUUID(),
  label: "夹竹星样板",
  draft: emptyWorkshopDraft(),
  ...options,
});

async function setup(t) {
  const cfg = config(1);
  cfg.gaia.avatarRoles = [actor];
  cfg.agents[0].tools.push(...GAIA_TOOLS);
  cfg.agents[0].subject.enabled = true;
  let now = 0;
  let calls = 0;
  const { runtime } = fixture(t, {
    cfg,
    clock: () => new Date(now),
    run() {
      calls++;
      throw Error("unexpected inference");
    },
  });
  runtime.syncGaia();
  runtime.gaia.worldFor(actor);
  const app = createServer({ runtime, token });
  const base = `http://127.0.0.1:${await app.listen()}`;
  t.after(() => app.close());
  const request = (path, method = "GET", body) =>
    fetch(base + path, { method, headers, body: body && JSON.stringify(body) });
  async function read(path) {
    const response = await request(path);
    assert.equal(response.status, 200);
    return response.json();
  }
  async function expect(path, method, body, status, code) {
    const response = await request(path, method, body);
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    if (code) assert.equal(result.error, code);
    return result;
  }
  return {
    runtime,
    base,
    read,
    expect,
    db: () => runtime.gaia.layoutDatabase(),
    calls: () => calls,
    advance(to) {
      now = to;
      runtime.syncGaia();
    },
  };
}

test("a resident variation can only become a workshop template by explicit admin copy", async (t) => {
  const f = await setup(t);
  const world = f.runtime.gaia.worldFor(actor);
  installWorldPack(
    world,
    JSON.parse(
      readFileSync(new URL("../src/gaia/packs/rose.json", import.meta.url)),
    ),
  );
  const receipt = await f.runtime.callTool(
    context(f.runtime, actor),
    "gaia_act",
    {
      action: "construct.design",
      templateRevision: 1,
      name: "小小花亭",
      purpose: "看海",
      at: [5, 2],
      requestId: randomUUID(),
    },
  );
  assert.equal(receipt.impact.reviewOnly, true);
  const id = receipt.target;
  assert.ok(!(await f.read(catalog)).templates.some((x) => x.id === id));
  assert.ok(
    (await f.read(catalog + "?resident=1")).templates.some((x) => x.id === id),
  );
  const copy = await f.read(
    catalog + "?resident=1&id=" + encodeURIComponent(id),
  );
  assert.equal(copy.id, undefined);
  assert.equal(copy.label, "小小花亭");
  assert.deepEqual(
    copy.blueprint.objects.find((x) => x.id === "pavilion").at,
    [5, 2],
  );
  const request = save({
    label: copy.label,
    draft: copyWorkshopDraft(copy.blueprint),
  });
  await f.expect(catalog, "POST", request, 200);
  assert.ok(
    !(await f.read(catalog)).templates.some((x) => x.label === copy.label),
  );
  const saved = await f.expect(catalog, "PUT", request, 200);
  assert.match(saved.id, /^workshop-/);
  assert.equal(
    f.db().prepare("SELECT count(*) n FROM creation_spaces").get().n,
    0,
  );
});

test("custom market art persists without market admission on a pre-workshop world", async (t) => {
  const f = await setup(t);
  f.db().exec("DROP TABLE astral_workshop_islands");
  f.runtime.gaia.close();
  assert.equal(marketPlace(f.db()), undefined);
  const inventory = () =>
    f.db().prepare("SELECT id FROM astral_npcs ORDER BY id").all();
  assert.deepEqual(inventory(), []);
  for (const [path, method] of [
    [catalog, "GET"],
    [catalog + "?catalog=1", "GET"],
    [catalog, "POST"],
    [catalog, "PUT"],
  ])
    assert.equal((await fetch(f.base + path, { method })).status, 401);
  const builtin = loadAstralContent().blueprints.get("tide-market");
  const copy = save({ draft: copyWorkshopDraft(builtin) });
  for (const method of ["POST", "PUT"]) {
    await f.expect(
      catalog,
      method,
      {
        ...copy,
        draft: { ...copy.draft, tiles: [{ id: "grass", frames: [] }] },
      },
      400,
      "HOME_SCENE_INVALID",
    );
    await f.expect(
      catalog,
      method,
      {
        ...copy,
        draft: { ...copy.draft, palette: [{ id: "sea", hex: "#abcdef" }] },
      },
      400,
      "HOME_SCENE_INVALID",
    );
    const oversize = emptyWorkshopDraft();
    oversize.objects = Array.from({ length: 120 }, (_, n) => ({
      id: "object-" + "a".repeat(31) + n,
      ref: "warm-lamp",
      at: [3, 3],
      name: "山".repeat(60),
    }));
    oversize.anchors.push(
      ...Array.from({ length: 120 - oversize.anchors.length }, (_, n) => ({
        id: "anchor-" + "a".repeat(31) + n,
        kind: "point",
        at: [2, 2],
        label: "岛".repeat(60),
      })),
    );
    const oversized = { ...copy, draft: oversize };
    assert.ok(Buffer.byteLength(JSON.stringify(oversize)) > 64_000);
    assert.ok(Buffer.byteLength(JSON.stringify(oversized)) <= 65_024);
    await f.expect(catalog, method, oversized, 400, "HOME_SCENE_INVALID");
  }
  const first = await f.expect(catalog, "PUT", copy, 200);
  assert.deepEqual(first, {
    id: "workshop-" + copy.requestId,
    revision: 1,
    archived: false,
  });
  const request = create({
    blueprintTemplateId: first.id,
    blueprintTemplateRevision: first.revision,
  });
  await f.expect(
    topology,
    "POST",
    { ...request, blueprintTemplateRevision: undefined },
    409,
    "HOME_REVISION_CONFLICT",
  );
  await f.expect(
    topology,
    "POST",
    { ...request, route: { kind: "sea-route", toAnchorId: "absent" } },
    400,
    "HOME_SCENE_INVALID",
  );
  const created = await f.expect(topology, "POST", request, 200);
  const board = astralBlueprintAt(f.db(), created.placeId);
  assert.deepEqual(board.objects, builtin.objects);
  assert.deepEqual(board.base, builtin.base);
  assert.deepEqual(board.access, builtin.access);
  assert.ok(board.anchors.some(({ id }) => id === "seed-shop"));
  assert.equal(marketPlace(f.db()), undefined);
  assert.deepEqual(inventory(), []);
  f.runtime.gaia.close();
  assert.equal(marketPlace(f.db()), undefined);
  assert.deepEqual(inventory(), []);
  assert.deepEqual(astralBlueprintAt(f.db(), created.placeId), board);
  const edit = save({
    id: first.id,
    expectedRevision: 1,
    draft: copy.draft,
    label: "改名后的样板",
  });
  const second = await f.expect(catalog, "PUT", edit, 200);
  assert.equal(second.revision, 2);
  await f.expect(
    topology,
    "POST",
    { ...request, requestId: randomUUID() },
    409,
    "HOME_REVISION_CONFLICT",
  );
  const archive = {
    action: "archive",
    id: first.id,
    expectedRevision: 2,
    requestId: randomUUID(),
  };
  const archived = await f.expect(catalog, "PUT", archive, 200);
  assert.deepEqual(archived, { id: first.id, revision: 3, archived: true });
  assert.deepEqual(await f.expect(catalog, "PUT", archive, 200), archived);
  assert.deepEqual(await f.expect(catalog, "PUT", copy, 200), first);
  assert.deepEqual(await f.expect(catalog, "PUT", edit, 200), second);
  await f.expect(
    catalog,
    "PUT",
    { ...copy, label: "变更请求内容" },
    409,
    "HOME_REQUEST_CONFLICT",
  );
  await f.expect(
    catalog,
    "PUT",
    { ...copy, id: first.id },
    409,
    "HOME_REQUEST_CONFLICT",
  );
  await f.expect(
    topology,
    "POST",
    { ...request, requestId: randomUUID(), blueprintTemplateRevision: 3 },
    409,
    "HOME_REVISION_CONFLICT",
  );
  assert.deepEqual(await f.expect(topology, "POST", request, 200), created);
  await f.expect(
    topology,
    "POST",
    { ...request, name: "变更岛名" },
    409,
    "GAIA_REQUEST_CONFLICT",
  );
  assert.ok(
    !(await f.read(catalog)).templates.some(({ id }) => id === first.id),
  );
  assert.deepEqual(astralBlueprintAt(f.db(), created.placeId), board);
  const official = await f.expect(
    topology,
    "POST",
    create({ blueprintTemplateId: "tide-market" }),
    200,
  );
  assert.equal(marketPlace(f.db()), official.placeId);
  assert.ok(inventory().length > 0);
  assert.equal(f.calls(), 0);
});

test("Chromium workshop publishes from an old world while preserving DIY and hand-dragged positions", async (t) => {
  const browser = await browserForTest(t);
  if (!browser) return;
  const f = await setup(t);
  const market = saveAstralTopology(
    f.runtime,
    create({
      blueprintTemplateId: "tide-market",
      name: "旧潮汐市集",
      route: {
        kind: "stone-path",
        toAnchorId: "north-entry",
        travelSeconds: 4,
      },
    }),
  ).placeId;
  const old = adminAstralDiy(f.runtime, {
    placeId: market,
    command: {
      action: "astral.diy",
      operation: "write",
      target: "tea-stall",
      text: "旧档留在茶摊的便签",
      requestId: randomUUID(),
      expectedRevision: 1,
    },
  });
  assert.equal(old.blueprintRevision, 2);
  const oldBoard = astralBlueprintAt(f.db(), market);
  assert.match(JSON.stringify(oldBoard.diy), /旧档留在茶摊的便签/);
  f.db().exec("DROP TABLE astral_workshop_islands");
  f.runtime.gaia.close();

  const session = await newTestContext(t, browser, {
    viewport: { width: 1440, height: 960 },
    reducedMotion: "reduce",
  });
  const errors = [];
  const shotDir = process.env.ASTRAL_WORKSHOP_ACCEPTANCE_DIR;
  if (shotDir) await mkdir(shotDir, { recursive: true });
  const capture = async (page, file) => {
    if (shotDir) await page.screenshot({ path: join(shotDir, file + ".png") });
  };
  async function windowAt({ authenticated = true } = {}) {
    const page = await session.newPage();
    page.setDefaultTimeout(10_000);
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("dialog", (dialog) => dialog.accept());
    if (authenticated)
      await page.addInitScript(
        (value) => window.sessionStorage.setItem("qq-unified-token", value),
        token,
      );
    await page.goto(f.base + "/home-space/");
    return page;
  }
  const page = await windowAt();
  const open = page.getByRole("button", { name: "造物台", exact: true });
  await open.waitFor();
  const island = page.locator(`.astral-island[data-place-id="${market}"]`);
  const bounds = await island.boundingBox();
  assert.ok(bounds);
  const x = bounds.x + bounds.width / 2,
    y = bounds.y + bounds.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 57, y + 39, { steps: 8 });
  await page.mouse.up();
  const graph = await f.read("/api/gaia/astral-world");
  const storageKey = "qq-agents:astral-layout:" + graph.worldId;
  const coordinates = () =>
    page.evaluate(
      (key) => JSON.parse(window.localStorage.getItem(key)),
      storageKey,
    );
  const dragged = await coordinates();
  assert.ok(dragged[market]);
  await page.reload();
  await open.waitFor();
  assert.deepEqual(await coordinates(), dragged);
  await open.focus();
  await capture(page, "01-map-workshop-entry");
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "造物台" });
  const draftName = dialog.getByLabel("样板名称");
  const board = dialog.locator(".astral-workshop-cursor");
  const status = dialog.getByRole("status");
  const saveButton = dialog.getByRole("button", { name: "保存样板" });
  const red = dialog.locator(
    '.astral-tile-overlay[data-kind="blocked"] [data-cell]',
  );
  async function paint(from, to = from) {
    const box = await board.boundingBox();
    const point = ([col, row]) => [
      box.x + ((col + 0.5) * box.width) / 20,
      box.y + ((row + 0.5) * box.height) / 12,
    ];
    await page.mouse.move(...point(from));
    await page.mouse.down();
    await page.mouse.move(...point(to), { steps: 12 });
    await page.mouse.up();
  }
  await draftName.fill("南风手作样板");
  const details = dialog.locator("details");
  assert.equal(await details.getAttribute("open"), null);
  await dialog.getByRole("button", { name: "海水" }).click();
  await paint([1, 7], [18, 7]);
  await red.first().waitFor();
  assert.match(await status.textContent(), /通往标记位置/);
  assert.equal(await saveButton.isDisabled(), true);
  await capture(page, "02-blocked-walking-route");
  await details.locator("summary").click();
  await dialog.getByRole("button", { name: "导出当前草稿" }).click();
  const json = dialog.getByRole("textbox", { name: "样板 JSON" });
  const broken = JSON.parse(await json.inputValue());
  assert.equal(broken.rows[7], "~".repeat(20));
  const failed = page.waitForResponse(
    (response) =>
      response.url().endsWith(catalog) &&
      response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "导入 JSON" }).click();
  assert.equal((await failed).status(), 400);
  await dialog.getByText(/从场景入口通往标记位置/).waitFor();
  await details.locator("summary").click();
  await dialog.getByRole("button", { name: "木栈板" }).click();
  await paint([9, 7]);
  await red.first().waitFor({ state: "detached" });
  await dialog.getByRole("button", { name: "标记入口" }).click();
  await paint([9, 10]);
  await dialog.getByLabel("码头 / 入口别名").fill("南方小码头");
  await dialog.getByLabel("街坊站位点别名").fill("草甸会合点");
  await dialog.getByLabel("建筑与摆件").selectOption("seed-shop");
  await paint([17, 4]);
  await red.first().waitFor();
  assert.match(await status.textContent(), /越界/);
  await dialog.getByRole("button", { name: "撤回一步" }).click();
  await red.first().waitFor({ state: "detached" });
  await dialog.getByLabel("建筑与摆件").selectOption("warm-lamp");
  await paint([6, 6]);
  await dialog.getByText("步行通路连通，可以保存。").waitFor();
  assert.equal(await saveButton.isEnabled(), true);
  await capture(page, "03-island-ready-to-save");
  await saveButton.click();
  await dialog.getByText("样板已保存 · 修订 1。").waitFor();
  const { id } = (await f.read(catalog)).templates.find(
    ({ label }) => label === "南风手作样板",
  );
  await page.reload();
  const secondWindow = await windowAt();
  async function reopen(target) {
    await target.getByRole("button", { name: "造物台", exact: true }).click();
    const targetDialog = target.getByRole("dialog", { name: "造物台" });
    await targetDialog
      .getByRole("combobox", { name: "岛屿样板", exact: true })
      .selectOption(id);
    await targetDialog
      .getByRole("button", { name: "载入", exact: true })
      .click();
    await targetDialog.getByLabel("样板名称").waitFor();
    await targetDialog.getByRole("button", { name: "归档样板" }).waitFor();
    return targetDialog;
  }
  const [one, two] = await Promise.all([reopen(page), reopen(secondWindow)]);
  assert.equal(
    await one.getByLabel("码头 / 入口别名").inputValue(),
    "南方小码头",
  );
  assert.equal(
    await two.getByLabel("街坊站位点别名").inputValue(),
    "草甸会合点",
  );
  await one.getByLabel("样板名称").fill("南风手作样板 · 定稿");
  await two.getByLabel("样板名称").fill("旧窗口改名");
  await one.getByRole("button", { name: "保存样板" }).click();
  await one.getByText("样板已保存 · 修订 2。").waitFor();
  await two.getByRole("button", { name: "保存样板" }).click();
  await two.getByText("当前样板已被其他窗口修改或归档，请重新读取。").waitFor();
  assert.equal(
    await two.getByRole("button", { name: "保存样板" }).isDisabled(),
    true,
  );
  await secondWindow.close();
  await one.getByRole("button", { name: "关闭", exact: true }).click();

  async function expand(name) {
    await page.getByRole("button", { name: "扩建世界", exact: true }).click();
    const expansion = page.getByRole("dialog", { name: "扩建世界" });
    await expansion.getByLabel("初始图纸").selectOption(id);
    await expansion.getByLabel("相连的公共岛屿").selectOption(market);
    await expansion.getByLabel("岛屿名称").fill(name);
    return expansion;
  }
  const requestIds = [];
  const disconnect = async (route) => {
    const body = route.request().postDataJSON();
    requestIds.push(body.requestId);
    assert.equal(body.blueprintTemplateRevision, 2);
    const result = await route.fetch();
    assert.equal(result.status(), 200);
    await route.abort("connectionreset");
  };
  const first = await expand("南风岛");
  await capture(page, "04-custom-template-in-expansion");
  await page.route("**" + topology, disconnect, { times: 1 });
  const submit = first.getByRole("button", { name: "新增岛屿" });
  await submit.click();
  await first.getByText("暂时无法确认更新结果，可重试相同内容。").waitFor();
  page.once("request", (request) =>
    requestIds.push(request.postDataJSON().requestId),
  );
  await submit.click();
  await page.locator("#astral-place .astral-pixel-scene canvas").waitFor();
  assert.equal(requestIds.length, 2);
  assert.equal(requestIds[0], requestIds[1]);
  const firstId = "island:" + requestIds[0];
  const worldApi = "/api/gaia/astral-world";
  const projected = await f.read(worldApi);
  assert.equal(
    projected.places.filter(({ name }) => name === "南风岛").length,
    1,
  );
  assert.deepEqual(
    projected.edges
      .filter(({ from, to }) => [from, to].includes(firstId))
      .map(({ from, to, route }) => [
        from,
        to,
        route.fromAnchorId,
        route.toAnchorId,
      ])
      .sort(),
    [
      [firstId, market, "entry", undefined],
      [market, firstId, undefined, "entry"],
    ].sort(),
  );
  assert.equal(
    projected.places.find(({ id }) => id === firstId).blueprint.base.legend.w
      .ref,
    "pier-planks",
  );

  async function move(target) {
    const [destination, anchor] = target.split("/");
    const ctx = context(f.runtime, actor, "@subject");
    const observe = () =>
      f.runtime.callTool(ctx, "gaia_observe", { detail: "l0" });
    const before = await observe();
    assert.ok(
      before.exits.some(({ to }) => to === destination),
      JSON.stringify(before.exits),
    );
    const command = {
      action: "move",
      target,
      mode: "walk",
      expectedVersion: before.my.avatarVersion,
      requestId: randomUUID(),
    };
    const act = () => f.runtime.callTool(ctx, "gaia_act", command);
    let result = await act();
    assert.equal(result.status, "running", JSON.stringify(result));
    while (result.status === "running") {
      const journey = f
        .db()
        .prepare("SELECT due_ms FROM astral_avatar_journeys")
        .get();
      f.advance(journey.due_ms);
      result = await act();
    }
    assert.ok(
      ["succeeded", "completed"].includes(result.status),
      JSON.stringify(result),
    );
    const { here } = await observe();
    assert.equal(here.id, destination);
    if (anchor) assert.equal(here.anchor, anchor);
  }
  await move(market);
  await move(firstId + "/workshop-station");
  await page.goto(f.base + "/home-space/");
  await page.getByRole("button", { name: "小镇", exact: true }).click();
  await page
    .locator("#astral-places")
    .getByRole("link", { name: /南风岛/ })
    .waitFor();
  assert.equal(
    await page.locator('#astral-plane [data-place-id="garden"]').count(),
    0,
  );
  await capture(page, "05-town-filter");
  await page
    .locator("#astral-places")
    .getByRole("link", { name: /南风岛/ })
    .click();
  await page.locator("#astral-place .astral-pixel-scene canvas").waitFor();
  await capture(page, "06-new-island-scene");

  await page.goto(f.base + "/home-space/");
  const next = await expand("南风二岛");
  await next.getByRole("button", { name: "新增岛屿" }).click();
  await page.locator("#astral-place .astral-pixel-scene canvas").waitFor();
  const secondId = (await f.read(worldApi)).places.find(
    ({ name }) => name === "南风二岛",
  ).id;
  const snapshot = astralBlueprintAt(f.db(), firstId);
  assert.deepEqual(astralBlueprintAt(f.db(), secondId), snapshot);
  await page.goto(f.base + "/home-space/");
  const final = await reopen(page);
  await final.getByLabel("样板名称").fill("第三次修改");
  await final.getByRole("button", { name: "草地", exact: true }).click();
  await paint([6, 3]);
  await final.getByRole("button", { name: "石路", exact: true }).click();
  await paint([7, 3]);
  await final.getByRole("button", { name: "保存样板" }).click();
  await final.getByText("样板已保存 · 修订 3。").waitFor();
  await final.getByRole("button", { name: "归档样板" }).click();
  await final.getByText("样板已归档。").waitFor();
  await final.getByRole("button", { name: "关闭", exact: true }).click();
  assert.deepEqual(astralBlueprintAt(f.db(), firstId), snapshot);
  assert.deepEqual(astralBlueprintAt(f.db(), secondId), snapshot);
  assert.deepEqual(astralBlueprintAt(f.db(), market), oldBoard);
  assert.deepEqual(await coordinates(), dragged);
  const guest = await windowAt({ authenticated: false });
  await guest.getByRole("link", { name: "前往管理台登录" }).waitFor();
  assert.equal(await guest.locator("#astral-workshop-open").isVisible(), false);
  await page.route("**" + catalog + "?catalog=1", (route) =>
    route.continue({
      headers: {
        ...route.request().headers(),
        "x-admin-token": "fixture-expired",
      },
    }),
  );
  await open.click();
  await page.getByText("登录已失效或当前没有权限。", { exact: true }).waitFor();
  assert.equal(await dialog.count(), 0);
  assert.equal(f.calls(), 0);
  assert.deepEqual(errors, []);
});

test("Chromium protects an unsaved workshop across navigation and releases it on sign-out", async (t) => {
  const browser = await browserForTest(t);
  if (!browser) return;
  const f = await setup(t);
  const base = f.base + "/home-space/";
  const shotDir = process.env.ASTRAL_WORKSHOP_NAVIGATION_DIR;
  if (shotDir) await mkdir(shotDir, { recursive: true });

  async function openFromGarden(t, { legacy = false, classic = false } = {}) {
    const page = await newTestPage(t, browser, { reducedMotion: "reduce" });
    page.setDefaultTimeout(8000);
    await page.addInitScript(
      (value) => window.sessionStorage.setItem("qq-unified-token", value),
      token,
    );
    if (classic)
      await page.addInitScript(() =>
        Object.defineProperty(window, "navigation", { value: undefined }),
      );
    const legacyRouter = process.env.ASTRAL_WORKSHOP_LEGACY_ROUTER;
    if (legacy && legacyRouter)
      await page.route("**/home-space/astral-world.mjs*", (route) =>
        route.fulfill({ path: legacyRouter, contentType: "text/javascript" }),
      );
    const prompts = [];
    let discard = false;
    page.on("dialog", (prompt) => {
      prompts.push(prompt.type());
      return discard ? prompt.accept() : prompt.dismiss();
    });
    await page.goto(base + "#place/garden");
    await page.getByRole("link", { name: "返回星图" }).click();
    if (legacy) {
      await page.waitForURL(base + "#world");
      if (legacyRouter) {
        await page.unroute("**/home-space/astral-world.mjs*");
      } else {
        // Recreate the entries left by the older router without requiring Git in CI.
        await page.evaluate(() => {
          window.history.replaceState(null, "", "#place/garden");
          window.history.pushState(null, "", "#world");
        });
      }
      await page.reload();
    }
    const open = page.getByRole("button", { name: "造物台", exact: true });
    await open.click();
    const dialog = page.getByRole("dialog", { name: "造物台" });
    const name = dialog.getByLabel("样板名称");
    const board = dialog.locator(".astral-workshop-cursor");
    const pixels = () =>
      dialog.locator("canvas").evaluate((canvas) => canvas.toDataURL());
    await name.waitFor();
    const blank = await pixels();
    async function edit() {
      await name.fill("航路草稿");
      await dialog.getByRole("button", { name: "木栈板" }).click();
      await board.press("Enter");
      await page.waitForFunction(
        (original) =>
          window.document
            .querySelector(".astral-workshop canvas")
            .toDataURL() !== original,
        blank,
      );
      assert.equal(
        await dialog.getByRole("button", { name: "保存样板" }).isEnabled(),
        true,
      );
      return pixels();
    }
    async function checkDraft(artwork) {
      assert.equal(page.url(), base + "#world");
      assert.equal(await name.inputValue(), "航路草稿");
      assert.equal(await pixels(), artwork);
    }
    return {
      page,
      open,
      dialog,
      name,
      board,
      pixels,
      prompts,
      edit,
      checkDraft,
      allowDiscard() {
        discard = true;
      },
    };
  }

  for (const finish of ["save", "discard", "revoked"])
    await t.test(
      `failed history recovery keeps the workshop until ${finish}`,
      async (t) => {
        const {
          page,
          dialog,
          name,
          board,
          pixels,
          prompts,
          edit,
          allowDiscard,
        } = await openFromGarden(t, { legacy: true, classic: true });
        const artwork = await edit();
        const original = await dialog.elementHandle();
        await page.evaluate(() => {
          const push = window.history.pushState;
          window.history.pushState = () => {
            window.history.pushState = push;
            window.workshopHistoryRejected = true;
            throw new window.DOMException(
              "Fixture rejects history mutation",
              "SecurityError",
            );
          };
        });
        await page.goBack();
        await page.waitForFunction(() => window.workshopHistoryRejected);
        assert.deepEqual(prompts, ["confirm"]);
        assert.equal(page.url(), base + "#place/garden");
        assert.equal(
          await original.evaluate((node) => node.isConnected),
          true,
          "the rejected navigation closed the original workshop",
        );
        assert.equal(await page.locator("#astral-world").isVisible(), true);
        assert.equal(await page.locator("#astral-place").isVisible(), false);
        assert.equal(await name.inputValue(), "航路草稿");
        assert.equal(await pixels(), artwork);
        const close = dialog.getByRole("button", { name: "关闭", exact: true });
        const save = dialog.getByRole("button", { name: "保存样板" });
        assert.equal(await save.isEnabled(), true);
        if (finish === "save") {
          if (shotDir)
            await page.screenshot({
              path: join(shotDir, "01-failed-recovery-draft.png"),
            });
          await name.fill("航路草稿续编");
          await board.press("ArrowRight");
          await board.press("Enter");
          await page.waitForFunction(
            (before) =>
              window.document
                .querySelector(".astral-workshop canvas")
                .toDataURL() !== before,
            artwork,
          );
          const response = page.waitForResponse(
            (event) =>
              event.url() === f.base + catalog &&
              event.request().method() === "PUT",
          );
          await save.click();
          const receipt = await (await response).json();
          await dialog.getByText("样板已保存 · 修订 1。").waitFor();
          const saved = await f.read(catalog + "?id=" + receipt.id);
          assert.equal(saved.revision, 1);
          assert.equal(saved.label, "航路草稿续编");
          assert.equal(saved.blueprint.base.rows[4].slice(9, 11), "ww");
          await close.click();
          assert.deepEqual(prompts, ["confirm"]);
        } else if (finish === "discard") {
          allowDiscard();
          await close.click();
          assert.deepEqual(prompts, ["confirm", "confirm"]);
        } else {
          await page.route(
            "**" + catalog,
            (route) =>
              route.continue({
                headers: {
                  ...route.request().headers(),
                  "x-admin-token": "fixture-expired",
                },
              }),
            { times: 1 },
          );
          await save.click();
          await page
            .getByText("登录已失效或当前没有权限。", { exact: true })
            .waitFor();
          assert.equal(await dialog.count(), 0);
          assert.deepEqual(prompts, ["confirm"]);
          await page.reload();
        }
        await page.locator("#astral-place").waitFor();
        assert.equal(page.url(), base + "#place/garden");
        assert.equal(await dialog.count(), 0);
        assert.equal(await page.locator("#astral-world").isVisible(), false);
        if (finish === "save" && shotDir)
          await page.screenshot({
            path: join(shotDir, "02-saved-and-synchronized.png"),
          });
      },
    );

  for (const classic of [false, true])
    await t.test(
      classic
        ? "unmarked legacy back without Navigation API"
        : "unmarked legacy back uses the real browser direction",
      async (t) => {
        const { page, dialog, prompts, edit, checkDraft, allowDiscard } =
          await openFromGarden(t, { legacy: true, classic });
        const artwork = await edit();
        const original = await dialog.elementHandle();
        const length = await page.evaluate(() => window.history.length);
        await page.goBack();
        await page.waitForURL(base + "#world").catch((error) => {
          assert.fail(
            `Cancel left ${new URL(page.url()).hash} with prompts ${JSON.stringify(prompts)}: ${error.message}`,
          );
        });
        assert.deepEqual(prompts, ["confirm"]);
        assert.equal(await page.locator("#astral-world").isVisible(), true);
        assert.equal(await page.locator("#astral-place").isVisible(), false);
        assert.equal(await original.evaluate((node) => node.isConnected), true);
        await checkDraft(artwork);
        if (shotDir && !classic)
          await page.screenshot({
            path: join(shotDir, "01-legacy-back-cancelled.png"),
          });
        await page.goBack();
        await page.waitForURL(base + "#world");
        assert.deepEqual(prompts, ["confirm", "confirm"]);
        assert.equal(await page.evaluate(() => window.history.length), length);
        await checkDraft(artwork);
        allowDiscard();
        await page.goBack();
        await page.locator("#astral-place").waitFor();
        assert.equal(page.url(), base + "#place/garden");
        assert.deepEqual(prompts, ["confirm", "confirm", "confirm"]);
      },
    );

  await t.test(
    "classic history preserves marked forward traversal and recovers a refused restore",
    async (t) => {
      const { page, open, dialog, prompts, edit, checkDraft, allowDiscard } =
        await openFromGarden(t, { classic: true });
      await dialog.getByRole("button", { name: "关闭", exact: true }).click();
      await page
        .locator("#astral-places")
        .getByRole("link", { name: /公共花园/ })
        .click();
      await page.locator("#astral-place").waitFor();
      await page.goBack();
      await open.click();
      const artwork = await edit();
      const length = await page.evaluate(() => window.history.length);
      await page.goForward();
      await page.waitForURL(base + "#world");
      assert.deepEqual(prompts, ["confirm"]);
      assert.equal(await page.evaluate(() => window.history.length), length);
      await checkDraft(artwork);

      await page.evaluate(() => {
        // Playwright traverses independently, so only the app's recovery is refused.
        window.history.go = () => {};
      });
      await page.goForward();
      await page.waitForURL(base + "#world");
      assert.deepEqual(prompts, ["confirm", "confirm"]);
      await checkDraft(artwork);
      allowDiscard();
      await page.goBack();
      await page.locator("#astral-place").waitFor();
      assert.equal(page.url(), base + "#place/garden");
      assert.deepEqual(prompts, ["confirm", "confirm", "confirm"]);
    },
  );

  await t.test(
    "back waits for a committed workshop save receipt without asking to discard",
    async (t) => {
      const { page, dialog, prompts, edit, checkDraft } =
        await openFromGarden(t);
      const artwork = await edit();
      const committed = Promise.withResolvers();
      const deliver = Promise.withResolvers();
      await page.route(
        "**" + catalog,
        async (route) => {
          const response = await route.fetch();
          committed.resolve({
            method: route.request().method(),
            status: response.status(),
            receipt: await response.json(),
          });
          await deliver.promise;
          await route.fulfill({ response });
        },
        { times: 1 },
      );
      await dialog.getByRole("button", { name: "保存样板" }).click();
      const { method, status, receipt } = await committed.promise;
      try {
        assert.equal(method, "PUT");
        assert.equal(status, 200);
        assert.equal(receipt.revision, 1);
        assert.equal((await f.read(catalog + "?id=" + receipt.id)).revision, 1);
        await page.goBack();
        await page.waitForURL(base + "#world");
        assert.deepEqual(prompts, []);
        await checkDraft(artwork);
        assert.equal(
          await dialog.getByRole("button", { name: "保存样板" }).isDisabled(),
          true,
        );
        if (shotDir)
          await page.screenshot({
            path: join(shotDir, "02-waiting-for-save-receipt.png"),
          });
      } finally {
        deliver.resolve();
      }
      await dialog.getByText("样板已保存 · 修订 1。").waitFor();
      await page.goBack();
      await page.locator("#astral-place").waitFor();
      assert.equal(page.url(), base + "#place/garden");
      assert.deepEqual(prompts, []);
    },
  );

  await t.test(
    "back cancellation preserves the live draft and both history entries",
    async (t) => {
      const {
        page,
        open,
        dialog,
        name,
        board,
        prompts,
        edit,
        checkDraft,
        allowDiscard,
      } = await openFromGarden(t);
      const artwork = await edit();
      const length = await page.evaluate(() => window.history.length);
      await page.goBack();
      await page.waitForURL(base + "#world");
      assert.deepEqual(prompts, ["confirm"]);
      await checkDraft(artwork);
      assert.equal(
        await board.evaluate(
          (node) => node === node.ownerDocument.activeElement,
        ),
        true,
      );
      if (shotDir)
        await page.screenshot({ path: join(shotDir, "01-back-cancelled.png") });
      await dialog.getByRole("button", { name: "关闭", exact: true }).click();
      await page.keyboard.press("Escape");
      assert.deepEqual(prompts, ["confirm", "confirm", "confirm"]);
      await checkDraft(artwork);
      allowDiscard();
      await page.goBack();
      await page.locator("#astral-place").waitFor();
      assert.equal(page.url(), base + "#place/garden");
      assert.equal(await dialog.count(), 0);
      await page.goForward();
      await open.click();
      await name.waitFor();
      assert.equal(await name.inputValue(), "");
      assert.equal(await page.evaluate(() => window.history.length), length);
      assert.deepEqual(prompts, ["confirm", "confirm", "confirm", "confirm"]);

      await edit();
      await dialog.getByRole("button", { name: "保存样板" }).click();
      await dialog.getByText("样板已保存 · 修订 1。").waitFor();
      await page.goBack();
      await page.locator("#astral-place").waitFor();
      assert.equal(page.url(), base + "#place/garden");
      await page.goForward();
      await open.click();
      await dialog
        .getByRole("combobox", { name: "岛屿样板", exact: true })
        .selectOption({ label: "航路草稿 · 自定义" });
      await dialog.getByRole("button", { name: "载入", exact: true }).click();
      await dialog.getByRole("button", { name: "归档样板" }).waitFor();
      assert.equal(await name.inputValue(), "航路草稿");
      await page.reload();
      await open.waitFor();
      assert.equal(await dialog.count(), 0);
      assert.deepEqual(prompts, ["confirm", "confirm", "confirm", "confirm"]);
    },
  );

  await t.test(
    "refresh asks once and either keeps or discards the same draft",
    async (t) => {
      const {
        page,
        open,
        dialog,
        name,
        prompts,
        edit,
        checkDraft,
        allowDiscard,
      } = await openFromGarden(t);
      const artwork = await edit();
      const length = await page.evaluate(() => window.history.length);
      const chromiumSession = await page.context().newCDPSession(page);
      // A cancelled reload has no load event for Playwright to wait for.
      await Promise.all([
        page.waitForEvent("dialog"),
        chromiumSession.send("Page.reload"),
      ]);
      assert.deepEqual(
        prompts,
        ["beforeunload"],
        "Refresh left the editor without a native prompt",
      );
      await checkDraft(artwork);
      if (shotDir)
        await page.screenshot({
          path: join(shotDir, "02-refresh-cancelled.png"),
        });
      allowDiscard();
      await page.reload();
      await open.click();
      await name.waitFor();
      assert.equal(await name.inputValue(), "");
      assert.equal(await page.evaluate(() => window.history.length), length);
      assert.deepEqual(prompts, ["beforeunload", "beforeunload"]);
      await dialog.getByRole("button", { name: "石路", exact: true }).click();
      await page.reload();
      await open.waitFor();
      assert.deepEqual(prompts, ["beforeunload", "beforeunload"]);
      await open.click();
      await edit();
      await dialog.getByRole("button", { name: "保存样板" }).click();
      await dialog.getByText("样板已保存 · 修订 1。").waitFor();
      await page.reload();
      await open.waitFor();
      assert.equal(await dialog.count(), 0);
      assert.deepEqual(prompts, ["beforeunload", "beforeunload"]);
    },
  );

  await t.test(
    "lost permission closes a dirty workshop without blocking reload",
    async (t) => {
      const { page, dialog, prompts, edit } = await openFromGarden(t);
      await edit();
      await page.route("**" + catalog, (route) =>
        route.continue({
          headers: {
            ...route.request().headers(),
            "x-admin-token": "fixture-expired",
          },
        }),
      );
      await dialog.getByRole("button", { name: "保存样板" }).click();
      await page
        .getByText("登录已失效或当前没有权限。", { exact: true })
        .waitFor();
      assert.equal(await dialog.count(), 0);
      await page.reload();
      await page.getByRole("button", { name: "造物台", exact: true }).waitFor();
      assert.deepEqual(prompts, []);
    },
  );
});
