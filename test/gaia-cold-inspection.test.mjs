import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { acquireProcessLock } from "../src/core/process-lifecycle.mjs";
import { creationExtensionSchema } from "../src/gaia/creation-extension-schema.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { openOfflineWorld } from "../src/gaia/offline-world.mjs";
import { packSchema } from "../src/gaia/pack-storage.mjs";
import { installWorldPack } from "../src/gaia/world-packs.mjs";
import { seedGenesisPlant } from "./fixtures/gaia-genesis-plant.mjs";
import {
  downgradeWorldSchemaForTest,
  dropResidentSchemaForTest,
  restoreAvatarOwnershipForTest,
} from "./fixtures/gaia-schema.mjs";
import { temp } from "./helpers.mjs";

const worldCli = fileURLToPath(new URL("../src/gaia/cli.mjs", import.meta.url));
const packCli = fileURLToPath(
  new URL("../scripts/gaia-packs.mjs", import.meta.url),
);
const rose = JSON.parse(
  fs.readFileSync(new URL("../src/gaia/packs/rose.json", import.meta.url)),
);

function cli(script, command, data, ...args) {
  return spawnSync(
    process.execPath,
    [script, command, "--data", data, ...args],
    { encoding: "utf8", timeout: 30_000 },
  );
}

function json(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function bytes(directory) {
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort()
    .map((file) => [file, fs.readFileSync(path.join(directory, file))]);
}

for (const version of [1, 2, 3, 4, 5, 6, 7, 8]) {
  test(`official read-only commands inspect schema ${version} with pending WAL`, (t) => {
    const directory = temp(t);
    const live = path.join(directory, "fixture");
    const cold = path.join(directory, "cold");
    for (const folder of [live, cold]) fs.mkdirSync(folder);
    const database = path.join(live, "gaia.sqlite");
    const world = new WorldKernel(database, {
      create: true,
      clock: () => 100,
    });
    let opening, paused;
    try {
      const { db } = world;
      opening = world.initialize();
      seedGenesisPlant(world);
      paused = world.command("admin", {
        type: "pause",
        requestId: "fixture-legacy-pause",
      });
      if (version >= 5) installWorldPack(world, rose);
      if (version === 8) {
        world.setupCommunity();
        world.bindAvatar("fixture-actor");
      }
      db.exec(
        "DROP TABLE habitat_topology_requests; DROP TABLE habitat_world_islands",
      );
      const packs = db.prepare("SELECT * FROM world_packs").all();
      if (version < 6) downgradeWorldSchemaForTest(db, version);
      else dropResidentSchemaForTest(db);
      if (version === 2) {
        db.exec(
          "DROP INDEX place_entity_events; ALTER TABLE events DROP COLUMN place_id",
        );
      }
      if (version === 5) {
        db.exec(packSchema + creationExtensionSchema);
        for (const record of packs)
          db.prepare("INSERT INTO world_packs VALUES(?,?,?,?,?)").run(
            record.pack_id,
            record.version,
            record.digest,
            record.manifest,
            record.status,
          );
      }
      if (version === 6) restoreAvatarOwnershipForTest(db);
      if (version >= 3)
        db.prepare("UPDATE events SET place_id='garden' WHERE seq=?").run(
          paused.eventSeq,
        );
      db.exec(
        "UPDATE world SET target_ms=(SELECT min(due_ms) FROM scheduled_rules),wall_high_ms=420",
      );
      db.exec(`PRAGMA user_version=${version}`);
      for (const name of ["gaia.sqlite", "gaia.sqlite-wal"])
        fs.copyFileSync(path.join(live, name), path.join(cold, name));
    } finally {
      world.close();
    }

    // The detached copy has pending commits and no shared-memory sidecar.
    const before = bytes(cold);
    assert.deepEqual(
      before.map(([name]) => name),
      ["gaia.sqlite", "gaia.sqlite-wal"],
    );
    assert.ok(before[1][1].length > 32);
    const status = json(cli(worldCli, "status", cold));
    assert.equal(status.worldId, opening.worldId);
    assert.equal(status.paused, true);
    assert.equal(status.wallHighMs, 420);
    assert.equal(status.logicalMs, 0);
    assert.equal(status.backlogged, true);
    assert.ok(status.pendingRules.length > 0);

    const events = json(
      cli(
        worldCli,
        "events",
        cold,
        "--after",
        String(paused.eventSeq - 1),
        "--limit",
        "1",
      ),
    );
    assert.equal(events.length, 1);
    assert.equal(events[0].requestId, "fixture-legacy-pause");
    assert.equal(events[0].placeId, version >= 3 ? "garden" : undefined);

    const listed = json(cli(packCli, "list", cold));
    assert.equal(listed.length, version >= 5 ? 1 : 0);
    if (version >= 5) assert.equal(listed[0].id, rose.packId);
    if (version === 8) {
      const inspection = openOfflineWorld(cold, false, true);
      try {
        const view = inspection.world.observe("fixture-actor");
        assert.deepEqual(view.place, { id: "garden" });
        assert.ok(view.exits.some(({ id }) => id === "hall"));
        assert.ok(view.exits.every(({ label }) => label === undefined));
      } finally {
        inspection.close();
      }
    }
    assert.deepEqual(bytes(cold), before);

    // The same writer has now checkpointed and removed both sidecars.
    const checkpointed = bytes(live);
    assert.deepEqual(
      checkpointed.map(([name]) => name),
      ["gaia.sqlite"],
    );
    assert.deepEqual(json(cli(worldCli, "status", live)), status);
    assert.deepEqual(json(cli(packCli, "list", live)), listed);
    assert.deepEqual(bytes(live), checkpointed);
  });
}

test("read-only commands do not initialize a missing world", (t) => {
  const directory = temp(t);
  for (const [script, command] of [
    [worldCli, "status"],
    [worldCli, "events"],
    [packCli, "list"],
  ]) {
    const result = cli(script, command, directory);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /GAIA_NOT_INITIALIZED/);
  }
  assert.deepEqual(fs.readdirSync(directory), []);
});

test("inspection retains the installed world lock and checks its registered identity", (t) => {
  const root = temp(t);
  const directory = path.join(root, "gaia");
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(root, "config.json"), "{}");
  const world = new WorldKernel(path.join(directory, "gaia.sqlite"), {
    create: true,
    clock: () => 100,
  });
  const { worldId } = world.initialize();
  world.close();
  const memory = new DatabaseSync(path.join(root, "memory.sqlite"));
  memory.exec(
    "PRAGMA journal_mode=WAL; CREATE TABLE gaia_host_identity(singleton INTEGER PRIMARY KEY,world_id TEXT NOT NULL)",
  );
  memory.prepare("INSERT INTO gaia_host_identity VALUES(1,?)").run(worldId);
  memory.close();

  const locked = acquireProcessLock(root);
  try {
    for (const [script, command] of [
      [worldCli, "status"],
      [worldCli, "events"],
      [packCli, "list"],
    ])
      assert.match(cli(script, command, root).stderr, /DATA_DIRECTORY_LOCKED/);
  } finally {
    locked.release();
  }

  const personal = bytes(root);
  const worldFiles = bytes(directory);
  assert.equal(json(cli(worldCli, "status", root)).worldId, worldId);
  assert.deepEqual(bytes(directory), worldFiles);
  assert.deepEqual(bytes(root), personal);

  const mismatch = new DatabaseSync(path.join(root, "memory.sqlite"));
  mismatch.exec(
    "UPDATE gaia_host_identity SET world_id='fixture-foreign-world'",
  );
  mismatch.close();
  const before = bytes(root);
  assert.match(
    cli(worldCli, "status", root).stderr,
    /GAIA_HABITAT_MIGRATION_CONFLICT/,
  );
  assert.deepEqual(bytes(directory), worldFiles);
  assert.deepEqual(bytes(root), before);
});

test("a retired standalone path allows inspection and still rejects writes", (t) => {
  const root = temp(t);
  const directory = path.join(root, "gaia");
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(root, "config.json"), "{}");
  const world = new WorldKernel(path.join(directory, "gaia.sqlite"), {
    create: true,
    clock: () => 100,
  });
  const { worldId } = world.initialize();
  world.close();
  fs.writeFileSync(
    path.join(directory, "unification-retired.json"),
    JSON.stringify({ worldId }),
  );
  const before = bytes(directory);
  assert.equal(json(cli(worldCli, "status", directory)).worldId, worldId);
  assert.ok(json(cli(worldCli, "events", directory)).length > 0);
  assert.deepEqual(json(cli(packCli, "list", directory)), []);
  assert.match(
    cli(worldCli, "pause", directory, "--request-id", "fixture-cold-pause")
      .stderr,
    /GAIA_HABITAT_MIGRATION_CONFLICT/,
  );
  assert.deepEqual(bytes(directory), before);
  fs.writeFileSync(
    path.join(directory, "unification-retired.json"),
    JSON.stringify({ worldId: "fixture-different-retired" }),
  );
  const mismatch = bytes(directory);
  assert.match(
    cli(worldCli, "status", directory).stderr,
    /GAIA_DATABASE_INCOMPATIBLE/,
  );
  assert.deepEqual(bytes(directory), mismatch);
});

test("a registered standalone inspector refuses a database from a different world", (t) => {
  const directory = temp(t);
  const world = new WorldKernel(path.join(directory, "gaia.sqlite"), {
    create: true,
    clock: () => 100,
  });
  world.initialize();
  world.close();
  fs.writeFileSync(
    path.join(directory, "standalone-world.json"),
    JSON.stringify({
      format: 1,
      phase: "ready",
      directory: fs.realpathSync(directory),
      worldId: "fixture-registered-world",
    }),
  );
  const before = bytes(directory);
  for (const [script, command] of [
    [worldCli, "status"],
    [worldCli, "events"],
    [packCli, "list"],
  ])
    assert.match(
      cli(script, command, directory).stderr,
      /GAIA_DATABASE_INCOMPATIBLE/,
    );
  assert.deepEqual(bytes(directory), before);
});

test("inspection retries a WAL commit during snapshot copy without touching the live sidecars", (t) => {
  const directory = temp(t);
  const file = path.join(directory, "gaia.sqlite");
  const world = new WorldKernel(file, { create: true, clock: () => 100 });
  t.after(() => world.close());
  world.initialize();
  const copy = fs.copyFileSync;
  let written;
  const intercepted = t.mock.method(
    fs,
    "copyFileSync",
    (source, target, flags) => {
      copy(source, target, flags);
      if (!written && path.basename(source) === "gaia.sqlite") {
        world.command("admin", {
          type: "pause",
          requestId: "fixture-copy-wal-race",
        });
        written = bytes(directory);
      }
    },
  );
  const read = openOfflineWorld(directory, false, true);
  try {
    assert.equal(read.world.status().paused, true);
    assert.ok(intercepted.mock.calls.length >= 4);
    assert.deepEqual(bytes(directory), written);
  } finally {
    read.close();
  }
});
