import { seedRuntimeGenesisPlant } from "./fixtures/gaia-genesis-plant.mjs";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { commitConfig } from "../src/core/config-updates.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { config, fixture } from "./helpers.mjs";

test("an enabled empty host settles once across membership, pause, disable and restart", async (t) => {
  const cfg = config(1);
  cfg.gaia = { enabled: true, avatarRoles: [] };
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
  const update = async (enabled, roles) => {
    const next = structuredClone(runtime.config);
    Object.assign(next.gaia, { enabled, avatarRoles: roles });
    await commitConfig(runtime, next, configStore.revision);
  };
  now += 1000;
  runtime.syncGaia();
  assert.equal(inspector.status().logicalMs, 1000);
  assert.equal(
    inspector.events().filter((e) => e.type === "plant.grew").length,
    1,
  );
  await update(true, ["agent-0"]);
  const world = runtime.gaia.worldFor("agent-0");
  const { avatar, availableActions } = world.observe("agent-0");
  const care = {
    ...availableActions.find((a) => a.action === "start-care"),
    requestId: "care-before-departure",
  };
  assert.equal(world.act("agent-0", care).status, "running");
  await update(true, []);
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
  await update(false, []);
  now += 200;
  runtime.syncGaia();
  assert.equal(inspector.status().logicalMs, 2000);
  await update(true, ["agent-0"]);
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
  cfg.gaia = { enabled: true, avatarRoles: ["agent-0"] };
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

test("disabling the host while removing a resident interrupts that resident's care", async (t) => {
  const cfg = config(1);
  cfg.gaia = { enabled: true, avatarRoles: ["agent-0"] };
  const { root, runtime, configStore } = fixture(t, { cfg });
  let now = 100;
  runtime.clock = () => new Date(now);
  runtime.initializeRuntime();
  seedRuntimeGenesisPlant(runtime);
  const world = runtime.gaia.worldFor("agent-0");
  const action = world
    .observe("agent-0")
    .availableActions.find((a) => a.action === "start-care");
  const requestId = "care-before-disable";
  assert.equal(
    world.act("agent-0", { ...action, requestId }).status,
    "running",
  );
  const inspector = new WorldKernel(join(root, "gaia", "gaia.sqlite"));
  t.after(() => inspector.close());
  const update = async (enabled, avatarRoles) => {
    await commitConfig(
      runtime,
      { ...structuredClone(runtime.config), gaia: { enabled, avatarRoles } },
      configStore.revision,
    );
  };

  await update(false, ["agent-0"]);
  assert.equal(inspector.actionStatus("agent-0", requestId).status, "running");
  await update(true, ["agent-0"]);

  await update(false, []);
  now += 2000;
  await update(true, ["agent-0"]);
  assert.equal(
    inspector.actionStatus("agent-0", requestId).status,
    "interrupted",
  );
  assert.equal(inspector.status().logicalMs, 2000);
});

test("removing and readding a resident while disabled cannot resume its old care", async (t) => {
  const cfg = config(1);
  const role = "agent-0";
  cfg.gaia = { enabled: true, avatarRoles: [role] };
  const { root, runtime, configStore } = fixture(t, { cfg });
  let now = 100;
  runtime.clock = () => new Date(now);
  runtime.initializeRuntime();
  seedRuntimeGenesisPlant(runtime);
  const world = runtime.gaia.worldFor(role);
  const before = world.observe(role);
  const care = {
    ...before.availableActions.find((a) => a.action === "start-care"),
    requestId: "care-before-offline-departure",
  };
  assert.equal(world.act(role, care).status, "running");
  const inspector = new WorldKernel(join(root, "gaia", "gaia.sqlite"));
  t.after(() => inspector.close());

  const update = (enabled, avatarRoles) =>
    commitConfig(
      runtime,
      { ...structuredClone(runtime.config), gaia: { enabled, avatarRoles } },
      configStore.revision,
    );
  await update(false, [role]);
  assert.equal(inspector.actionStatus(role, care.requestId).status, "running");
  now += 2000;
  await update(false, []);
  await update(false, [role]);
  assert.equal(inspector.status().logicalMs, 0);
  await update(true, [role]);
  assert.equal(
    inspector.actionStatus(role, care.requestId).status,
    "interrupted",
  );
  const rejoined = runtime.gaia.observeFor(role);
  assert.equal(rejoined.worldId, before.worldId);
  assert.equal(rejoined.avatar.id, before.avatar.id);
  assert.equal(
    inspector.events().filter(({ type }) => type === "activity.interrupted")
      .length,
    1,
  );
});

test("disabled membership edits never provision a missing world", async (t) => {
  const cfg = config(1);
  cfg.gaia = { enabled: false, avatarRoles: ["agent-0"] };
  const { root, runtime, configStore } = fixture(t, { cfg });
  runtime.initializeRuntime();
  for (const avatarRoles of [[], ["agent-0"]]) {
    await commitConfig(
      runtime,
      {
        ...structuredClone(runtime.config),
        gaia: { enabled: false, avatarRoles },
      },
      configStore.revision,
    );
    assert.equal(existsSync(join(root, "gaia")), false);
  }
});

test("a failed departure is retried before a concurrent rejoin can commit", async (t) => {
  const cfg = config(1);
  const role = "agent-0";
  cfg.gaia = { enabled: true, avatarRoles: [role] };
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
        gaia: { enabled: false, avatarRoles },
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
