import { seedGenesisPlant } from "./fixtures/gaia-genesis-plant.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { temp } from "./helpers.mjs";

function worldFixture(t) {
  const file = join(temp(t), "world.sqlite");
  let now = 100;
  const handles = new Set();
  const open = (create = false) => {
    const world = new WorldKernel(file, { create, clock: () => now });
    handles.add(world);
    return world;
  };
  const close = (world) => {
    world.close();
    handles.delete(world);
  };
  t.after(() => {
    for (const world of handles) close(world);
  });
  const world = open(true);
  world.initialize();
  seedGenesisPlant(world);
  world.bindAvatar("cat");
  world.bindAvatar("fish");
  const operation = (agentId, requestId) => {
    const care = world
      .observe(agentId)
      .availableActions.find(({ action }) => action === "start-care");
    assert.ok(care);
    return { ...care, requestId };
  };
  return { world, open, close, operation, elapse: (ms) => (now += ms) };
}

test("failed avatar receipt does not retain the activity, target occupancy or deadline", (t) => {
  const { world, open, close, operation } = worldFixture(t);
  const start = operation("cat", "receipt-fail");
  const beforeEvents = world.events();
  const prior = world.status();
  world.db.exec(
    "CREATE TRIGGER fail_avatar_receipt BEFORE INSERT ON avatar_receipts BEGIN SELECT RAISE(ABORT, 'synthetic receipt write'); END;",
  );
  assert.throws(() => world.act("cat", start), /synthetic receipt write/);
  close(world);

  const recovered = open();
  assert.deepEqual(recovered.events(), beforeEvents);
  assert.deepEqual(recovered.status(), prior);
  assert.throws(
    () => recovered.actionStatus("cat", start.requestId),
    /GAIA_ACTION_NOT_FOUND/,
  );
  recovered.db.exec("DROP TRIGGER fail_avatar_receipt");
  const receipt = recovered.act("cat", start);
  assert.equal(receipt.status, "running");
  assert.equal(
    recovered
      .observe("fish")
      .availableActions.some(({ action }) => action === "start-care"),
    false,
  );
  assert.deepEqual(recovered.act("cat", start), receipt);
});

test("failed completion rolls watering back and the original activity settles once after restart", (t) => {
  const { world, open, close, operation, elapse } = worldFixture(t);
  const start = operation("cat", "terminal-fail");
  const original = world.act("cat", start);
  const prior = world.status();
  const beforeEvents = world.events();
  world.db.exec(
    "CREATE TRIGGER fail_terminal BEFORE UPDATE OF status ON activities WHEN NEW.status='completed' BEGIN SELECT RAISE(ABORT, 'synthetic terminal write'); END;",
  );
  elapse(1000);
  assert.throws(() => world.advance(), /synthetic terminal write/);
  close(world);

  const recovered = open();
  assert.deepEqual(recovered.events(), beforeEvents);
  assert.deepEqual(recovered.status(), prior);
  assert.deepEqual(recovered.actionStatus("cat", start.requestId), original);
  recovered.db.exec("DROP TRIGGER fail_terminal");
  recovered.advance();
  recovered.advance();
  const terminal = recovered.actionStatus("cat", start.requestId);
  assert.equal(terminal.status, "completed");
  assert.equal(terminal.activityId, original.activityId);
  const events = recovered.events();
  const [watering] = events.filter(({ type }) => type === "plant.moisture-set");
  const [complete] = events.filter(({ type }) => type === "activity.completed");
  assert.equal(
    events.filter(({ type }) => type === "plant.moisture-set").length,
    1,
  );
  assert.equal(
    events.filter(({ type }) => type === "activity.completed").length,
    1,
  );
  assert.equal(watering.causeSeq, original.eventSeq);
  assert.equal(complete.causeSeq, watering.seq);
});
