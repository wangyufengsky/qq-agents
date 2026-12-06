import { seedGenesisPlant } from "./fixtures/gaia-genesis-plant.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { promisify } from "node:util";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { downgradeWorldSchemaForTest } from "./fixtures/gaia-schema.mjs";

function worldFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "gaia-embodiment-"));
  const file = join(directory, "world.sqlite");
  let now = 100;
  const connections = new Set();
  function open(options) {
    const kernel = new WorldKernel(file, { clock: () => now, ...options });
    connections.add(kernel);
    return kernel;
  }
  t.after(() => {
    for (const kernel of connections) kernel.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const world = open({ create: true });
  world.initialize();
  seedGenesisPlant(world);
  return {
    file,
    world,
    open,
    advanceWall(ms) {
      now += ms;
    },
    close(kernel) {
      connections.delete(kernel);
      kernel.close();
    },
  };
}

function request(requestId, affordance, parameters) {
  return { requestId, ...affordance, ...parameters };
}

function action(world, role, key) {
  const found = world
    .observe(role)
    .availableActions.find(({ action }) => action === key);
  assert.ok(found, key);
  return found;
}

test("avatars retain identity and expose only local entities and authorized exits", (t) => {
  const { world, open } = worldFixture(t);
  assert.throws(() => world.observe("cat"), /GAIA_AVATAR_UNBOUND/);
  const cat = world.bindAvatar("cat");
  const fish = world.bindAvatar("fish");
  assert.notEqual(cat.avatarId, fish.avatarId);
  assert.deepEqual(open().bindAvatar("cat"), cat);

  const before = world.observe("cat");
  const fishView = world.observe("fish");
  assert.deepEqual(
    before.entities.map(({ id }) => id),
    ["plant", "pot"],
  );
  assert.deepEqual(world.observe("cat"), before);
  assert.equal(before.exits.length, 1);
  assert.equal(fishView.exits.length, 1);
  const [privateRoom] = before.exits;
  assert.notEqual(privateRoom.id, fishView.exits[0].id);
  assert.ok(!JSON.stringify(fishView).includes(privateRoom.id));
  assert.ok(!JSON.stringify(fishView).includes(cat.avatarId));

  const move = action(world, "cat", "move");
  const forbidden = world.act(
    "fish",
    request("foreign-room", { ...move, expectedVersion: fish.version }),
  );
  const unknown = world.act(
    "fish",
    request("bogus-room", {
      ...move,
      target: "missing",
      expectedVersion: fish.version,
    }),
  );
  assert.equal(forbidden.reason, "GAIA_TARGET_UNAVAILABLE");
  assert.equal(unknown.reason, forbidden.reason);
  assert.deepEqual(Object.keys(forbidden), Object.keys(unknown));
  assert.equal(world.act("cat", request("move", move)).status, "succeeded");

  const inside = world.observe("cat");
  assert.equal(inside.place.id, privateRoom.id);
  assert.deepEqual(inside.exits, [{ id: "garden" }]);
  assert.deepEqual(inside.entities, []);
  assert.equal(inside.facts[0].type, "avatar.moved");
  assert.ok(!JSON.stringify(world.observe("fish")).includes("avatar.moved"));
  assert.throws(
    () => world.actionStatus("fish", "move"),
    /GAIA_ACTION_NOT_FOUND/,
  );
});

test("role-scoped request IDs replay the original receipt and protect stale versions", (t) => {
  const { world, open } = worldFixture(t);
  world.bindAvatar("cat");
  world.bindAvatar("fish");

  const water = action(world, "cat", "set-moisture");
  const winner = request("water", water, { moist: false });
  const receipt = world.act("cat", winner);
  assert.equal(receipt.status, "succeeded");
  assert.equal(open().actionStatus("cat", "water").eventSeq, receipt.eventSeq);
  const conflict = world.act("fish", winner);
  assert.equal(conflict.status, "rejected");
  assert.equal(conflict.reason, "GAIA_VERSION_CONFLICT");
  assert.deepEqual(open().act("fish", winner), conflict);
  assert.deepEqual(world.act("cat", winner), receipt);
  assert.throws(
    () => world.act("cat", { ...winner, moist: true }),
    /GAIA_REQUEST_CONFLICT/,
  );
  assert.throws(
    () => world.act("cat", { ...winner, agentId: "fish" }),
    /GAIA_ACTION_INVALID/,
  );

  const projected = world.observe("fish");
  assert.equal(
    projected.entities.find(({ id }) => id === "plant").state.moist,
    false,
  );
  assert.deepEqual(
    projected.facts.find(({ seq }) => seq === receipt.eventSeq),
    {
      atMs: 0,
      seq: receipt.eventSeq,
      type: "plant.moisture-set",
    },
  );
  assert.ok(!JSON.stringify(projected).includes('"requestId"'));
});

test("dismissing a guest returns them to the garden if the old topology has no hall", (t) => {
  const { world } = worldFixture(t);
  world.bindAvatar("host", "host-fixture");
  world.bindAvatar("guest", "guest-fixture");
  const room = world
    .observe("guest")
    .exits.find(({ ownerAgentId }) => ownerAgentId === "host").id;
  const move = world
    .observe("guest")
    .availableActions.find(
      ({ action, target }) => action === "move" && target === room,
    );
  assert.equal(world.act("guest", request("enter", move)).status, "succeeded");
  const receipt = world.act("host", {
    action: "room.dismiss",
    requestId: "dismiss",
    target: "guest",
  });
  assert.equal(receipt.status, "succeeded");
  assert.equal(world.residentPresence("guest").placeId, "garden");
  assert.equal(world.events(receipt.eventSeq - 1, 1)[0].type, "avatar.moved");
});

test("care occupies avatar and target, survives restart, and completes exactly once", (t) => {
  const f = worldFixture(t);
  const { world, open } = f;
  world.bindAvatar("cat");
  world.bindAvatar("fish");
  const start = request("care", action(world, "cat", "start-care"));
  const original = world.act("cat", start);
  assert.equal(original.status, "running");
  assert.equal(world.act("fish", start).reason, "GAIA_ACTIVITY_BUSY");
  assert.equal(
    world.act("fish", {
      requestId: "steal",
      action: "cancel",
      target: original.activityId,
    }).reason,
    "GAIA_TARGET_UNAVAILABLE",
  );
  assert.equal(
    world.act("cat", {
      requestId: "leave",
      action: "move",
      target: world.observe("cat").exits[0].id,
      expectedVersion: 1,
    }).reason,
    "GAIA_ACTIVITY_BUSY",
  );

  f.close(world);
  f.advanceWall(1000);
  const restored = open();
  restored.advance();
  const terminal = restored.actionStatus("cat", "care");
  assert.equal(terminal.status, "completed");
  assert.equal(terminal.activityId, original.activityId);
  assert.deepEqual(restored.act("cat", start), original);
  assert.deepEqual(restored.actionStatus("cat", "care"), terminal);
  assert.ok(action(restored, "fish", "start-care"));
  const completed = restored
    .events()
    .find(({ seq }) => seq === terminal.eventSeq);
  const watering = restored
    .events()
    .find(({ seq }) => seq === completed.causeSeq);
  assert.equal(watering.causeSeq, original.eventSeq);
  restored.advance();
  assert.equal(
    restored.events().filter(({ type }) => type === "activity.completed")
      .length,
    1,
  );
});

test("cancellation releases both occupants and removes the persisted completion deadline", (t) => {
  const { world, open, advanceWall } = worldFixture(t);
  world.bindAvatar("cat");
  world.bindAvatar("fish");
  const start = world.act(
    "cat",
    request("care", action(world, "cat", "start-care")),
  );
  const cancel = request("cancel", action(world, "cat", "cancel"));
  assert.equal(cancel.target, start.activityId);
  const result = open().act("cat", cancel);
  assert.equal(result.status, "canceled");
  assert.deepEqual(world.act("cat", cancel), result);
  assert.equal(world.actionStatus("cat", "care").status, "canceled");
  assert.ok(action(world, "fish", "start-care"));
  assert.ok(action(world, "cat", "move"));
  advanceWall(5000);
  world.advance();
  assert.ok(!world.events().some(({ type }) => type === "activity.completed"));
});

test("independent process writers cannot both acquire the same target", async (t) => {
  const { world, file } = worldFixture(t);
  world.bindAvatar("cat");
  world.bindAvatar("fish");
  const operation = request("compete", action(world, "cat", "start-care"));
  const exec = promisify(execFile);
  const moduleUrl = new URL("../src/gaia/kernel.mjs", import.meta.url).href;
  const script = `
    const [url,file,agent,request] = process.argv.slice(1);
    const { WorldKernel } = await import(url);
    const world = new WorldKernel(file, {clock: () => 100});
    try { console.log(JSON.stringify(world.act(agent, JSON.parse(request)))); }
    finally { world.close(); }
  `;
  const results = await Promise.all(
    ["cat", "fish"].map(async (agentId) => {
      const { stdout } = await exec(process.execPath, [
        "--input-type=module",
        "--eval",
        script,
        moduleUrl,
        file,
        agentId,
        JSON.stringify(operation),
      ]);
      return JSON.parse(stdout);
    }),
  );
  assert.deepEqual(results.map(({ status }) => status).sort(), [
    "rejected",
    "running",
  ]);
  assert.equal(
    results.find(({ status }) => status === "rejected").reason,
    "GAIA_ACTIVITY_BUSY",
  );
  assert.equal(
    world.events().filter(({ type }) => type === "activity.started").length,
    1,
  );
});

test("access is rechecked at care completion and interruption releases the target", (t) => {
  const { world, advanceWall } = worldFixture(t);
  world.bindAvatar("cat");
  world.bindAvatar("fish");
  const start = world.act(
    "cat",
    request("care", action(world, "cat", "start-care")),
  );
  // Simulate an owner changing access after the activity begins.
  world.db.exec(
    "UPDATE places SET access='private',owner='fish' WHERE id='garden'",
  );
  assert.throws(() => world.observe("cat"), /GAIA_TARGET_UNAVAILABLE/);
  advanceWall(1000);
  world.advance();
  const receipt = world.actionStatus("cat", "care");
  assert.equal(receipt.status, "interrupted");
  assert.equal(receipt.activityId, start.activityId);
  assert.ok(!world.events().some(({ type }) => type === "plant.moisture-set"));
  assert.ok(action(world, "fish", "start-care"));
});

test("version-one worlds upgrade in place without changing Genesis state and receipts", (t) => {
  const f = worldFixture(t);
  const genesis = f.world.command("admin", {
    type: "set-moisture",
    requestId: "admin-water",
    target: "plant",
    expectedVersion: 1,
    moist: false,
  });
  const prior = { status: f.world.status(), events: f.world.events() };
  f.close(f.world);
  const legacy = new DatabaseSync(f.file);
  downgradeWorldSchemaForTest(legacy, 1);
  legacy.close();

  const upgraded = f.open();
  assert.equal(
    upgraded.db.prepare("PRAGMA user_version").get().user_version,
    11,
  );
  assert.deepEqual(upgraded.status(), prior.status);
  assert.deepEqual(
    upgraded.events(),
    prior.events.map(({ placeId: _placeId, ...event }) => event),
  );
  assert.deepEqual(
    upgraded.command("admin", {
      type: "set-moisture",
      requestId: "admin-water",
      target: "plant",
      expectedVersion: 1,
      moist: false,
    }),
    genesis,
  );
  upgraded.bindAvatar("cat");
  assert.equal(upgraded.observe("cat").place.id, "garden");
});

test("unknown world schema versions are rejected without migration", (t) => {
  const f = worldFixture(t);
  f.world.db.exec("PRAGMA user_version=99");
  assert.throws(() => f.open(), /GAIA_DATABASE_INCOMPATIBLE/);
  assert.equal(
    f.world.db.prepare("PRAGMA user_version").get().user_version,
    99,
  );
});
