import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { withImmediateTransaction } from "../src/core/sqlite-transaction.mjs";
import { migrateLegacyGardenEconomy } from "../src/gaia/property-economy-import.mjs";
import {
  addGardenHarvest,
  consumeGardenFertilizer,
  consumeGardenHarvest,
  consumeGardenSeed,
  creditGardenStock,
  gardenEconomySchema,
  importGardenEconomy,
  postGardenBalance,
  readGardenEconomy,
} from "../src/gaia/property-economy.mjs";

const actor = { kind: "agent", id: "resident", generation: "generation-a" };

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(gardenEconomySchema);
  db.exec("CREATE TABLE soil(id TEXT PRIMARY KEY, batch TEXT)");
  return db;
}

function oldHarvest() {
  return {
    id: "older-batch",
    cropId: "flower",
    plantedBy: actor.id,
    quality: "fine",
    quantity: 4,
    harvestedAt: 10,
    plantId: "older-flower",
    harvestMeta: { color: "white" },
    lastUse: "gift",
  };
}

test("economy imports the original account, harvest lineage and sparse ledger without posting again", (t) => {
  const db = fixture(t);
  withImmediateTransaction(db, () =>
    importGardenEconomy(db, {
      account: { balance: 10, seeds: { flower: 1 }, fertilizer: 2 },
      harvests: [oldHarvest()],
      ledger: [
        { seq: 25, at: 9, actor, action: "sell", delta: 10, balance: 10 },
      ],
    }),
  );
  assert.deepEqual(readGardenEconomy(db), {
    balance: 10,
    seeds: { flower: 1 },
    fertilizer: 2,
  });
  const batch = db.prepare("SELECT * FROM property_garden_harvests").get();
  assert.equal(batch.last_use, "gift");
  assert.equal(batch.plant_id, "older-flower");
  assert.deepEqual(JSON.parse(batch.harvest_meta), { color: "white" });
  assert.equal(
    db.prepare("SELECT seq FROM property_garden_ledger").get().seq,
    25,
  );
  assert.throws(
    () => postGardenBalance(db, { actor, at: 20, action: "sell", delta: 5 }),
    /GAIA_RULE_STATE_INVALID/,
  );
});

test("a single SQLite transaction covers seed auto-buy, fertilizer, harvest and plot updates", (t) => {
  const db = fixture(t);
  withImmediateTransaction(db, () =>
    importGardenEconomy(db, {
      account: { balance: 10, seeds: {}, fertilizer: 1 },
      harvests: [],
      ledger: [],
    }),
  );
  const grow = () => {
    consumeGardenSeed(db, { actor, at: 20, cropId: "flower", autoBuyPrice: 4 });
    consumeGardenFertilizer(db);
    const id = addGardenHarvest(db, {
      ...oldHarvest(),
      id: "new-batch",
      plantId: "new-flower",
      lastUse: null,
    });
    db.prepare("INSERT INTO soil VALUES(?,?)").run("new-flower", id);
  };
  assert.throws(
    () =>
      withImmediateTransaction(db, () => {
        grow();
        throw Error("failed plot settlement");
      }),
    /failed plot settlement/,
  );
  assert.deepEqual(readGardenEconomy(db), {
    balance: 10,
    seeds: {},
    fertilizer: 1,
  });
  assert.equal(
    db.prepare("SELECT count(*) n FROM property_garden_ledger").get().n,
    0,
  );
  assert.equal(
    db.prepare("SELECT count(*) n FROM property_garden_harvests").get().n,
    0,
  );
  assert.equal(db.prepare("SELECT count(*) n FROM soil").get().n, 0);

  withImmediateTransaction(db, grow);
  assert.deepEqual(readGardenEconomy(db), {
    balance: 6,
    seeds: {},
    fertilizer: 0,
  });
  const line = db.prepare("SELECT * FROM property_garden_ledger").get();
  assert.equal(line.action, "buy_seed_and_plant");
  assert.equal(line.actor_generation, actor.generation);
  assert.equal(line.delta, -4);
  withImmediateTransaction(db, () => {
    creditGardenStock(db, { kind: "seed", id: "flower", quantity: 2 });
    consumeGardenSeed(db, { actor, at: 21, cropId: "flower", autoBuyPrice: 4 });
    const batch = consumeGardenHarvest(db, {
      id: "new-batch",
      quantity: 3,
      use: "craft_gift",
    });
    assert.equal(batch.quantity, 1);
    assert.equal(batch.last_use, "craft_gift");
  });
  assert.deepEqual(readGardenEconomy(db), {
    balance: 6,
    seeds: { flower: 1 },
    fertilizer: 0,
  });
  assert.throws(
    () =>
      withImmediateTransaction(db, () =>
        consumeGardenHarvest(db, { id: "new-batch", quantity: 2, use: "gift" }),
      ),
    {
      message: "GARDEN_STOCK_UNAVAILABLE",
      cause: { available: 1, lastUse: "craft_gift" },
    },
  );
});

test("early Garden snapshots import without backfilling missing plant history or owner generation", (t) => {
  const source = new DatabaseSync(":memory:");
  t.after(() => source.close());
  const world = fixture(t);
  source.exec(`
    CREATE TABLE garden_state(id INTEGER PRIMARY KEY,balance INTEGER,seeds TEXT,fertilizer INTEGER);
    CREATE TABLE garden_ledger(seq INTEGER PRIMARY KEY,at INTEGER,actor_kind TEXT,actor_id TEXT,action TEXT,delta INTEGER,balance INTEGER);
    CREATE TABLE garden_harvests(id TEXT PRIMARY KEY,crop_id TEXT,planted_by TEXT,quality TEXT,quantity INTEGER,harvested_at INTEGER,last_use TEXT);
    INSERT INTO garden_state VALUES(1,20,'{"flower":2}',1);
    INSERT INTO garden_ledger VALUES(27,17,'agent','resident','sell',4,20);
    INSERT INTO garden_harvests VALUES('older-batch','flower','resident','fine',0,10,'gift');
  `);
  assert.equal(
    withImmediateTransaction(world, () =>
      migrateLegacyGardenEconomy(source, world),
    ),
    true,
  );
  assert.deepEqual(readGardenEconomy(world), {
    balance: 20,
    seeds: { flower: 2 },
    fertilizer: 1,
  });
  const batch = world.prepare("SELECT * FROM property_garden_harvests").get();
  assert.equal(batch.plant_id, null);
  assert.equal(batch.harvest_meta, null);
  assert.equal(batch.last_use, "gift");
  assert.equal(batch.quantity, 0);
  const entry = world.prepare("SELECT * FROM property_garden_ledger").get();
  assert.equal(entry.seq, 27);
  assert.equal(entry.actor_generation, null);
});
