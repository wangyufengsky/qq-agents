import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { withImmediateTransaction } from "../src/core/sqlite-transaction.mjs";
import {
  gardenEconomySchema,
  importGardenEconomy,
} from "../src/gaia/property-economy.mjs";
import { migrateLegacyGardenEconomy } from "../src/gaia/property-economy-import.mjs";
import { reconcileLegacyGardenProperty } from "../src/gaia/property-reconcile.mjs";
import { bindNativeGardenTables } from "../src/gaia/ecology-rule-tables.mjs";
import { GardenTables } from "../src/home/garden-tables.mjs";
import { DAY, defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { recordGardenFact } from "../src/gaia/garden-history.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import {
  createGardenProperty,
  displayGardenProperty,
  propertyTransferFor,
  sendGardenProperty,
  useGardenProperty,
} from "../src/gaia/property-items.mjs";
import {
  gardenPropertyEntityId,
  migrateLegacyGardenItems,
} from "../src/gaia/property-items-import.mjs";
import {
  propertyPrincipalForAvatar,
  propertyPrincipalKey,
  registerPropertyPrincipal,
  upgradePropertyOwnership,
} from "../src/gaia/property-ownership.mjs";
import { createSocietyItem } from "../src/gaia/society-items.mjs";
import { actor } from "../src/gaia/society-state.mjs";
import { restoreAvatarOwnershipForTest } from "./fixtures/gaia-schema.mjs";
import { legacyPendingGift } from "./fixtures/gaia-pending-gift.mjs";

const sender = { kind: "agent", id: "resident", generation: "generation-a" };
const recipient = {
  kind: "agent",
  id: "recipient",
  generation: "generation-b",
};
const admin = { kind: "admin", id: "administrator", generation: "instance" };
const absentee = { kind: "agent", id: "absentee", generation: "generation-c" };

function fixture(t) {
  const world = new WorldKernel(":memory:", { create: true, clock: () => 100 });
  t.after(() => world.close());
  world.initialize();
  world.setupCommunity();
  world.bindAvatar(sender.id, sender.generation);
  world.bindAvatar(recipient.id, recipient.generation);
  return world;
}

function upgrade(db) {
  restoreAvatarOwnershipForTest(db);
  db.exec("PRAGMA foreign_keys=OFF");
  try {
    withImmediateTransaction(db, () => {
      db.exec(gardenEconomySchema);
      upgradePropertyOwnership(db);
    });
  } finally {
    db.exec("PRAGMA foreign_keys=ON");
  }
}

test("the ownership upgrade keeps existing object, stored asset, pending receipt and evidence identities", (t) => {
  const world = fixture(t);
  const { db } = world;
  const senderAvatar = actor(db, sender.id);
  const id = createSocietyItem(
    { db },
    { itemType: "memento", owner: senderAvatar },
  );
  const pending = legacyPendingGift(world, sender.id, recipient.id, {
    id,
    version: 1,
  });
  db.prepare("INSERT INTO society_item_uses VALUES(?,?,?)").run(
    id,
    senderAvatar.avatar,
    1000,
  );
  upgrade(db);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(
    propertyPrincipalForAvatar(db, senderAvatar.avatar),
    propertyPrincipalKey(sender),
  );
  const item = db.prepare("SELECT * FROM society_items WHERE id=?").get(id);
  const gift = db
    .prepare("SELECT * FROM society_gifts WHERE id=?")
    .get(pending.target);
  assert.equal(item.owner, propertyPrincipalKey(sender));
  assert.equal(gift.status, "pending");
  assert.equal(gift.item, id);
  assert.equal(gift.sender, propertyPrincipalKey(sender));
  assert.equal(gift.recipient, propertyPrincipalKey(recipient));
  assert.equal(gift.root_seq, pending.eventSeq);
  assert.equal(
    db
      .prepare("SELECT count(*) AS count FROM society_item_uses WHERE item=?")
      .get(id).count,
    1,
  );
});

test("legacy ownership imports administrator and non-resident holdings without creating avatars or publishing notes", (t) => {
  const source = new DatabaseSync(":memory:");
  t.after(() => source.close());
  source.exec(`
    CREATE TABLE garden_items(id TEXT PRIMARY KEY,gift_id TEXT,name TEXT,usable INTEGER,owner TEXT,consumed INTEGER,source_id TEXT,slot INTEGER,description TEXT,public_note TEXT);
    CREATE TABLE garden_item_transfers(id TEXT PRIMARY KEY,item_id TEXT,giver TEXT,recipient TEXT,value TEXT,at INTEGER);
    CREATE TABLE garden_gift_spend(day INTEGER,agent_id TEXT,used INTEGER);
    CREATE TABLE garden_table_loans(item_id TEXT PRIMARY KEY,event_id TEXT,owner TEXT);
    CREATE TABLE garden_gifts(id TEXT PRIMARY KEY,at INTEGER,harvest_id TEXT,giver_kind TEXT,giver_id TEXT,recipient_kind TEXT,recipient_id TEXT,quantity INTEGER);
    INSERT INTO garden_gifts VALUES('batch-transfer', 21, 'older-batch', 'admin', 'administrator', 'agent', 'absentee', 4);
  `);
  const adminKey = propertyPrincipalKey(admin);
  const absentKey = propertyPrincipalKey(absentee);
  source
    .prepare("INSERT INTO garden_items VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run(
      "keep-one",
      "pressed-flower",
      "Pressed flower",
      1,
      absentKey,
      0,
      "historical-transfer",
      null,
      "",
      "",
    );
  source
    .prepare("INSERT INTO garden_items VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run("keep-two", "seed", "Seed", 0, adminKey, 1, null, null, "", "");
  source
    .prepare("INSERT INTO garden_item_transfers VALUES(?,?,?,?,?,?)")
    .run(
      "historical-transfer",
      "keep-one",
      adminKey,
      absentKey,
      JSON.stringify({ note: "private gift note" }),
      20,
    );
  source
    .prepare("INSERT INTO garden_gift_spend VALUES(?,?,?)")
    .run(2, absentee.id, 4);
  source
    .prepare("INSERT INTO garden_table_loans VALUES(?,?,?)")
    .run("keep-one", "table-event", absentKey);
  const { db } = fixture(t);
  upgrade(db);
  withImmediateTransaction(db, () => {
    importGardenEconomy(db, {
      account: { balance: 0, seeds: {}, fertilizer: 0 },
      harvests: [
        {
          id: "older-batch",
          cropId: "flower",
          plantedBy: "resident",
          quality: "fine",
          quantity: 0,
          harvestedAt: 0,
        },
      ],
      ledger: [],
    });
    migrateLegacyGardenItems(source, db);
  });
  assert.equal(
    db.prepare("SELECT quantity FROM property_garden_harvests").get().quantity,
    0,
  );
  assert.equal(
    db.prepare("SELECT quantity FROM property_garden_batch_transfers").get()
      .quantity,
    4,
  );
  assert.equal(
    db.prepare("SELECT owner FROM property_garden_loans").get().owner,
    absentKey,
  );
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.prepare("SELECT count(*) count FROM avatars").get().count, 2);
  const owned = db
    .prepare("SELECT * FROM society_items WHERE id=?")
    .get(gardenPropertyEntityId("keep-one"));
  assert.equal(owned.owner, absentKey);
  assert.equal(owned.placement, "stored");
  const archived = db
    .prepare("SELECT * FROM property_garden_items WHERE original_id='keep-two'")
    .get();
  assert.equal(archived.consumed, 1);
  const transfer = db.prepare("SELECT * FROM property_transfers").get();
  assert.equal(transfer.giver, adminKey);
  assert.equal(transfer.recipient, absentKey);
  assert.equal(JSON.parse(transfer.result).note, "private gift note");
  assert.equal(
    db
      .prepare(
        "SELECT count(*) count FROM places WHERE id='property:garden-storage' AND access='private'",
      )
      .get().count,
    1,
  );
  assert.equal(
    db
      .prepare(
        "SELECT count(*) count FROM connections WHERE to_id='property:garden-storage'",
      )
      .get().count,
    0,
  );
  assert.equal(
    db.prepare("SELECT used FROM property_garden_gift_spend").get().used,
    4,
  );
});

test("one property transaction transfers to a non-resident, scopes the note, and clears display when consumed", (t) => {
  const { db } = fixture(t);
  upgrade(db);
  const giver = { ...admin, name: "Administrator" };
  const recipient = { ...absentee, name: "Recipient" };
  const entityId = gardenPropertyEntityId("pressed-flower");
  const id = "private-transfer";
  const command = {
    id,
    itemId: "pressed-flower",
    giver,
    recipient,
    day: 2,
    at: 20,
    note: "Private note",
  };
  withImmediateTransaction(db, () => {
    const key = registerPropertyPrincipal(db, giver);
    db.prepare(
      "INSERT INTO entities(id,place_id,kind,version,state) VALUES(?,'garden','society-item',1,'{}')",
    ).run(entityId);
    db.prepare(
      "INSERT INTO society_items VALUES(?,?,'stored','pressed-flower',2,1,NULL)",
    ).run(entityId, key);
    db.prepare(
      "INSERT INTO property_garden_items VALUES(?,'pressed-flower','Flower',1,0,NULL,2,'Former display','Former note','',NULL)",
    ).run(entityId);
  });
  assert.throws(
    () =>
      withImmediateTransaction(db, () => {
        sendGardenProperty(db, command);
        throw Error("rollback following ledger failure");
      }),
    /rollback following ledger failure/,
  );
  assert.equal(
    db.prepare("SELECT owner FROM society_items WHERE id=?").get(entityId)
      .owner,
    propertyPrincipalKey(giver),
  );
  assert.equal(
    propertyTransferFor(db, id, propertyPrincipalKey(recipient)),
    undefined,
  );

  withImmediateTransaction(db, () => {
    const gift = sendGardenProperty(db, command);
    assert.equal(gift.transferId, id);
    assert.equal(
      db
        .prepare("SELECT slot FROM property_garden_items WHERE entity_id=?")
        .get(entityId).slot,
      null,
    );
  });
  assert.equal(
    propertyTransferFor(db, id, propertyPrincipalKey(recipient)).note,
    "Private note",
  );
  assert.equal(
    propertyTransferFor(db, id, propertyPrincipalKey(sender)),
    undefined,
  );
  assert.throws(
    () =>
      withImmediateTransaction(db, () =>
        displayGardenProperty(db, {
          itemId: command.itemId,
          owner: giver,
          slot: 1,
          publishNote: true,
        }),
      ),
    /GARDEN_ITEM_UNAVAILABLE/,
  );
  withImmediateTransaction(db, () =>
    displayGardenProperty(db, {
      itemId: command.itemId,
      owner: recipient,
      slot: 1,
      publishNote: false,
    }),
  );
  assert.equal(
    db
      .prepare(
        "SELECT public_note FROM property_garden_items WHERE entity_id=?",
      )
      .get(entityId).public_note,
    "",
  );
  withImmediateTransaction(db, () =>
    displayGardenProperty(db, {
      itemId: command.itemId,
      owner: recipient,
      slot: 1,
      publishNote: true,
    }),
  );
  assert.equal(
    db
      .prepare(
        "SELECT public_note FROM property_garden_items WHERE entity_id=?",
      )
      .get(entityId).public_note,
    "Private note",
  );
  withImmediateTransaction(db, () =>
    useGardenProperty(db, { itemId: command.itemId, owner: recipient }),
  );
  const detail = db
    .prepare(
      "SELECT consumed,slot,public_note FROM property_garden_items WHERE entity_id=?",
    )
    .get(entityId);
  assert.equal(detail.consumed, 1);
  assert.equal(detail.slot, null);
  assert.equal(detail.public_note, "");
  assert.equal(db.prepare("SELECT count(*) n FROM avatars").get().n, 2);
});

test("cutover reconciliation catches equal-count asset swaps without emitting private content", (t) => {
  const source = new DatabaseSync(":memory:");
  t.after(() => source.close());
  source.exec(`
    CREATE TABLE garden_state(id INTEGER PRIMARY KEY,balance INTEGER,seeds TEXT,fertilizer INTEGER);
    CREATE TABLE garden_ledger(seq INTEGER PRIMARY KEY,at INTEGER,actor_kind TEXT,actor_id TEXT,action TEXT,delta INTEGER,balance INTEGER);
    CREATE TABLE garden_harvests(id TEXT PRIMARY KEY,crop_id TEXT,planted_by TEXT,quality TEXT,quantity INTEGER,harvested_at INTEGER,last_use TEXT);
    CREATE TABLE garden_actions(seq INTEGER PRIMARY KEY,actor_kind TEXT,actor_id TEXT,turn_id TEXT,request_id TEXT,action TEXT,at INTEGER,digest TEXT,result TEXT);
    CREATE TABLE garden_items(id TEXT PRIMARY KEY,gift_id TEXT,name TEXT,usable INTEGER,owner TEXT,consumed INTEGER,source_id TEXT,slot INTEGER,description TEXT,public_note TEXT);
    CREATE TABLE garden_item_transfers(id TEXT PRIMARY KEY,item_id TEXT,gift_id TEXT,name TEXT,giver TEXT,recipient TEXT,value TEXT,at INTEGER);
    CREATE TABLE garden_gift_spend(day INTEGER,agent_id TEXT,used INTEGER);
    INSERT INTO garden_state VALUES(1,20,'{"sunflower":3,"mint":1}',1);
    INSERT INTO garden_ledger VALUES(5,7,'admin','administrator','initialize',20,20),(12,17,'agent','resident','sell',4,20);
    INSERT INTO garden_harvests VALUES('old-lot','sunflower','resident','fine',0,7,'gift');
    INSERT INTO garden_actions VALUES(17,'agent','absentee','old-turn','garden-request','send_gift',18,'old-digest','{"private":"receipt-secret"}');
  `);
  const adminOwner = propertyPrincipalKey(admin);
  const absentOwner = propertyPrincipalKey(absentee);
  const items = source.prepare(
    "INSERT INTO garden_items VALUES(?,?,?,?,?,?,?,?,?,?)",
  );
  items.run(
    "one",
    "pressed-flower",
    "Flower",
    0,
    adminOwner,
    0,
    null,
    1,
    "a private fixture note",
    "",
  );
  items.run(
    "two",
    "seed",
    "Seed",
    1,
    absentOwner,
    0,
    "legacy-record",
    null,
    "",
    "",
  );
  source
    .prepare("INSERT INTO garden_item_transfers VALUES(?,?,?,?,?,?,?,?)")
    .run(
      "legacy-record",
      "two",
      "seed",
      "Seed",
      adminOwner,
      absentOwner,
      '{"note":"gift-secret"}',
      15,
    );
  const { db } = fixture(t);
  upgrade(db);
  withImmediateTransaction(db, () => {
    migrateLegacyGardenEconomy(source, db);
    migrateLegacyGardenItems(source, db);
  });
  const clean = reconcileLegacyGardenProperty(source, db);
  assert.equal(clean.ok, true, JSON.stringify(clean.sections));
  assert.equal(clean.sections.ledger.source, 2);
  db.prepare("UPDATE society_items SET owner=? WHERE id=?").run(
    absentOwner,
    gardenPropertyEntityId("one"),
  );
  db.prepare("UPDATE society_items SET owner=? WHERE id=?").run(
    adminOwner,
    gardenPropertyEntityId("two"),
  );
  db.exec("UPDATE property_garden_ledger SET seq=11 WHERE seq=12");
  db.exec(
    "UPDATE property_garden_stock SET quantity=quantity+1 WHERE id='sunflower'",
  );
  db.prepare(
    "UPDATE property_transfers SET recipient=? WHERE id='legacy-record'",
  ).run(propertyPrincipalKey(sender));
  db.exec("UPDATE property_garden_actions SET result='{}' WHERE seq=17");
  const drift = reconcileLegacyGardenProperty(source, db);
  assert.equal(drift.ok, false);
  assert.equal(drift.sections.items.source, drift.sections.items.target);
  assert.deepEqual(
    drift.sections.items.differences,
    ["one", "two"].map((key) => ({
      key,
      reason: "different",
      fields: ["owner"],
    })),
  );
  assert.deepEqual(
    new Set(drift.sections.ledger.differences.map(({ key }) => key)),
    new Set(["11", "12"]),
  );
  assert.deepEqual(drift.sections.stock.differences, [
    { key: "seed:sunflower", reason: "different", fields: ["quantity"] },
  ]);
  assert.deepEqual(drift.sections.itemTransfers.differences, [
    { key: "legacy-record", reason: "different", fields: ["recipient"] },
  ]);
  assert.deepEqual(drift.sections.actions.differences[0].fields, ["result"]);
  assert.doesNotMatch(
    JSON.stringify(drift),
    /receipt-secret|gift-secret|private fixture note/,
  );
});

test("a world garden table borrows the actual property item and returns it only once", (t) => {
  const { db } = fixture(t);
  bindNativeGardenTables(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS ecology_garden_events(day INTEGER PRIMARY KEY,value TEXT);
    CREATE TABLE IF NOT EXISTS ecology_garden_table_followups(id TEXT PRIMARY KEY,trigger_day INTEGER,kind TEXT,result TEXT);
  `);
  const owner = { ...admin, name: "Administrator" };
  const recipient = { ...absentee, name: "Recipient" };
  const table = new GardenTables(
    db,
    { record: (fact) => recordGardenFact(db, fact) },
    () => [],
    () => ({}),
  );
  const state = { clock: 0, plots: [], settings: defaultGardenSettings() };
  const event = {
    id: "1:loan-window",
    name: "Window lamp",
    kind: "table",
    status: "open",
    effect: { story: "window_lamp" },
  };
  table.start(event);
  const id = withImmediateTransaction(db, () =>
    createGardenProperty(db, {
      owner,
      giftId: "pumpkin-lantern",
      name: "Lantern",
      usable: false,
      craftMeta: { recipeId: "pumpkin-lantern" },
      eventNote: "Paper tag",
    }),
  );
  const entity = gardenPropertyEntityId(id);
  const lend = table.actions(event, state, owner)[0].args;
  assert.equal(lend.itemId, id);
  withImmediateTransaction(db, () => {
    table.perform(event, state, lend, owner, 0);
    db.prepare("INSERT INTO ecology_garden_events VALUES(1,?)").run(
      JSON.stringify(event),
    );
  });
  assert.equal(
    db.prepare("SELECT item FROM property_garden_loans").get().item,
    entity,
  );
  assert.throws(
    () =>
      withImmediateTransaction(db, () =>
        sendGardenProperty(db, {
          itemId: id,
          giver: owner,
          recipient,
          day: 1,
          at: 0,
        }),
      ),
    /GARDEN_ITEM_UNAVAILABLE/,
  );
  assert.throws(
    () =>
      withImmediateTransaction(db, () =>
        table.perform(event, state, lend, owner, 0),
      ),
    /GARDEN_EVENT_ALREADY_RESOLVED/,
  );
  state.clock = DAY;
  for (let i = 0; i < 2; i++)
    withImmediateTransaction(db, () => table.settle(2));
  assert.equal(
    db.prepare("SELECT count(*) n FROM property_garden_loans").get().n,
    0,
  );
  const returned = db
    .prepare(
      `SELECT e.version,d.event_note,d.craft_meta,s.owner
    FROM entities e JOIN society_items s ON s.id=e.id JOIN property_garden_items d ON d.entity_id=e.id
    WHERE e.id=?`,
    )
    .get(entity);
  assert.equal(returned.version, 3);
  assert.match(returned.event_note, /Paper tag/);
  assert.equal(returned.event_note.split("蛾灰印").length, 2);
  assert.equal(JSON.parse(returned.craft_meta).mothMark, true);
  assert.equal(returned.owner, propertyPrincipalKey(owner));
  assert.equal(
    db.prepare("SELECT count(*) n FROM property_garden_items").get().n,
    1,
  );
});
