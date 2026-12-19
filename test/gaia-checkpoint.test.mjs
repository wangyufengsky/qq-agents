import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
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
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createGaiaCheckpoint,
  restoreGaiaCheckpoint,
} from "../src/gaia/checkpoint.mjs";
import { ConfigStore } from "../src/core/config.mjs";
import { GaiaHost } from "../src/gaia/host.mjs";
import { initializeWorldResidents } from "../src/gaia/habitat-scene-store.mjs";
import { migrateHomeSocial } from "../src/home/social-schema.mjs";
import {
  DesktopArchive,
  initializeDesktopArchive,
} from "../src/home/desktop-archive.mjs";
import {
  dropPrivateRoomSchemaForTest,
  dropResidentSchemaForTest,
} from "./fixtures/gaia-schema.mjs";
import { config } from "./helpers.mjs";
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

for (const version of [8, 10]) {
  test(`a v${version} paired checkpoint clears old seating on v11 and can be backed up again`, (t) => {
    const f = fixture(t);
    const { kernel, store } = f;
    if (version === 10) kernel.setupCommunity();
    const owner = "agent-a",
      guest = "agent-b",
      generation = "owner-fixture";
    const ownerAvatar = kernel.bindAvatar(owner, generation).avatarId;
    const guestAvatar = kernel.bindAvatar(guest, "guest-fixture").avatarId;
    const room = kernel.db
      .prepare("SELECT room_id FROM avatars WHERE entity_id=?")
      .get(ownerAvatar).room_id;
    assert.equal(kernel.privateRoom(room).mode, "open");
    migrateHomeSocial(kernel.db);
    kernel.db.exec(`
      INSERT INTO habitat_social_invitations
        (id,host_agent_id,host_generation,guest_agent_id,guest_generation,initiator_generation,recipient_generation,
          room_id,audience,requested_scope,status,policy_revision,created_at,expires_at)
        VALUES('old-invitation','agent-a','owner-fixture','agent-b','guest-fixture','owner-fixture','guest-fixture',
          'room:owner-fixture','[]','{}','accepted',1,10,1000);
      INSERT INTO habitat_social_visits
        (id,invitation_id,host_agent_id,host_generation,guest_agent_id,guest_generation,room_id,pair_key,status,policy_revision,started_at,expires_at)
        VALUES('legacy-visit','old-invitation','agent-a','owner-fixture','agent-b','guest-fixture','room:owner-fixture','fixture-pair','active',1,10,1000);
      INSERT INTO habitat_social_messages
        (id,visit_id,author_agent_id,author_generation,sequence,body,source_labels,audience,created_at)
        VALUES('legacy-message','legacy-visit','agent-a','owner-fixture',1,'Original visit message','[]','[]',10);
    `);
    kernel.db
      .prepare("UPDATE entities SET place_id=? WHERE id=?")
      .run(room, guestAvatar);
    kernel.db
      .prepare(
        "UPDATE avatars SET visit_id='legacy-visit',visit_epoch=4 WHERE entity_id=?",
      )
      .run(guestAvatar);
    store.db.exec(
      `CREATE TABLE IF NOT EXISTS gaia_host_identity(singleton INTEGER PRIMARY KEY,world_id TEXT NOT NULL)`,
    );
    store.db
      .prepare("INSERT INTO gaia_host_identity VALUES(1,?)")
      .run(f.status.worldId);
    appendExperience(
      store,
      { worldId: f.status.worldId, body: "Keep the original experience" },
      "historical-room-evidence",
    );
    const oldHistory = kernel.events();
    const personalHistory = store.db
      .prepare("SELECT id,payload FROM events")
      .all();
    if (version === 8) dropResidentSchemaForTest(kernel.db);
    else dropPrivateRoomSchemaForTest(kernel.db);
    kernel.db.exec(`PRAGMA user_version=${version}`);
    const backup = (world, memory, destination) =>
      cli(
        "backup",
        "--world",
        world,
        "--memory",
        memory,
        "--destination",
        destination,
      );
    const restore = (source, destination) =>
      cli("restore", "--source", source, "--destination", destination);
    const before = f.file("pre-upgrade");
    const migrated = f.file("restored-pre-upgrade");
    assert.equal(
      backup(f.world, f.memory, before).world.schemaVersion,
      version,
    );
    assert.equal(restore(before, migrated).world.schemaVersion, version);
    const worldFile = path.join(migrated, "gaia.sqlite"),
      memoryFile = path.join(migrated, "memory.sqlite");
    const world = f.keep(
      new WorldKernel(worldFile, {
        clock: () => 100,
        expectedWorldId: f.status.worldId,
      }),
    );
    assert.equal(
      world.db.prepare("PRAGMA user_version").get().user_version,
      11,
    );
    assert.equal(
      world.residentPresence(guest).placeId,
      version === 8 ? "garden" : "hall",
    );
    assert.equal(
      world.residentPresence(guest).visitEpoch,
      version === 8 ? 2 : 5,
    );
    assert.equal(
      world.db
        .prepare("SELECT visit_id FROM avatars WHERE entity_id=?")
        .get(guestAvatar).visit_id,
      null,
    );
    assert.equal(world.privateRoom(room).mode, "open");
    assert.equal(world.privateRoom(room).ownerGeneration, generation);
    assert.deepEqual(world.events(), oldHistory);
    assert.equal(
      world.act(owner, {
        action: "room.door",
        requestId: "persist-mode",
        mode: "dnd",
      }).status,
      "succeeded",
    );
    const after = f.file("v11-checkpoint");
    const restored = f.file("restored-v11");
    assert.equal(backup(worldFile, memoryFile, after).world.schemaVersion, 11);
    assert.equal(restore(after, restored).world.schemaVersion, 11);
    const reloaded = f.keep(
      new WorldKernel(path.join(restored, "gaia.sqlite"), { clock: () => 100 }),
    );
    assert.equal(reloaded.privateRoom(room).mode, "dnd");
    assert.equal(reloaded.privateRoom(room).ownerAgentId, owner);
    assert.deepEqual(reloaded.events(), oldHistory);
    assert.equal(
      reloaded.db
        .prepare(
          "SELECT status FROM habitat_social_visits WHERE id='legacy-visit'",
        )
        .get().status,
      "active",
    );
    assert.equal(
      reloaded.db
        .prepare(
          "SELECT body FROM habitat_social_messages WHERE id='legacy-message' AND visit_id='legacy-visit'",
        )
        .get().body,
      "Original visit message",
    );
    const memory = f.keep(
      new MemoryStore(path.join(restored, "memory.sqlite")),
    );
    assert.deepEqual(
      memory.db.prepare("SELECT id,payload FROM events").all(),
      personalHistory,
    );
  });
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

test("paired v8 desktop rollback preserves explicit policy, scoped archive and both pauses", async (t) => {
  const temp = temporary(t);
  const oldWorld = temp.file("legacy-world.sqlite");
  const oldMemory = temp.file("legacy-memory.sqlite");
  const now = () => 60_000;
  const legacyKernel = process.env.GAIA_V8_FIXTURE_ROOT
    ? (
        await import(
          pathToFileURL(
            path.join(process.env.GAIA_V8_FIXTURE_ROOT, "src/gaia/kernel.mjs"),
          ).href
        )
      ).WorldKernel
    : WorldKernel;
  const oldKernel = temp.keep(
    new legacyKernel(oldWorld, { create: true, clock: now }),
  );
  const oldStore = temp.keep(new MemoryStore(oldMemory));
  const value = config(3);
  value.gaia.avatarRoles = ["agent-0", "agent-1", "agent-2"];
  value.globalPaused = true;
  value.agents[2].paused = true;
  value.desktopHome.enabled = true;
  value.desktopHome.observeDesktop = true;
  value.desktopHome.maxTurns = 3;
  value.desktopHome.refreshMinutes = 19;
  value.desktopHome.toolRoles = ["agent-0"];
  const configuration = new ConfigStore(temp.file("config.json"), value);
  const savedConfig = readFileSync(configuration.file);
  const { worldId } = oldKernel.initialize();
  oldKernel.setupCommunity();
  initializeWorldResidents(oldKernel.db);
  const generations = new Map(
    value.gaia.avatarRoles.map((id) => [id, `${id}-legacy-generation`]),
  );
  for (const [id, generation] of generations) {
    oldKernel.bindAvatar(id, generation);
    oldKernel.db
      .prepare("INSERT INTO habitat_residents VALUES (?,?,1)")
      .run(id, generation);
  }
  const move = oldKernel
    .observe("agent-1")
    .availableActions.find(
      ({ action, target }) => action === "move" && target === "hall",
    );
  assert.equal(
    oldKernel.act("agent-1", { ...move, requestId: "existing-location" })
      .status,
    "succeeded",
  );
  const location = oldKernel.observe("agent-1").avatar;
  const pause = oldKernel.command("admin", {
    type: "pause",
    requestId: "existing-pause",
  });
  oldStore.db.exec(
    "CREATE TABLE gaia_host_identity(singleton INTEGER PRIMARY KEY,world_id TEXT NOT NULL)",
  );
  oldStore.db
    .prepare("INSERT INTO gaia_host_identity VALUES (1,?)")
    .run(worldId);
  oldStore.bind("agent-1").setState("@desktop", { paused: true });
  initializeDesktopArchive(oldStore.db);
  const archive = new DesktopArchive(oldStore);
  const legacySpeech = {
    actor: "agent-0",
    speaker: "Fixture",
    speakerType: "agent",
    now: now(),
    present: ["agent-0", "agent-1"],
    identities: {},
    targets: [],
  };
  const heard = archive.publish({
    ...legacySpeech,
    text: "Previously presented",
  });
  archive.commitOpening("agent-1", archive.pending("agent-1"), undefined);
  const pending = archive.publish({
    ...legacySpeech,
    text: "Previously pending",
  });
  assert.deepEqual(
    archive.pending("agent-1").map(({ messageId }) => messageId),
    [pending.messageId],
  );
  assert.deepEqual(archive.pending("agent-2"), []);
  if (legacyKernel === WorldKernel) {
    dropResidentSchemaForTest(oldKernel.db);
    oldKernel.db.exec(`DELETE FROM connections WHERE from_id='admin-room';
      DELETE FROM places WHERE id='admin-room'; PRAGMA user_version=8`);
  }
  const checkpoint = temp.file("v8-cut");
  const legacyCut = await createGaiaCheckpoint({
    world: oldWorld,
    memory: oldMemory,
    destination: checkpoint,
  });
  assert.equal(legacyCut.world.schemaVersion, 8);

  const restored = temp.file("v9-candidate");
  await restoreGaiaCheckpoint({ source: checkpoint, destination: restored });
  const candidateConfig = path.join(restored, "config.json");
  writeFileSync(candidateConfig, savedConfig);
  mkdirSync(path.join(restored, "gaia"));
  const candidateWorldPath = path.join(restored, "gaia", "gaia.sqlite");
  copyFileSync(path.join(restored, "gaia.sqlite"), candidateWorldPath);
  const candidateMemoryPath = path.join(restored, "memory.sqlite");
  const candidateStore = temp.keep(new MemoryStore(candidateMemoryPath));
  const configStore = new ConfigStore(candidateConfig);
  const candidateHost = temp.keep(
    new GaiaHost({
      config: configStore.value,
      configStore,
      memory: candidateStore,
      now,
    }),
  );
  const world = candidateHost.publicWorld();
  assert.equal(world.db.prepare("PRAGMA user_version").get().user_version, 11);
  assert.equal(world.clockState().paused, true);
  assert.deepEqual(world.observe("agent-1").avatar, location);
  assert.equal(
    world.residentPresence("agent-1").generation,
    generations.get("agent-1"),
  );
  const locationRoom = world.residentPresence("agent-1").placeId;
  assert.equal(locationRoom, "hall");
  assert.deepEqual(world.administratorRoom().messages, []);
  assert.deepEqual(world.administratorRoom().residents, []);
  assert.equal(world.administratorRoom().quota.remaining, 3);
  assert.equal(
    world.db.prepare("SELECT COUNT(*) AS count FROM resident_signals").get()
      .count,
    0,
  );
  assert.equal(
    candidateStore.db
      .prepare(
        "SELECT COUNT(*) AS count FROM events WHERE conversation='@world'",
      )
      .get().count,
    0,
  );
  assert.ok(
    world.db.prepare("SELECT 1 FROM places WHERE id='admin-room'").get(),
  );
  assert.equal(candidateStore.bind("agent-1").state("@desktop").paused, true);
  assert.deepEqual(new DesktopArchive(candidateStore).history(), [
    heard,
    pending,
  ]);
  assert.deepEqual(
    new DesktopArchive(candidateStore)
      .pending("agent-1")
      .map(({ messageId }) => messageId),
    [pending.messageId],
  );
  assert.deepEqual(new DesktopArchive(candidateStore).pending("agent-2"), []);
  assert.deepEqual(readFileSync(candidateConfig), savedConfig);
  assert.equal(configStore.value.globalPaused, true);
  assert.equal(configStore.value.agents[2].paused, true);

  const newer = temp.file("v11-cut");
  const nextCut = await createGaiaCheckpoint({
    world: candidateWorldPath,
    memory: candidateMemoryPath,
    destination: newer,
  });
  assert.equal(nextCut.world.schemaVersion, 11);
  assert.equal(nextCut.worldId, legacyCut.worldId);
  assert.equal(nextCut.memory.eventSeq, legacyCut.memory.eventSeq);
  assert.equal(nextCut.world.eventSeq, pause.eventSeq);

  const rollback = temp.file("v8-rollback");
  assert.deepEqual(
    await restoreGaiaCheckpoint({ source: checkpoint, destination: rollback }),
    legacyCut,
  );
  for (const name of ["gaia.sqlite", "memory.sqlite"])
    assert.deepEqual(
      readFileSync(path.join(rollback, name)),
      readFileSync(path.join(checkpoint, name)),
    );
  const restoredConfig = path.join(rollback, "config.json");
  writeFileSync(restoredConfig, savedConfig);
  assert.deepEqual(
    new ConfigStore(restoredConfig).value.desktopHome,
    value.desktopHome,
  );
  const legacy = temp.keep(
    new DatabaseSync(path.join(rollback, "gaia.sqlite"), { readOnly: true }),
  );
  assert.equal(legacy.prepare("PRAGMA user_version").get().user_version, 8);
  assert.equal(legacy.prepare("SELECT paused FROM world").get().paused, 1);
  const rollbackStore = temp.keep(
    new MemoryStore(path.join(rollback, "memory.sqlite")),
  );
  assert.equal(rollbackStore.bind("agent-1").state("@desktop").paused, true);
  assert.deepEqual(new DesktopArchive(rollbackStore).history(), [
    heard,
    pending,
  ]);
});

test("paired checkpoint requires new resident memory to reference a presented signal for that generation", async (t) => {
  const f = fixture(t);
  const { kernel, store, status } = f;
  kernel.bindAvatar("agent-a", "generation-a");
  kernel.bindAvatar("agent-b", "generation-b");
  const receipt = kernel.publishResidentSpeech(
    kernel.residentPresence("agent-a"),
    { requestId: "new-world-speech", text: "A witnessed sentence" },
  );
  store.bind("agent-b").append({
    dedupe: "world-heard",
    kind: "gaia.heard",
    conversation: "@world",
    direction: "in",
    origin: "gaia",
    body: "A witnessed sentence",
    payload: {
      worldId: status.worldId,
      eventSeq: receipt.eventSeq,
      generation: "generation-b",
    },
  });
  const destination = f.file("pending-cut");
  const source = { world: f.world, memory: f.memory, destination };
  await assert.rejects(createGaiaCheckpoint(source), /BACKUP_INTEGRITY_FAILED/);
  kernel.markResidentSignals(
    "agent-b",
    "generation-b",
    [receipt.eventSeq],
    "submitting",
  );
  kernel.markResidentSignals(
    "agent-b",
    "generation-b",
    [receipt.eventSeq],
    "presented",
  );
  kernel.bindAvatar("agent-b", "generation-b-2");
  const cut = await createGaiaCheckpoint(source);
  assert.equal(cut.world.eventSeq >= receipt.eventSeq, true);
});

test("Continuum paired restore reconstructs the latest deadline and consumes it just once", async (t) => {
  const { societyAct, societyView } = await import("../src/gaia/society.mjs");
  const f = fixture(t);
  f.kernel.setupCommunity();
  for (const id of ["agent-a", "agent-b"])
    f.kernel.bindAvatar(id, "generation-" + id);
  const draft = societyAct(f.kernel, "agent-a", {
    action: "exhibition.create",
    theme: "晚星",
    seriesName: "群星",
    placeId: "garden",
    recipient: "agent-b",
    requestId: "create",
    fromMs: 3000,
  });
  const reply = societyAct(f.kernel, "agent-b", {
    action: "exhibition.respond",
    target: draft.target,
    expectedVersion: 1,
    decision: "accept",
    requestId: "accept",
  });
  assert.equal(reply.status, "succeeded");
  const act = (who, action, prior, extra = {}) => {
    const result = societyAct(f.kernel, who, {
      action,
      requestId: action + who,
      ...(prior && {
        target: prior.target ?? prior.id,
        expectedVersion: prior.version,
      }),
      ...extra,
    });
    assert.equal(result.status, "succeeded");
    return result;
  };
  const party = act("agent-a", "activity.create", null, {
    kind: "gathering",
    access: "public",
    capacity: 2,
    durationMs: 60000,
  });
  const joined = act("agent-b", "activity.join", party);
  const started = act("agent-a", "activity.start", joined);
  const one = act("agent-a", "activity.contribute", started, {
    contribution: "prepare",
  });
  const two = act("agent-b", "activity.contribute", one, {
    contribution: "reflect",
  });
  act("agent-a", "activity.end", two);
  const item = societyView(f.kernel, "agent-a").items.find(
    (x) => x.kind === "memento" && x.owned,
  );
  const placed = act("agent-a", "item.place", item, { placement: "public" });
  act("agent-a", "exhibition.contribute", reply, {
    source: { kind: "item", id: item.id, version: placed.version },
  });
  f.kernel.db.exec("DELETE FROM society_exhibition_schedules");
  const source = f.file("checkpoint"),
    destination = f.file("restore");
  await createGaiaCheckpoint({
    world: f.world,
    memory: f.memory,
    destination: source,
  });
  await restoreGaiaCheckpoint({ source, destination });
  const open = () =>
    f.keep(
      new WorldKernel(path.join(destination, "gaia.sqlite"), {
        clock: () => 4000,
      }),
    );
  const restored = open();
  assert.equal(
    restored.db.prepare("SELECT due_ms FROM society_exhibition_schedules").get()
      .due_ms,
    3000,
  );
  restored.advance();
  f.close(restored);
  const reopened = open();
  reopened.advance();
  const [show] = societyView(reopened, "agent-b").exhibitions;
  assert.equal(show.phase, "open");
  assert.equal(show.version, 4);
  assert.equal(show.series.name, "群星");
  assert.equal(show.entries[0].slot, 1);
  const work = societyAct(reopened, "agent-b", {
    action: "exhibition.derive",
    requestId: "derive",
    target: show.id,
    expectedVersion: show.version,
    entryId: show.entries[0].id,
    title: "远星",
    description: "灯火",
  });
  assert.equal(work.status, "succeeded");
  const gone = societyAct(reopened, "agent-a", {
    action: "exhibition.withdraw",
    target: show.id,
    expectedVersion: show.version,
    requestId: "remove",
    contributionId: show.entries[0].id,
  });
  assert.equal(gone.status, "succeeded");
  const offer = societyAct(reopened, "agent-a", {
    action: "exhibition.transfer",
    target: show.id,
    expectedVersion: gone.version,
    requestId: "handover",
  });
  const taken = societyAct(reopened, "agent-b", {
    action: "exhibition.respond",
    target: show.id,
    expectedVersion: offer.version,
    requestId: "take",
    decision: "accept",
    transfer: true,
  });
  assert.equal(taken.status, "succeeded");
  const next = societyAct(reopened, "agent-b", {
    action: "exhibition.create",
    requestId: "second",
    continuedFrom: show.id,
    expectedVersion: taken.version,
    fromMs: 7000,
  });
  assert.equal(next.status, "succeeded");
  const again = f.file("again"),
    copy = f.file("copy");
  await createGaiaCheckpoint({
    world: path.join(destination, "gaia.sqlite"),
    memory: path.join(destination, "memory.sqlite"),
    destination: again,
  });
  await restoreGaiaCheckpoint({ source: again, destination: copy });
  const recovered = f.keep(
    new WorldKernel(path.join(copy, "gaia.sqlite"), { clock: () => 4000 }),
  );
  const view = societyView(recovered, "agent-b");
  assert.deepEqual(
    view.exhibitions.find((x) => x.id === show.id).vacantSlots,
    [1],
  );
  assert.equal(view.items.find((x) => x.id === work.target).work.name, "远星");
  assert.equal(view.exhibitions[0].edition, 2);
  assert.equal(view.exhibitions[0].owner, true);
  const displayed = societyAct(recovered, "agent-b", {
    action: "item.place",
    target: work.target,
    expectedVersion: work.version,
    requestId: "display",
    placement: "public",
  });
  const submitted = societyAct(recovered, "agent-b", {
    action: "exhibition.contribute",
    target: next.target,
    expectedVersion: next.version,
    requestId: "submit",
    source: { kind: "item", id: work.target, version: displayed.version },
  });
  assert.equal(submitted.status, "succeeded");
  assert.equal(
    recovered.db
      .prepare("SELECT due_ms FROM society_exhibition_schedules")
      .get().due_ms,
    7000,
  );
  recovered.advance(8000);
  const encore = societyView(recovered, "agent-b").exhibitions[0];
  assert.equal(encore.phase, "open");
  assert.equal(encore.entries[0].derivedFrom.originalAuthorName, "agent-a");
  for (const [who, entry] of [
    ["agent-b", view.exhibitions.find((x) => x.id === show.id)],
    ["agent-b", encore],
  ]) {
    const closed = societyAct(recovered, who, {
      action: "exhibition.close",
      requestId: "finish-" + entry.id,
      target: entry.id,
      expectedVersion: entry.version,
    });
    assert.equal(closed.status, "succeeded", closed.reason);
  }
  const stop = {
    action: "exhibition.series_conclude",
    target: show.id,
    expectedVersion: 1,
    editionId: encore.id,
    editionVersion: encore.version + 1,
    requestId: "archive",
    closingNote: "谢谢大家",
  };
  const receipt = societyAct(recovered, "agent-b", stop);
  assert.equal(receipt.status, "succeeded", receipt.reason);
  const archive = f.file("archive"),
    final = f.file("final");
  await createGaiaCheckpoint({
    world: path.join(copy, "gaia.sqlite"),
    memory: path.join(copy, "memory.sqlite"),
    destination: archive,
  });
  await restoreGaiaCheckpoint({ source: archive, destination: final });
  const restoredSeries = f.keep(
    new WorldKernel(path.join(final, "gaia.sqlite"), { clock: () => 8000 }),
  );
  assert.deepEqual(societyAct(restoredSeries, "agent-b", stop), receipt);
  assert.equal(
    restoredSeries.db
      .prepare(
        "SELECT count(*) n FROM events WHERE type='society.series.concluded'",
      )
      .get().n,
    1,
  );
  assert.equal(
    reopened.db
      .prepare(
        "SELECT count(*) n FROM events WHERE type='society.exhibition.opened'",
      )
      .get().n,
    1,
  );
});

test("Forge paired recovery keeps two displays independent of a deleted template", async (t) => {
  const { societyAct, societyView } = await import("../src/gaia/society.mjs");
  const f = fixture(t);
  const world = f.kernel;
  world.setupCommunity();
  for (const id of ["agent-a", "agent-b"])
    world.bindAvatar(id, "generation-" + id);
  const act = (kernel, who, action, prior, extra = {}) => {
    const result = societyAct(kernel, who, {
      action,
      requestId: action,
      ...(prior && { target: prior.target, expectedVersion: prior.version }),
      ...extra,
    });
    assert.equal(result.status, "succeeded", result.reason);
    return result;
  };
  const template = act(world, "agent-a", "template.create", null, {
    name: "夜灯",
    description: "暖色",
    sharedWith: ["agent-b"],
  });
  const placed = [];
  for (const who of ["agent-a", "agent-b"]) {
    if (who === "agent-b")
      assert.equal(
        world.act(who, {
          action: "move",
          target: "hall",
          expectedVersion: world.observe(who).avatar.version,
          requestId: "walk",
        }).status,
        "succeeded",
      );
    placed.push(
      act(
        world,
        who,
        "item.place",
        act(world, who, "template.craft", template),
        { placement: "public" },
      ),
    );
  }
  act(world, "agent-a", "template.delete", template);
  const source = f.file("checkpoint"),
    destination = f.file("restore");
  await createGaiaCheckpoint({
    world: f.world,
    memory: f.memory,
    destination: source,
  });
  await restoreGaiaCheckpoint({ source, destination });
  const restored = f.keep(
    new WorldKernel(path.join(destination, "gaia.sqlite"), {
      clock: () => 100,
    }),
  );
  for (const who of ["agent-a", "agent-b"]) {
    assert.deepEqual(societyView(restored, who).templates, []);
    assert.match(
      act(restored, who, "item.use", placed.shift()).feedback,
      /夜灯/,
    );
  }
});

test("Genesis paired recovery resumes distinct human and avatar runs", async (t) => {
  const { hunt } = await import("./fixtures/hall-game.mjs");
  const { societyAct } = await import("../src/gaia/society.mjs");
  const { adminHallGame } = await import("../src/gaia/hall-games.mjs");
  const f = fixture(t);
  let world = f.kernel;
  world.setupCommunity();
  world.bindAvatar("agent-a", "generation-a");
  const { target } = societyAct(world, "agent-a", {
    action: "game.create",
    requestId: "new",
    ...hunt,
  });
  const ai = (params) =>
    societyAct(world, "agent-a", {
      action: "game.play",
      target,
      gameVersion: 1,
      ...params,
    });
  const human = (params) =>
    adminHallGame(
      {
        config: {},
        maintenance: { snapshot: () => ({}) },
        gaia: { publicWorld: () => world },
      },
      { gameId: target, gameVersion: 1, ...params },
    );
  const runs = [ai, human].map(
    (play) => play({ requestId: "begin", operation: "start" }).runId,
  );
  assert.notEqual(...runs);
  const source = f.file("checkpoint"),
    destination = f.file("restored");
  await createGaiaCheckpoint({
    world: f.world,
    memory: f.memory,
    destination: source,
  });
  await restoreGaiaCheckpoint({ source, destination });
  world = f.keep(
    new WorldKernel(path.join(destination, "gaia.sqlite"), {
      clock: () => 100,
    }),
  );
  for (const play of [ai, human])
    assert.equal(
      play({
        requestId: "resume",
        runId: runs.shift(),
        operation: "inspect",
        clueId: "lamp",
      }).game.clues[0].text,
      "hidden-lamp",
    );
});

test("Industry paired v11 restores before and after confirmation preserve ownership and the experience cut", async (t) => {
  const { societyAct, societyView } = await import("../src/gaia/society.mjs");
  const { installWorldPack, creationAct } =
    await import("../src/gaia/world-packs.mjs");
  const { default: pack } = await import(
    "../src/gaia/packs/flower-stand.json",
    { with: { type: "json" } }
  );
  const f = fixture(t),
    w = f.kernel,
    a = "agent-a",
    b = "agent-b";
  w.setupCommunity();
  for (const role of [a, b]) w.bindAvatar(role, "gen-" + role);
  installWorldPack(w, pack);
  creationAct(w, a, {
    action: "materials.claim",
    packId: pack.packId,
    version: 1,
    requestId: "claim",
  });
  const act = (who, action, prior, params) => {
    const r = societyAct(w, who, {
      action,
      requestId: action,
      ...(prior && { target: prior.target, expectedVersion: prior.version }),
      ...params,
    });
    assert.equal(r.status, "succeeded", r.reason);
    return r;
  };
  const item = act(
    b,
    "template.craft",
    act(b, "template.create", null, { name: "花架", description: "铃铛" }),
  );
  const created = act(a, "commission.create", null, {
    recipient: b,
    title: "木架",
    exchange: {
      kind: "materials",
      materials: [
        { packId: pack.packId, packVersion: 1, material: "wood", count: 1 },
      ],
    },
  });
  const d = act(
    b,
    "commission.fulfill",
    act(b, "commission.respond", created, { decision: "accept" }),
    { itemId: item.target },
  );
  for (const n of [0, 1]) {
    const receipt = n
      ? act(a, "commission.respond", d, { decision: "confirm" })
      : d;
    appendExperience(
      f.store,
      { worldId: f.status.worldId, eventSeq: receipt.eventSeq },
      "commission-" + n,
    );
    const source = f.file("backup" + n),
      destination = f.file("restored" + n);
    const manifest = await createGaiaCheckpoint({
      world: f.world,
      memory: f.memory,
      destination: source,
    });
    assert.equal(manifest.world.eventSeq, receipt.eventSeq);
    assert.equal(manifest.memory.eventSeq, n + 1);
    await restoreGaiaCheckpoint({ source, destination });
    const restored = f.keep(
      new WorldKernel(path.join(destination, "gaia.sqlite"), {
        readOnly: true,
      }),
    );
    assert.equal(
      societyView(restored, a).commissions[0].status,
      n ? "fulfilled" : "delivered",
    );
    assert.equal(
      societyView(restored, n ? a : b).items.find(
        (i) => i.id === item.target && i.owned,
      ).version,
      n + 1,
    );
    assert.equal(
      restored.db
        .prepare(
          "SELECT count(*) n FROM property_transfers WHERE source='commission'",
        )
        .get().n,
      n,
    );
    assert.equal(
      restored.db.prepare("SELECT sum(quantity) n FROM pack_materials").get().n,
      1,
    );
    assert.deepEqual(restored.db.prepare("PRAGMA foreign_key_check").all(), []);
  }
});
