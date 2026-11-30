import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { MemoryStore } from "../src/memory/store.mjs";
import { restoreExport } from "../src/memory/migrate.mjs";
import {
  EXPORT_TABLES,
  exportDigest,
  validateExport,
  withExportManifest,
} from "../src/memory/export-format.mjs";
import {
  adoptCreativeIntention,
  listCreativeIntentions,
  saveCreativeIntention,
  setCreativeIntentionState,
} from "../src/memory/creative-intentions.mjs";
import { temp } from "./helpers.mjs";

const role = "agent-0";
const otherRole = "agent-1";
const day = Date.UTC(2026, 10, 30);
const context = (hours = 0) => ({
  writtenIn: "@subject",
  now: day + hours * 3600000,
});
const idea = { title: "午夜咖啡馆", why: "想写一段关于雨天的故事。" };
const draft = "a".repeat(64);
const inspiration = { dreamId: "fixture-story", index: 1 };
const revision = (record) => ({
  id: record.id,
  expectedRevision: record.revision,
});
function addDream(store) {
  store.db
    .prepare(
      `INSERT INTO imaginative_dreams(dream_id,agent_id,run_id,title,narrative,reflection,themes_json,inspirations_json,created_at)
     VALUES(?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      inspiration.dreamId,
      role,
      "fixture-run",
      "午夜咖啡馆",
      "雨沿着门檐落下。",
      "像是一个故事的开头。",
      "[]",
      JSON.stringify([
        { kind: "diary", content: "回想梦里雨声。" },
        { kind: "project", content: idea.why },
        { kind: "project", content: "画一幅咖啡馆速写。" },
      ]),
      new Date(day).toISOString(),
    );
}

test("creative intention replays keep one personal project through a new database connection and preserve works", (t) => {
  const file = path.join(temp(t), "creative.sqlite");
  const initial = new MemoryStore(file);
  t.after(() => initial.close());
  addDream(initial);
  const first = initial.bind(role);
  const initialIdea = saveCreativeIntention(
    first,
    { ...idea, inspiration },
    context(),
  );
  assert.equal(initialIdea.status, "idea");
  assert.deepEqual(first.identity.projects(), []);
  assert.throws(
    () =>
      saveCreativeIntention(
        initial.bind(otherRole),
        { ...idea, inspiration },
        context(),
      ),
    /RECORD_NOT_FOUND/,
  );
  assert.throws(
    () =>
      saveCreativeIntention(
        first,
        { ...idea, inspiration: { ...inspiration, index: 0 } },
        context(),
      ),
    /RECORD_NOT_FOUND/,
  );

  const second = new MemoryStore(file);
  t.after(() => second.close());
  const nextDay = second.bind(role);
  assert.deepEqual(
    saveCreativeIntention(
      nextDay,
      { ...idea, title: "重读后的标题", inspiration },
      context(24),
    ),
    initialIdea,
  );
  const adopted = adoptCreativeIntention(
    nextDay,
    revision(initialIdea),
    context(24),
  );
  assert.equal(adopted.status, "active");
  assert.deepEqual(
    adoptCreativeIntention(first, revision(initialIdea), context(24)),
    adopted,
  );
  assert.equal(first.identity.projects().length, 1);
  assert.throws(
    () =>
      adoptCreativeIntention(
        initial.bind(otherRole),
        revision(initialIdea),
        context(),
      ),
    /RECORD_NOT_FOUND/,
  );
  const work = nextDay.identity.saveProject(
    {
      id: adopted.projectId,
      expectedRevision: 1,
      progress: "写完第一段。",
      files: [draft],
    },
    context(25),
  );
  assert.deepEqual(work.files, [draft]);

  const paused = setCreativeIntentionState(
    first,
    { ...revision(adopted), status: "paused" },
    context(26),
  );
  assert.equal(paused.status, "paused");
  assert.equal(nextDay.identity.project(adopted.projectId).status, "paused");
  assert.throws(
    () =>
      setCreativeIntentionState(
        nextDay,
        { ...revision(adopted), status: "active" },
        context(27),
      ),
    /REVISION_CONFLICT/,
  );
  const resumed = setCreativeIntentionState(
    nextDay,
    { ...revision(paused), status: "active" },
    context(27),
  );
  assert.equal(resumed.status, "active");
  const dropped = setCreativeIntentionState(
    first,
    { ...revision(resumed), status: "abandoned" },
    context(28),
  );
  assert.equal(dropped.status, "abandoned");
  assert.deepEqual(
    adoptCreativeIntention(nextDay, revision(initialIdea), context(29)),
    dropped,
  );
  assert.throws(
    () =>
      setCreativeIntentionState(
        nextDay,
        { ...revision(dropped), status: "active" },
        context(29),
      ),
    /PROJECT_CLOSED/,
  );
  const retained = first.identity.project(adopted.projectId);
  assert.equal(retained.status, "dropped");
  assert.deepEqual(retained.steps, work.steps);
  assert.deepEqual(retained.files, [draft]);
  assert.deepEqual(listCreativeIntentions(nextDay), [dropped]);
});

test("existing projects can be adopted only once; failures do not create projects or advance intent versions", (t) => {
  const store = new MemoryStore(":memory:");
  t.after(() => store.close());
  const memory = store.bind(role);
  const project = memory.identity.saveProject(idea, context());
  const first = saveCreativeIntention(memory, idea, context());
  const second = saveCreativeIntention(
    memory,
    { title: "另一篇", why: idea.why },
    context(),
  );
  const linked = adoptCreativeIntention(
    memory,
    { ...revision(first), projectId: project.id },
    context(1),
  );
  assert.equal(linked.projectId, project.id);
  assert.throws(
    () =>
      adoptCreativeIntention(
        memory,
        { ...revision(second), projectId: project.id },
        context(1),
      ),
    /INVALID_PROJECT/,
  );
  const foreign = store.bind(otherRole).identity.saveProject(idea, context());
  assert.throws(
    () =>
      adoptCreativeIntention(
        memory,
        { ...revision(second), projectId: foreign.id },
        context(1),
      ),
    /RECORD_NOT_FOUND/,
  );
  store.db
    .exec(`CREATE TRIGGER refuse_intention_update BEFORE UPDATE ON creative_intentions
    BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END;`);
  assert.throws(
    () => adoptCreativeIntention(memory, revision(second), context(2)),
    /fixture rollback/,
  );
  assert.equal(memory.identity.projects().length, 1);
  assert.equal(
    listCreativeIntentions(memory).find(({ id }) => id === second.id).revision,
    1,
  );
  store.db.exec("DROP TRIGGER refuse_intention_update");
  memory.identity.saveProject(
    {
      id: project.id,
      expectedRevision: 1,
      status: "done",
      outcome: "创作完成。",
    },
    context(2),
  );
  assert.equal(
    listCreativeIntentions(memory).find(({ id }) => id === first.id).status,
    "completed",
  );
});

test("export restore keeps project links, while missing dream links and legacy formats remain safe", (t) => {
  const source = new MemoryStore(":memory:");
  const recovered = new MemoryStore(":memory:");
  const intactTarget = new MemoryStore(":memory:");
  const legacyTarget = new MemoryStore(":memory:");
  const tamperedTarget = new MemoryStore(":memory:");
  for (const store of [
    source,
    recovered,
    intactTarget,
    legacyTarget,
    tamperedTarget,
  ])
    t.after(() => store.close());
  addDream(source);
  const memory = source.bind(role);
  const record = saveCreativeIntention(
    memory,
    { ...idea, inspiration },
    context(),
  );
  const active = adoptCreativeIntention(memory, revision(record), context(1));
  const unadopted = saveCreativeIntention(
    memory,
    { ...idea, title: "第二个灵感", inspiration: { ...inspiration, index: 2 } },
    context(),
  );
  const intact = intactTarget.bind(role);
  restoreExport(intact, memory.export());
  assert.deepEqual(
    saveCreativeIntention(intact, { ...idea, inspiration }, context(2)),
    active,
  );
  assert.equal(intact.identity.projects().length, 1);
  source.db
    .prepare("DELETE FROM imaginative_dreams WHERE dream_id=?")
    .run(inspiration.dreamId);
  assert.throws(
    () =>
      saveCreativeIntention(
        memory,
        { ...idea, inspiration: { ...inspiration, dreamId: "missing-story" } },
        context(1),
      ),
    /RECORD_NOT_FOUND/,
  );
  const newProject = adoptCreativeIntention(
    memory,
    revision(unadopted),
    context(1),
  );
  assert.equal(newProject.status, "active");
  assert.equal(newProject.inspiration, undefined);
  assert.equal(newProject.inspirationAvailable, false);
  const savedWork = memory.identity.project(newProject.projectId);
  assert.equal(savedWork.title, unadopted.title);
  assert.equal(savedWork.why, unadopted.why);
  assert.equal(savedWork.next, "");
  assert.deepEqual(savedWork.steps, []);
  const portable = memory.export();
  validateExport(portable);
  restoreExport(recovered.bind(role), portable);
  const restored = recovered.bind(role);
  const reread = adoptCreativeIntention(restored, revision(record), context(2));
  assert.equal(reread.projectId, active.projectId);
  assert.equal(reread.inspiration, undefined);
  assert.equal(reread.inspirationAvailable, false);
  assert.equal(restored.identity.project(active.projectId).title, idea.title);

  const tampered = structuredClone(portable);
  tampered.tables.projects.length = 0;
  assert.throws(
    () =>
      restoreExport(
        tamperedTarget.bind(role),
        withExportManifest(tampered, tampered.tables),
      ),
    /EXPORT_INTEGRITY_FAILED/,
  );
  assert.deepEqual(listCreativeIntentions(tamperedTarget.bind(role)), []);

  const legacy = structuredClone(portable);
  delete legacy.tables.creative_intentions;
  delete legacy.manifest.counts.creative_intentions;
  const digest = exportDigest(legacy);
  for (const name of EXPORT_TABLES.filter((name) =>
    Object.hasOwn(legacy.tables, name),
  )) {
    digest.update(name + "\n");
    for (const row of legacy.tables[name])
      digest.update(JSON.stringify(row) + "\n");
  }
  legacy.manifest.sha256 = digest.digest("hex");
  restoreExport(legacyTarget.bind(role), legacy);
  assert.deepEqual(listCreativeIntentions(legacyTarget.bind(role)), []);
  assert.equal(
    legacyTarget.bind(role).identity.project(active.projectId).title,
    idea.title,
  );
});

test("parking and restoring an unadopted idea keeps adoption explicit", (t) => {
  const before = new MemoryStore(":memory:");
  const after = new MemoryStore(":memory:");
  t.after(() => {
    before.close();
    after.close();
  });
  const memory = before.bind(role);
  const saved = saveCreativeIntention(memory, idea, context());
  const paused = setCreativeIntentionState(
    memory,
    { ...revision(saved), status: "paused" },
    context(1),
  );
  assert.equal(paused.status, "paused");
  assert.equal(paused.projectId, undefined);
  assert.throws(
    () => adoptCreativeIntention(memory, revision(paused), context(2)),
    /PROJECT_CLOSED/,
  );
  assert.deepEqual(memory.identity.projects(), []);

  const restored = after.bind(role);
  restoreExport(restored, memory.export());
  assert.deepEqual(listCreativeIntentions(restored), [paused]);
  const resumed = setCreativeIntentionState(
    restored,
    { ...revision(paused), status: "active" },
    context(2),
  );
  assert.equal(resumed.status, "idea");
  assert.equal(resumed.projectId, undefined);
  assert.deepEqual(restored.identity.projects(), []);
  const adopted = adoptCreativeIntention(
    restored,
    revision(resumed),
    context(3),
  );
  assert.equal(adopted.status, "active");
  assert.equal(adopted.projectId, restored.identity.projects()[0].id);
});
