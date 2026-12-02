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
