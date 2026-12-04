import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import {
  astralPetAssetFiles,
  serveAstralPetAssets,
} from "../src/home/astral-pet-assets.mjs";
import { astralPet } from "../public/home-space/astral-pet.mjs";

test("bundled astral pets expose the same packs and assets without runtime access", async (t) => {
  const buildQuery = "?v=5970bd4ced8a48f9";
  const server = createServer(async (req, res) => {
    if (
      await serveAstralPetAssets(
        req,
        res,
        new URL(req.url, "http://local"),
        buildQuery,
      )
    )
      return;
    res.writeHead(404);
    res.end();
  });
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base =
    "http://127.0.0.1:" + server.address().port + "/home-space/pet-assets/";
  const response = await fetch(base + "catalog.json");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const { packs, frame, attribution } = await response.json();
  assert.deepEqual(Object.keys(packs).sort(), ["cat", "dragon", "fish"]);
  assert.deepEqual(frame, { width: 640, height: 360, columns: 8 });
  assert.match(attribution.license, /by-nc-sa/);
  for (const [role, pack] of Object.entries(packs)) {
    assert.ok(pack.actions.some(({ name }) => name === pack.idle));
    assert.ok(pack.actions.some(({ category }) => category === "小动作"));
    assert.ok(pack.portrait.endsWith(buildQuery));
    const portrait = await fetch(new URL(pack.portrait, base));
    assert.equal(portrait.headers.get("content-type"), "image/webp");
    assert.equal(
      portrait.headers.get("cache-control"),
      "public, max-age=31536000, immutable",
    );
    const unversioned = await fetch(base + role + "/idle.webp", {
      method: "HEAD",
    });
    assert.equal(unversioned.headers.get("cache-control"), "no-cache");
    const revalidated = await fetch(base + role + "/idle.webp", {
      headers: { "if-none-match": portrait.headers.get("etag") },
    });
    assert.equal(revalidated.status, 304);
    const bytes = Buffer.from(await portrait.arrayBuffer());
    assert.equal(bytes.toString("ascii", 8, 12), "WEBP");
    assert.ok(bytes.length < 100_000);
    const idle = pack.actions.find(({ name }) => name === pack.idle);
    assert.ok(idle.url.endsWith(buildQuery));
    const sheet = await fetch(new URL(idle.url, base), { method: "HEAD" });
    assert.equal(sheet.status, 200);
    assert.equal(
      sheet.headers.get("cache-control"),
      "public, max-age=31536000, immutable",
    );
    assert.ok(Number(sheet.headers.get("content-length")) > bytes.length);
    assert.equal((await sheet.arrayBuffer()).byteLength, 0);
  }
  await Promise.all(
    Array.from(astralPetAssetFiles.values(), (file) => access(file)),
  );
  for (const path of [
    "fish/000000000000.webp",
    "custom/idle.webp",
    "fish/%2e%2e%2f%2e%2e%2fdesktop%2fhome%2fmain.mjs",
    "fish/52cdbcb79a90.webp",
  ]) {
    const missing = await fetch(base + path);
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get("cache-control"), "no-store");
  }
  assert.equal(
    (await fetch(base + "catalog.json", { method: "POST" })).status,
    405,
  );
});

test("astral residents keep their explicit appearance and render an escaped placeholder for unknown art", () => {
  assert.match(
    astralPet({ id: "custom", art: "dragon" }),
    /dragon\/idle\.webp/,
  );
  assert.match(astralPet({ id: "fish" }), /data-astral-pet="fish"/);
  assert.doesNotMatch(
    astralPet({ id: "fish" }, { preview: true }),
    /data-astral-pet=/,
  );
  assert.doesNotMatch(astralPet({ id: "fish", art: null }), /<image/);
  const unknown = astralPet({ id: "fish", art: "custom", name: "<角色>" });
  assert.match(unknown, /&lt;角色&gt;/);
  assert.doesNotMatch(unknown, /<image|<角色>/);
});
