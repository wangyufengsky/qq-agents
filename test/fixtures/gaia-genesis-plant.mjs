import { dirname, join } from "node:path";
import { withImmediateTransaction } from "../../src/core/sqlite-transaction.mjs";
import { WorldKernel } from "../../src/gaia/kernel.mjs";

export function seedGenesisPlant(kernel) {
  const { db } = kernel;
  withImmediateTransaction(db, () => {
    if (db.prepare("SELECT 1 FROM entities WHERE id='plant'").get()) return;
    const cause = db
      .prepare("SELECT seq FROM events WHERE type='world.initialized'")
      .get().seq;
    db.exec(`
      CREATE TABLE IF NOT EXISTS test_genesis_fixture(id INTEGER PRIMARY KEY);
      INSERT INTO entities(id,place_id,kind,version,state,owner,container_id) VALUES
        ('pot','garden','container',1,'{}','admin',NULL),
        ('plant','garden','plant',1,'{"stage":"seed","moist":true}','admin','pot');
    `);
    db.prepare(
      `
      INSERT INTO scheduled_rules(id,rule,due_ms,entity_id,cause_seq,growth_source)
      SELECT 'plant-growth','plant.grow@1',logical_ms+1000,'plant',?,'genesis' FROM world
    `,
    ).run(cause);
  });
}

export function seedRuntimeGenesisPlant(runtime) {
  const file = join(dirname(runtime.configStore.file), "gaia", "gaia.sqlite");
  const kernel = new WorldKernel(file);
  try {
    seedGenesisPlant(kernel);
  } finally {
    kernel.close();
  }
}
