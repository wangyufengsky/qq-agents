import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  importGardenHistory,
  gardenHistorySchema,
  recordGardenFact,
} from "../src/gaia/garden-history.mjs";
import { GaiaLife } from "../src/gaia/life.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import {
  createWorldIntention,
  reviseWorldIntention,
} from "../src/memory/world-intentions.mjs";

const agent = { id: "agent-a" };

function fixture(t, options) {
  const dir = mkdtempSync(path.join(tmpdir(), "gaia-life-test-"));
  const worldId = randomUUID();
  const file = path.join(dir, "memory.sqlite");
  const world = { db: new DatabaseSync(":memory:") };
  world.db.exec(`
    CREATE TABLE world(id TEXT PRIMARY KEY,paused INTEGER,logical_ms INTEGER);
    CREATE TABLE events(seq INTEGER PRIMARY KEY,type TEXT,entity_id TEXT,place_id TEXT,cause_seq INTEGER,request_id TEXT,payload TEXT,at_ms INTEGER,rule TEXT);
  `);
  world.db.prepare("INSERT INTO world VALUES(?,0,0)").run(worldId);
  world.db.exec(gardenHistorySchema);
  const context = {
    now: 100_000,
    generation: "fixture-generation",
    view: {
      avatar: { id: "avatar-own" },
      place: { id: "garden" },
      entities: [{ id: "plant" }, { id: "garden-plant:plant-a" }],
    },
  };
  const runtime = {
    closed: false,
    config: {
      gaia: { lifeEnabled: true, avatarRoles: [agent.id] },
    },
    memory: new MemoryStore(file),
    home: { generation: () => context.generation },
    now: () => context.now,
    gaia: {
      boundWorld: () => world,
      observeFor: () => context.view,
      visibleEventsFor(_agent, after, limit) {
        const place = context.view.place.id;
        const visible = new Set([
          context.view.avatar.id,
          ...context.view.entities.map(({ id }) => id),
        ]);
        const page = world.db
          .prepare(
            "SELECT seq,type,entity_id AS entityId,place_id AS placeId,cause_seq AS causeSeq FROM events WHERE seq>? ORDER BY seq LIMIT ?",
          )
          .all(after, limit);
        return {
          events: page.filter(
            ({ entityId, placeId }) =>
              placeId === place && (!entityId || visible.has(entityId)),
          ),
          nextAfter: page.at(-1)?.seq ?? after,
        };
      },
    },
  };
  t.after(() => {
    world.db.close();
    runtime.memory.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    runtime,
    context,
    worldId,
    world,
    life: new GaiaLife(runtime, options),
    state: () => runtime.memory.bind(agent.id).state("@gaia-life"),
    restart() {
      runtime.memory.close();
      runtime.memory = new MemoryStore(file);
      return new GaiaLife(runtime, options);
    },
    event(
      type,
      {
        entity = "plant",
        place = "garden",
        cause = null,
        request = null,
        payload = {},
      } = {},
    ) {
      return Number(
        world.db
          .prepare(
            "INSERT INTO events(type,entity_id,place_id,cause_seq,request_id,payload) VALUES(?,?,?,?,?,?)",
          )
          .run(type, entity, place, cause, request, JSON.stringify(payload))
          .lastInsertRowid,
      );
    },
    garden(type, { plant = "plant-a", clock = 100, actor = null } = {}) {
      return recordGardenFact(world.db, {
        type,
        clock,
        plants: plant ? [{ plantId: plant }] : [],
        actor: actor ? { kind: "agent", id: actor } : undefined,
        source: "synthetic",
        detail: { text: "private fixture text" },
      });
    },
  };
}

const next = (life) => life.next(agent)?.id;

test("Life starts at committed heads without replaying historical facts", (t) => {
  const f = fixture(t);
  f.event("plant.grew");
  f.garden("mature");
  const worldSeq = f.world.db
    .prepare("SELECT max(seq) AS seq FROM events")
    .get().seq;
  f.life.tick(agent);
  assert.equal(next(f.life), undefined);
  assert.equal(f.state().worldSeq, worldSeq);
  assert.equal(f.state().gardenSeq, 0);

  const newer = f.event("plant.grew", {
    payload: { body: "private fixture text" },
  });
  f.life.tick(agent);
  const offer = f.life.begin(agent, next(f.life));
  assert.deepEqual(offer.sourceRefs, [
    { source: "world", seq: newer, type: "plant.grew" },
  ]);
  assert.equal(JSON.stringify(offer).includes("private fixture text"), false);
  assert.equal(f.life.begin(agent, offer.id), undefined);
});

test("Life cursors advance across hidden facts and coalesce repeated events for a visible object", (t) => {
  const f = fixture(t);
  f.life.tick(agent);
  f.event("plant.grew", { place: "room:private" });
  f.event("plant.grew", { entity: "plant-not-visible" });
  f.event("activity.completed", { entity: "avatar-neighbor" });
  f.garden("private_gift");
  f.garden("mature", { plant: "plant-hidden" });
  f.garden("mature", { clock: null });
  f.event("plant.grew");
  const latest = f.event("plant.grew");
  f.life.tick(agent);
  assert.equal(f.state().worldSeq, latest);
  assert.equal(f.state().gardenSeq, 0);
  assert.equal(f.state().queue.length, 1);
  const event = f.life.begin(agent, next(f.life));
  assert.equal(event.sourceRefs[0].seq, latest);
  assert.equal(event.sourceRefs[0].source, "world");
});

test("Life matches actual role intentions, rechecks pause, and keeps goal text out of prompts", (t) => {
  const f = fixture(t);
  const memory = f.runtime.memory.bind(agent.id);
  const intent = createWorldIntention(
    memory,
    f.worldId,
    {
      goal: "private fixture intention",
      eventType: "plant.moisture-set",
      entityId: "plant",
    },
    f.context.now,
  );
  f.life.tick(agent);
  f.event("plant.moisture-set");
  f.life.tick(agent);
  const item = f.life.begin(agent, next(f.life));
  assert.deepEqual(item.intentIds, [intent.id]);
  assert.equal(JSON.stringify(item).includes(intent.goal), false);
  assert.equal(f.life.current(agent, item.id), true);
  reviseWorldIntention(
    memory,
    f.worldId,
    intent.id,
    intent.revision,
    (prior) => ({ ...prior, status: "paused" }),
    f.context.now,
  );
  assert.equal(f.life.current(agent, item.id), false);
});

test("Life rechecks position at reservation and immediately before input submits", (t) => {
  const f = fixture(t);
  f.life.tick(agent);
  f.garden("mature");
  f.life.tick(agent);
  const id = next(f.life);
  assert.ok(id);
  f.context.view.place.id = "hall";
  assert.equal(f.life.begin(agent, id), undefined);
  f.context.view.place.id = "garden";
  f.garden("mature");
  f.life.tick(agent);
  const ready = f.life.begin(agent, next(f.life));
  assert.equal(ready.sourceRefs[0].source, "world");
  assert.equal(ready.sourceRefs[0].type, "garden.fact");
  f.context.view.place.id = "hall";
  assert.equal(f.life.current(agent, ready.id), false);
  f.context.view.place.id = "garden";
  f.runtime.config.gaia.lifeEnabled = false;
  assert.equal(f.life.current(agent, ready.id), false);
});

test("Life persists candidate and cursor atomically if the write fails mid-poll", (t) => {
  const f = fixture(t);
  f.life.tick(agent);
  const seq = f.event("plant.grew");
  f.runtime.memory.db.exec(`
    CREATE TEMP TRIGGER fail_life BEFORE INSERT ON runtime WHEN NEW.conversation='@gaia-life'
    BEGIN SELECT RAISE(ABORT,'synthetic'); END
  `);
  assert.throws(() => f.life.tick(agent), /synthetic/);
  assert.equal(f.state().worldSeq, 0);
  assert.equal(next(f.life), undefined);
  f.runtime.memory.db.exec("DROP TRIGGER fail_life");
  f.life.tick(agent);
  assert.equal(f.state().worldSeq, seq);
  assert.ok(next(f.life));
});

test("Life retries only proven unsent work with backoff and lets one confirmed ack win", (t) => {
  const f = fixture(t);
  f.life.tick(agent);
  f.event("activity.completed", {
    entity: "avatar-own",
    cause: 100,
    payload: { activityId: "activity-placeholder" },
  });
  f.life.tick(agent);
  const first = f.life.begin(agent, next(f.life));
  assert.equal(
    f.life.finish(agent.id, first.id, "turn-first", "not-submitted"),
    true,
  );
  assert.equal(next(f.life), undefined);
  f.context.now += 30_000;
  const retry = next(f.life);
  assert.ok(retry);
  assert.notEqual(retry, first.id);
  assert.ok(f.life.begin(agent, retry));
  assert.equal(f.life.finish(agent.id, retry, "turn-second", "unknown"), true);
  assert.equal(f.life.submitted(agent.id, retry, "wrong-turn"), false);
  assert.equal(f.life.submitted(agent.id, retry, "turn-second"), true);
  assert.equal(f.life.submitted(agent.id, retry, "turn-second"), false);
  assert.equal(
    f.life.finish(agent.id, retry, "turn-second", "not-submitted"),
    false,
  );
  f.context.now += 360_000;
  f.life.tick(agent);
  assert.equal(next(f.life), undefined);
});

test("Life restart preserves queued opportunities but never repeats a reserved dispatch", (t) => {
  const f = fixture(t);
  f.life.tick(agent);
  f.event("plant.grew");
  f.life.tick(agent);
  const queued = next(f.life);
  const first = f.restart();
  first.tick(agent);
  assert.equal(next(first), queued);
  assert.ok(first.begin(agent, queued));
  const second = f.restart();
  f.context.now += 120_000;
  second.tick(agent);
  assert.equal(next(second), undefined);
  assert.equal(
    f.state().queue.find(({ id }) => id === queued).status,
    "unknown",
  );
  f.event("plant.grew");
  second.tick(agent);
  assert.equal(next(second), undefined);
  f.garden("mature");
  second.tick(agent);
  assert.ok(next(second));
  assert.notEqual(next(second), queued);
  f.context.generation = "new-generation";
  second.tick(agent);
  assert.equal(next(second), undefined);
});

test("Life rechecks the audience of an opt-in public or participant event", (t) => {
  let participant = true;
  const f = fixture(t, {
    eventAudience: (_, __, event) =>
      participant && event.type === "community.activity-completed",
  });
  f.life.tick(agent);
  f.event("community.activity-completed", {
    entity: null,
    payload: { body: "private fixture text" },
  });
  f.life.tick(agent);
  const offer = f.life.begin(agent, next(f.life));
  assert.equal(offer.sourceRefs[0].type, "community.activity-completed");
  assert.equal(JSON.stringify(offer).includes("private fixture text"), false);
  participant = false;
  assert.equal(f.life.current(agent, offer.id), false);
});

test("a frozen garden backlog and new world events progress together after the old tables are retired", (t) => {
  const f = fixture(t);
  f.life.tick(agent);
  const source = new DatabaseSync(":memory:");
  t.after(() => source.close());
  source.exec(
    "CREATE TABLE garden_facts(id INTEGER PRIMARY KEY,type TEXT,clock REAL,plants TEXT,actor_kind TEXT,actor_id TEXT,source TEXT,detail TEXT,unique_key TEXT)",
  );
  const write = source.prepare(
    "INSERT INTO garden_facts(type,clock,plants,source,detail) VALUES(?,10,'[]','action','{}')",
  );
  for (let i = 0; i < 52; i++) write.run("private_gift");
  write.run("mature");
  importGardenHistory(source, f.world.db);
  source.exec("DROP TABLE garden_facts");
  const live = f.event("plant.grew");
  f.life.tick(agent);
  assert.equal(f.state().gardenSeq, 48);
  assert.equal(f.state().worldSeq, live);
  assert.deepEqual(
    f.state().queue.map((item) => item.source),
    [{ source: "world", seq: live, type: "plant.grew" }],
  );
  f.life.tick(agent);
  assert.equal(f.state().gardenSeq, 53);
  assert.ok(
    f
      .state()
      .queue.some(
        (item) => item.source.source === "garden" && item.source.seq === 53,
      ),
  );
  f.garden("water", { actor: agent.id });
  f.life.tick(agent);
  assert.equal(f.state().gardenSeq, 53);
  assert.ok(f.state().worldSeq > live);
});

for (const oldType of ["plant.grew", "plant.growth-blocked"]) {
  test(`Life preserves persisted ${oldType} conditions for the adopted pot`, (t) => {
    const f = fixture(t);
    f.context.view.entities = [
      { id: "plant", kind: "potted-plant" },
      { id: "garden-plant:plant-a", kind: "garden-plant" },
    ];
    const memory = f.runtime.memory.bind(agent.id);
    const currentType = "ecology." + oldType;
    const create = (eventType, entityId, worldId = f.worldId) =>
      createWorldIntention(
        memory,
        worldId,
        { goal: "fixture intention", eventType, ...(entityId && { entityId }) },
        f.context.now,
      );
    const legacy = create(oldType, "plant");
    const global = create(oldType);
    const modern = create(currentType, "plant");
    create(oldType, "garden-plant:plant-a");
    create(oldType, "plant", randomUUID());
    const linked = create(oldType, "plant");
    reviseWorldIntention(
      memory,
      f.worldId,
      linked.id,
      linked.revision,
      (prior) => ({
        ...prior,
        action: { requestId: "different-care", status: "succeeded" },
      }),
      f.context.now,
    );
    const paused = create(oldType, "plant");
    reviseWorldIntention(
      memory,
      f.worldId,
      paused.id,
      paused.revision,
      (prior) => ({ ...prior, status: "paused" }),
      f.context.now,
    );
    const life = f.restart();
    life.tick(agent);
    const unrelated = f.event(currentType, { entity: "garden-plant:plant-a" });
    const adopted = f.event(currentType);
    life.tick(agent);
    const queue = f.state().queue;
    assert.equal(
      queue.find(({ source }) => source.seq === unrelated).priority,
      1,
    );
    const candidate = queue.find(({ source }) => source.seq === adopted);
    const offer = life.begin(agent, candidate.id);
    assert.deepEqual(
      new Set(offer.intentIds),
      new Set([legacy.id, global.id, modern.id]),
    );
    assert.deepEqual(offer.sourceRefs, [
      { source: "world", seq: adopted, type: currentType },
    ]);
  });
}
