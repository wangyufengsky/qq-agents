import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, renameSync, existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createGaiaCheckpoint } from "../src/gaia/checkpoint.mjs";
import { acquireProcessLock } from "../src/core/process-lifecycle.mjs";
import {
  LegacyHomeStore,
  migrateSharedLayouts,
  rollbackSharedLayouts,
  withSharedLayoutAuthority,
} from "./fixtures/legacy-layout-authority.mjs";
import {
  importSharedWorldLayouts,
  reconcileSharedWorldLayouts,
} from "../src/gaia/habitat-layout-import.mjs";
import {
  importPrivateWorldRooms,
  reconcilePrivateWorldRooms,
} from "../src/gaia/habitat-room-import.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { defaultLayout, validateLayout } from "../src/home/layout.mjs";
import { HomeStore } from "../src/home/store.mjs";
import { createServer } from "../src/server.mjs";
import { fixture } from "./helpers.mjs";
import { MemoryStore } from "../src/memory/store.mjs";

const script = fileURLToPath(
  new URL("./fixtures/legacy-layout-cli.mjs", import.meta.url),
);

function setup(t, { legacyRouting = true } = {}) {
  const f = fixture(t);
  f.store.db.exec(`
      CREATE TABLE IF NOT EXISTS home_item_sources(generation TEXT NOT NULL,slot TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(generation,slot));
      CREATE TABLE IF NOT EXISTS home_intents (
      generation TEXT NOT NULL, id TEXT PRIMARY KEY, request_id TEXT NOT NULL,
      digest TEXT NOT NULL, source_session TEXT NOT NULL, state TEXT NOT NULL,
      proposal TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      last_viewed_at INTEGER, resolved_at INTEGER, last_attempt_at INTEGER, last_attempt_error TEXT, operation_request_id TEXT, receipt TEXT,
      UNIQUE(generation,request_id));
      CREATE TABLE IF NOT EXISTS home_rooms(generation TEXT PRIMARY KEY,content_revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS home_items(generation TEXT NOT NULL,slot TEXT NOT NULL,item_id TEXT NOT NULL,revision INTEGER NOT NULL,state TEXT NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(generation,slot));
      CREATE TABLE IF NOT EXISTS home_write_usage(generation TEXT NOT NULL,day TEXT NOT NULL,writes INTEGER NOT NULL,PRIMARY KEY(generation,day));
      CREATE TABLE IF NOT EXISTS home_layouts(scene_key TEXT NOT NULL,revision INTEGER NOT NULL,layout TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(scene_key,revision));
      CREATE TABLE IF NOT EXISTS home_operations(scene_key TEXT NOT NULL,request_id TEXT NOT NULL,digest TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(scene_key,request_id));
  `);
  const dir = path.join(f.root, "gaia");
  mkdirSync(dir);
  const file = path.join(dir, "gaia.sqlite");
  const world = new WorldKernel(file, { create: true, clock: () => 100 });
  const id = world.initialize().worldId;
  world.close();
  const home = f.runtime.home;
  // Verify the old compatibility HTTP behavior against the offline migration
  // source while unified production uses the new authority directly.
  if (legacyRouting) {
    home.withSharedLayout = (use) =>
      withSharedLayoutAuthority(f.store.db, () => file, use);
    const generations = new Map(home.ids().map((id) => [id, randomUUID()]));
    home.generation = (id) => generations.get(id);
  }
  return { ...f, file, id, home };
}

function invoke(f, command, backup = command) {
  return JSON.parse(
    execFileSync(
      process.execPath,
      [
        script,
        command,
        "--data",
        f.root,
        "--backup",
        path.join(f.root, backup),
      ],
      { encoding: "utf8", timeout: 15000 },
    ),
  );
}

function edit(home, revision, requestId, patch) {
  return {
    expectedRevision: revision,
    requestId,
    rosterRevision: home.rosterRevision(),
    ...patch,
  };
}

function rawWorld(f, operation) {
  const db = new DatabaseSync(f.file);
  try {
    return operation(db);
  } finally {
    db.close();
  }
}

test("Habitat migrates shared layouts through the Web API and rolls back later writes", async (t) => {
  const f = setup(t);
  const sharedDefault = f.home.habitatScene("living");
  assert.ok(sharedDefault.objects.length > 0);
  const token = randomBytes(32).toString("hex");
  const server = createServer({ runtime: f.runtime, token });
  const port = await server.listen();
  t.after(() => server.close());
  const scene = async (type, body) => {
    const reply = await fetch(
      `http://127.0.0.1:${port}/api/home/scene?type=${type}`,
      {
        method: body ? "PUT" : "GET",
        headers: { "x-admin-token": token },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
    );
    assert.equal(reply.status, 200);
    return reply.json();
  };
  const originalLiving = edit(f.home, 0, "living-initial", {
    layout: { ...defaultLayout("living"), palette: "blue" },
  });
  const originalHall = edit(f.home, 0, "hall-initial", {
    layout: {
      ...defaultLayout("hall"),
      palette: "rose",
      objects: { "door-agent-0": { hidden: true } },
    },
  });
  assert.equal((await scene("living", originalLiving)).layoutRevision, 1);
  assert.equal((await scene("hall", originalHall)).layoutRevision, 1);
  const hallBefore = f.home.habitatScene("hall", { viewerAgentId: "agent-0" });
  const livingBefore = f.home.habitatScene("living");

  const migrated = invoke(f, "migrate");
  assert.equal(migrated.authority, "gaia");
  assert.equal(migrated.worldId, f.id);
  assert.ok(existsSync(path.join(f.root, "migrate", "checkpoint.json")));
  assert.deepEqual(f.home.habitatScene("living"), livingBefore);
  assert.deepEqual(
    f.home.habitatScene("hall", { viewerAgentId: "agent-0" }),
    hallBefore,
  );
  assert.equal(
    hallBefore.objects.find(({ instanceId }) => instanceId === "door-agent-0")
      .hidden,
    true,
  );

  assert.equal((await scene("living", originalLiving)).replayed, true);
  assert.equal((await scene("hall", originalHall)).replayed, true);
  assert.deepEqual(invoke(f, "migrate", "again"), migrated);

  const undo = edit(f.home, 1, "living-after-migration", {
    undoRevision: 0,
  });
  assert.equal((await scene("living", undo)).layoutRevision, 2);
  assert.equal((await scene("living", undo)).replayed, true);
  assert.equal((await scene("living")).layout.palette, "cream");
  assert.deepEqual(
    f.home.habitatScene("living").objects.map(({ id }) => id),
    sharedDefault.objects.map(({ id }) => id),
  );
  assert.equal(
    new LegacyHomeStore(f.store.db).read(
      "shared:living",
      defaultLayout("living"),
    ).layoutRevision,
    1,
  );
  assert.equal(
    rawWorld(
      f,
      (db) =>
        db
          .prepare(
            "SELECT count(*) AS n FROM events WHERE type='habitat.layout-changed'",
          )
          .get().n,
    ),
    1,
  );

  const privateKey = "room:" + f.home.generation("agent-0");
  assert.equal(
    new LegacyHomeStore(f.store.db).commit(
      privateKey,
      edit(f.home, 0, "private-during-migration", {
        layout: { ...defaultLayout("room"), palette: "blue" },
      }),
      defaultLayout("room"),
      (value) => validateLayout(value, "room"),
      100,
    ).layoutRevision,
    1,
  );
  assert.equal(
    new LegacyHomeStore(f.store.db).read(privateKey, defaultLayout("room"))
      .layout.palette,
    "blue",
  );
  assert.equal(
    rawWorld(
      f,
      (db) =>
        db
          .prepare("SELECT count(*) AS n FROM home_layouts WHERE scene_key=?")
          .get(privateKey).n,
    ),
    0,
  );
  assert.throws(
    () =>
      new LegacyHomeStore(f.store.db).commit(
        "shared:living",
        edit(f.home, 1, "stale-binary-write", { undoRevision: 0 }),
        defaultLayout("living"),
        (value) => validateLayout(value, "living"),
        100,
      ),
    /GAIA_HABITAT_LAYOUT_UNAVAILABLE/,
  );

  assert.equal(invoke(f, "rollback").authority, "legacy");
  assert.equal((await scene("living")).layoutRevision, 2);
  assert.equal((await scene("living", undo)).replayed, true);
  assert.equal((await scene("hall", originalHall)).replayed, true);
  assert.equal(
    (
      await scene(
        "living",
        edit(f.home, 2, "living-after-rollback", { undoRevision: 1 }),
      )
    ).layout.palette,
    "blue",
  );
  assert.equal(
    rawWorld(
      f,
      (db) =>
        db
          .prepare(
            "SELECT max(revision) AS n FROM home_layouts WHERE scene_key='shared:living'",
          )
          .get().n,
    ),
    2,
  );
});

test("Habitat source stays frozen if import is interrupted and resumes the same cycle", (t) => {
  const f = setup(t);
  const initial = edit(f.home, 0, "interrupted-migration", {
    layout: defaultLayout("living"),
  });
  f.home.saveShared("living", initial);
  rawWorld(f, (world) => {
    migrateSharedLayouts(f.store.db, world);
    rollbackSharedLayouts(f.store.db, world);
    world.exec(
      "CREATE TRIGGER test_import_failure BEFORE INSERT ON home_layouts BEGIN SELECT RAISE(ABORT,'synthetic'); END",
    );
    assert.throws(() => migrateSharedLayouts(f.store.db, world), /synthetic/);
    assert.throws(
      () => f.home.habitatScene("living"),
      /GAIA_HABITAT_LAYOUT_UNAVAILABLE/,
    );
    const frozen = f.store.db
      .prepare("SELECT migration_id FROM habitat_layout_source")
      .get().migration_id;
    world.exec("DROP TRIGGER test_import_failure");
    assert.equal(migrateSharedLayouts(f.store.db, world).migrationId, frozen);
  });
  assert.equal(f.home.saveShared("living", initial).replayed, true);
  assert.equal(f.home.habitatScene("living").layoutRevision, 1);
  renameSync(f.file, f.file + ".offline");
  assert.throws(
    () => f.home.habitatScene("living"),
    /GAIA_HABITAT_LAYOUT_UNAVAILABLE/,
  );
  renameSync(f.file + ".offline", f.file);
});

test("Habitat keeps an unsuccessful layout action atomic with its Gaia fact", (t) => {
  const f = setup(t);
  rawWorld(f, (db) => {
    migrateSharedLayouts(f.store.db, db);
    db.exec(
      "CREATE TRIGGER test_layout_event_failure BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'synthetic'); END",
    );
  });
  const input = edit(f.home, 0, "failed-event-001", {
    layout: defaultLayout("living"),
  });
  assert.throws(() => f.home.saveShared("living", input), /synthetic/);
  assert.equal(f.home.habitatScene("living").layoutRevision, 0);
  rawWorld(f, (db) => {
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM home_operations").get().n,
      0,
    );
    db.exec("DROP TRIGGER test_layout_event_failure");
  });
  assert.equal(f.home.saveShared("living", input).layoutRevision, 1);
  assert.equal(f.home.saveShared("living", input).replayed, true);
});

test("Habitat migration refuses a live bridge process lock before creating a backup", (t) => {
  const f = setup(t);
  const lock = acquireProcessLock(f.root);
  try {
    assert.throws(
      () => invoke(f, "migrate"),
      ({ stderr }) => JSON.parse(stderr).code === "DATA_DIRECTORY_LOCKED",
    );
    assert.equal(existsSync(path.join(f.root, "migrate")), false);
  } finally {
    lock.release();
  }
});

test("Habitat checkpoint rejects a pre-migration file paired with active authority", async (t) => {
  const f = setup(t);
  invoke(f, "migrate");
  const world = f.file,
    memory = f.store.file;
  const destination = path.join(f.root, "mixed");
  const before = path.join(f.root, "migrate");
  for (const pair of [
    { world, memory: path.join(before, "memory.sqlite") },
    { world: path.join(before, "gaia.sqlite"), memory },
  ]) {
    await assert.rejects(
      createGaiaCheckpoint({ ...pair, destination }),
      /BACKUP_INTEGRITY_FAILED/,
    );
    assert.equal(existsSync(destination), false);
  }
  const active = await createGaiaCheckpoint({ world, memory, destination });
  assert.equal(active.worldId, f.id);
});

test("Habitat resumes an interrupted rollback without keeping two writers", (t) => {
  const f = setup(t);
  f.home.saveShared(
    "living",
    edit(f.home, 0, "living-before-rollback", {
      layout: defaultLayout("living"),
    }),
  );
  rawWorld(f, (world) => {
    migrateSharedLayouts(f.store.db, world);
    const input = edit(f.home, 1, "living-rollback-resume", {
      layout: { ...defaultLayout("living"), palette: "blue" },
    });
    f.home.saveShared("living", input);
    f.store.db.exec(
      "CREATE TRIGGER test_restore_failure BEFORE INSERT ON home_layouts BEGIN SELECT RAISE(ABORT,'synthetic'); END",
    );
    assert.throws(() => rollbackSharedLayouts(f.store.db, world), /synthetic/);
    assert.throws(
      () => f.home.habitatScene("living"),
      /GAIA_HABITAT_LAYOUT_UNAVAILABLE/,
    );
    assert.equal(
      world.prepare("SELECT phase FROM habitat_layout_target").get().phase,
      "sealed",
    );
    f.store.db.exec("DROP TRIGGER test_restore_failure");
    rollbackSharedLayouts(f.store.db, world);
    assert.equal(f.home.habitatScene("living").layout.palette, "blue");
    assert.equal(f.home.saveShared("living", input).replayed, true);
  });
});

test("the frozen cut imports shared layouts and exact receipts without adding history", (t) => {
  const f = setup(t);
  const key = "shared:living";
  const req = (expectedRevision, requestId, palette) =>
    edit(f.home, expectedRevision, requestId, {
      layout: { ...defaultLayout("living"), palette },
    });
  const original = req(0, "legacy-original", "blue");
  const latest = req(1, "native-original", "rose");
  const use = (db, read, request) =>
    (read === "legacy" ? new LegacyHomeStore(db) : new HomeStore(db)).commit(
      key,
      request,
      defaultLayout("living"),
      (value) => validateLayout(value, "living"),
      100,
    );
  use(f.store.db, "legacy", original);

  rawWorld(f, (world) => {
    const candidate = new WorldKernel(":memory:", {
      create: true,
      clock: () => 100,
    });
    t.after(() => candidate.close());
    candidate.initialize();
    const before = candidate.events();
    const stats = importSharedWorldLayouts(f.store.db, world, candidate.db);
    assert.equal(stats.authority, "memory");
    assert.equal(stats.layouts, 1);
    candidate.db.exec("PRAGMA query_only=ON");
    assert.deepEqual(
      reconcileSharedWorldLayouts(f.store.db, world, candidate.db),
      stats,
    );
    candidate.db.exec("PRAGMA query_only=OFF");
    assert.equal(use(candidate.db, "world", original).replayed, true);
    assert.deepEqual(candidate.events(), before);

    migrateSharedLayouts(f.store.db, world);
    use(world, "legacy", latest);
    const head = world.prepare("SELECT max(seq) AS n FROM events").get().n;
    candidate.db.exec(
      "DELETE FROM habitat_scene_layouts; DELETE FROM habitat_scene_operations",
    );
    f.store.db.exec("UPDATE habitat_layout_source SET phase='frozen'");
    assert.equal(
      importSharedWorldLayouts(f.store.db, world, candidate.db).authority,
      "world",
    );
    assert.deepEqual(
      importSharedWorldLayouts(f.store.db, world, candidate.db).layouts,
      2,
    );
    assert.equal(use(candidate.db, "world", latest).replayed, true);
    f.store.db.exec("UPDATE habitat_layout_source SET phase='rollback'");
    world.exec("UPDATE habitat_layout_target SET phase='sealed'");
    assert.equal(
      importSharedWorldLayouts(f.store.db, world, candidate.db).authority,
      "world",
    );
    assert.deepEqual(candidate.events(), before);
    assert.equal(
      world.prepare("SELECT max(seq) AS n FROM events").get().n,
      head,
    );

    world.exec("UPDATE habitat_layout_target SET migration_id='mismatch'");
    assert.throws(
      () => importSharedWorldLayouts(f.store.db, world, candidate.db),
      /GAIA_HABITAT_MIGRATION_CONFLICT/,
    );
  });
});

test("private room migration preserves current content, history, proof, and receipts through a real restart", async (t) => {
  const f = setup(t, { legacyRouting: false });
  const generation = f.home.generation("agent-0");
  const key = "room:" + generation;
  f.runtime.config.agents[0].home.enabled = true;
  f.runtime.config.agents[0].home.publishing = true;
  new LegacyHomeStore(f.store.db).commit(
    key,
    edit(f.home, 0, "legacy-private-room", {
      layout: { ...defaultLayout("room"), palette: "blue" },
    }),
    defaultLayout("room"),
    (value) => validateLayout(value, "room"),
    100,
  );
  f.store.db.prepare("INSERT INTO home_rooms VALUES(?,?)").run(generation, 4);
  f.store.db
    .prepare("INSERT INTO home_items VALUES(?,?,?,?,?,?,?,?)")
    .run(
      generation,
      "intro",
      "fixture-item",
      2,
      "published",
      "Fixture title",
      "Fixture visible text",
      new Date(100).toISOString(),
    );
  f.store.db.exec(`CREATE TABLE home_social_item_proofs(
    generation TEXT NOT NULL, slot TEXT NOT NULL, item_id TEXT NOT NULL,
    item_revision INTEGER NOT NULL, proof_version INTEGER NOT NULL,
    content_hash TEXT NOT NULL, source_ids TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY(generation,item_id,item_revision), UNIQUE(generation,slot)
  )`);
  f.store.db
    .prepare("INSERT INTO home_social_item_proofs VALUES(?,?,?,?,?,?,?,?)")
    .run(generation, "intro", "fixture-item", 2, 1, "fixture-proof", "[]", 100);
  rawWorld(f, (world) => {
    const first = importPrivateWorldRooms(f.store.db, world);
    assert.deepEqual(importPrivateWorldRooms(f.store.db, world), first);
    world.exec("PRAGMA query_only=ON");
    assert.deepEqual(reconcilePrivateWorldRooms(f.store.db, world), first);
    world.exec("PRAGMA query_only=OFF");
    assert.equal(first.habitat_room_items, 1);
    assert.equal(first.habitat_room_item_proofs, 1);
    assert.equal(first.habitat_scene_operations, 1);
  });
  f.store.db.exec(`DROP TABLE home_layouts; DROP TABLE home_operations;
    DROP TABLE home_rooms; DROP TABLE home_items; DROP TABLE home_item_sources;
    DROP TABLE home_write_usage; DROP TABLE home_intents;
    DROP TABLE home_social_item_proofs`);
  const runtime = f.runtime;
  const token = randomUUID();
  runtime.initializeRuntime();
  const server = createServer({ runtime, token });
  t.after(() => server.close());
  const port = await server.listen();
  const read = async () => {
    const response = await fetch(
      `http://127.0.0.1:${port}/api/home/scene?type=room&agentId=agent-0`,
      {
        headers: { "x-admin-token": token },
      },
    );
    assert.equal(response.status, 200);
    return response.json();
  };
  const view = await read();
  assert.equal(view.identityGeneration, generation);
  assert.equal(view.layoutRevision, 1);
  assert.equal(view.contentRevision, 4);
  assert.equal(view.layout.palette, "blue");
  assert.equal(
    runtime.home.rooms.display("agent-0").items[0].body,
    "Fixture visible text",
  );
  assert.equal(
    runtime.home.rooms.store.receipt(generation, "legacy-private-room")
      .layoutRevision,
    1,
  );
  runtime.gaia.close();
  assert.deepEqual(await read(), view);
  const freshMemory = new MemoryStore(f.store.file);
  try {
    assert.equal(
      freshMemory.db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE name IN ('home_items','home_operations','home_layouts')",
        )
        .all().length,
      0,
    );
  } finally {
    freshMemory.close();
  }
});
