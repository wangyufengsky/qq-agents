import { writeState } from "../src/core/state-file.mjs";
import { realpathSync } from "node:fs";
import { legacyPendingGift } from "./fixtures/gaia-pending-gift.mjs";
import { seedGenesisPlant } from "./fixtures/gaia-genesis-plant.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { projectCreationRole } from "../src/gaia/creation-role.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import {
  creationAct,
  creationView,
  installWorldPack,
  listWorldPacks,
  retireWorldPack,
  verifyWorldPack,
} from "../src/gaia/world-packs.mjs";
import {
  societyAct,
  societyEventsFor,
  societyView,
} from "../src/gaia/society.mjs";
import {
  downgradeWorldSchemaForTest,
  dropResidentSchemaForTest,
  restoreAvatarOwnershipForTest,
} from "./fixtures/gaia-schema.mjs";

const manifest = JSON.parse(
  readFileSync(new URL("../src/gaia/packs/rose.json", import.meta.url), "utf8"),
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
  writeState(join(dir, "standalone-world.json"), {
    format: 1,
    phase: "ready",
    directory: realpathSync(dir),
    worldId: world.clockState().worldId,
  });
  seedGenesisPlant(world);
  world.setupCommunity();
  for (const role of [owner, helper, outsider])
    world.bindAvatar(role, "fixture-" + role);
  if (install) installWorldPack(world, manifest);
  t.after(() => {
    world.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    dir,
    jump(ms) {
      time += ms;
    },
    get world() {
      return world;
    },
    reopen() {
      world.close();
      world = open(false);
    },
    time(ms) {
      time += ms;
      return world.advance();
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
  assert.equal(f.time(999).processed, 0);
  assert.equal(f.view(helper).entities[0].state.stage, "bud");
  assert.equal(f.time(1).processed, 2);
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
  ok(
    societyAct(f.world, owner, {
      requestId: randomUUID(),
      action: "item.offer",
      ...dto(picked),
      recipient: helper,
    }),
  );
  assert.ok(f.view(helper).items.some(({ id }) => id === planted.target));
  assert.equal(
    f.view(owner).items.some(({ id }) => id === planted.target),
    false,
  );
});

test("Transferring a displayed work clears its display until an owner chooses to display it again", (t) => {
  const f = fixture(t);
  const move = (role, target) =>
    ok(
      f.world.act(role, {
        requestId: randomUUID(),
        action: "move",
        target,
        expectedVersion: f.world.observe(role).avatar.version,
      }),
    );
  const privateRoom = (role) =>
    f.world.db.prepare("SELECT room_id FROM avatars WHERE agent_id=?").get(role)
      .room_id;
  const firstRoom = privateRoom(owner);
  const secondRoom = privateRoom(helper);
  ok(f.act(owner, "materials.claim", pack));
  const work = ok(f.act(owner, "item.craft", { ...pack, recipeId: "rose" }));
  const item = (role) =>
    f.view(role).items.find(({ id }) => id === work.target);
  const display = (role) =>
    ok(
      f.act(role, "item.display", {
        target: work.target,
        expectedVersion: item(role).version,
      }),
    );
  const handoff = (sender, recipient) =>
    ok(
      societyAct(f.world, sender, {
        action: "item.offer",
        requestId: randomUUID(),
        target: work.target,
        expectedVersion: item(sender).version,
        recipient,
      }),
    );
  for (const role of [owner, helper]) {
    if (f.world.observe(role).place.id !== "hall") move(role, "hall");
  }
  move(owner, firstRoom);
  const firstDisplay = display(owner);
  move(owner, "hall");
  const offered = legacyPendingGift(f.world, owner, helper, item(owner));
  ok(
    societyAct(f.world, helper, {
      action: "item.respond",
      requestId: randomUUID(),
      ...dto(offered),
      decision: "decline",
    }),
  );
  move(owner, firstRoom);
  assert.equal(item(owner).state.displayed, true);
  move(owner, "hall");
  handoff(owner, helper);
  move(helper, secondRoom);
  assert.equal(item(helper).state.displayed, false);
  move(helper, "hall");
  handoff(helper, owner);
  f.reopen();
  move(owner, firstRoom);
  assert.equal(item(owner).state.displayed, false);
  assert.equal(
    f.view(owner).entities.some(({ id }) => id === work.target),
    false,
  );
  const finalDisplay = display(owner);
  assert.equal(item(owner).state.displayed, true);
  assert.deepEqual(
    f.world
      .events(firstDisplay.eventSeq - 1)
      .filter(
        ({ type, entityId }) =>
          type === "creation.item.displayed" && entityId === work.target,
      )
      .map(({ seq }) => seq),
    [firstDisplay.eventSeq, finalDisplay.eventSeq],
  );
});

test("public placement and return clear a pack private-room display across restart", (t) => {
  const f = fixture(t);
  const move = (target) =>
    ok(
      f.world.act(owner, {
        requestId: randomUUID(),
        action: "move",
        target,
        expectedVersion: f.world.observe(owner).avatar.version,
      }),
    );
  ok(f.act(owner, "materials.claim", pack));
  const work = ok(f.act(owner, "item.craft", { ...pack, recipeId: "rose" }));
  move("hall");
  const room = f.world.db
    .prepare("SELECT room_id FROM avatars WHERE agent_id=?")
    .get(owner).room_id;
  move(room);
  const displayed = ok(f.act(owner, "item.display", dto(work)));
  assert.equal(
    f.view(owner).items.find(({ id }) => id === work.target).state.displayed,
    true,
  );
  move("hall");
  move("garden");
  const place = (placement, version) => ({
    requestId: randomUUID(),
    action: "item.place",
    target: work.target,
    placement,
    expectedVersion: version,
  });
  const publicRequest = place("public", displayed.version);
  const placed = ok(societyAct(f.world, owner, publicRequest));
  f.reopen();
  assert.deepEqual(societyAct(f.world, owner, publicRequest), placed);
  ok(societyAct(f.world, owner, place("stored", placed.version)));
  move("hall");
  move(room);
  const item = f.view(owner).items.find(({ id }) => id === work.target);
  assert.equal(item.state.displayed, false);
  assert.ok(
    f.world
      .events(displayed.eventSeq - 1)
      .some(({ seq }) => seq === displayed.eventSeq),
  );
});

test("A Society page enriches old-capped works while retaining local entities", (t) => {
  const f = fixture(t);
  ok(f.act(helper, "materials.claim", pack));
  const localSeed = ok(
    f.act(helper, "item.craft", { ...pack, recipeId: "rose" }),
  );
  const local = ok(f.act(helper, "item.plant", dto(localSeed)));
  ok(f.act(owner, "materials.claim", pack));
  const later = ok(
    f.act(owner, "item.craft", {
      ...pack,
      recipeId: "rose",
      name: "Late inventory rose",
      description: "A named work",
    }),
  );
  ok(f.act(outsider, "materials.claim", pack));
  const hidden = ok(
    f.act(outsider, "item.craft", { ...pack, recipeId: "rose" }),
  );
  const { db } = f.world;
  const entity =
    db.prepare(`INSERT INTO entities(id,place_id,kind,version,state,owner)
    SELECT ?,place_id,kind,version,state,owner FROM entities WHERE id=?`);
  const society = db.prepare(`INSERT INTO society_items
    SELECT ?,owner,placement,item_type,use_limit,portable,origin_seq FROM society_items WHERE id=?`);
  const creation = db.prepare(`INSERT INTO pack_objects
    SELECT ?,pack_id,pack_version,digest,item_key,lifecycle,display_avatar,root_seq
    FROM pack_objects WHERE entity_id=?`);
  for (let n = 0; n < 65; n++) {
    const id = "early-work-" + n;
    entity.run(id, later.target);
    society.run(id, later.target);
    creation.run(id, later.target);
  }
  assert.equal(f.view(owner).items.length, 64);
  assert.equal(
    f.view(owner).items.some(({ id }) => id === later.target),
    false,
  );
  const before = f.world.observe(owner);
  const base = {
    ...before,
    place: { ...before.place, label: before.place.id },
    exits: before.exits.map(({ id }) => ({ id, label: id })),
    society: {
      items: [later.target, hidden.target].map((id) => ({ id })),
      itemPage: { after: "early-work-64" },
    },
  };
  const page = projectCreationRole(f.world, owner, base);
  const work = page.creation.items.find(({ id }) => id === later.target);
  assert.equal(work.label, "Late inventory rose");
  assert.equal(work.description, "A named work");
  assert.equal(work.state.lifecycle, "crafted");
  assert.equal(
    page.creation.items.some(({ id }) => id === hidden.target),
    false,
  );
  assert.equal(
    page.entities.some(({ id }) => id === later.target),
    false,
  );
  assert.equal(
    page.entities.some(({ id }) => id === local.target),
    true,
  );
  assert.equal(page.creation.items.length, 2);
  const draft = page.availableActions.find(
    ({ action, target }) => action === "item.plant" && target === later.target,
  );
  assert.equal(draft.expectedVersion, work.version);
  ok(
    f.act(owner, draft.action, {
      target: draft.target,
      expectedVersion: draft.expectedVersion,
    }),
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
  assert.equal(
    f.world.db.prepare("PRAGMA user_version").get().user_version,
    11,
  );
  assert.equal(
    societyEventsFor(f.world, owner, preexisting.eventSeq - 1, 1).events[0].seq,
    preexisting.eventSeq,
  );
  assert.deepEqual(listWorldPacks(f.world), []);
});

test("v5 migrates an existing plant and a watered pack object without replaying either", (t) => {
  const f = fixture(t);
  const flower = plant(f);
  const request = {
    requestId: "water-before-ecology",
    action: "item.water",
    ...dto(flower),
  };
  const water = ok(creationAct(f.world, helper, request));
  const { db } = f.world;
  const before = f.world.status();
  const events = f.world.events();
  restoreAvatarOwnershipForTest(db);
  db.exec(`
    ALTER TABLE pack_objects ADD COLUMN stage TEXT NOT NULL DEFAULT 'ready';
    UPDATE pack_objects SET stage=(SELECT json_extract(state,'$.stage') FROM entities WHERE id=entity_id);
    UPDATE entities SET state=json_remove(state,'$.stage') WHERE id IN (SELECT entity_id FROM pack_objects);
    CREATE TABLE pack_due(
      entity_id TEXT PRIMARY KEY REFERENCES pack_objects(entity_id), rule_key TEXT NOT NULL,
      due_ms INTEGER NOT NULL, cause_seq INTEGER NOT NULL REFERENCES events,
      waterer TEXT NOT NULL REFERENCES avatars(entity_id),
      blocked INTEGER NOT NULL DEFAULT 0 CHECK(blocked IN (0,1))
    );
    CREATE INDEX pack_due_time ON pack_due(due_ms,entity_id) WHERE blocked=0;
    INSERT INTO pack_due SELECT entity_id,rule,due_ms,cause_seq,waterer,blocked FROM scheduled_rules WHERE growth_source='pack';
    DELETE FROM scheduled_rules WHERE growth_source='pack';
    DROP TABLE ecology_garden_days; DROP TABLE ecology_garden;
    DROP INDEX ecology_growth_entity;
    DROP INDEX scheduled_rules_due;
    ALTER TABLE scheduled_rules DROP COLUMN growth_source;
    ALTER TABLE scheduled_rules DROP COLUMN growth_context;
    ALTER TABLE scheduled_rules DROP COLUMN blocked;
    ALTER TABLE scheduled_rules DROP COLUMN waterer;
    CREATE INDEX scheduled_rules_due ON scheduled_rules(due_ms,id);
    PRAGMA user_version=5;
  `);
  dropResidentSchemaForTest(f.world.db);
  f.reopen();
  assert.deepEqual(f.world.status(), before);
  assert.deepEqual(f.world.events(), events);
  assert.deepEqual(creationAct(f.world, helper, request), water);
  assert.equal(
    f.world.db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name='pack_due'")
      .get(),
    undefined,
  );
  const queued = f.world.db
    .prepare("SELECT cause_seq, due_ms FROM scheduled_rules WHERE entity_id=?")
    .get(flower.target);
  assert.equal(queued.cause_seq, water.eventSeq);
  assert.equal(queued.due_ms, water.dueMs);
  f.time(1000);
  const bloom = f.world
    .events()
    .filter(
      (event) =>
        event.entityId === flower.target &&
        event.type === "creation.item.bloomed",
    );
  assert.equal(bloom.length, 1);
  assert.equal(bloom[0].causeSeq, water.eventSeq);
  assert.ok(
    f.world
      .events()
      .some(
        (event) => event.entityId === "plant" && event.type === "plant.grew",
      ),
  );
  f.reopen();
  f.time(3000);
  assert.equal(
    f.world
      .events()
      .filter(
        (event) =>
          event.entityId === flower.target &&
          event.type === "creation.item.bloomed",
      ).length,
    1,
  );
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
  const peer = { ...dependency, packId: "garden-tools" };
  const peerPin = {
    packId: peer.packId,
    version: 1,
    digest: installWorldPack(f.world, peer).digest,
  };
  const requiring = {
    ...manifest,
    requires: [{ packId: dependency.packId, version: 1, digest }, peerPin],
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
      .prepare(
        "SELECT blocked FROM scheduled_rules WHERE entity_id=? AND growth_source='pack'",
      )
      .get(flower.target).blocked,
    1,
  );
  assert.throws(
    () => retireWorldPack(f.world, peer.packId, 1),
    /GAIA_PACK_CONFLICT/,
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
      .prepare(
        "SELECT json_extract(state,'$.stage') AS stage FROM entities WHERE id=?",
      )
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

test("The standalone world runner resumes one bounded ordered batch across native and extension deadlines", async (t) => {
  const f = fixture(t);
  for (let index = 0; index < 33; index++) {
    const role = "grower-" + index;
    f.world.bindAvatar(role, "generation-" + role);
    ok(f.act(role, "materials.claim", pack));
    const crafted = ok(
      f.act(role, "item.craft", { ...pack, recipeId: "rose" }),
    );
    const planted = ok(f.act(role, "item.plant", dto(crafted)));
    ok(f.act(role, "item.water", dto(planted)));
  }
  const request = {
    requestId: "during-catchup",
    action: "materials.claim",
    ...pack,
  };
  f.jump(1000);
  assert.throws(
    () => creationAct(f.world, owner, request),
    /GAIA_BACKLOG_PENDING/,
  );
  assert.equal(f.world.status().targetMs, 1000);
  assert.equal(f.world.status().logicalMs, 1000);
  assert.equal(f.world.status().backlogged, true);
  assert.equal(
    f.world.db
      .prepare("SELECT count(*) AS n FROM avatar_receipts WHERE request_id=?")
      .get(request.requestId).n,
    0,
  );
  assert.equal(
    f.world.db
      .prepare(
        "SELECT count(*) AS n FROM scheduled_rules WHERE growth_source='pack'",
      )
      .get().n,
    2,
  );
  f.reopen();
  assert.equal(f.world.status().backlogged, true);

  const runner = spawn(
    process.execPath,
    [
      fileURLToPath(new URL("../src/gaia/cli.mjs", import.meta.url)),
      "run",
      "--data",
      f.dir,
    ],
    { stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 },
  );
  const closed = once(runner, "close");
  t.after(() => runner.kill());
  const lines = createInterface({ input: runner.stdout });
  let advanced = false;
  try {
    for await (const line of lines) {
      const result = JSON.parse(line);
      if (result.event !== "advanced") continue;
      assert.equal(result.processed, 3);
      assert.equal(result.backlogged, false);
      assert.equal(result.backlogMs, 0);
      advanced = true;
      break;
    }
  } finally {
    runner.kill();
    const [code] = await closed;
    if (process.platform !== "win32") assert.equal(code, 0);
  }
  assert.equal(advanced, true);
  const rows = f.world.db
    .prepare(
      "SELECT at_ms,type,entity_id FROM events WHERE type IN ('plant.grew','creation.item.bloomed') ORDER BY seq",
    )
    .all();
  assert.equal(rows.length, 35);
  assert.equal(
    rows.filter(({ type }) => type === "creation.item.bloomed").length,
    33,
  );
  assert.equal(
    new Set(
      rows
        .filter(({ type }) => type === "creation.item.bloomed")
        .map(({ entity_id }) => entity_id),
    ).size,
    33,
  );
  assert.deepEqual(
    rows.map(({ at_ms }) => at_ms),
    [...Array(34).fill(1000), 2000],
  );
  assert.equal(f.world.status().backlogged, false);
  assert.equal(
    ok(creationAct(f.world, owner, request)).requestId,
    request.requestId,
  );
});

test("An extension rule write failure rolls back native work and the clock in the same batch", (t) => {
  const f = fixture(t);
  const planted = plant(f);
  ok(f.act(helper, "item.water", dto(planted)));
  const before = f.world.status();
  const events = f.world.events();
  f.world.db.exec(`
    CREATE TRIGGER fail_bloom BEFORE INSERT ON events
    WHEN NEW.type='creation.item.bloomed'
    BEGIN SELECT RAISE(ABORT,'injected bloom failure'); END
  `);
  f.jump(1000);
  assert.throws(() => f.world.advance(), /injected bloom failure/);
  assert.deepEqual(f.world.status(), before);
  assert.deepEqual(f.world.events(), events);
  f.world.db.exec("DROP TRIGGER fail_bloom");
  f.reopen();
  assert.equal(f.world.advance().processed, 2);
  assert.deepEqual(
    f.world
      .events()
      .slice(-2)
      .map(({ type, atMs }) => ({ type, atMs })),
    [
      { type: "plant.grew", atMs: 1000 },
      { type: "creation.item.bloomed", atMs: 1000 },
    ],
  );
});

for (const scenario of [
  "fulfilled",
  "early",
  "other",
  "cancel",
  "decline",
  "harvest",
])
  test("rose care request: " + scenario, (t) => {
    const f = fixture(t);
    const rose = plant(f);
    const call = (agent, action, params) =>
      societyAct(f.world, agent, {
        action,
        requestId: randomUUID(),
        ...params,
      });
    const view = (agent = owner) => societyView(f.world, agent).careRequests;
    const ask = { recipient: helper, plantId: rose.target };
    bad(call(outsider, "care.request", ask), "GAIA_TARGET_UNAVAILABLE");
    const request = ok(
      call(owner, "care.request", { ...ask, requestId: "ask" }),
    );
    assert.deepEqual(
      call(owner, "care.request", { ...ask, requestId: "ask" }),
      request,
    );
    assert.equal(view(outsider).length, 0);
    const answer = {
      ...dto(request),
      decision: scenario === "decline" ? "decline" : "accept",
    };
    bad(call(outsider, "care.respond", answer), "GAIA_TARGET_UNAVAILABLE");
    bad(call(owner, "care.respond", answer), "GAIA_TARGET_UNAVAILABLE");
    const water = (role) =>
      ok(f.act(role, "item.water", { ...dto(rose), requestId: "water" }));
    if (scenario === "early") {
      water(helper);
      bad(call(owner, "care.request", ask), "GAIA_TARGET_UNAVAILABLE");
      bad(call(helper, "care.respond", answer), "GAIA_TARGET_UNAVAILABLE");
      assert.equal(view()[0].state, "changed");
      assert.equal(view()[0].proof, undefined);
      return;
    }
    const accepted = ok(call(helper, "care.respond", answer));
    f.reopen();
    if (scenario === "decline") {
      assert.equal(view()[0].state, "declined");
      return;
    }
    assert.equal(view()[0].state, "accepted");
    const cancel = () => call(owner, "care.cancel", dto(accepted));
    if (scenario === "cancel") ok(cancel());
    const role = ["other", "harvest"].includes(scenario) ? outsider : helper;
    const proof = water(role);
    assert.deepEqual(water(role), proof);
    if (scenario === "harvest") {
      f.time(1001);
      const harvest = f
        .view(owner)
        .availableActions.find((a) => a.action === "item.harvest");
      ok(f.act(owner, "item.harvest", harvest));
    }
    if (scenario === "fulfilled") bad(cancel(), "GAIA_VERSION_CONFLICT");
    const [row] = view();
    assert.equal(
      row.state,
      scenario === "fulfilled"
        ? "fulfilled"
        : scenario === "cancel"
          ? "canceled"
          : "changed",
    );
    assert.deepEqual(
      row.proof,
      scenario === "fulfilled" ? { eventSeq: proof.eventSeq } : undefined,
    );
    assert.deepEqual(view(helper)[0].proof, row.proof);
    assert.equal(
      f.world.db
        .prepare(
          "SELECT count(*) n FROM events WHERE type='creation.item.watered'",
        )
        .get().n,
      1,
    );
  });

test("exhibition of a named work and a flower stand keeps each public source across restart", (t) => {
  const f = fixture(t, { install: false });
  const kit = structuredClone(manifest);
  kit.items.push({ id: "stand", label: "花架" });
  kit.recipes.push({
    ...kit.recipes[0],
    id: "stand",
    itemId: "stand",
    label: "制作花架",
  });
  installWorldPack(f.world, kit);
  const call = (who, action, args) =>
    societyAct(f.world, who, { action, requestId: randomUUID(), ...args });
  let draft = ok(
    call(owner, "exhibition.create", {
      theme: "花园",
      placeId: "garden",
      recipient: helper,
    }),
  );
  const edit = (who, action, args) =>
    (draft = ok(call(who, "exhibition." + action, { ...dto(draft), ...args })));
  edit(helper, "respond", { decision: "accept" });
  const contribute = (who, recipeId, name) => {
    ok(f.act(who, "materials.claim", pack));
    const work = ok(
      f.act(who, "item.craft", {
        ...pack,
        recipeId,
        name,
        description: "仅在原作可见",
      }),
    );
    const source = { kind: "item", id: work.target, version: work.version };
    bad(
      call(who, "exhibition.contribute", { ...dto(draft), source }),
      "GAIA_TARGET_UNAVAILABLE",
    );
    const placed = ok(
      call(who, "item.place", { ...dto(work), placement: "public" }),
    );
    edit(who, "contribute", { source: { ...source, version: placed.version } });
    return placed;
  };
  const rose = contribute(owner, "rose", "玫瑰之夏");
  f.time(86400000);
  f.reopen();
  contribute(helper, "stand", "风铃花架");
  const view = (who) => societyView(f.world, who).exhibitions[0];
  const selection = view(owner).entries.map(({ id }) => ({
    id,
    required: true,
  }));
  edit(owner, "arrange", { selection });
  const busy = ok(
    call(outsider, "activity.create", {
      kind: "gathering",
      capacity: 3,
      access: "public",
      durationMs: 5000,
    }),
  );
  bad(
    call(owner, "exhibition.open", {
      ...dto(draft),
      opening: { capacity: 2, durationMs: 3000 },
    }),
    "GAIA_SOCIETY_CONFLICT",
  );
  assert.equal(view(owner).phase, "arranged");
  edit(owner, "open");
  assert.equal(societyView(f.world, owner).activities[0].id, busy.target);
  assert.deepEqual(
    view(outsider).entries.map((e) => e.title),
    ["玫瑰之夏", "风铃花架"],
  );
  assert.doesNotMatch(JSON.stringify(view(outsider)), /仅在原作可见/);
  edit(owner, "close");
  const revoke = f.world.db.prepare(
    "UPDATE society_event_audiences SET public_place=NULL WHERE seq=?",
  );
  revoke.run(rose.eventSeq);
  assert.deepEqual(
    view(outsider).entries.map((e) => e.title),
    ["风铃花架"],
  );
  const opened = societyView(f.world, outsider).history.find(
    (e) => e.type === "society.exhibition.opened",
  );
  revoke.run(opened.seq);
  assert.equal(view(outsider), undefined);
});

test("Guild gifted crafted work retains verified creator after departure", (t) => {
  const f = fixture(t);
  const agents = [owner, helper, outsider].map((id, i) => ({
    id,
    name: ["海风", "白云", "青山"][i],
  }));
  const runtime = {
    config: { agents, gaia: { avatarRoles: [owner, helper, outsider] } },
    agent: (id) => agents.find((x) => x.id === id),
    home: { generation: (id) => "fixture-" + id },
  };
  const options = { exhibit: { runtime, bookAccess: true } };
  const call = (who, action, args) =>
    ok(
      societyAct(
        f.world,
        who,
        { action, requestId: randomUUID(), ...args },
        options,
      ),
    );
  ok(f.act(owner, "materials.claim", pack));
  const work = ok(
    f.act(owner, "item.craft", {
      ...pack,
      recipeId: "rose",
      name: "花架",
      description: "竹制",
    }),
  );
  call(owner, "item.offer", { ...dto(work), recipient: helper });
  const received = societyView(f.world, helper).items.find(
    (x) => x.id === work.target,
  );
  const placed = call(helper, "item.place", {
    target: received.id,
    expectedVersion: received.version,
    placement: "public",
  });
  const draft = call(helper, "exhibition.create", {
    theme: "夏",
    placeId: "garden",
    fromMs: 3000,
  });
  call(helper, "exhibition.contribute", {
    ...dto(draft),
    source: { kind: "item", id: work.target, version: placed.version },
  });
  f.time(4000);
  f.world.releaseResidents((id) => id === owner);
  runtime.config.gaia.avatarRoles.shift();
  const read = () => societyView(f.world, outsider, undefined, options);
  const show = read().exhibitions[0];
  assert.equal(show.entries[0].authorName, "海风");
  const made = call(outsider, "exhibition.derive", {
    target: show.id,
    expectedVersion: show.version,
    entryId: show.entries[0].id,
    title: "竹",
    description: "清风",
  });
  assert.equal(
    read().items.find((i) => i.id === made.target).work.derivedFrom
      .originalAuthorName,
    "海风",
  );
  agents[0].name = "改名";
  assert.equal(read().exhibitions[0].entries[0].authorName, "海风");
  f.world.db.exec(
    "UPDATE events SET payload=json_remove(payload,'$.entries[0].authorName') WHERE type='society.exhibition.revised'",
  );
  assert.equal(read().exhibitions[0].entries[0].authorName, "改名");
  runtime.home.generation = () => "replacement";
  assert.equal(read().exhibitions[0].entries[0].authorName, undefined);
});

test("Forge combines exact materials, rolls back earlier debits and respects retirement", async (t) => {
  const f = fixture(t);
  const { default: stand } = await import(
    "../src/gaia/packs/flower-stand.json",
    { with: { type: "json" } }
  );
  installWorldPack(f.world, stand);
  ok(f.act(owner, "materials.claim", pack));
  const clipping = {
    packId: pack.packId,
    packVersion: 1,
    material: "garden-clipping",
    count: 1,
  };
  const wood = {
    packId: stand.packId,
    packVersion: 1,
    material: "wood",
    count: 1,
  };
  const make = (materials) =>
    societyAct(f.world, owner, {
      action: "template.create",
      name: "花架",
      description: "几朵小花",
      requestId: randomUUID(),
      materials,
    });
  for (const count of [0, -1, 1.2, "1", Number.MAX_SAFE_INTEGER])
    assert.throws(
      () => make([wood, { ...wood, count }]),
      /GAIA_ACTION_INVALID/,
    );
  const craft = (t) =>
    societyAct(f.world, owner, {
      action: "template.craft",
      requestId: randomUUID(),
      target: t.target,
      expectedVersion: 1,
    });
  const recipe = ok(make([clipping, wood, wood]));
  assert.match(craft(recipe).feedback, /还差 2 份 wood/);
  assert.equal(
    f.world.db.prepare("SELECT quantity FROM pack_materials").get().quantity,
    1,
  );
  for (const row of [
    { ...wood, packVersion: 2 },
    { ...wood, material: "stone" },
  ])
    bad(craft(ok(make([row]))), "GAIA_PACK_UNAVAILABLE");
  const single = ok(make([clipping]));
  retireWorldPack(f.world, pack.packId, 1);
  bad(craft(single), "GAIA_PACK_UNAVAILABLE");
  f.world.db
    .prepare("UPDATE world_packs SET manifest='{}' WHERE pack_id=?")
    .run(wood.packId);
  bad(craft(ok(make([wood]))), "GAIA_PACK_UNAVAILABLE");
  ok(craft(ok(make([]))));
});
