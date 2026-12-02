import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createGaiaCheckpoint } from "../src/gaia/checkpoint.mjs";
import { acquireProcessLock } from "../src/core/process-lifecycle.mjs";
import {
  migrateSharedLayouts,
  rollbackSharedLayouts,
  withSharedLayoutAuthority,
} from "../src/gaia/habitat-layout.mjs";
import { importSharedWorldLayouts } from "../src/gaia/habitat-layout-import.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { defaultLayout, validateLayout } from "../src/home/layout.mjs";
import { HomeStore } from "../src/home/store.mjs";
import { createServer } from "../src/server.mjs";
import { fixture } from "./helpers.mjs";

const script = fileURLToPath(
  new URL("../scripts/gaia-layout-migrate.mjs", import.meta.url),
);

function setup(t) {
  const f = fixture(t);
  const dir = path.join(f.root, "gaia");
  mkdirSync(dir);
  const file = path.join(dir, "gaia.sqlite");
  const world = new WorldKernel(file, { create: true, clock: () => 100 });
  const id = world.initialize().worldId;
  world.close();
  const home = f.runtime.home;
  // Verify the old compatibility HTTP behavior against the offline migration
  // source while unified production uses the new authority directly.
  home.withSharedLayout = (use) =>
    withSharedLayoutAuthority(f.store.db, () => file, use);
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
  const privateOwner = f.home.habitatScene("room", {
    ownerAgentId: "agent-0",
    viewerAgentId: "agent-0",
  });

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
  assert.deepEqual(
    f.home.habitatScene("room", {
      ownerAgentId: "agent-0",
      viewerAgentId: "agent-0",
    }),
    privateOwner,
  );
  assert.throws(
    () =>
      f.home.habitatScene("room", {
        ownerAgentId: "agent-0",
        viewerAgentId: "agent-1",
      }),
    /AUDIENCE_DENIED/,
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
    new HomeStore(f.store.db).read("shared:living", defaultLayout("living"))
      .layoutRevision,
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
    new HomeStore(f.store.db).commit(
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
    f.home.habitatScene("room", {
      ownerAgentId: "agent-0",
      viewerAgentId: "agent-0",
    }).layout.palette,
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
      new HomeStore(f.store.db).commit(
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
    new HomeStore(db, read).commit(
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
