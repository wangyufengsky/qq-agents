import { dropResidentSchemaForTest } from "./fixtures/gaia-schema.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { snapshotWorldSource } from "../src/gaia/migration-snapshot.mjs";
import { stageWorldCut } from "../src/gaia/migration-stage.mjs";
import { importWorldDomains } from "../src/gaia/migration-domains.mjs";
import { reconcileWorldCut } from "../src/gaia/migration-reconcile.mjs";
import {
  createGaiaCheckpoint,
  inspectGaiaCheckpoint,
  restoreGaiaCheckpoint,
} from "../src/gaia/checkpoint.mjs";
import { readWorldDatabase } from "../src/gaia/storage.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { defaultGardenSettings } from "../src/home/garden-rules.mjs";
import {
  createWorldIntention,
  reviseWorldIntention,
} from "../src/memory/world-intentions.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, context, fixture, temp } from "./helpers.mjs";
import {
  seedGenesisPlant,
  seedRuntimeGenesisPlant,
} from "./fixtures/gaia-genesis-plant.mjs";
import { LegacyGardenMemory } from "./fixtures/legacy-garden-memory.mjs";

const baseline = process.env.GAIA_UNIFICATION_TEST_BASELINE;

async function paired(t, observed, historical) {
  const base = temp(t);
  const data = path.join(base, "data");
  const worldDir = path.join(data, "gaia");
  fs.mkdirSync(worldDir, { recursive: true });
  fs.writeFileSync(path.join(data, "config.json"), JSON.stringify(config(2)));
  const memory = new LegacyGardenMemory(path.join(data, "memory.sqlite"));
  const worldFile = path.join(worldDir, "gaia.sqlite");
  const Kernel = historical
    ? (
        await import(
          pathToFileURL(path.join(baseline, "src/gaia/kernel.mjs")).href
        )
      ).WorldKernel
    : WorldKernel;
  const world = new Kernel(worldFile, { create: true, clock: () => 20 });
  const { worldId } = world.initialize();
  if (!historical) {
    seedGenesisPlant(world);
    dropResidentSchemaForTest(world.db);
    world.db.exec(
      "DROP TABLE IF EXISTS test_genesis_fixture; PRAGMA user_version=7",
    );
  }
  memory.db.exec(`
    CREATE TABLE gaia_host_identity(singleton INTEGER PRIMARY KEY,world_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS home_identities(agent_id TEXT PRIMARY KEY,generation TEXT NOT NULL,active INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS home_layouts(scene_key TEXT NOT NULL,revision INTEGER NOT NULL,layout TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(scene_key,revision));
    CREATE TABLE IF NOT EXISTS home_operations(scene_key TEXT NOT NULL,request_id TEXT NOT NULL,digest TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(scene_key,request_id));
  `);
  memory.db.prepare("INSERT INTO gaia_host_identity VALUES(1,?)").run(worldId);
  if (observed)
    memory.bind("agent-0").append({
      dedupe: "observed-genesis-pot",
      kind: "gaia.experience",
      status: "observed",
      direction: "internal",
      origin: "gaia",
      conversation: "@gaia",
      connectionId: "connection-0",
      body: "Identified the original potted plant.",
      payload: {
        worldId,
        objects: [{ id: "plant", kind: "plant", version: 1 }],
      },
    });
  const oldDue = world.db
    .prepare(
      "SELECT due_ms,cause_seq FROM scheduled_rules WHERE entity_id='plant'",
    )
    .get();
  const oldEvents = world.events();
  const oldPlant = world.status().entities.find(({ id }) => id === "plant");
  world.close();
  memory.close();
  return { data, worldDir, worldId, base, oldDue, oldEvents, oldPlant };
}

async function migrate(source) {
  const snapshot = path.join(source.base, "cut");
  const destination = path.join(source.base, "candidate");
  const cut = await snapshotWorldSource({
    data: source.data,
    destination: snapshot,
  });
  assert.equal(cut.source, "paired");
  const options = { snapshot, destination };
  await stageWorldCut(options);
  await importWorldDomains(options);
  await reconcileWorldCut(options);
  return path.join(destination, "gaia", "gaia.sqlite");
}

function inspectPlant(world, source, observed) {
  const { db } = world;
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 10);
  const plant = world.status().entities.find(({ id }) => id === "plant");
  assert.equal(plant.containerId, source.oldPlant.containerId);
  assert.equal(
    plant.kind,
    observed ? "potted-plant" : "archived-genesis-plant",
  );
  assert.equal(plant.version, source.oldPlant.version);
  assert.equal(plant.state.stage, source.oldPlant.state.stage);
  assert.equal(plant.state.moist, source.oldPlant.state.moist);
  assert.deepEqual(world.events(), source.oldEvents);
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM scheduled_rules WHERE rule='plant.grow@1'",
      )
      .get().n,
    0,
  );
  const next = db
    .prepare(
      "SELECT due_ms,cause_seq FROM scheduled_rules WHERE entity_id='plant'",
    )
    .get();
  assert.deepEqual(next, observed ? source.oldDue : undefined);
}

for (const historical of [false, true]) {
  test(
    `paired ${historical ? "real old source" : "historical seed schema"} archives unused Genesis pots and adopts observed pots`,
    {
      skip: historical && !baseline && "historical source checkout is required",
    },
    async (t) => {
      for (const observed of [false, true]) {
        const source = await paired(t, observed, historical);
        const candidate = await migrate(source);
        let now = 20;
        const world = new WorldKernel(candidate, { clock: () => now });
        try {
          inspectPlant(world, source, observed);
          if (observed)
            world.command("admin", {
              type: "set-moisture",
              requestId: "dry-observed-pot",
              target: "plant",
              expectedVersion: 1,
              moist: false,
            });
          now = 1020;
          world.advance();
          if (observed) {
            const blocked = world.events().at(-1);
            assert.equal(blocked.type, "ecology.plant.growth-blocked");
            assert.equal(blocked.entityId, "plant");
            world.command("admin", {
              type: "set-moisture",
              requestId: "water-observed-pot",
              target: "plant",
              expectedVersion: 2,
              moist: true,
            });
            now += 2000;
            world.advance();
            assert.equal(
              world.status().entities.find(({ id }) => id === "plant").state
                .stage,
              "flower",
            );
            const growth = world
              .events()
              .filter(({ type }) => type === "ecology.plant.grew");
            assert.equal(growth.length, 2);
            assert.equal(growth[1].causeSeq, growth[0].seq);
          } else {
            assert.deepEqual(world.events(), source.oldEvents);
            assert.equal(world.status().pendingRules.length, 0);
          }
        } finally {
          world.close();
        }
      }
    },
  );
}

test("forward opening an already-migrated world applies the same retirement once", async (t) => {
  const source = await paired(t, false, false);
  const file = path.join(source.worldDir, "gaia.sqlite");
  const db = new DatabaseSync(file);
  db.exec(
    "CREATE TABLE world_import_batches(domain TEXT); INSERT INTO world_import_batches VALUES('garden-history')",
  );
  db.close();
  const memory = new DatabaseSync(path.join(source.data, "memory.sqlite"), {
    readOnly: true,
  });
  try {
    for (let i = 0; i < 2; i++) {
      const world = new WorldKernel(file, {
        personalHistory: memory,
        clock: () => 20,
      });
      try {
        inspectPlant(world, source, false);
      } finally {
        world.close();
      }
    }
  } finally {
    memory.close();
  }
});

test("a mismatched world identity fails before retirement or schema writes", async (t) => {
  const source = await paired(t, false, false);
  const file = path.join(source.worldDir, "gaia.sqlite");
  const before = fs.readFileSync(file);
  readWorldDatabase(file, (db) => {
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 7);
    assert.equal(
      db.prepare("SELECT kind FROM entities WHERE id='plant'").get().kind,
      "plant",
    );
  });
  assert.deepEqual(fs.readFileSync(file), before);
  assert.throws(
    () =>
      new WorldKernel(file, {
        expectedWorldId: "10000000-0000-4000-8000-000000000000",
      }),
    /GAIA_DATABASE_INCOMPATIBLE/,
  );
  assert.deepEqual(fs.readFileSync(file), before);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT id FROM world").get().id, source.worldId);
    assert.equal(
      db.prepare("SELECT kind FROM entities WHERE id='plant'").get().kind,
      "plant",
    );
    assert.equal(
      db
        .prepare("SELECT rule FROM scheduled_rules WHERE entity_id='plant'")
        .get().rule,
      "plant.grow@1",
    );
  } finally {
    db.close();
  }
});

test("an old paired checkpoint remains readable without advancing or migrating", async (t) => {
  const source = await paired(t, false, false);
  const checkpoint = path.join(source.base, "checkpoint");
  const world = path.join(source.worldDir, "gaia.sqlite");
  await createGaiaCheckpoint({
    world,
    memory: path.join(source.data, "memory.sqlite"),
    destination: checkpoint,
  });
  const restored = path.join(source.base, "restored");
  await restoreGaiaCheckpoint({ source: checkpoint, destination: restored });
  const file = path.join(restored, "gaia.sqlite");
  const before = fs.readFileSync(file);
  const status = await inspectGaiaCheckpoint(restored, "status");
  assert.equal(status.worldId, source.worldId);
  assert.equal(status.logicalMs, 0);
  readWorldDatabase(file, (db) => {
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 7);
    assert.equal(
      db
        .prepare("SELECT rule FROM scheduled_rules WHERE entity_id='plant'")
        .get().rule,
      "plant.grow@1",
    );
  });
  assert.deepEqual(fs.readFileSync(file), before);
});

test("the normal Gaia tool observes and tends an adopted pot alongside the cultivated garden", async (t) => {
  const cfg = config(1);
  const role = cfg.agents[0].id;
  cfg.gaia = { avatarRoles: [role] };
  cfg.agents[0].tools.push(...GAIA_TOOLS);
  const { runtime, store } = fixture(t, {
    cfg,
    clock: () => new Date(1000),
  });
  runtime.initializeRuntime();
  seedRuntimeGenesisPlant(runtime);
  const observe = () =>
    runtime.callTool(context(runtime, role, "group:20000"), "gaia_observe", {});
  const seen = await observe();
  assert(seen.entities.some(({ id }) => id === "plant"));
  assert(
    store.db
      .prepare(
        `
    SELECT 1 FROM events e, json_each(e.payload,'$.objects') AS obj
    WHERE e.kind='gaia.experience' AND e.status='observed' AND json_extract(obj.value,'$.id')='plant'
  `,
      )
      .get(),
  );
  runtime.gaia
    .boundWorld(role)
    .db.exec("DROP TABLE test_genesis_fixture; PRAGMA user_version=7");
  dropResidentSchemaForTest(runtime.gaia.boundWorld(role).db);
  runtime.gaia.close();
  const settings = defaultGardenSettings();
  settings.roles = { [role]: runtime.home.generation(role) };
  runtime.home.garden.initialize(1000, settings);
  runtime.syncGardenClock();

  const view = await observe();
  const plant = view.entities.find(({ id }) => id === "plant");
  assert.equal(plant.kind, "potted-plant");
  assert.deepEqual(plant.state, { stage: "seed", moist: true });
  assert(view.entities.some(({ kind }) => kind === "garden-plot"));
  const care = view.availableActions.find(
    ({ action, target }) => action === "set-moisture" && target === plant.id,
  );
  assert(care);
  const result = await runtime.callTool(
    context(runtime, role, "group:20000"),
    "gaia_act",
    { ...care, requestId: "care-adopted-pot", moist: false },
  );
  assert.equal(result.status, "succeeded");
  assert.equal(
    (await observe()).entities.find(({ id }) => id === plant.id).state.moist,
    false,
  );
});

test("the public migrate command rejects a switched candidate before any schema write", async (t) => {
  const source = await paired(t, false, false);
  const foreign = await paired(t, false, false);
  assert.notEqual(source.worldId, foreign.worldId);
  const snapshot = path.join(source.base, "cut");
  const destination = path.join(source.base, "candidate");
  await snapshotWorldSource({ data: source.data, destination: snapshot });
  await stageWorldCut({ snapshot, destination });
  const file = path.join(destination, "gaia", "gaia.sqlite");
  fs.copyFileSync(path.join(foreign.worldDir, "gaia.sqlite"), file);
  const before = fs.readFileSync(file);
  const cli = fileURLToPath(
    new URL("../scripts/gaia-unification.mjs", import.meta.url),
  );
  const rejected = spawnSync(
    process.execPath,
    [cli, "migrate", "--snapshot", snapshot, "--destination", destination],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.equal(
    JSON.parse(rejected.stderr).code,
    "GAIA_HABITAT_MIGRATION_CONFLICT",
  );
  assert.equal(Buffer.compare(fs.readFileSync(file), before), 0);
  readWorldDatabase(file, (db) => {
    assert.equal(db.prepare("SELECT id FROM world").get().id, foreign.worldId);
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 7);
  });
});

test("paired migration preserves only explicit same-world pot intention references", async (t) => {
  for (const reference of ["current", "revision", "unrelated"]) {
    const source = await paired(t, false, false);
    const role = new LegacyGardenMemory(
      path.join(source.data, "memory.sqlite"),
    );
    try {
      const memory = role.bind("agent-0");
      const save = (worldId, entityId) =>
        createWorldIntention(
          memory,
          worldId,
          {
            goal: "fixture intention",
            eventType: "plant.grew",
            entityId,
          },
          20,
        );
      if (reference === "unrelated") {
        save(source.worldId);
        save(source.worldId, "garden-plant:other");
        save(randomUUID(), "plant");
      } else {
        const intent = save(source.worldId, "plant");
        if (reference === "revision")
          reviseWorldIntention(
            memory,
            source.worldId,
            intent.id,
            intent.revision,
            (prior) => ({ ...prior, entityId: undefined }),
            21,
          );
      }
    } finally {
      role.close();
    }
    const candidate = await migrate(source);
    const world = new WorldKernel(candidate, { clock: () => 20 });
    try {
      inspectPlant(world, source, reference !== "unrelated");
    } finally {
      world.close();
    }
  }
});
