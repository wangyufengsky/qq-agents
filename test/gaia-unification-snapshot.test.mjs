import { backupData, restoreData } from "../src/updates/installation.mjs";
import {
  createGaiaCheckpoint,
  restoreGaiaCheckpoint,
} from "../src/gaia/checkpoint.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createHash } from "node:crypto";
import {
  checkWorldStartup,
  selectedWorldPaths,
} from "../src/gaia/generation.mjs";
import {
  publishWorldCut,
  probePublishedWorld,
  openPublishedWorld,
} from "../src/gaia/migration-cutover.mjs";
import { retireWorldSource } from "../src/gaia/migration-retire.mjs";
import { reconcileWorldCut } from "../src/gaia/migration-reconcile.mjs";
import { importWorldDomains } from "../src/gaia/migration-domains.mjs";
import { stageWorldCut } from "../src/gaia/migration-stage.mjs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { config, temp } from "./helpers.mjs";
import { ConfigStore } from "../src/core/config.mjs";
import { LegacyGardenMemory } from "./fixtures/legacy-garden-memory.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { acquireProcessLock } from "../src/core/process-lifecycle.mjs";
import { migrateSharedLayouts } from "./fixtures/legacy-layout-authority.mjs";
import {
  inspectWorldSource,
  inspectInstallation,
  sharedSourceAtCut,
} from "../src/gaia/migration-inventory.mjs";
import {
  snapshotWorldSource,
  verifyWorldCut,
} from "../src/gaia/migration-snapshot.mjs";

const cli = fileURLToPath(
  new URL("../scripts/gaia-unification.mjs", import.meta.url),
);

function setup(t, { paired = false, externalConfig = false } = {}) {
  const base = temp(t);
  const data = path.join(base, "instance");
  const selected = externalConfig ? path.join(base, "configuration") : data;
  fs.mkdirSync(data);
  if (externalConfig) fs.mkdirSync(selected);
  const policy = path.join(selected, "config.json");
  fs.writeFileSync(policy, JSON.stringify(config(2)));
  const memory = new LegacyGardenMemory(path.join(data, "memory.sqlite"));
  t.after(() => memory.close());
  memory.db.exec(
    "CREATE TABLE IF NOT EXISTS home_identities(agent_id TEXT PRIMARY KEY,generation TEXT NOT NULL,active INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS board_encounters(seq INTEGER PRIMARY KEY,agent_id TEXT NOT NULL,entry_id TEXT NOT NULL)",
  );
  memory.db.exec(
    "INSERT INTO home_identities VALUES('agent-0','old-generation',1)",
  );
  memory.db
    .exec(`CREATE TABLE IF NOT EXISTS home_layouts(scene_key TEXT NOT NULL,revision INTEGER NOT NULL,layout TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(scene_key,revision));
  CREATE TABLE IF NOT EXISTS home_operations(scene_key TEXT NOT NULL,request_id TEXT NOT NULL,digest TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(scene_key,request_id))`);
  const worldDir = path.join(selected, "gaia");
  let world;
  if (paired) {
    fs.mkdirSync(worldDir);
    world = new WorldKernel(path.join(worldDir, "gaia.sqlite"), {
      create: true,
      clock: () => 20,
    });
    t.after(() => world.close());
    world.initialize();
    memory.db.exec(
      "CREATE TABLE gaia_host_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1),world_id TEXT NOT NULL)",
    );
    memory.db
      .prepare("INSERT INTO gaia_host_identity VALUES(1,?)")
      .run(world.clockState().worldId);
  }
  return {
    data,
    base,
    config: policy,
    memory,
    world,
    worldDir,
    destination: path.join(base, "cut"),
  };
}

test("inventory reads committed WAL and preserves a legacy-only installation", (t) => {
  const f = setup(t);
  const inventory = () => inspectWorldSource(f.data, f.config);
  const initial = inventory();
  assert.equal(initial.source, "legacy");
  assert.equal(initial.memorySchema, 12);
  assert.equal(initial.worldSchema, null);
  assert.equal(initial.sharedLayout.authority, "memory");
  assert.ok(
    initial.memoryTables.some((row) => row.name === "board_encounters"),
  );
  f.memory.db.exec(
    "UPDATE home_identities SET generation='replacement-generation'",
  );
  const revised = inventory();
  const find = (inv) =>
    inv.memoryTables.find((row) => row.name === "home_identities");
  assert.equal(find(initial).count, find(revised).count);
  assert.notEqual(find(initial).sha256, find(revised).sha256);
  assert.deepEqual(
    revised,
    JSON.parse(
      execFileSync(process.execPath, [cli, "inventory", "--data", f.data]),
    ),
  );
  assert.equal(fs.existsSync(f.worldDir), false);
});

test("a cut uses the effective external config and paired authority, preserves media, and rejects drift", async (t) => {
  const f = setup(t, { paired: true, externalConfig: true });
  migrateSharedLayouts(f.memory.db, f.world.db);
  const worldHead = f.world.events().at(-1).seq;
  const imgDir = path.join(f.data, "media", "agent-0");
  fs.mkdirSync(imgDir, { recursive: true });
  const image = Buffer.alloc(170000, 7);
  fs.writeFileSync(path.join(imgDir, "sample.bin"), image);
  const source = inspectWorldSource(f.data, f.config);
  assert.equal(source.sharedLayout.authority, "world");
  const lock = acquireProcessLock(f.data);
  try {
    await assert.rejects(snapshotWorldSource(f), /DATA_DIRECTORY_LOCKED/);
    assert.equal(fs.existsSync(f.destination), false);
  } finally {
    lock.release();
  }
  const cut = await snapshotWorldSource(f);
  assert.equal(cut.source, "paired");
  assert.equal(f.world.events().at(-1).seq, worldHead);
  assert.deepEqual(await verifyWorldCut(f.destination), cut);
  const copied = path.join(
    f.destination,
    "resources",
    "media",
    "agent-0",
    "sample.bin",
  );
  assert.deepEqual(fs.readFileSync(copied), image);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(f.destination, "inventory.json"))),
    source,
  );
  fs.writeFileSync(copied, Buffer.alloc(image.length, 8));
  await assert.rejects(
    verifyWorldCut(f.destination),
    /BACKUP_INTEGRITY_FAILED/,
  );
});

test("legacy-only cut restores committed rows without creating a Gaia database", async (t) => {
  const f = setup(t);
  await snapshotWorldSource(f);
  const db = new DatabaseSync(
    path.join(f.destination, "database", "memory.sqlite"),
    { readOnly: true },
  );
  try {
    assert.equal(
      db.prepare("SELECT generation FROM home_identities").get().generation,
      "old-generation",
    );
  } finally {
    db.close();
  }
  assert.equal(fs.existsSync(f.worldDir), false);
  assert.equal(
    fs.existsSync(path.join(f.destination, "database", "gaia.sqlite")),
    false,
  );
  await assert.rejects(
    snapshotWorldSource({ ...f, destination: path.join(f.data, "cut") }),
    /BACKUP_SAME_PATH/,
  );
});

test("inventory picks the last authoritative shared layout across interrupted imports and rollbacks", (t) => {
  const f = setup(t, { paired: true });
  migrateSharedLayouts(f.memory.db, f.world.db);
  const choose = () => sharedSourceAtCut(f.memory.db, f.world.db).authority;
  assert.equal(choose(), "world");
  f.memory.db.exec("UPDATE habitat_layout_source SET phase='frozen'");
  assert.equal(choose(), "world");
  f.world.db.exec("UPDATE habitat_layout_target SET phase='sealed'");
  assert.equal(choose(), "memory");
  f.memory.db.exec("UPDATE habitat_layout_source SET phase='rollback'");
  assert.equal(choose(), "world");
  f.memory.db.exec("UPDATE habitat_layout_source SET phase='legacy'");
  assert.equal(choose(), "memory");
  f.world.db.exec(
    "UPDATE habitat_layout_target SET source_id='different-source'",
  );
  assert.throws(choose, /GAIA_HABITAT_MIGRATION_CONFLICT/);
});

test("new, preconfigured, and missing known world states remain distinguishable", (t) => {
  const root = temp(t);
  assert.equal(inspectWorldSource(root).source, "new");
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify(config(1)));
  assert.equal(inspectWorldSource(root).source, "configured");
  const m = new MemoryStore(path.join(root, "memory.sqlite"));
  m.db.exec(
    "CREATE TABLE gaia_host_identity(singleton INTEGER PRIMARY KEY,world_id TEXT); INSERT INTO gaia_host_identity VALUES(1,'known-world')",
  );
  m.close();
  assert.throws(() => inspectWorldSource(root), /GAIA_HOST_UNAVAILABLE/);
});

test("inventory and startup preserve a partial legacy installation and allow prepared media", (t) => {
  const base = temp(t);
  const root = path.join(base, "data");
  const media = path.join(root, "media", "role");
  fs.mkdirSync(media, { recursive: true });
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify(config(1)));
  fs.writeFileSync(path.join(media, "default.png"), "preset");
  fs.writeFileSync(path.join(root, "admin-token"), "a".repeat(64));
  const inspect = () => inspectWorldSource(root);
  const start = () => checkWorldStartup(selectedWorldPaths(root));
  assert.equal(inspect().source, "configured");
  start();
  const asset = path.join(media, "a".repeat(64) + ".bin");
  fs.writeFileSync(asset, "recorded media");
  assert.throws(inspect, /GAIA_MEMORY_DATABASE_MISSING/);
  assert.throws(start, /GAIA_MEMORY_DATABASE_MISSING/);
  assert.equal(
    spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../src/main.mjs", import.meta.url)),
        "--port",
        "0",
        "--data",
        root,
      ],
      { timeout: 30000 },
    ).status,
    1,
  );
  assert.equal(fs.existsSync(path.join(root, "memory.sqlite")), false);
  assert.equal(fs.existsSync(path.join(root, "gaia")), false);
  assert.equal(fs.readFileSync(asset, "utf8"), "recorded media");
});

test("consistent cuts share an installation and retries cannot re-pair or start a staged world", async (t) => {
  const f = setup(t);
  const locker = path.join("project-work", "agent-0", "fixture-workspace");
  fs.mkdirSync(path.join(f.data, locker, "files"), { recursive: true });
  fs.writeFileSync(
    path.join(f.data, locker, "owner.json"),
    "fixture-workspace-owner",
  );
  fs.writeFileSync(
    path.join(f.data, locker, "files", "clock.html"),
    "fixture-clock",
  );
  const other = path.join(f.data, "project-work-models");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "fixture-profile"), "model-side fixture");
  const first = await snapshotWorldSource(f);
  const second = await snapshotWorldSource({
    ...f,
    destination: path.join(f.base, "second-cut"),
  });
  assert.equal(first.worldId, second.worldId);
  assert.equal(first.installationId, second.installationId);
  const options = {
    snapshot: f.destination,
    destination: path.join(f.base, "candidate"),
  };
  const stage = await stageWorldCut(options);
  assert.equal(stage.phase, "staged");
  assert.equal(
    fs.readFileSync(
      path.join(options.destination, locker, "owner.json"),
      "utf8",
    ),
    "fixture-workspace-owner",
  );
  assert.equal(
    fs.readFileSync(
      path.join(options.destination, locker, "files", "clock.html"),
      "utf8",
    ),
    "fixture-clock",
  );
  assert.equal(
    fs.existsSync(path.join(options.destination, "project-work-models")),
    false,
  );
  assert.equal(stage.worldId, first.worldId);
  assert.deepEqual(await stageWorldCut(options), stage);
  const configFile = path.join(options.destination, "config.json");
  const before = fs.readFileSync(configFile);
  assert.deepEqual(before, fs.readFileSync(f.config));
  const child = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL("../src/main.mjs", import.meta.url)),
      "--port",
      "0",
      "--data",
      options.destination,
      "--upgrade-hold",
    ],
    { encoding: "utf8", timeout: 5000 },
  );
  assert.equal(child.status, 1);
  assert.deepEqual(fs.readFileSync(configFile), before);
  assert.equal(
    fs.existsSync(path.join(options.destination, "admin-token")),
    false,
  );
  assert.equal(fs.existsSync(f.worldDir), false);
});

test("source corruption in content-addressed media cannot become a verified cut", async (t) => {
  const f = setup(t);
  const dir = path.join(f.data, "media", "agent-0");
  fs.mkdirSync(dir, { recursive: true });
  const body = Buffer.from("content-addressed fixture");
  const id = createHash("sha256").update(body).digest("hex");
  fs.writeFileSync(
    path.join(dir, id + ".json"),
    JSON.stringify({ id, bytes: body.length }),
  );
  await assert.rejects(snapshotWorldSource(f), /BACKUP_INTEGRITY_FAILED/);
  fs.writeFileSync(path.join(dir, id + ".bin"), body);
  const cut = await snapshotWorldSource({
    ...f,
    destination: path.join(f.base, "complete"),
  });
  assert.equal(cut.source, "legacy");
});

test("migration resumes a committed domain from a frozen source with no replay or new experiences", async (t) => {
  const f = setup(t);
  f.memory.db.exec(
    "INSERT INTO garden_facts(id,type,clock,plants,source,detail) VALUES(17,'harvest',10,'[]','action','{}')",
  );
  await snapshotWorldSource(f);
  const options = {
    snapshot: f.destination,
    destination: path.join(f.base, "generation"),
  };
  await stageWorldCut(options);
  await assert.rejects(
    importWorldDomains({
      ...options,
      afterDomain(name) {
        if (name === "board") throw Error("interrupted");
      },
    }),
    /interrupted/,
  );
  const result = await importWorldDomains(options);
  assert.equal(result.domains.length, 10);
  assert.deepEqual(await importWorldDomains(options), result);
  const dst = new DatabaseSync(
    path.join(options.destination, "gaia", "gaia.sqlite"),
    { readOnly: true },
  );
  try {
    assert.equal(
      dst.prepare("SELECT id FROM history_garden_facts").get().id,
      17,
    );
    assert.equal(
      dst
        .prepare("SELECT count(*) AS n FROM events WHERE type='garden.fact'")
        .get().n,
      0,
    );
    assert.equal(
      dst.prepare("SELECT count(*) AS n FROM world_import_batches").get().n,
      result.domains.length,
    );
  } finally {
    dst.close();
  }
});

test("staging validates and upgrades the actual persisted legacy policy and preserves the external original", async (t) => {
  for (const enabled of [true, false]) {
    const f = setup(t, { externalConfig: true });
    const legacy = JSON.parse(fs.readFileSync(f.config, "utf8"));
    legacy.gaia = {
      enabled,
      avatarRoles: ["agent-0"],
      lifeEnabled: true,
      lifeRoles: { "agent-0": "world" },
    };
    legacy.board.dailyPosts = 7;
    legacy.agents[0].silence = [{ start: "10:00", end: "10:00", days: [1] }];
    Object.assign(legacy.agents[0].scheduler, {
      quietEnabled: true,
      quietStart: "09:00",
      quietEnd: "09:00",
    });
    delete legacy.agents[0].scheduler.quietAllDay;
    delete legacy.agents[0].wake.keywords;
    const bytes = JSON.stringify(legacy);
    fs.writeFileSync(f.config, bytes);
    const original = new ConfigStore(f.config);
    assert.deepEqual(original.migrationWarnings, [
      "SILENCE_EQUAL_TIME_MIGRATED",
      "SCHEDULER_EQUAL_TIME_MIGRATED",
    ]);
    const snapshot = f.destination;
    await snapshotWorldSource(f);
    const options = { snapshot, destination: path.join(f.base, "candidate") };
    await stageWorldCut(options);
    const file = path.join(options.destination, "config.json");
    const normalized = fs.readFileSync(file, "utf8");
    const candidate = new ConfigStore(file);
    assert.deepEqual(candidate.value, original.value);
    assert.deepEqual(candidate.migrationWarnings, []);
    const onDisk = JSON.parse(normalized);
    assert.deepEqual(
      onDisk.gaia,
      enabled
        ? {
            version: 1,
            avatarRoles: ["agent-0"],
            lifeEnabled: true,
            lifeRoles: { "agent-0": "world" },
          }
        : { version: 1, avatarRoles: [], lifeEnabled: false },
    );
    assert.deepEqual(onDisk.agents[0].allow, legacy.agents[0].allow);
    assert.equal(onDisk.board.dailyPosts, 7);
    assert.equal(Object.hasOwn(onDisk.agents[0].wake, "keywords"), false);
    assert.equal(fs.readFileSync(f.config, "utf8"), bytes);
    assert.equal(
      fs.readFileSync(path.join(snapshot, "resources", "config.json"), "utf8"),
      bytes,
    );

    await importWorldDomains(options);
    await reconcileWorldCut(options);
    await retireWorldSource(options);
    const args = { ...options, data: f.data, config: f.config };
    fs.writeFileSync(
      file,
      JSON.stringify({ ...onDisk, board: { ...onDisk.board, dailyPosts: 8 } }),
    );
    await assert.rejects(publishWorldCut(args), /MIGRATION_CONFLICT/);
    fs.writeFileSync(file, normalized);
    assert.equal((await publishWorldCut(args)).phase, "published");
    assert.equal((await openPublishedWorld(args)).phase, "open");
    assert.equal(
      fs.readFileSync(selectedWorldPaths(f.data, f.config).config, "utf8"),
      normalized,
    );
  }
});

test("snapshot rejects invalid full policies even with a valid top-level envelope", async (t) => {
  const f = setup(t, { externalConfig: true });
  const invalid = JSON.parse(fs.readFileSync(f.config, "utf8"));
  invalid.agents[0].backendId = "unknown-backend";
  fs.writeFileSync(f.config, JSON.stringify(invalid));
  await assert.rejects(snapshotWorldSource(f), /CONFIG_SCHEMA_INVALID/);
  assert.equal(fs.existsSync(path.join(f.destination, "cut.json")), false);
});

test("the first documented open command recovers after the previous process exits without cleanup", async (t) => {
  const f = setup(t, { paired: true });
  const cut = await snapshotWorldSource(f);
  const args = {
    data: f.data,
    snapshot: f.destination,
    destination: path.join(f.base, "candidate"),
  };
  await stageWorldCut(args);
  await importWorldDomains(args);
  await reconcileWorldCut(args);
  await retireWorldSource(args);
  await publishWorldCut(args);
  const before = probePublishedWorld(f.data);
  const crash = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { openPublishedWorld } from ${JSON.stringify(new URL("../src/gaia/migration-cutover.mjs", import.meta.url).href)};
        await openPublishedWorld({
          ...JSON.parse(process.argv[1]), now: () => 7200,
          afterClock: () => process.exit(79),
        });`,
      JSON.stringify(args),
    ],
    { encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(crash.status, 79, crash.stderr);
  assert.equal(probePublishedWorld(f.data).phase, "published");
  const lockFile = path.join(f.data, "process.lock");
  assert.ok(fs.existsSync(lockFile));

  const open = () =>
    spawnSync(
      process.execPath,
      [cli, "open", "--data", f.data, "--snapshot", f.destination],
      { encoding: "utf8", timeout: 30_000 },
    );
  const first = open();
  assert.equal(first.status, 0, first.stderr);
  const activated = JSON.parse(first.stdout);
  assert.equal(activated.phase, "open");
  assert.equal(activated.cutId, cut.cutId);
  assert.equal(activated.worldId, cut.worldId);
  assert.deepEqual(activated.clock, JSON.parse(JSON.stringify(before.clock)));
  assert.equal(fs.existsSync(lockFile), false);
  assert.equal(
    fs
      .readdirSync(f.data)
      .filter((name) => name.startsWith("stale-process-lock-")).length,
    1,
  );

  const second = open();
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(JSON.parse(second.stdout), activated);
});

test("retirement can resume, source drift prevents publication, and an open world cannot fall back", async (t) => {
  const f = setup(t, { paired: true, externalConfig: true });
  const snapshot = f.destination,
    destination = path.join(f.base, "candidate");
  const cut = await snapshotWorldSource(f);
  const args = { data: f.data, config: f.config, snapshot, destination };
  await stageWorldCut(args);
  await importWorldDomains(args);
  const candidate = new DatabaseSync(
    path.join(destination, "gaia", "gaia.sqlite"),
  );
  candidate.exec(
    "UPDATE habitat_residents SET generation='wrong' WHERE agent_id='agent-0'",
  );
  await assert.rejects(reconcileWorldCut(args), /MIGRATION_CONFLICT/);
  candidate.exec(
    "UPDATE habitat_residents SET generation='old-generation' WHERE agent_id='agent-0'",
  );
  candidate.close();
  const reconciliation = await reconcileWorldCut(args);
  assert.equal(
    typeof reconciliation.activities.ecology_garden_events,
    "number",
  );
  await assert.rejects(
    retireWorldSource({
      ...args,
      afterFile(name) {
        if (name === "memory") throw Error("interrupted");
      },
    }),
    /interrupted/,
  );
  const retired = await retireWorldSource(args);
  const verifiedPersonal = new DatabaseSync(
    path.join(destination, "memory.sqlite"),
    { readOnly: true },
  );
  assert.equal(
    verifiedPersonal.prepare("SELECT world_id FROM gaia_host_identity").get()
      .world_id,
    cut.worldId,
  );
  const binding = verifiedPersonal
    .prepare(
      "SELECT cut_id,installation_id,world_id FROM gaia_generation_binding",
    )
    .get();
  assert.equal(binding.cut_id, cut.cutId);
  assert.equal(binding.installation_id, cut.installationId);
  assert.equal(binding.world_id, cut.worldId);
  verifiedPersonal.close();
  assert.ok(retired.retired.personal.includes("home_identities"));
  f.memory.db.exec("UPDATE home_identities SET generation='changed-after-cut'");
  await assert.rejects(publishWorldCut(args), /MIGRATION_CONFLICT/);
  f.memory.db.exec("UPDATE home_identities SET generation='old-generation'");
  f.memory.db.exec("UPDATE home_identities SET rowid=rowid+1000");
  await assert.rejects(publishWorldCut(args), /MIGRATION_CONFLICT/);
  f.memory.db.exec("UPDATE home_identities SET rowid=rowid-1000");
  assert.equal((await publishWorldCut(args)).phase, "published");
  assert.throws(() => selectedWorldPaths(f.data), /MIGRATION_CONFLICT/);
  const probe = probePublishedWorld(f.data);
  assert.equal(probe.worldId, cut.worldId);
  assert.deepEqual(probe, probePublishedWorld(f.data));
  const crash = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import {openPublishedWorld} from ${JSON.stringify(new URL("../src/gaia/migration-cutover.mjs", import.meta.url).href)};
    await openPublishedWorld({...JSON.parse(process.argv[1]),now:()=>7200,afterClock:()=>process.exit(79)});`,
      JSON.stringify(args),
    ],
    { encoding: "utf8" },
  );
  assert.equal(crash.status, 79, crash.stderr);
  assert.equal(probePublishedWorld(f.data).phase, "published");
  assert.ok(fs.existsSync(path.join(f.data, "process.lock")));
  const published = path.join(f.data, "world-generations", cut.cutId);
  const savedConfig = fs.readFileSync(path.join(published, "config.json"));
  fs.writeFileSync(path.join(published, "config.json"), "{}");
  await assert.rejects(
    openPublishedWorld({ ...args, now: () => 7205 }),
    /MIGRATION_CONFLICT/,
  );
  assert.throws(() => probePublishedWorld(f.data), /CONFIG_SCHEMA_INVALID/);
  fs.writeFileSync(path.join(published, "config.json"), savedConfig);
  assert.equal(probePublishedWorld(f.data).phase, "published");
  const changed = new DatabaseSync(path.join(published, "gaia", "gaia.sqlite"));
  changed.exec(
    "UPDATE world SET logical_ms=logical_ms+1,target_ms=target_ms+1",
  );
  await assert.rejects(
    openPublishedWorld({ ...args, now: () => 7205 }),
    /MIGRATION_CONFLICT/,
  );
  changed.exec(
    "UPDATE world SET logical_ms=logical_ms-1,target_ms=target_ms-1",
  );
  changed.close();
  assert.equal(
    (await openPublishedWorld({ ...args, now: () => 7210 })).phase,
    "open",
  );
  const retry = spawnSync(
    process.execPath,
    [cli, "open", "--data", f.data, "--snapshot", snapshot],
    { encoding: "utf8" },
  );
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(
    JSON.parse(retry.stdout),
    JSON.parse(JSON.stringify(probePublishedWorld(f.data))),
  );
  assert.equal(inspectInstallation(f.data, f.config).source, "active");
  const worldCli = fileURLToPath(
    new URL("../src/gaia/cli.mjs", import.meta.url),
  );
  const pause = (directory) =>
    spawnSync(
      process.execPath,
      [worldCli, "pause", "--data", directory, "--request-id", "maintenance"],
      { encoding: "utf8" },
    );
  const coldState = f.world.clockState();
  const live = acquireProcessLock(f.data);
  try {
    assert.match(pause(f.data).stderr, /DATA_DIRECTORY_LOCKED/);
    assert.match(
      pause(f.worldDir).stderr,
      /GAIA_HABITAT_MIGRATION_CONFLICT|GAIA_MEMORY_DATABASE_MISSING/,
    );
  } finally {
    live.release();
  }
  assert.notEqual(pause(f.worldDir).status, 0);
  const oldCopy = path.join(f.base, "old-paired-copy");
  fs.mkdirSync(oldCopy);
  const cloneFile = path.join(oldCopy, "gaia.sqlite");
  f.world.db.prepare("VACUUM INTO ?").run(cloneFile);
  const beforeClone = fs.readFileSync(cloneFile);
  assert.notEqual(pause(oldCopy).status, 0);
  assert.deepEqual(fs.readFileSync(cloneFile), beforeClone);
  assert.deepEqual(f.world.clockState(), coldState);
  const active = selectedWorldPaths(f.data, f.config);
  assert.notEqual(active.data, f.data);
  assert.equal(active.config, path.join(active.data, "config.json"));
  assert.doesNotThrow(() => checkWorldStartup(active));
  const activeMemory = path.join(active.data, "memory.sqlite");
  const pairedMemory = path.join(active.data, "memory-fixture-saved.sqlite");
  fs.renameSync(activeMemory, pairedMemory);
  const foreignMemory = new DatabaseSync(activeMemory);
  foreignMemory.exec("CREATE TABLE unrelated_fixture (id INTEGER)");
  foreignMemory.close();
  const configBefore = fs.readFileSync(active.config);
  const rejected = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL("../src/main.mjs", import.meta.url)),
      "--port",
      "0",
      "--data",
      f.data,
      "--upgrade-hold",
    ],
    { encoding: "utf8", timeout: 5000 },
  );
  assert.equal(rejected.status, 1);
  assert.deepEqual(fs.readFileSync(active.config), configBefore);
  assert.equal(fs.existsSync(path.join(f.data, "admin-token")), false);
  const unmatched = new DatabaseSync(activeMemory, { readOnly: true });
  assert.deepEqual(
    unmatched
      .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
      .all()
      .map(({ name }) => name),
    ["unrelated_fixture"],
  );
  unmatched.close();
  fs.rmSync(activeMemory);
  fs.renameSync(pairedMemory, activeMemory);

  const tampered = new DatabaseSync(
    path.join(active.data, "gaia", "gaia.sqlite"),
  );
  tampered.exec(
    "UPDATE world_import_batches SET installation_id='foreign' WHERE domain='board'",
  );
  assert.throws(() => checkWorldStartup(active), /MIGRATION_CONFLICT/);
  tampered
    .prepare(
      "UPDATE world_import_batches SET installation_id=? WHERE domain='board'",
    )
    .run(cut.installationId);
  tampered.exec(
    "DELETE FROM world_import_batches WHERE domain='garden-history'",
  );
  assert.throws(() => checkWorldStartup(active), /MIGRATION_CONFLICT/);
  tampered
    .prepare("INSERT INTO world_import_batches VALUES(?,?,?,?)")
    .run("garden-history", cut.cutId, cut.installationId, cut.worldId);
  tampered.close();
  assert.doesNotThrow(() => checkWorldStartup(active));

  const backup = path.join(f.base, "managed-backup");
  const stoppedCopy = path.join(f.base, "before-rollback");
  const secret = path.join(f.data, "secrets.json");
  const fixtureSecret = '{"FIXTURE_KEY":"first-fixture-value"}';
  fs.writeFileSync(secret, fixtureSecret, { mode: 0o600 });
  fs.writeFileSync(path.join(f.data, "admin-token"), "a".repeat(64), {
    mode: 0o600,
  });
  backupData(f.data, backup);
  assert.equal(
    fs.readFileSync(path.join(backup, "secrets.json"), "utf8"),
    fixtureSecret,
  );
  assert.equal(
    fs.readFileSync(path.join(backup, "admin-token"), "utf8").length,
    64,
  );
  assert.doesNotThrow(() => checkWorldStartup(selectedWorldPaths(backup)));
  fs.writeFileSync(secret, '{"FIXTURE_KEY":"new-fixture-value"}');
  assert.throws(
    () => restoreData(f.data, backup, stoppedCopy),
    /UPDATE_RECOVERY_REQUIRED/,
  );
  assert.match(fs.readFileSync(secret, "utf8"), /new-fixture-value/);
  assert.equal(fs.existsSync(stoppedCopy), false);
  fs.writeFileSync(secret, fixtureSecret);
  restoreData(f.data, backup, stoppedCopy);
  assert.doesNotThrow(() => checkWorldStartup(selectedWorldPaths(f.data)));

  const paired = path.join(f.base, "world-checkpoint");
  const worldFile = path.join(active.data, "gaia", "gaia.sqlite");
  const evidenceWorld = new DatabaseSync(worldFile);
  const eventSeq = evidenceWorld
    .prepare(
      "INSERT INTO events(at_ms,type,rule,payload) SELECT logical_ms,'test.presented','test','{}' FROM world RETURNING seq",
    )
    .get().seq;
  evidenceWorld.close();
  const personal = new MemoryStore(activeMemory);
  const evidenceRow = personal.bind("agent-0").append({
    kind: "gaia.experience",
    origin: "gaia",
    status: "observed",
    direction: "internal",
    conversation: "@gaia",
    dedupe: "paired-recovery-fixture",
    body: "Confirmed fixture experience",
    payload: { worldId: cut.worldId, eventSeq },
  });
  personal.close();
  await createGaiaCheckpoint({
    world: worldFile,
    memory: activeMemory,
    destination: paired,
  });
  const restored = path.join(f.base, "paired-copy");
  await restoreGaiaCheckpoint({ source: paired, destination: restored });
  const restoredWorld = new DatabaseSync(path.join(restored, "gaia.sqlite"), {
    readOnly: true,
  });
  assert.equal(
    restoredWorld.prepare("SELECT type FROM events WHERE seq=?").get(eventSeq)
      .type,
    "test.presented",
  );
  restoredWorld.close();
  const restoredMemory = new DatabaseSync(
    path.join(restored, "memory.sqlite"),
    { readOnly: true },
  );
  assert.deepEqual(
    JSON.parse(
      restoredMemory
        .prepare("SELECT payload FROM events WHERE id=?")
        .get(evidenceRow.id).payload,
    ),
    { worldId: cut.worldId, eventSeq },
  );
  restoredMemory.close();
  await assert.rejects(
    createGaiaCheckpoint({
      world: worldFile,
      memory: path.join(stoppedCopy, "memory.sqlite"),
      destination: path.join(f.base, "mismatched-checkpoint"),
    }),
    /BACKUP_INTEGRITY_FAILED/,
  );

  const db = new DatabaseSync(path.join(active.data, "gaia", "gaia.sqlite"));
  const clock = db
    .prepare("SELECT wall_high_ms,logical_ms,target_ms FROM world")
    .get();
  assert.equal(clock.wall_high_ms, 7210);
  assert.equal(clock.logical_ms, probe.clock.logical_ms);
  assert.equal(clock.target_ms, probe.clock.target_ms);
  db.exec(
    "INSERT INTO events(at_ms,type,rule,payload) SELECT logical_ms,'test.after_open','test','{}' FROM world",
  );
  db.close();
  assert.equal(
    (await openPublishedWorld({ ...args, now: () => 9000 })).phase,
    "open",
  );
  const wouldOverwrite = path.join(f.base, "would-overwrite");
  assert.throws(
    () => restoreData(f.data, backup, wouldOverwrite),
    /UPDATE_RECOVERY_REQUIRED/,
  );
  assert.equal(fs.existsSync(wouldOverwrite), false);
  const changedWorld = new DatabaseSync(worldFile, { readOnly: true });
  assert.ok(
    changedWorld
      .prepare("SELECT 1 FROM events WHERE type='test.after_open'")
      .get(),
  );
  changedWorld.close();
  await assert.rejects(publishWorldCut(args), /MIGRATION_CONFLICT/);
  fs.renameSync(
    path.join(f.data, "unification-current.json"),
    path.join(f.base, "lost-selector.json"),
  );
  assert.throws(() => selectedWorldPaths(f.data), /MIGRATION_CONFLICT/);
});

test(
  "world migration preserves project executables and relative links within the same workspace",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = setup(t);
    const workspace = path.join(
      "project-work",
      "agent-0",
      "fixture-workspace",
      "files",
    );
    const files = path.join(f.data, workspace);
    fs.mkdirSync(path.join(files, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(files, "scripts", "build.sh"),
      "#!/bin/sh\nprintf 'fixture build'\n",
      { mode: 0o700 },
    );
    fs.symlinkSync("scripts/build.sh", path.join(files, "build"));
    const external = path.join(f.base, "outside.txt");
    fs.writeFileSync(external, "outside fixture");
    const bad = path.join(files, "outside");
    fs.symlinkSync(path.relative(files, external), bad);
    await assert.rejects(
      snapshotWorldSource({
        ...f,
        destination: path.join(f.base, "invalid-cut"),
      }),
      /BACKUP_INTEGRITY_FAILED/,
    );
    fs.unlinkSync(bad);
    await snapshotWorldSource(f);
    await verifyWorldCut(f.destination);
    const stage = path.join(f.base, "candidate");
    await stageWorldCut({ snapshot: f.destination, destination: stage });
    const restored = path.join(stage, workspace);
    assert.equal(
      fs.statSync(path.join(restored, "scripts", "build.sh")).mode & 0o777,
      0o700,
    );
    assert.equal(
      fs.readlinkSync(path.join(restored, "build")),
      "scripts/build.sh",
    );
    assert.equal(
      execFileSync(path.join(restored, "build"), { encoding: "utf8" }),
      "fixture build",
    );
    const manifestPath = path.join(
      f.destination,
      "resources",
      workspace,
      "scripts",
      "build.sh",
    );
    fs.chmodSync(manifestPath, 0o600);
    await assert.rejects(
      verifyWorldCut(f.destination),
      /BACKUP_INTEGRITY_FAILED/,
    );
  },
);
