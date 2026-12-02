import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { WorldGardenJournal } from "../src/home/garden-journal.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { LegacyGardenMemory } from "./fixtures/legacy-garden-memory.mjs";
import {
  importGardenHistory,
  recordGardenFact,
} from "../src/gaia/garden-history.mjs";
import { temp } from "./helpers.mjs";

test("cut garden history keeps sparse keys, privacy, reader offsets and atomic native event identities", (t) => {
  const dir = temp(t);
  const source = new LegacyGardenMemory(path.join(dir, "memory.sqlite"));
  const world = new WorldKernel(path.join(dir, "world.sqlite"), {
    create: true,
    clock: () => 1,
  });
  t.after(() => {
    source.close();
    world.close();
  });
  world.initialize();
  const head = () =>
    world.db.prepare("SELECT max(seq) AS seq FROM events").get().seq;
  const before = head();
  source.db.exec(`INSERT INTO garden_facts VALUES
     (8,'water',9,'[]','agent','one','action','{"actorGeneration":"first"}','once'),
     (47,'private_gift',NULL,'[]',NULL,NULL,'legacy','{"note":"private fixture"}',NULL);
     INSERT INTO garden_journal_reads VALUES('reader',19)`);
  assert.equal(importGardenHistory(source.db, world.db), 3);
  assert.equal(importGardenHistory(source.db, world.db), 3);
  assert.equal(head(), before);
  assert.equal(
    world.db.prepare("SELECT through_id FROM history_journal_reads").get()
      .through_id,
    19,
  );
  source.db.exec("UPDATE garden_facts SET clock=81 WHERE id=8");
  assert.throws(
    () => importGardenHistory(source.db, world.db),
    /MIGRATION_CONFLICT/,
  );
  assert.equal(
    world.db.prepare("SELECT clock FROM history_garden_facts WHERE id=8").get()
      .clock,
    9,
  );
  source.db.exec("DROP TABLE garden_facts");
  const fact = {
    type: "private_gift",
    clock: 42,
    source: "action",
    key: "new",
    detail: { note: "another private fixture" },
  };
  const id = recordGardenFact(world.db, fact);
  assert.equal(id, 48);
  assert.equal(recordGardenFact(world.db, fact), undefined);
  const current = world.db
    .prepare(
      "SELECT e.seq,e.payload,e.place_id FROM events e JOIN history_garden_facts f ON f.event_seq=e.seq WHERE f.id=?",
    )
    .get(id);
  assert.equal(current.seq, head());
  assert.equal(current.place_id, null);
  assert.equal(current.payload, "{}");
  world.db.exec(
    "CREATE TRIGGER stop_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'injected'); END",
  );
  assert.throws(
    () => recordGardenFact(world.db, { ...fact, key: "atomic" }),
    /injected/,
  );
  assert.equal(
    world.db.prepare("SELECT count(*) AS n FROM history_garden_facts").get().n,
    3,
  );
});

test("garden rule facts use the due time inside the current world backlog", () => {
  const world = new WorldKernel(":memory:", { create: true, clock: () => 0 });
  try {
    world.initialize();
    world.db.exec("UPDATE world SET logical_ms=200,target_ms=4000");
    const fact = { type: "mature", clock: 19, source: "growth" };
    for (const invalid of [100, 4001, 2.5])
      assert.throws(
        () => recordGardenFact(world.db, fact, invalid),
        /GAIA_RULE_STATE_INVALID/,
      );
    const id = recordGardenFact(world.db, fact, 850);
    assert.equal(
      world.db
        .prepare(
          "SELECT at_ms FROM events JOIN history_garden_facts ON seq=event_seq WHERE id=?",
        )
        .get(id).at_ms,
      850,
    );
  } finally {
    world.close();
  }
});

test("the world journal keeps pagination, reader acknowledgements and nested deadline timestamps after retirement", () => {
  const world = new WorldKernel(":memory:", { create: true, clock: () => 0 });
  try {
    world.initialize();
    world.db.exec("UPDATE world SET logical_ms=100,target_ms=4000");
    const journal = new WorldGardenJournal(world.db);
    const actor = { kind: "admin", id: "admin" };
    journal.withWorldTime(1600, () => {
      assert.throws(
        () =>
          journal.withWorldTime(2300, () => {
            throw Error("interrupt");
          }),
        /interrupt/,
      );
      journal.record({ type: "water", clock: 100, source: "action", actor });
    });
    assert.equal(
      world.db
        .prepare("SELECT at_ms FROM events WHERE type='garden.fact'")
        .get().at_ms,
      1600,
    );
    assert.equal(journal.query({}, false).entries.length, 1);
    journal.ackDigest(actor, journal.latestId());
    assert.deepEqual(journal.digest(actor, false).entries, []);
    assert.equal(
      world.db
        .prepare(
          "SELECT count(*) n FROM sqlite_schema WHERE name='garden_facts'",
        )
        .get().n,
      0,
    );
  } finally {
    world.close();
  }
});
