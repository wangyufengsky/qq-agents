import { seedRuntimeGenesisPlant } from "./fixtures/gaia-genesis-plant.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { ConfigStore } from "../src/core/config.mjs";
import { Runtime } from "../src/core/runtime.mjs";
import { commitConfig } from "../src/core/config-updates.mjs";
import { inspectWorldSource } from "../src/gaia/migration-inventory.mjs";
import {
  checkWorldStartup,
  selectedWorldPaths,
} from "../src/gaia/generation.mjs";
import { migrateSharedLayouts } from "./fixtures/legacy-layout-authority.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { config, fixture } from "./helpers.mjs";

test("an empty host settles across membership, pause, and restart", async (t) => {
  const cfg = config(1);
  cfg.gaia = { avatarRoles: [] };
  cfg.globalPaused = true;
  cfg.mode = "isolated";
  const { root, runtime, configStore, backends } = fixture(t, { cfg });
  let now = 1000;
  runtime.clock = () => new Date(now);
  runtime.initializeRuntime();
  seedRuntimeGenesisPlant(runtime);
  const file = join(root, "gaia", "gaia.sqlite");
  assert.ok(existsSync(file));
  const inspector = new WorldKernel(file, { clock: () => now });
  t.after(() => inspector.close());
  const id = inspector.status().worldId;
  const update = async (roles) => {
    const next = structuredClone(runtime.config);
    Object.assign(next.gaia, { avatarRoles: roles });
    await commitConfig(runtime, next, configStore.revision);
  };
  now += 1000;
  runtime.syncGaia();
  assert.equal(inspector.status().logicalMs, 1000);
  assert.equal(
    inspector.events().filter((e) => e.type === "plant.grew").length,
    1,
  );
  await update(["agent-0"]);
  const world = runtime.gaia.worldFor("agent-0");
  const { avatar, availableActions } = world.observe("agent-0");
  const care = {
    ...availableActions.find((a) => a.action === "start-care"),
    requestId: "care-before-departure",
  };
  assert.equal(world.act("agent-0", care).status, "running");
  await update([]);
  assert.throws(() => runtime.gaia.worldFor("agent-0"), /TOOL_DISABLED/);
  assert.equal(
    inspector.actionStatus("agent-0", care.requestId).status,
    "interrupted",
  );
  inspector.command("admin", { type: "pause", requestId: "pause" });
  now += 500;
  runtime.gaia.close();
  runtime.syncGaia();
  assert.equal(inspector.status().logicalMs, 1000);
  inspector.command("admin", { type: "resume", requestId: "resume" });
  now += 1000;
  runtime.syncGaia();
  assert.equal(inspector.status().logicalMs, 2000);
  await update([]);
  now += 200;
  runtime.syncGaia();
  assert.equal(inspector.status().logicalMs, 2200);
  await update(["agent-0"]);
  const restored = runtime.gaia.worldFor("agent-0").observe("agent-0");
  assert.equal(restored.worldId, id);
  assert.equal(restored.avatar.id, avatar.id);
  assert.equal(inspector.status().logicalMs, 2200);
  assert.equal(
    inspector.events().filter((e) => e.type === "plant.grew").length,
    2,
  );
  assert.equal(
    inspector.events().filter((e) => e.type === "activity.interrupted").length,
    1,
  );
  assert.equal(backends.length, 0);
});

test("startup releases an absent resident's persisted unfinished care before catching up", (t) => {
  const cfg = config(1);
  cfg.gaia = { avatarRoles: ["agent-0"] };
  const { root, runtime } = fixture(t, { cfg });
  let now = 100;
  runtime.clock = () => new Date(now);
  runtime.initializeRuntime();
  seedRuntimeGenesisPlant(runtime);
  const world = runtime.gaia.worldFor("agent-0");
  const action = world
    .observe("agent-0")
    .availableActions.find((a) => a.action === "start-care");
  world.act("agent-0", { ...action, requestId: "offline-departure" });
  runtime.gaia.close();
  runtime.config.gaia.avatarRoles = [];
  now += 2000;
  runtime.syncGaia();
  const inspector = new WorldKernel(join(root, "gaia", "gaia.sqlite"));
  t.after(() => inspector.close());
  assert.equal(
    inspector.actionStatus("agent-0", "offline-departure").status,
    "interrupted",
  );
  assert.equal(inspector.status().logicalMs, 2000);
});

test("zero configured residents need neither QQ nor a backend to recover the same world", async (t) => {
  const cfg = config(0);
  const { runtime, root, store, configStore, backends } = fixture(t, { cfg });
  runtime.initializeRuntime();
  const initial = runtime.gaia.hostState();
  assert.ok(initial?.worldId);
  assert.equal(backends.length, 0);
  await runtime.close();

  const restarted = new Runtime({ memory: store, configStore });
  t.after(() => restarted.close());
  restarted.initializeRuntime();
  assert.equal(restarted.gaia.hostState()?.worldId, initial.worldId);

  const worldFile = join(root, "gaia", "gaia.sqlite");
  restarted.gaia.close();
  renameSync(worldFile, worldFile + ".moved");
  restarted.syncGaia();
  assert.equal(restarted.faults.get("gaia"), "GAIA_HOST_UNAVAILABLE");
  assert.equal(existsSync(worldFile), false);

  const wrong = new WorldKernel(worldFile, { create: true });
  wrong.initialize();
  assert.notEqual(wrong.clockState().worldId, initial.worldId);
  wrong.close();
  restarted.syncGaia();
  assert.equal(restarted.gaia.hostState(), null);
  assert.equal(restarted.faults.get("gaia"), "GAIA_HOST_UNAVAILABLE");
  renameSync(worldFile, worldFile + ".wrong");
  renameSync(worldFile + ".moved", worldFile);
  restarted.syncGaia();
  assert.equal(restarted.gaia.hostState()?.worldId, initial.worldId);
  assert.equal(restarted.faults.has("gaia"), false);
});

test("persisted Gaia policy migration preserves effective grants and rejects the retired API flag", (t) => {
  const { configStore, root } = fixture(t, { cfg: config(2) });
  const file = join(root, "legacy-config.json");
  const agentIds = configStore.value.agents.map(({ id }) => id);
  const legacy = {
    avatarRoles: agentIds,
    lifeEnabled: true,
    lifeRoles: { [agentIds[0]]: "world" },
  };
  const read = (gaia) => {
    writeFileSync(file, JSON.stringify({ ...configStore.value, gaia }));
    return new ConfigStore(file, configStore.value);
  };

  for (const gaia of [legacy, { ...legacy, enabled: false }]) {
    const store = read(gaia);
    assert.deepEqual(store.value.gaia, {
      version: 1,
      avatarRoles: [],
      lifeEnabled: false,
    });
    assert.deepEqual(store.value.agents, configStore.value.agents);
  }
  const active = read({ ...legacy, enabled: true });
  assert.deepEqual(active.value.gaia, { version: 1, ...legacy });
  assert.throws(() =>
    active.save(
      { ...active.value, gaia: { ...active.value.gaia, enabled: true } },
      active.revision,
    ),
  );
  active.save(active.value, active.revision);
  assert.deepEqual(new ConfigStore(file, configStore.value).value.gaia, {
    version: 1,
    ...legacy,
  });
});

test("a failed departure is retried before a concurrent rejoin can commit", async (t) => {
  const cfg = config(1);
  const role = "agent-0";
  cfg.gaia = { avatarRoles: [role] };
  const { root, runtime, configStore } = fixture(t, { cfg });
  runtime.clock = () => new Date(100);
  runtime.initializeRuntime();
  seedRuntimeGenesisPlant(runtime);
  const world = runtime.gaia.worldFor(role);
  const opportunity = world
    .observe(role)
    .availableActions.find(({ action }) => action === "start-care");
  const requestId = "care-before-fault";
  assert.equal(
    world.act(role, { ...opportunity, requestId }).status,
    "running",
  );
  const inspector = new WorldKernel(join(root, "gaia", "gaia.sqlite"));
  t.after(() => inspector.close());
  const update = (avatarRoles, revision = configStore.revision) =>
    commitConfig(
      runtime,
      {
        ...structuredClone(runtime.config),
        gaia: { avatarRoles },
      },
      revision,
    );
  const save = configStore.save;
  configStore.save = () => {
    throw Error("CONFIG_SAVE_FAILED");
  };
  try {
    await assert.rejects(update([]), /CONFIG_SAVE_FAILED/);
  } finally {
    configStore.save = save;
  }
  assert.equal(inspector.actionStatus(role, requestId).status, "running");

  await update([role]);
  inspector.db.exec(`
    CREATE TRIGGER abort_departure BEFORE UPDATE OF status ON activities
    BEGIN SELECT RAISE(ABORT, 'synthetic departure failure'); END
  `);
  const removal = await update([]);
  assert.deepEqual(removal.warnings, ["CONFIG_RECONFIGURE_FAILED"]);
  const absentRevision = configStore.revision;
  await assert.rejects(update([role]), /GAIA_HOST_UNAVAILABLE/);
  assert.equal(configStore.revision, absentRevision);
  assert.deepEqual(runtime.config.gaia.avatarRoles, []);
  assert.equal(inspector.actionStatus(role, requestId).status, "running");

  inspector.db.exec("DROP TRIGGER abort_departure");
  const rejoin = update([role], absentRevision);
  await assert.rejects(update([role], absentRevision), /CONFIG_CONFLICT/);
  await rejoin;
  assert.deepEqual(runtime.config.gaia.avatarRoles, [role]);
  assert.equal(inspector.actionStatus(role, requestId).status, "interrupted");
  assert.equal(
    inspector.events().filter(({ type }) => type === "activity.interrupted")
      .length,
    1,
  );
  assert.equal(inspector.status().logicalMs, 0);
});

test("startup requires a cut for legacy layouts and offline inventory rejects a mismatched pair", (t) => {
  const { runtime, root, store } = fixture(t, { cfg: config(0) });
  const dir = join(root, "gaia");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "gaia.sqlite");
  const good = new WorldKernel(file, { create: true });
  good.initialize();
  store.db
    .exec(`CREATE TABLE IF NOT EXISTS home_layouts(scene_key TEXT,revision INTEGER,layout TEXT,created_at TEXT,PRIMARY KEY(scene_key,revision));
    CREATE TABLE IF NOT EXISTS home_operations(scene_key TEXT,request_id TEXT,digest TEXT,result TEXT,PRIMARY KEY(scene_key,request_id))`);
  migrateSharedLayouts(store.db, good.db);
  const id = good.clockState().worldId;
  good.close();
  renameSync(file, file + ".original");
  const wrong = new WorldKernel(file, { create: true });
  wrong.initialize();
  const before = wrong.events();
  wrong.close();
  assert.throws(
    () => checkWorldStartup(selectedWorldPaths(root)),
    /GAIA_HABITAT_MIGRATION_CONFLICT/,
  );
  assert.throws(
    () => inspectWorldSource(root, runtime.configStore.file),
    /GAIA_HABITAT_MIGRATION_CONFLICT/,
  );
  assert.equal(
    store.db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name='gaia_host_identity'")
      .get(),
    undefined,
  );
  const inspect = new WorldKernel(file);
  assert.deepEqual(inspect.events(), before);
  inspect.close();
  renameSync(file, file + ".unrelated");
  renameSync(file + ".original", file);
  assert.equal(inspectWorldSource(root, runtime.configStore.file).clock.id, id);
  assert.throws(
    () => checkWorldStartup(selectedWorldPaths(root)),
    /GAIA_HABITAT_MIGRATION_CONFLICT/,
  );
});

test("the host finishes a first start interrupted after the database schema commits", (t) => {
  const { runtime, root, store } = fixture(t, { cfg: config(0) });
  const dir = join(root, "gaia");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "gaia.sqlite");
  new WorldKernel(file, { create: true }).close();
  assert.throws(
    () => runtime.gaia.readHistory(() => true),
    /GAIA_DATABASE_INCOMPATIBLE/,
  );
  runtime.initializeRuntime();
  const id = runtime.gaia.hostState().worldId;
  assert.ok(id);
  assert.equal(
    store.db.prepare("SELECT world_id FROM gaia_host_identity").get().world_id,
    id,
  );
  runtime.gaia.close();
  runtime.syncGaia();
  assert.equal(runtime.gaia.hostState().worldId, id);
  assert.equal(
    runtime.gaia.readHistory(
      (db) =>
        db
          .prepare(
            "SELECT count(*) AS n FROM events WHERE type='world.initialized'",
          )
          .get().n,
    ),
    1,
  );
});

test("an empty replacement for an already registered world stays unavailable", (t) => {
  const { runtime, root, store } = fixture(t, { cfg: config(0) });
  runtime.initializeRuntime();
  const id = runtime.gaia.hostState().worldId;
  const file = join(root, "gaia", "gaia.sqlite");
  runtime.gaia.close();
  renameSync(file, file + ".original");
  new WorldKernel(file, { create: true }).close();
  runtime.syncGaia();
  assert.equal(runtime.gaia.hostState(), null);
  assert.equal(runtime.faults.get("gaia"), "GAIA_HOST_UNAVAILABLE");
  assert.equal(
    store.db.prepare("SELECT world_id FROM gaia_host_identity").get().world_id,
    id,
  );
  const replacement = new WorldKernel(file);
  try {
    assert.equal(
      replacement.db.prepare("SELECT 1 FROM world").get(),
      undefined,
    );
  } finally {
    replacement.close();
  }
});
