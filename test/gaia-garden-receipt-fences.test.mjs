import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { currentGardenReceipt } from "../src/gaia/habitat-requests.mjs";
import { gardenCommandReceiptsSchema } from "../src/gaia/property-economy.mjs";
import { readLegacyGardenReceiptFences } from "../src/gaia/property-economy-import.mjs";

test("only the frozen, currently authorized resident may replay an unbound old garden receipt", (t) => {
  const source = new DatabaseSync(":memory:");
  const world = new DatabaseSync(":memory:");
  t.after(() => {
    source.close();
    world.close();
  });
  source.exec(`
    CREATE TABLE home_identities(agent_id,generation,active);
    CREATE TABLE garden_state(id,settings);
    CREATE TABLE garden_actions(actor_kind,actor_id);
    INSERT INTO home_identities VALUES ('resident','original',1),('withdrawn','old',0);
    INSERT INTO garden_state VALUES (1,'{"roles":{"resident":"original","withdrawn":"old"}}');
    INSERT INTO garden_actions VALUES ('agent','resident'),('agent','withdrawn');
    PRAGMA query_only=ON;
  `);
  const permissions = readLegacyGardenReceiptFences(source);
  assert.deepEqual(
    permissions.map(({ agent_id, generation }) => [agent_id, generation]),
    [["resident", "original"]],
  );

  world.exec(`
    ${gardenCommandReceiptsSchema}
    CREATE TABLE habitat_residents(agent_id,generation,active);
    CREATE TABLE ecology_garden_settings(id,settings);
    INSERT INTO habitat_residents VALUES ('resident','original',1);
    INSERT INTO ecology_garden_settings VALUES (1,'{"roles":{"resident":"original"}}');
    INSERT INTO property_garden_actions VALUES (1,'agent','resident',NULL,NULL,'action','water',0,'fixture','{}');
  `);
  const frozen = world.prepare(
    "INSERT INTO property_garden_receipt_fences VALUES (?,?)",
  );
  for (const { agent_id, generation } of permissions)
    frozen.run(agent_id, generation);
  assert.equal(
    currentGardenReceipt(world, "resident", "action", "original").seq,
    1,
  );
  assert.equal(
    currentGardenReceipt(world, "unrelated", "action", "original"),
    undefined,
  );

  world.exec("UPDATE ecology_garden_settings SET settings='{\"roles\":{}}'");
  assert.equal(
    currentGardenReceipt(world, "resident", "action", "original"),
    undefined,
  );
  world.exec(`
    UPDATE habitat_residents SET generation='replacement';
    UPDATE ecology_garden_settings SET settings='{"roles":{"resident":"replacement"}}';
  `);
  assert.equal(
    currentGardenReceipt(world, "resident", "action", "replacement"),
    undefined,
  );
  assert.equal(
    currentGardenReceipt(world, "resident", "action", "original"),
    undefined,
  );
  assert.equal(
    world.prepare("SELECT actor_generation FROM property_garden_actions").get()
      .actor_generation,
    null,
  );
});
