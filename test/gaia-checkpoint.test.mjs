import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createGaiaCheckpoint,
  restoreGaiaCheckpoint,
} from "../src/gaia/checkpoint.mjs";
import { offerWorldExperience } from "../src/gaia/experience.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { MemoryStore } from "../src/memory/store.mjs";

const script = fileURLToPath(
  new URL("../scripts/gaia-backup.mjs", import.meta.url),
);

function temporary(t) {
  const root = mkdtempSync(path.join(tmpdir(), "gaia checkpoint "));
  const opened = new Set();
  t.after(() => {
    for (const connection of opened) connection.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    file: (name) => path.join(root, name),
    keep(connection) {
      opened.add(connection);
      return connection;
    },
    close(connection) {
      connection.close();
      opened.delete(connection);
    },
  };
}

function fixture(t) {
  const temp = temporary(t);
  const world = temp.file("active gaia.sqlite");
  const memory = temp.file("active memory.sqlite");
  const kernel = temp.keep(
    new WorldKernel(world, { create: true, clock: () => 100 }),
  );
  const store = temp.keep(new MemoryStore(memory));
  const status = kernel.initialize();
  return { ...temp, world, memory, kernel, store, status };
}

function appendExperience(store, payload, dedupe) {
  return store.bind("agent-a").append({
    kind: "gaia.experience",
    origin: "gaia",
    status: "observed",
    direction: "internal",
    conversation: "@gaia",
    payload,
    dedupe,
  });
}

function cli(...args) {
  return JSON.parse(
    execFileSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      timeout: 15_000,
    }),
  );
}

test("Gaia checkpoint CLI preserves world and confirmed role experience in a new directory", (t) => {
  const f = fixture(t);
  f.kernel.bindAvatar("agent-a");
  const view = f.kernel.observe("agent-a");
  const ctx = { agentId: "agent-a" };
  const runtime = {
    memory: f.store,
    now: () => 100,
    agent: () => ({ connectionId: "bridge-placeholder" }),
    assertActive(active) {
      assert.equal(active, ctx);
    },
    stageToolOutput(active, _value, [stage]) {
      assert.equal(active, ctx);
      assert.equal(stage.current(), true);
      assert.equal(stage.commit(), true);
    },
  };
  offerWorldExperience(runtime, ctx, "gaia_observe", view, () => true);
  const checkpoint = f.file("checkpoint");
  const restored = f.file("restored");
  const original = f.store.db
    .prepare("SELECT id,payload FROM events WHERE kind='gaia.experience'")
    .get();
  assert.ok(original);
  const manifest = cli(
    "backup",
    "--world",
    f.world,
    "--memory",
    f.memory,
    "--destination",
    checkpoint,
  );
  assert.equal(manifest.worldId, f.status.worldId);
  assert.equal(manifest.world.eventSeq, f.kernel.events().at(-1).seq);
  assert.equal(manifest.memory.eventSeq, 1);
  const before = f.kernel.status();
  f.close(f.kernel);
  f.close(f.store);

  assert.deepEqual(
    cli("restore", "--source", checkpoint, "--destination", restored),
    manifest,
  );
  const verifyCli = fileURLToPath(
    new URL("../src/gaia/cli.mjs", import.meta.url),
  );
  const run = (operation, ...options) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [verifyCli, operation, "--data", restored, ...options],
        { encoding: "utf8" },
      ),
    );
  const names = readdirSync(restored).sort();
  const files = names.map((name) => readFileSync(path.join(restored, name)));
  const status = run("status");
  assert.equal(status.worldId, manifest.worldId);
  assert.equal(status.logicalMs, before.logicalMs);
  assert.equal(status.wallHighMs, before.wallHighMs);
  assert.equal(status.paused, before.paused);
  assert.equal(status.eventSeq, manifest.world.eventSeq);
  const events = run("events", "--after", "0", "--limit", "1");
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "world.initialized");
  assert.equal(run("events").at(-1).seq, manifest.world.eventSeq);
  for (const operation of ["init", "run", "pause"]) {
    const denied = spawnSync(
      process.execPath,
      [
        verifyCli,
        operation,
        "--data",
        restored,
        ...(operation === "pause" ? ["--request-id", "test-maintenance"] : []),
      ],
      { encoding: "utf8", timeout: 3000 },
    );
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /GAIA_HABITAT_MIGRATION_CONFLICT/);
  }
  assert.deepEqual(readdirSync(restored).sort(), names);
  assert.deepEqual(
    names.map((name) => readFileSync(path.join(restored, name))),
    files,
  );
  const world = f.keep(
    new WorldKernel(path.join(restored, "gaia.sqlite"), { clock: () => 100 }),
  );
  const memory = f.keep(new MemoryStore(path.join(restored, "memory.sqlite")));
  assert.deepEqual(world.status(), before);
  assert.deepEqual(world.observe("agent-a"), view);
  const actual = memory.db
    .prepare("SELECT id,payload FROM events WHERE kind='gaia.experience'")
    .get();
  assert.deepEqual(actual, original);
  assert.equal(JSON.parse(actual.payload).worldId, world.status().worldId);
});

test("Gaia checkpoint holds writer locks on both source databases", async (t) => {
  const f = fixture(t);
  const contenders = [f.world, f.memory].map((file) =>
    f.keep(new DatabaseSync(file)),
  );
  const destination = f.file("checkpoint");
  const running = createGaiaCheckpoint({
    world: f.world,
    memory: f.memory,
    destination,
  });
  try {
    for (const db of contenders)
      assert.throws(() => db.exec("BEGIN IMMEDIATE"), /locked/);
  } finally {
    await running;
  }
  for (const db of contenders) {
    db.exec("BEGIN IMMEDIATE; ROLLBACK");
  }
});

test("Gaia checkpoint refuses collisions, incomplete bundles and mismatched file pairs", async (t) => {
  const f = fixture(t);
  const checkpointA = f.file("checkpoint-a");
  const checkpointB = f.file("checkpoint-b");
  const original = await createGaiaCheckpoint({
    world: f.world,
    memory: f.memory,
    destination: checkpointA,
  });
  appendExperience(
    f.store,
    { worldId: f.status.worldId, eventSeq: 1 },
    "confirmed",
  );
  await createGaiaCheckpoint({
    world: f.world,
    memory: f.memory,
    destination: checkpointB,
  });

  await assert.rejects(
    restoreGaiaCheckpoint({ source: checkpointA, destination: checkpointA }),
    /GAIA_CHECKPOINT_EXISTS/,
  );
  assert.deepEqual(
    JSON.parse(readFileSync(path.join(checkpointA, "checkpoint.json"), "utf8")),
    original,
  );
  const partial = f.file("partial");
  cpSync(checkpointA, partial, { recursive: true });
  rmSync(path.join(partial, "memory.sqlite"));
  const destination = f.file("new restore");
  await assert.rejects(
    restoreGaiaCheckpoint({ source: partial, destination }),
    /BACKUP_INTEGRITY_FAILED/,
  );
  assert.equal(existsSync(destination), false);
  const mixed = f.file("mixed");
  cpSync(checkpointA, mixed, { recursive: true });
  copyFileSync(
    path.join(checkpointB, "memory.sqlite"),
    path.join(mixed, "memory.sqlite"),
  );
  await assert.rejects(
    restoreGaiaCheckpoint({ source: mixed, destination }),
    /BACKUP_INTEGRITY_FAILED/,
  );
  assert.equal(existsSync(destination), false);

  const changed = f.file("changed");
  cpSync(checkpointA, changed, { recursive: true });
  const manifest = path.join(changed, "checkpoint.json");
  writeFileSync(
    manifest,
    JSON.stringify({
      ...original,
      worldId: "00000000-0000-4000-8000-000000000002",
    }),
  );
  await assert.rejects(
    restoreGaiaCheckpoint({ source: changed, destination }),
    /BACKUP_INTEGRITY_FAILED/,
  );
  assert.equal(existsSync(destination), false);
});

test("Gaia checkpoint only checks experience references for the paired active world", async (t) => {
  const f = fixture(t);
  appendExperience(
    f.store,
    { worldId: "00000000-0000-4000-8000-000000000002", facts: [{ seq: 999 }] },
    "previous-world",
  );
  const destination = f.file("checkpoint");
  await createGaiaCheckpoint({ world: f.world, memory: f.memory, destination });
  const invalidDestination = f.file("invalid-checkpoint");
  appendExperience(
    f.store,
    { worldId: f.status.worldId, eventSeq: 2 },
    "future-action",
  );
  await assert.rejects(
    createGaiaCheckpoint({
      world: f.world,
      memory: f.memory,
      destination: invalidDestination,
    }),
    /BACKUP_INTEGRITY_FAILED/,
  );
  assert.equal(existsSync(invalidDestination), false);
  f.store.db.prepare("DELETE FROM events WHERE dedupe='future-action'").run();
  appendExperience(
    f.store,
    { worldId: f.status.worldId, facts: [{ seq: 3 }] },
    "future-observation",
  );
  await assert.rejects(
    createGaiaCheckpoint({
      world: f.world,
      memory: f.memory,
      destination: invalidDestination,
    }),
    /BACKUP_INTEGRITY_FAILED/,
  );
  assert.equal(existsSync(invalidDestination), false);
});

test("a checkpoint refuses a different registered world without layout or experience records", async (t) => {
  const f = fixture(t);
  const other = f.keep(
    new WorldKernel(f.file("other.sqlite"), { create: true }),
  );
  other.initialize();
  f.store.db.exec(
    "CREATE TABLE gaia_host_identity(singleton INTEGER PRIMARY KEY,world_id TEXT NOT NULL)",
  );
  f.store.db
    .prepare("INSERT INTO gaia_host_identity VALUES(1,?)")
    .run(f.status.worldId);
  const destination = f.file("checkpoint");
  await assert.rejects(
    createGaiaCheckpoint({
      world: f.file("other.sqlite"),
      memory: f.memory,
      destination,
    }),
    /BACKUP_INTEGRITY_FAILED/,
  );
  assert.equal(existsSync(destination), false);
  assert.equal(
    (
      await createGaiaCheckpoint({
        world: f.world,
        memory: f.memory,
        destination,
      })
    ).worldId,
    f.status.worldId,
  );
});
