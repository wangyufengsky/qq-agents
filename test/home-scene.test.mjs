import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import crypto, { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { frameworkBuildDigest } from "../src/core/framework-knowledge.mjs";
import { catalog } from "../public/home-preview/catalog.mjs";
import { createTemplate } from "../public/home-preview/templates.mjs";
import {
  makeScene,
  validateScene,
  resolveScene,
} from "../public/home-preview/scene.mjs";
import { createServer } from "../src/server.mjs";
import { fixture } from "./helpers.mjs";

const room = () => createTemplate("room");
test("home assets have verified WebP bytes, bounded display rectangles and provenance", () => {
  assert.equal(Object.keys(catalog).length, 28);
  let total = 0;
  for (const [id, a] of Object.entries(catalog)) {
    const b = fs.readFileSync(
      new URL(`../public/home-preview/${a.file}`, import.meta.url),
    );
    assert.equal(b.subarray(8, 12).toString(), "WEBP");
    assert.equal(b.length, a.bytes);
    assert.equal(createHash("sha256").update(b).digest("hex"), a.sha256);
    assert.equal(a.transparent, id !== "room-board");
    assert.match(a.sourceSha256, /^[a-f0-9]{64}$/);
    assert.equal(a.license, "MIT");
    const [x, y, w, h] = a.bounds;
    assert.ok(
      x >= 0 &&
        y >= 0 &&
        w > 0 &&
        h > 0 &&
        x + w <= a.width &&
        y + h <= a.height,
    );
    total += b.length;
  }
  assert.ok(total < 8_000_000);
});
test("home templates use stable anchors, semantic actions and bounded hall pagination", () => {
  for (const count of [0, 1, 2, 3, 4, 7]) {
    const doors = [];
    for (let page = 1; page <= Math.max(1, Math.ceil(count / 3)); page++) {
      const t = createTemplate("hall", count, page);
      const scene = makeScene(t, "hall");
      for (const mobile of [false, true]) {
        const objects = resolveScene(scene, t, catalog, mobile);
        assert.ok(
          objects.every((o) => o.anchorId === o.id && Number.isFinite(o.x)),
        );
      }
      const ds = t.objects.filter((o) => o.id.startsWith("door-"));
      assert.ok(ds.length <= 3);
      doors.push(...ds.map((o) => o.id));
    }
    assert.deepEqual(
      doors,
      Array.from({ length: count }, (_, i) => `door-${i + 1}`),
    );
  }
  const study = createTemplate("study");
  assert.deepEqual(study.hotspots, {
    desk: "write-story",
    shelf: "read-story",
  });
  for (const mobile of [false, true]) {
    const objects = resolveScene(
      makeScene(study, "study"),
      study,
      catalog,
      mobile,
    );
    assert.equal(objects.find((o) => o.id === "shelf").asset, "study-bookcase");
    assert.ok(
      objects.find((o) => o.id === "desk").x <
        objects.find((o) => o.id === "shelf").x,
    );
  }
  assert.throws(() => createTemplate("hall", 7, 4), /HOME_SCENE_INVALID/);
  assert.throws(() => createTemplate("unknown"), /HOME_SCENE_INVALID/);
});
test("home child papers inherit movement, scale, mirror and hiding on both layouts", () => {
  const t = room(),
    scene = makeScene(t, "room-1");
  for (const mobile of [false, true]) {
    const before = resolveScene(scene, t, catalog, mobile);
    scene.objects = {
      desk: { dx: 5, dy: -2, scale: 1.1, hidden: true, flip: true, z: 8 },
    };
    const after = resolveScene(scene, t, catalog, mobile);
    const desk = after.find((o) => o.id === "desk"),
      card = after.find((o) => o.id === "card");
    const oldDesk = before.find((o) => o.id === "desk"),
      oldCard = before.find((o) => o.id === "card");
    assert.ok(
      Math.abs(card.x - (desk.x - (oldCard.x - oldDesk.x) * 1.1)) < 1e-8,
    );
    assert.ok(Math.abs(card.w - oldCard.w * 1.1) < 1e-8);
    assert.equal(card.hidden, true);
    assert.equal(card.flip, true);
    assert.equal(card.z, 9);
    assert.equal(t.hotspots.card, "intro");
    scene.objects = {};
  }
});
test("home catalog variants and palettes preserve semantic entries", () => {
  const t = room(),
    scene = makeScene(t, "room-1");
  scene.objects = {
    desk: { asset: "desk-simple", assetVersion: 1 },
    shelf: { hidden: true },
  };
  scene.palette = "blue";
  const objects = resolveScene(scene, t, catalog, false);
  assert.equal(objects.find((o) => o.id === "desk").asset, "desk-simple");
  assert.equal(objects.find((o) => o.id === "bed").asset, "bed-blue");
  assert.equal(objects.find((o) => o.id === "rug").asset, "rug-blue");
  assert.equal(t.hotspots.shelf, "works");
  assert.equal(t.hotspots.envelope, "letters");
  assert.ok(!JSON.stringify(scene).includes('"base"'));
});
test("home rejects invalid saved layouts, unknown fields, versions and unsafe substitutions", () => {
  const t = room();
  const invalid = [
    null,
    [],
    { ...makeScene(t, "room-1"), schemaVersion: 2 },
    { ...makeScene(t, "room-1"), palette: "unknown" },
    {
      ...makeScene(t, "room-1"),
      hotspots: { card: "https://example.invalid" },
    },
  ];
  for (const objects of [
    { desk: { asset: "bed" } },
    { desk: { assetVersion: 2 } },
    { desk: { scale: NaN } },
    { desk: { dx: Infinity } },
    { desk: { z: 2.5 } },
    { desk: { hidden: "true" } },
    { desk: { dx: 7 } },
    { desk: { scale: 0 } },
    { unknown: {} },
    { desk: { src: "https://example.invalid" } },
    JSON.parse('{"__proto__":{}}'),
  ])
    invalid.push({ ...makeScene(t, "room-1"), objects });
  for (const value of invalid)
    assert.throws(() => validateScene(value, t, catalog), /HOME_SCENE_INVALID/);
  const cycle = room();
  cycle.objects.find((o) => o.id === "desk").parentId = "card";
  assert.throws(
    () => resolveScene(makeScene(cycle, "room-1"), cycle, catalog, false),
    /HOME_SCENE_INVALID/,
  );
  const missing = room();
  missing.objects[0].parentId = "absent";
  assert.throws(
    () => resolveScene(makeScene(missing, "room-1"), missing, catalog, false),
    /HOME_SCENE_INVALID/,
  );
});
test("retained home scene assets keep host/origin checks, deny writes and arbitrary files", async (t) => {
  const f = fixture(t),
    app = createServer({
      runtime: f.runtime,
      token: "test-admin-token-placeholder",
    });
  const port = await app.listen();
  t.after(() => app.close());
  const base = `http://127.0.0.1:${port}`;
  for (const file of ["catalog.mjs", "scene.mjs", "templates.mjs"]) {
    const module = await fetch(base + "/home-preview/" + file);
    assert.equal(module.status, 200);
    assert.match(module.headers.get("content-type"), /javascript/);
    assert.match(
      module.headers.get("content-security-policy"),
      /connect-src 'none'/,
    );
    await module.arrayBuffer();
  }
  const image = await fetch(base + "/home-preview/assets/door.webp", {
    method: "HEAD",
  });
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/webp");
  assert.equal(await image.text(), "");
  assert.equal((await fetch(base + "/home-space/unknown.woff2")).status, 404);
  assert.equal(
    (await fetch(base + "/home-space/")).headers.get("cache-control"),
    "no-store",
  );
  assert.equal(
    (await fetch(base + "/home-preview/catalog.mjs", { method: "POST" }))
      .status,
    405,
  );
  for (const path of ["/home-preview", "/home-preview/"])
    assert.equal((await fetch(base + path)).status, 404);
  for (const file of [
    "app.mjs",
    "style.css",
    "paper-board.mjs",
    "config.json",
    "assets/unknown.webp",
    "%2e%2e%2fpackage.json",
    "assets/%2e%2e/package.json",
  ])
    assert.equal((await fetch(base + "/home-preview/" + file)).status, 404);
  assert.equal(
    (
      await fetch(base + "/home-preview/catalog.mjs", {
        headers: { origin: "https://example.invalid" },
      })
    ).status,
    403,
  );
  const foreignHost = await new Promise((resolve, reject) => {
    const req = http.get(
      base + "/home-preview/catalog.mjs",
      { headers: { host: "example.invalid" } },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", reject);
  });
  assert.equal(foreignHost, 403);
  assert.equal((await fetch(base + "/api/config")).status, 401);
});

test("rewritten assets and pet sprites reuse their SHA-256 on repeated requests", async (t) => {
  const { runtime } = fixture(t);
  runtime.framework = { version: { buildDigest: "b7e5020000000000" } };
  const server = createServer({
    runtime,
    token: "test-admin-token-placeholder",
  });
  const base = `http://127.0.0.1:${await server.listen()}`;
  t.after(() => server.close());
  const originalHash = createHash;
  const hashes = t.mock.method(crypto, "createHash", originalHash);
  syncBuiltinESMExports();
  t.after(() => {
    hashes.mock.restore();
    syncBuiltinESMExports();
  });
  const paths = [
    "/home-space/responsive.css",
    "/home-space/paper-font.css",
    "/garden-art/art.css",
    "/garden-art/art.js",
    "/home-space/pet-assets/fish/idle.webp",
    ...new Set(
      Object.values(catalog).map(({ file }) => "/home-preview/" + file),
    ),
    "/home-space/astral-art.mjs",
    "/home-space/astral-world.css",
    "/home-space/astral-map.mjs",
    "/home-space/astral-blueprint.mjs",
  ];
  const seen = new Map();
  for (const file of paths) {
    const cold = await fetch(base + file);
    assert.equal(cold.status, 200, file);
    const etag = cold.headers.get("etag");
    assert.match(etag, /^"[a-f0-9]{64}"$/, file);
    seen.set(file, { etag, bytes: await cold.arrayBuffer() });
  }

  const afterCold = hashes.mock.callCount();
  assert.ok(afterCold > 24);
  for (const [file, { etag, bytes }] of seen) {
    const repeat = await fetch(base + file);
    assert.equal(repeat.headers.get("etag"), etag, file);
    assert.deepEqual(await repeat.arrayBuffer(), bytes, file);
    const revalidated = await fetch(base + file, {
      headers: { "if-none-match": etag },
    });
    assert.equal(revalidated.status, 304, file);
    assert.equal(hashes.mock.callCount(), afterCold, file);
  }
});

test("packaged home assets revalidate scripts and styles, and cache only versioned images and fonts indefinitely", async (t) => {
  const f = fixture(t);
  const token = "test-admin-token-placeholder";
  const buildDigest = frameworkBuildDigest(
    fileURLToPath(new URL("..", import.meta.url)),
  );
  f.runtime.framework = { version: { buildDigest } };
  const app = createServer({ runtime: f.runtime, token });
  const base = `http://127.0.0.1:${await app.listen()}`;
  t.after(() => app.close());
  for (const path of [
    "/home-space/astral-world.mjs",
    "/home-space/paper-font.css",
    "/garden-art/art.js",
    "/garden-art/art.css",
    "/role-atlas.js",
    "/dream.css",
  ]) {
    const first = await fetch(base + path);
    assert.equal(first.status, 200, path);
    assert.equal(first.headers.get("cache-control"), "no-cache", path);
    const etag = first.headers.get("etag");
    assert.ok(etag, path);
    await first.arrayBuffer();

    const second = await fetch(base + path, {
      headers: { "if-none-match": `"outdated", W/${etag}` },
    });
    assert.equal(second.status, 304, path);
    assert.equal(second.headers.get("etag"), etag, path);
    assert.equal((await second.arrayBuffer()).byteLength, 0, path);
  }

  const fontCss = await (
    await fetch(base + "/home-space/paper-font.css")
  ).text();
  const fontPath = fontCss.match(
    /paper-nest-hand-common\.woff2\?v=[a-f0-9]+/,
  )[0];
  const gardenCss = await (await fetch(base + "/garden-art/art.css")).text();
  const query = "?v=" + buildDigest.slice(0, 16);
  assert.ok(gardenCss.includes("paper.webp" + query));
  assert.ok(
    (await (await fetch(base + "/garden-art/art.js")).text()).includes(
      `const bundledArtQuery = "${query}";`,
    ),
  );
  assert.ok(
    (await (await fetch(base + "/dream.css")).text()).includes(
      "moon-lake.webp" + query,
    ),
  );
  assert.ok(
    (await (await fetch(base + "/role-atlas.js")).text()).includes(
      `const bundledArtQuery = "${query}";`,
    ),
  );
  const storyCss = await (await fetch(base + "/home-space/stories.css")).text();
  const storyArt = storyCss.match(/story-header\.webp\?v=[a-f0-9]+/)[0];
  for (const [path, type] of [
    ["/home-space/" + fontPath, "font/woff2"],
    ["/home-space/" + storyArt, "image/webp"],
    ["/garden-art/soil-normal.webp" + query, "image/webp"],
    ["/garden-art/paper.webp" + query, "image/webp"],
    ["/dream-art/moon-lake.webp" + query, "image/webp"],
    ["/role-art/fish.webp" + query, "image/webp"],
    [
      `/home-preview/${catalog.door.file}?v=${catalog.door.sha256.slice(0, 16)}`,
      "image/webp",
    ],
  ]) {
    const response = await fetch(base + path, { method: "HEAD" });
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("content-type"), type, path);
    assert.equal(
      response.headers.get("cache-control"),
      "public, max-age=31536000, immutable",
      path,
    );
    if (type === "font/woff2") {
      const length = Number(response.headers.get("content-length"));
      assert.ok(length > 0 && length <= 1_500_000);
    }
    assert.equal((await response.arrayBuffer()).byteLength, 0, path);

    const unversioned = path.split("?")[0];
    for (const url of [unversioned, unversioned + "?v=outdated"]) {
      const legacy = await fetch(base + url, { method: "HEAD" });
      assert.equal(legacy.status, 200, url);
      assert.equal(legacy.headers.get("cache-control"), "no-cache", url);
    }
  }
  for (const path of [
    "/",
    "/home-space/",
    "/home-space/stories/",
    "/api/config",
  ]) {
    const response = await fetch(base + path, {
      headers: { "x-admin-token": token, "if-none-match": "*" },
    });
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("cache-control"), "no-store", path);
    assert.equal(response.headers.get("etag"), null, path);
    await response.arrayBuffer();
  }
});
