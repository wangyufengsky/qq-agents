import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import {
  creationAct,
  creationView,
  installWorldPack,
  listWorldPacks,
  retireWorldPack,
  tickWorldPacks,
  verifyWorldPack,
} from "../src/gaia/world-packs.mjs";
import { societyAct, societyEventsFor } from "../src/gaia/society.mjs";
import { downgradeWorldSchemaForTest } from "./fixtures/gaia-schema.mjs";

const manifest = JSON.parse(
  readFileSync(
    new URL("../examples/gaia-packs/rose.json", import.meta.url),
    "utf8",
  ),
);
const owner = "agent-owner";
const helper = "agent-helper";
const outsider = "agent-outsider";

function fixture(t, { install = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gaia-pack-rule-"));
  const file = join(dir, "gaia.sqlite");
  let time = 1000;
  const open = (create) => new WorldKernel(file, { clock: () => time, create });
  let world = open(true);
  world.initialize();
  world.setupCommunity();
  for (const role of [owner, helper, outsider])
    world.bindAvatar(role, "fixture-" + role);
  if (install) installWorldPack(world, manifest);
  t.after(() => {
    world.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    get world() {
      return world;
    },
    reopen() {
      world.close();
      world = open(false);
    },
    time(ms) {
      time += ms;
      world.advance();
      return tickWorldPacks(world);
    },
    act(role, action, parameters) {
      return creationAct(world, role, {
        action,
        requestId: randomUUID(),
        ...parameters,
      });
    },
    view(role) {
      return creationView(world, role);
    },
  };
}

const pack = { packId: manifest.packId, version: 1 };
const ok = (result) => {
  assert.equal(result.status, "succeeded", result.reason);
  return result;
};
const bad = (result, reason) => {
  assert.equal(result.status, "rejected");
  assert.equal(result.reason, reason);
};
const dto = (result) => ({
  target: result.target,
  expectedVersion: result.version,
});

function plant(f) {
  ok(f.act(owner, "materials.claim", pack));
  const made = ok(f.act(owner, "item.craft", { ...pack, recipeId: "rose" }));
  return ok(f.act(owner, "item.plant", dto(made)));
}

test("Pack verification is deterministic and rejects code, missing references and cycles", () => {
  const valid = verifyWorldPack(manifest);
  assert.equal(
    verifyWorldPack(JSON.parse(JSON.stringify(manifest))).digest,
    valid.digest,
  );
  assert.throws(
    () => verifyWorldPack({ ...manifest, script: "new Function('')" }),
    /GAIA_PACK_INVALID/,
  );
  assert.throws(
    () =>
      verifyWorldPack({
        ...manifest,
        rules: [{ ...manifest.rules[0], to: "bud" }],
      }),
    /GAIA_PACK_INVALID/,
  );
  assert.throws(
    () =>
      verifyWorldPack({
        ...manifest,
        recipes: [{ ...manifest.recipes[0], itemId: "missing" }],
      }),
    /GAIA_PACK_INVALID/,
  );
  assert.throws(
    () =>
      verifyWorldPack({
        ...manifest,
        activities: [
          {
            id: "bad",
            label: "Bad reference",
            spaceId: "missing",
            kind: "gathering",
            capacity: 2,
            durationMs: 1000,
          },
        ],
      }),
    /GAIA_PACK_INVALID/,
  );
});

test("Pack recipes debit material atomically, and request replay does not duplicate items", (t) => {
  const f = fixture(t, { install: false });
  const varied = structuredClone(manifest);
  varied.materials.push({ id: "ribbon", count: 1 });
  varied.recipes.unshift({
    id: "ribbon-only",
    label: "缎带",
    itemId: "rose",
    materials: [{ id: "ribbon", count: 1 }],
  });
  varied.recipes[1].materials.push({ id: "ribbon", count: 1 });
  installWorldPack(f.world, varied);
  const claim = { action: "materials.claim", requestId: randomUUID(), ...pack };
  const first = ok(creationAct(f.world, owner, claim));
  assert.deepEqual(creationAct(f.world, owner, claim), first);
  bad(f.act(owner, "materials.claim", pack), "GAIA_PACK_CONFLICT");
  const request = {
    action: "item.craft",
    requestId: randomUUID(),
    ...pack,
    recipeId: "ribbon-only",
  };
  const minted = ok(creationAct(f.world, owner, request));
  assert.deepEqual(creationAct(f.world, owner, request), minted);
  bad(
    f.act(owner, "item.craft", { ...pack, recipeId: "rose" }),
    "GAIA_PACK_MATERIALS",
  );
  assert.equal(f.view(owner).items.length, 1);
  assert.equal(
    f.view(owner).materials.find(({ id }) => id === "garden-clipping").quantity,
    1,
  );
  assert.equal(f.view(helper).items.length, 0);
});

test("Pack growth pins version, identity, causal root and ownership across retirement and restart", (t) => {
  const f = fixture(t);
  const planted = plant(f);
  assert.ok(f.view(helper).entities.some(({ id }) => id === planted.target));
  const watered = ok(f.act(helper, "item.water", dto(planted)));
  bad(f.act(outsider, "item.water", dto(watered)), "GAIA_TARGET_UNAVAILABLE");
  retireWorldPack(f.world, manifest.packId, 1);
  assert.throws(
    () => installWorldPack(f.world, { ...manifest, label: "更改同版" }),
    /GAIA_PACK_CONFLICT/,
  );
  installWorldPack(f.world, {
    ...manifest,
    version: 2,
    rules: [{ ...manifest.rules[0], delayMs: 2000 }],
  });
  assert.deepEqual(
    listWorldPacks(f.world).map(({ version, status }) => [version, status]),
    [
      [1, "retired"],
      [2, "installed"],
    ],
  );
  bad(f.act(helper, "materials.claim", pack), "GAIA_PACK_UNAVAILABLE");
  f.reopen();
  assert.deepEqual(f.time(999), { processed: 0, blocked: 0 });
  assert.equal(f.view(helper).entities[0].state.stage, "bud");
  assert.deepEqual(f.time(1), { processed: 1, blocked: 0 });
  const flower = f
    .view(helper)
    .entities.find(({ id }) => id === planted.target);
  const page = societyEventsFor(f.world, helper, watered.eventSeq - 1);
  const wateredFact = page.events.find(
    ({ type }) => type === "creation.item.watered",
  );
  const bloomedFact = page.events.find(
    ({ type }) => type === "creation.item.bloomed",
  );
  assert.equal(wateredFact.entityId, planted.target);
  assert.equal(bloomedFact.rootSeq, planted.eventSeq);
  assert.equal(bloomedFact.causeSeq, watered.eventSeq);
  assert.equal(bloomedFact.atMs, 1000);
  assert.equal(flower.state.stage, "bloom");
  const harvest = { target: flower.id, expectedVersion: flower.version };
  bad(f.act(helper, "item.harvest", harvest), "GAIA_TARGET_UNAVAILABLE");
  const picked = ok(f.act(owner, "item.harvest", harvest));
  const gift = ok(
    societyAct(f.world, owner, {
      requestId: randomUUID(),
      action: "item.offer",
      ...dto(picked),
      recipient: helper,
    }),
  );
  ok(
    societyAct(f.world, helper, {
      requestId: randomUUID(),
      action: "item.respond",
      ...dto(gift),
      decision: "accept",
    }),
  );
  assert.ok(f.view(helper).items.some(({ id }) => id === planted.target));
  assert.equal(
    f.view(owner).items.some(({ id }) => id === planted.target),
    false,
  );
});

test("Pack v5 migration keeps the world and existing Society tables intact", (t) => {
  const f = fixture(t, { install: false });
  const worldId = f.world.status().worldId;
  const preexisting = societyAct(f.world, owner, {
    requestId: "fixture-old-society",
    action: "activity.create",
    kind: "gathering",
    access: "public",
    capacity: 2,
    durationMs: 1000,
  });
  downgradeWorldSchemaForTest(f.world.db, 4);
  f.reopen();
  assert.equal(f.world.status().worldId, worldId);
  assert.equal(f.world.db.prepare("PRAGMA user_version").get().user_version, 5);
  assert.equal(
    societyEventsFor(f.world, owner, preexisting.eventSeq - 1, 1).events[0].seq,
    preexisting.eventSeq,
  );
  assert.deepEqual(listWorldPacks(f.world), []);
});

test("a lost pinned dependency blocks its own rule until the original content is restored", (t) => {
  const f = fixture(t, { install: false });
  const dependency = {
    schemaVersion: 1,
    packId: "garden-library",
    label: "园艺册",
    version: 1,
  };
  const { digest } = verifyWorldPack(dependency);
  const requiring = {
    ...manifest,
    requires: [{ packId: dependency.packId, version: 1, digest }],
  };
  assert.throws(
    () => installWorldPack(f.world, requiring),
    /GAIA_PACK_UNAVAILABLE/,
  );
  installWorldPack(f.world, dependency);
  assert.throws(
    () =>
      installWorldPack(f.world, {
        ...requiring,
        requires: [
          { packId: dependency.packId, version: 1, digest: "f".repeat(64) },
        ],
      }),
    /GAIA_PACK_UNAVAILABLE/,
  );
  installWorldPack(f.world, requiring);
  assert.throws(
    () => retireWorldPack(f.world, dependency.packId, 1),
    /GAIA_PACK_CONFLICT/,
  );
  const flower = plant(f);
  ok(f.act(helper, "item.water", dto(flower)));
  f.world.db
    .prepare("DELETE FROM world_packs WHERE pack_id=?")
    .run(dependency.packId);
  f.time(2000);
  assert.equal(
    f.world.db
      .prepare("SELECT blocked FROM pack_due WHERE entity_id=?")
      .get(flower.target).blocked,
    1,
  );
  const broken = f.view(owner);
  assert.equal(
    broken.packs.find((p) => p.id === manifest.packId).status,
    "unavailable",
  );
  assert.ok(
    !broken.availableActions.some((row) => row.target === flower.target),
  );
  const unrelated = { ...dependency, packId: "independent" };
  assert.equal(installWorldPack(f.world, unrelated).status, "installed");
  f.reopen();
  installWorldPack(f.world, dependency);
  f.time(1);
  assert.equal(
    f.world.db
      .prepare("SELECT stage FROM pack_objects WHERE entity_id=?")
      .get(flower.target).stage,
    "bloom",
  );
  assert.equal(
    f.world.db
      .prepare(
        "SELECT count(*) AS n FROM events WHERE type='creation.item.bloomed' AND entity_id=?",
      )
      .get(flower.target).n,
    1,
  );
});
