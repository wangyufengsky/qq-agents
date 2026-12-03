import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { readCultivatedCutpoint } from "../src/gaia/ecology-import.mjs";
import { importWorldDomains } from "../src/gaia/migration-domains.mjs";
import { reconcileWorldCut } from "../src/gaia/migration-reconcile.mjs";
import { snapshotWorldSource } from "../src/gaia/migration-snapshot.mjs";
import { stageWorldCut } from "../src/gaia/migration-stage.mjs";
import { createOldGardenFixture } from "./fixtures/gaia-old-garden-fixture.mjs";
import { temp } from "./helpers.mjs";

const release = process.env.GAIA_GARDEN_LEGACY_RELEASE;
const beforeWeather = process.env.GAIA_GARDEN_PREWEATHER;
const hash = (file) =>
  createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const history = [
  [
    "garden_days",
    "ecology_garden_days",
    "day,rules_revision,weather,kind_streak,id_streak",
  ],
  ["garden_history_start", "history_garden_start", "id,clock,legacy"],
  [
    "garden_plant_archive",
    "history_plant_archive",
    "plant_id,plot,crop_id,name,planted_clock,actor_kind,actor_id,status,snapshot",
  ],
  [
    "garden_facts",
    "history_garden_facts",
    "id,type,clock,plants,actor_kind,actor_id,source,detail,unique_key",
  ],
];

function read(file, use) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return use(db);
  } finally {
    db.close();
  }
}

async function historicUpgrade(source, destination) {
  fs.copyFileSync(source, destination);
  const load = (file) => import(pathToFileURL(path.join(release, file)).href);
  const [{ MemoryStore }, { GardenService }] = await Promise.all([
    load("src/memory/store.mjs"),
    load("src/home/garden-service.mjs"),
  ]);
  const store = new MemoryStore(destination);
  try {
    new GardenService(store);
  } finally {
    store.close();
  }
}

for (const [label, baseline, preweather] of [
  ["actual v0.5.10 harvest without provenance columns", release, false],
  ["actual main before the daily weather rollout", beforeWeather, true],
]) {
  test(
    label,
    {
      skip:
        (!baseline || !release) && "historical source checkouts are required",
    },
    async (t) => {
      const base = temp(t);
      const root = path.join(base, "source");
      const snapshot = path.join(base, "snapshot");
      const destination = path.join(base, "candidate");
      const original = await createOldGardenFixture(baseline, root);
      const oldMemory = path.join(root, "memory.sqlite");
      const oldHash = hash(oldMemory);
      read(oldMemory, (db) => {
        const columns = db
          .prepare("PRAGMA table_info(garden_harvests)")
          .all()
          .map(({ name }) => name);
        assert.ok(
          !columns.includes("plant_id") && !columns.includes("harvest_meta"),
        );
        assert.equal(
          Boolean(
            db
              .prepare("SELECT 1 FROM sqlite_schema WHERE name='garden_days'")
              .get(),
          ),
          !preweather,
        );
      });
      const witness = preweather
        ? path.join(base, "historical-upgrade.sqlite")
        : oldMemory;
      if (preweather) await historicUpgrade(oldMemory, witness);

      await snapshotWorldSource({ data: root, destination: snapshot });
      const options = { snapshot, destination };
      await stageWorldCut(options);
      await importWorldDomains(options);
      const check = await reconcileWorldCut(options);
      assert.equal(check.property.actions.source, 5);
      assert.equal(check.property.harvests.target, 1);
      assert.equal(hash(oldMemory), oldHash);
      const worldFile = path.join(destination, "gaia", "gaia.sqlite");
      read(worldFile, (world) =>
        read(witness, (upgraded) => {
          for (const [origin, target, columns] of history) {
            assert.deepEqual(
              world
                .prepare(`SELECT ${columns} FROM ${target} ORDER BY 1`)
                .all(),
              upgraded
                .prepare(`SELECT ${columns} FROM ${origin} ORDER BY 1`)
                .all(),
              origin,
            );
          }
          const { elapsed, revision } = world
            .prepare("SELECT elapsed,revision FROM ecology_garden")
            .get();
          assert.equal(elapsed, original.clock);
          assert.equal(revision, original.revision);
          const stock = world
            .prepare(
              "SELECT id,plant_id,harvest_meta FROM property_garden_harvests",
            )
            .get();
          assert.equal(stock.id, original.harvestId);
          assert.equal(stock.plant_id, null);
          assert.equal(stock.harvest_meta, null);
          const plant = world
            .prepare("SELECT state,container_id FROM entities WHERE id=?")
            .get("garden-plant:" + original.plantId);
          assert.equal(plant.container_id, "garden-plot:2");
          assert.equal(JSON.parse(plant.state).status, "growing");
          assert.equal(
            world
              .prepare(
                "SELECT generation FROM habitat_residents WHERE agent_id='agent-0' AND active=1",
              )
              .get().generation,
            original.generation,
          );
          assert.equal(
            world
              .prepare(
                "SELECT count(*) n FROM history_garden_facts WHERE event_seq IS NOT NULL",
              )
              .get().n,
            0,
          );
        }),
      );
      if (!preweather) {
        const damaged = path.join(base, "missing-weather-seed.sqlite");
        fs.copyFileSync(oldMemory, damaged);
        const db = new DatabaseSync(damaged);
        try {
          db.exec("DELETE FROM garden_weather_seed");
          assert.throws(
            () => readCultivatedCutpoint(db),
            /GAIA_RULE_STATE_INVALID/,
          );
        } finally {
          db.close();
        }
      }
      if (preweather) {
        const corrupt = new DatabaseSync(worldFile);
        try {
          corrupt.exec("UPDATE ecology_garden_days SET kind_streak=2");
        } finally {
          corrupt.close();
        }
        await assert.rejects(
          reconcileWorldCut(options),
          /GAIA_HABITAT_MIGRATION_CONFLICT/,
        );
        assert.equal(hash(oldMemory), oldHash);
      }
    },
  );
}

test(
  "actual v0.5.10 board migration matches the historical Dream upgrade",
  {
    skip:
      (!release || !process.env.GAIA_UNIFICATION_TEST_BASELINE) &&
      "historical source checkouts are required",
  },
  async (t) => {
    const load = (root, filename) =>
      import(pathToFileURL(path.join(root, filename)).href);
    const [{ MemoryStore }, { Board }, { MemoryStore: UpgradedMemory }] =
      await Promise.all([
        load(release, "src/memory/store.mjs"),
        load(release, "src/core/board.mjs"),
        load(
          process.env.GAIA_UNIFICATION_TEST_BASELINE,
          "src/memory/store.mjs",
        ),
      ]);
    const base = temp(t);
    const root = path.join(base, "source");
    await createOldGardenFixture(release, root);
    const original = path.join(root, "memory.sqlite");
    const old = new MemoryStore(original);
    const board = new Board(old.db);
    const author = "agent-0";
    const reader = "agent-1";
    const options = {
      author: { kind: "agent", id: author },
      now: Date.now(),
      timeZone: "UTC",
    };
    const posted = board.write({
      ...options,
      title: "Archive fixture",
      body: "A historical board source",
    });
    const mentioned = board.write({
      ...options,
      title: "Mention fixture",
      body: "A historical mention",
      mentions: [{ kind: "agent", id: reader }],
    });
    old.db
      .prepare("INSERT INTO board_reads VALUES(?,?)")
      .run(reader, posted.seq);
    board.seeMentions(reader, [mentioned.seq]);
    assert.throws(
      () => old.db.prepare("SELECT * FROM board_encounters"),
      /no such table/,
    );
    old.close();

    const historical = path.join(base, "historical-upgrade.sqlite");
    fs.copyFileSync(original, historical);
    const upgraded = new UpgradedMemory(historical);
    const historicalEncounters = upgraded.db
      .prepare("SELECT * FROM board_encounters ORDER BY seq")
      .all();
    const authorSources = upgraded.db
      .prepare(
        "SELECT * FROM dream_board_sources WHERE agent_id=? ORDER BY seq",
      )
      .all(author);
    assert.equal(authorSources.length, 2);
    upgraded.close();

    const snapshot = path.join(base, "snapshot");
    const destination = path.join(base, "candidate");
    await snapshotWorldSource({ data: root, destination: snapshot });
    const cut = { snapshot, destination };
    await stageWorldCut(cut);
    await importWorldDomains(cut);
    const report = await reconcileWorldCut(cut);
    assert.equal(
      report.board.habitat_board_encounters,
      historicalEncounters.length,
    );
    read(path.join(destination, "gaia", "gaia.sqlite"), (target) => {
      assert.deepEqual(
        target
          .prepare("SELECT * FROM habitat_board_encounters ORDER BY seq")
          .all(),
        historicalEncounters,
      );
      assert.deepEqual(
        target
          .prepare(
            "SELECT seq, agent_id, id, author_kind, author_id, post_id, title, body, created_at FROM habitat_board_sources WHERE agent_id=? ORDER BY seq",
          )
          .all(author),
        authorSources,
      );
      assert.deepEqual(
        target
          .prepare(
            "SELECT entry_id,encounter_kind FROM habitat_board_sources WHERE agent_id=? ORDER BY seq",
          )
          .all(author)
          .map(({ entry_id, encounter_kind }) => [entry_id, encounter_kind]),
        authorSources.map(({ id }) => [id, "authored"]),
      );
    });
  },
);
