import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { initializeGardenTables } from "./fixtures/legacy-garden-schema.mjs";
import {
  importGardenAuxiliary,
  reconcileGardenAuxiliary,
} from "../src/gaia/garden-auxiliary-import.mjs";

function databases(t) {
  const memory = new DatabaseSync(":memory:");
  const candidate = new DatabaseSync(":memory:");
  t.after(() => {
    memory.close();
    candidate.close();
  });
  initializeGardenTables(memory);
  for (const { sql } of memory
    .prepare(
      "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type='index'",
    )
    .all()) {
    candidate.exec(sql.replaceAll(/\bgarden_/g, "ecology_garden_"));
  }
  candidate.exec("INSERT INTO ecology_garden_reward_stock VALUES (1,0)");
  return { memory, candidate };
}

test("auxiliary garden import keeps open events, sparse order, nullable values and delegation receipts", (t) => {
  const { memory, candidate } = databases(t);
  const event = JSON.stringify({
    kind: "table",
    game: { participants: ["role-a"], active: 1 },
  });
  memory.prepare("INSERT INTO garden_events VALUES (3,?)").run(event);
  memory.exec(`
    INSERT INTO garden_events VALUES (4,NULL);
    UPDATE garden_reward_stock SET fertilizer_credits=4;
    INSERT INTO garden_board_notes(rowid,scope,text,author_kind,author_id,author_name,day,updated_at)
      VALUES (41,'garden','note','agent','role-a','role A',3,9007199254740993);
    INSERT INTO garden_delegations(id,generation,source,event_id,created_at,expires_clock,updated_at)
      VALUES ('work','generation','agent','event',10,22.5,11);
    INSERT INTO garden_delegation_requests VALUES ('generation','agent','request','work');
    INSERT INTO garden_delegation_steps VALUES ('generation','step','work','check','{}');
    PRAGMA query_only=ON;
  `);
  importGardenAuxiliary(memory, candidate);
  importGardenAuxiliary(memory, candidate);
  assert.equal(
    candidate
      .prepare("SELECT value FROM ecology_garden_events WHERE day=3")
      .get().value,
    event,
  );
  assert.equal(
    candidate.prepare("SELECT rowid FROM ecology_garden_board_notes").get()
      .rowid,
    41,
  );
  assert.deepEqual(candidate.prepare("PRAGMA foreign_key_check").all(), []);
  candidate.exec("PRAGMA query_only=ON");
  const report = reconcileGardenAuxiliary(memory, candidate);
  assert.equal(report.ecology_garden_events, 2);
  assert.equal(report.ecology_garden_delegation_steps, 1);
  assert.equal(report.ecology_garden_memory_days, 0);
  candidate.exec(
    "PRAGMA query_only=OFF; DELETE FROM ecology_garden_delegation_steps",
  );
  assert.throws(
    () => reconcileGardenAuxiliary(memory, candidate),
    /AUXILIARY_MISMATCH/,
  );
});

test("auxiliary import rolls back earlier rows when a later candidate conflicts", (t) => {
  const { memory, candidate } = databases(t);
  memory.exec("INSERT INTO garden_rumors VALUES ('r','a','story',2,3)");
  candidate.exec("INSERT INTO ecology_garden_gate_history VALUES (3,4,'gate')");
  assert.throws(
    () => importGardenAuxiliary(memory, candidate),
    /AUXILIARY_MISMATCH/,
  );
  assert.deepEqual(
    candidate.prepare("SELECT * FROM ecology_garden_rumors").all(),
    [],
  );
  assert.equal(
    candidate.prepare("SELECT day FROM ecology_garden_gate_history").get().day,
    4,
  );
});

test("missing older tables leave pristine stock while unknown populated garden tables block migration", (t) => {
  const { memory, candidate } = databases(t);
  memory.exec("DROP TABLE garden_reward_stock; DROP TABLE garden_gate_history");
  importGardenAuxiliary(memory, candidate);
  reconcileGardenAuxiliary(null, candidate);
  memory.exec(
    "CREATE TABLE garden_unknown(id); INSERT INTO garden_unknown VALUES (1)",
  );
  assert.throws(
    () => reconcileGardenAuxiliary(memory, candidate),
    /MIGRATION_CONFLICT/,
  );
});
