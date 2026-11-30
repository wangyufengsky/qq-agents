import test from "node:test";
import assert from "node:assert/strict";
import { cognitionEvidenceLineage } from "../src/dream/lineage.mjs";
import { allDreamSources, dreamSources } from "../src/dream/source-filter.mjs";
import { fixture } from "./helpers.mjs";

const agentId = "agent-0";
const conversation = "group:20000";
const body = "今天有点忙";

function setup(t) {
  const { runtime, store } = fixture(t);
  const memory = store.bind(agentId);
  const sources = dreamSources(
    runtime,
    { agentId, conversation },
    allDreamSources,
  );
  const event = (dedupe, extra) =>
    memory.append({
      dedupe,
      kind: "message.received",
      conversation,
      body,
      ...extra,
    });
  const diary = (title, evidence = []) =>
    memory.diaryWrite({ title, body, evidence }, "ai-diary", { conversation });
  return { store, memory, sources, event, diary, runtime };
}

const reference = ({ id, type, revision = 0 }) => ({
  source_id: id,
  source_type: type,
  source_revision: revision,
});

const ev = ({ id }) => ({ id, type: "event" });
const note = ({ id }, revision = 1) => ({ id, type: "diary", revision });
const lineage = (sources, ...refs) =>
  cognitionEvidenceLineage(sources, refs.map(reference));

test("three cited diaries group with the original quotation and retain their frozen revisions", (t) => {
  const { memory, sources, event, diary } = setup(t);
  const original = event("original");
  const independent = event("independent");
  const copy = event("explicit copy", {
    kind: "voice.transcript",
    payload: { sourceEventId: original.id },
  });
  const a = diary("复述甲", [original.id]);
  const b = diary("复述乙", [copy.id]);
  const c = diary("复述丙", [a.id]);
  memory.diaryRevise({
    id: a.id,
    expectedRevision: 1,
    title: "新版",
    body,
    evidence: [independent.id],
  });

  const direct = [ev(original), note(a), note(b), note(c)];
  assert.deepEqual(lineage(sources, ...direct, ev(independent)), {
    groups: [
      { root: ev(original), evidence: direct },
      { root: ev(independent), evidence: [ev(independent)] },
    ],
    mixed: [],
    partial: [],
    unresolved: [],
  });
  assert.deepEqual(lineage(sources, note(a, 2)).groups, [
    { root: ev(independent), evidence: [note(a, 2)] },
  ]);
  assert.equal(sources.read(a.id, 1).revision, 1);
});

test("legacy, context-only and mixed references distinguish unknown and multiple roots", (t) => {
  const { sources, event, diary, runtime, store } = setup(t);
  const a = event("a");
  const b = event("b");
  const legacy = diary("旧日记");
  const unknown = diary("部分来源未知", [a.id]);
  store.db
    .prepare(
      "UPDATE diary_revisions SET metadata=json_insert(metadata,'$.evidence[#]','context:group:20000') WHERE id=?",
    )
    .run(unknown.id);
  const mixed = diary("引用多条", [a.id, b.id]);
  assert.ok(sources.read(legacy.id, 1));
  assert.deepEqual(
    lineage(
      sources,
      ev(a),
      note(legacy),
      note(unknown),
      note(mixed),
      note(mixed, 0),
    ),
    {
      groups: [{ root: ev(a), evidence: [ev(a)] }],
      mixed: [{ evidence: note(mixed), roots: [ev(a), ev(b)] }],
      unresolved: [note(legacy)],
      partial: [{ evidence: note(unknown), roots: [ev(a)] }],
    },
  );
  const limited = dreamSources(
    runtime,
    { agentId, conversation },
    {
      ...allDreamSources,
      events: a.seq,
    },
  );
  assert.ok(limited.read(mixed.id, 1));
  assert.deepEqual(lineage(limited, note(mixed)).partial, [
    { evidence: note(mixed), roots: [ev(a)] },
  ]);
});

test("recall, cross-role references and protected source branches expose no roots", (t) => {
  const { sources, event, diary, store } = setup(t);
  const original = event("original");
  const independent = event("independent");
  const derived = diary("双源引用", [original.id, independent.id]);
  const protectedEvent = event("protected", {
    payload: { protectedOperations: true },
  });
  const protectedDiary = diary("含受保护材料", [
    protectedEvent.id,
    independent.id,
  ]);
  const other = store.bind("agent-1").append({
    dedupe: "other-role",
    kind: "message.received",
    conversation,
    body,
  });

  event("recall", {
    kind: "action.confirmed",
    status: "confirmed",
    payload: { actionKind: "recall", recalledEventId: original.id },
  });
  assert.equal(sources.read(derived.id, 1), null);
  assert.deepEqual(
    lineage(
      sources,
      ev(original),
      ev(other),
      note(derived),
      note(protectedDiary),
    ),
    { groups: [], mixed: [], partial: [], unresolved: [] },
  );
});

test("a bounded projection keeps confirmed roots without claiming completeness", (t) => {
  const { sources, event, diary } = setup(t);
  const originals = Array.from({ length: 13 }, (_, i) => event("root-" + i));
  const cited = diary(
    "引用多条",
    originals.map(({ id }) => id),
  );
  assert.deepEqual(lineage(sources, note(cited)), {
    groups: [],
    mixed: [],
    partial: [{ evidence: note(cited), roots: originals.slice(0, 12).map(ev) }],
    unresolved: [],
  });
});

test("a correction attests its current claim without attributing its prior targets", (t) => {
  const { memory, sources, event } = setup(t);
  const current = event("current correction");
  const prior = event("prior target");
  const correction = memory.corrections.create(
    {
      personId: "30000",
      kind: "clarification",
      scope: "claim",
      oldBelief: "先前",
      current: "现在",
      targets: [{ type: "event", id: prior.id }],
    },
    { ...current, conversation },
    { assert() {} },
    new Date().toISOString(),
  );
  assert.ok(correction.targets.some(({ id }) => id === prior.id));
  const evidence = { id: correction.id, type: "correction" };
  assert.deepEqual(lineage(sources, ev(prior), evidence), {
    groups: [{ root: ev(prior), evidence: [ev(prior)] }],
    mixed: [],
    partial: [{ evidence, roots: [ev(current)] }],
    unresolved: [],
  });
  assert.deepEqual(
    cognitionEvidenceLineage(sources, [reference(evidence)], {
      allowRoot: (root) => root.id !== current.id,
    }),
    { groups: [], mixed: [], partial: [], unresolved: [evidence] },
  );
});

test("root filtering retains allowed sources without sharing the withheld IDs", (t) => {
  const { sources, event, diary } = setup(t);
  const a = event("allowed");
  const b = event("withheld");
  const cited = note(diary("引用两条", [a.id, b.id]));
  assert.deepEqual(
    cognitionEvidenceLineage(sources, [reference(cited)], {
      allowRoot: (root) => root.id !== b.id,
    }),
    {
      groups: [],
      mixed: [],
      partial: [{ evidence: cited, roots: [ev(a)] }],
      unresolved: [],
    },
  );
});
