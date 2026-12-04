/* global window */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { areaKind, areaKinds } from "../public/home-space/area-kinds.mjs";
import { library } from "../public/home-space/astral-art.mjs";
import { createServer } from "../src/server.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { config, fixture } from "./helpers.mjs";

const kind = "observatory";
const worldPath = "/api/gaia/astral-world";
const worldProjection = worldPath + "?paperType=" + kind;
const paperProjection = "/api/home/overview?paperType=" + kind;
const scenePath = "/api/home/scene?type=" + kind;

function observatory(findArea, id) {
  const part = "test-observatory-telescope";
  const grip = {
    shape: "ellipse",
    xy: [0, -9],
    rx: 16,
    ry: 4,
    rotate: -24,
    fill: "$glass",
  };
  const stand = {
    shape: "path",
    d: [
      ["M", 0, -10],
      ["L", -7, 0],
      ["M", 0, -10],
      ["L", 7, 0],
    ],
    fill: "none",
    stroke: "$timber",
    weight: 2,
  };
  const area = {
    ...findArea("workshop"),
    label: "观景台",
    surface: "deck",
    palette: () => ({ glass: "#357885" }),
    actions: ["guide"],
    furniture: {
      paper: () => ({
        objects: [
          {
            id: "telescope",
            asset: "guide",
            base: { x: 50, y: 68, w: 26 },
            phone: null,
            z: 3,
            zone: "main",
          },
        ],
        parents: {},
      }),
      world: { telescope: [2.5, 2.5, 1.14, part] },
      actions: { telescope: "guide" },
    },
    openParams: { facility: "local", sceneType: id },
    route: {
      worldDestination: true,
      paper: {
        ...findArea("living").route.paper,
        path: id,
        title: "观景台",
        actions: ["guide"],
        openActions: ["guide"],
        hotspotOverrides: {},
      },
    },
  };
  return { area, part, shapes: [stand, grip] };
}

async function capture(page, name) {
  const directory = process.env.XINGYU_SCREENSHOT_DIR;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: path.join(directory, name + ".png") });
}

test("registered public observatory uses real scene furniture, HTTP validators and paper actions", async (t) => {
  const { area, part, shapes } = observatory(areaKind, kind);
  areaKinds[kind] = area;
  library[part] = shapes;
  t.after(() => {
    delete areaKinds[kind];
    delete library[part];
  });

  const cfg = config(1);
  cfg.gaia = { avatarRoles: ["agent-0"] };
  const { runtime } = fixture(t, { cfg });
  runtime.syncGaia();
  runtime.gaia.worldFor("agent-0");
  const db = runtime.gaia.layoutDatabase();
  db.prepare("INSERT INTO places(id,access) VALUES(?,'public')").run(kind);

  const token = "test-admin-token-placeholder";
  const server = createServer({ runtime, token });
  const base = "http://127.0.0.1:" + (await server.listen());
  t.after(() => server.close());
  const read = (route, tag) =>
    fetch(base + route, {
      headers: { "x-admin-token": token, ...(tag && { "if-none-match": tag }) },
    });

  const world = await read(worldPath);
  assert.equal(world.status, 200);
  const place = (await world.json()).places.find(({ id }) => id === kind);
  assert.equal(place.kind, kind);
  assert.equal(place.name, "观景台");
  const [telescope] = place.sceneObjects;
  assert.deepEqual(
    [telescope.id, telescope.asset, telescope.x, telescope.y, telescope.w],
    ["telescope", "guide", 50, 68, 26],
  );

  const scene = await read(scenePath);
  assert.equal(scene.status, 200);
  const initial = await scene.json();
  assert.equal(initial.layout.sceneId, kind);
  assert.deepEqual(place.layout, initial.layout);
  assert.deepEqual(initial.capabilities, {
    read: true,
    write: false,
    publish: false,
  });

  const tags = new Map();
  let revision;
  for (const route of [worldProjection, paperProjection]) {
    const response = await read(route);
    assert.equal(response.status, 200);
    const value = (await response.json()).paperProjection.scene;
    revision ??= value.revision;
    assert.ok(revision);
    assert.equal(value.revision, revision);
    assert.deepEqual(value.capabilities, initial.capabilities);
    const tag = response.headers.get("etag");
    assert.ok(tag);
    tags.set(route, tag);
    const unchanged = await read(route, tag);
    assert.equal(unchanged.status, 304);
    assert.equal(unchanged.headers.get("etag"), tag);
    assert.equal(await unchanged.text(), "");
  }

  await t.test(
    "Chromium opens the registered telescope from canonical and old Astral URLs",
    async (t) => {
      let executablePath;
      try {
        executablePath = findScreenshotBrowser();
      } catch {
        t.skip("local Chromium unavailable");
        return;
      }
      const browser = await chromium.launch({ executablePath, headless: true });
      t.after(() => browser.close());
      const page = await browser.newPage({
        viewport: { width: 1280, height: 870 },
        reducedMotion: "reduce",
      });
      page.setDefaultTimeout(8000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.addInitScript((admin) => {
        window.sessionStorage.setItem("qq-unified-token", admin);
      }, token);

      const additions = {
        "area-kinds.mjs": `areaKinds[${JSON.stringify(kind)}] = (${observatory.toString()})(areaKind, ${JSON.stringify(kind)}).area;`,
        "astral-art.mjs": `library[${JSON.stringify(part)}] = ${JSON.stringify(shapes)};`,
      };
      await page.route(
        (url) => Object.hasOwn(additions, url.pathname.split("/").at(-1)),
        async (route) => {
          const original = await route.fetch();
          assert.equal(original.status(), 200);
          const module = new URL(route.request().url()).pathname
            .split("/")
            .at(-1);
          await route.fulfill({
            contentType: "text/javascript",
            body: (await original.text()) + "\n" + additions[module],
          });
        },
      );

      await page.goto(base + "/home-space/#place/observatory");
      await page.getByRole("heading", { name: "观景台" }).waitFor();
      const worldTelescope = page.locator(
        '#astral-place [data-instance="telescope"][role="button"]',
      );
      assert.equal(await worldTelescope.getAttribute("data-ref"), part);
      await capture(page, "observatory-astral");
      const dialog = page.getByRole("dialog", { name: "参观小册" });
      await worldTelescope.click();
      await dialog.waitFor();
      await capture(page, "observatory-guide");
      await dialog.getByRole("button", { name: "返回当前场景" }).click();
      await dialog.waitFor({ state: "hidden" });

      await page.goto(base + "/home-space/#observatory");
      await page.waitForURL(base + "/home-space/#place/observatory");
      assert.equal(await worldTelescope.getAttribute("data-ref"), part);
      assert.equal(await page.locator("#paper-home").isVisible(), false);
      await worldTelescope.click();
      await dialog.waitFor();
      assert.deepEqual(errors, []);
    },
  );

  const write = await fetch(base + scenePath, {
    method: "PUT",
    headers: { "x-admin-token": token, "content-type": "application/json" },
    body: JSON.stringify({
      requestId: randomUUID(),
      expectedRevision: initial.layoutRevision,
      rosterRevision: initial.rosterRevision,
      layout: { ...initial.layout, palette: "blue" },
    }),
  });
  assert.equal(write.status, 403);
  assert.equal((await write.json()).error, "HOME_WRITE_DENIED");
  assert.deepEqual(
    (await (await read(scenePath)).json()).layout,
    initial.layout,
  );

  const unknown = await read("/api/home/scene?type=unregistered");
  assert.equal(unknown.status, 400);
  assert.equal((await unknown.json()).error, "HOME_SCENE_INVALID");

  db.prepare(
    "UPDATE places SET access='private',owner='administrator' WHERE id=?",
  ).run(kind);
  const blocked = await read(scenePath);
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).error, "HOME_SOURCE_DENIED");
  for (const route of [worldProjection, paperProjection]) {
    const rechecked = await read(route, tags.get(route));
    assert.equal(rechecked.status, 200);
    assert.notEqual(rechecked.headers.get("etag"), tags.get(route));
    const value = await rechecked.json();
    assert.equal(value.paperProjection.scene, null);
    if (route === worldProjection)
      assert.equal(
        value.places.some(({ id }) => id === kind),
        false,
      );
  }
});
