import { grantGardenEffectItem } from "../src/gaia/ecology-garden-effect-assets.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { withImmediateTransaction } from "../src/core/sqlite-transaction.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { bindNativeGardenTables } from "../src/gaia/ecology-rule-tables.mjs";
import { initializeGardenRuleTables } from "../src/gaia/ecology-rule-schema.mjs";
import {
  consumeGardenEffectItem,
  gardenEffectItems,
  gardenEffectLoans,
  loanGardenEffectItem,
  returnGardenEffectItems,
} from "../src/gaia/ecology-garden-effect-assets.mjs";
import { gardenOwnerKey } from "../src/home/garden-items.mjs";

test("garden activity metadata, loans and rewards operate with no legacy tables", (t) => {
  const world = new WorldKernel(":memory:", { create: true, clock: () => 0 });
  t.after(() => world.close());
  world.initialize();
  const { db } = world;
  bindNativeGardenTables(db);
  const owner = {
    kind: "admin",
    id: "administrator",
    generation: "instance",
    name: "管理员",
  };
  withImmediateTransaction(db, () => {
    initializeGardenRuleTables(db, { seed: true });
    grantGardenEffectItem(db, owner, "pumpkin-lantern", "原灯");
    grantGardenEffectItem(db, owner, "craft-strawberry-jam", "园桌的果酱");
    const items = db
      .prepare(`SELECT * FROM ${gardenEffectItems(db)} ORDER BY rowid`)
      .all();
    assert.equal(items.length, 2);
    assert.equal(items[0].event_note, "原灯");
    const lamp = items.find(({ gift_id }) => gift_id === "pumpkin-lantern");
    const jam = items.find(({ gift_id }) => gift_id === "craft-strawberry-jam");
    loanGardenEffectItem(db, lamp.id, "fixture-lamp-night", owner);
    assert.equal(
      db.prepare(`SELECT item_id FROM ${gardenEffectLoans(db)}`).get().item_id,
      lamp.id,
    );
    returnGardenEffectItems(db, "fixture-lamp-night", "蛾灰");
    assert.equal(
      db.prepare(`SELECT count(*) n FROM ${gardenEffectLoans(db)}`).get().n,
      0,
    );
    const returned = db
      .prepare(`SELECT * FROM ${gardenEffectItems(db)} WHERE id=?`)
      .get(lamp.id);
    assert.equal(returned.owner, gardenOwnerKey(owner));
    assert.equal(returned.event_note, "原灯 蛾灰");
    assert.equal(consumeGardenEffectItem(db, jam.id, owner), true);
    assert.equal(
      db
        .prepare(`SELECT consumed FROM ${gardenEffectItems(db)} WHERE id=?`)
        .get(jam.id).consumed,
      1,
    );
    assert.equal(
      db
        .prepare(
          "SELECT fertilizer_credits FROM ecology_garden_reward_stock WHERE id=1",
        )
        .get().fertilizer_credits,
      0,
    );
  });
  assert.deepEqual(
    db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'garden_*'",
      )
      .all(),
    [],
  );
});
