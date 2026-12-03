import assert from "node:assert/strict";
import test from "node:test";
import { WorldProposalInbox } from "../src/core/world-proposal-inbox.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { seedGenesisPlant } from "./fixtures/gaia-genesis-plant.mjs";
import { config, context, fixture } from "./helpers.mjs";

function setup(t) {
  const cfg = config(2),
    id = "agent-0";
  cfg.gaia = { avatarRoles: [id] };
  for (const agent of cfg.agents) {
    Object.assign(agent.subject, { enabled: true, inboxEnabled: true });
    agent.home.enabled = true;
    agent.tools.push(...GAIA_TOOLS);
  }
  let now = Date.now();
  const { runtime } = fixture(t, { cfg, clock: () => new Date(now) });
  runtime.initializeRuntime();
  const world = runtime.gaia.worldFor(id);
  const a = runtime.agent(id),
    source = context(runtime, id, "private:30000"),
    subject = context(runtime, id, "@subject");
  subject.allowedTools = runtime.toolsFor(a, "@subject");
  runtime.running.set(id + "|@subject", subject);
  t.after(() => runtime.running.delete(id + "|@subject"));
  const inbox = runtime.subjectInbox,
    store = inbox.worldProposals;
  const move = {
    action: "move",
    target: "living",
    expectedVersion: world.observe(id).avatar.version,
  };
  const submit = (requestId, parameters = move) =>
    inbox.submit(source, {
      requestId,
      proposal: { kind: "world-action", tool: "gaia_act", parameters },
    });
  const decide = (item, action, reason, expectedRevision = item.revision) =>
    inbox.decide(subject, { id: item.id, action, reason, expectedRevision });
  return {
    runtime,
    world,
    a,
    source,
    subject,
    inbox,
    store,
    move,
    submit,
    decide,
    advance: (ms) => {
      now += ms;
    },
  };
}

test("a paused source keeps its review, revisions protect a decision, and a refusal goes only to its origin", async (t) => {
  const {
    runtime,
    a,
    source,
    subject,
    inbox,
    store,
    move,
    submit,
    decide,
    world,
  } = setup(t);
  const item = submit("decline");
  const memory = runtime.memory.bind(a.id);
  memory.setState(source.conversation, { paused: true });
  assert.equal(inbox.offer(subject, a), null);
  await assert.rejects(
    decide(item, "accept", "可以"),
    /AGENT_PAUSED_OR_EXPIRED/,
  );
  memory.setState(source.conversation, { paused: false });
  assert.ok(inbox.offer(subject, a).items.some((v) => v.id === item.id));
  await assert.rejects(decide(item, "accept", " "), /INVALID_REQUEST/);
  await assert.rejects(decide(item, "dismiss", "稍后", 2), /REVISION_CONFLICT/);
  const initial = world.observe(a.id).place.id;
  const refused = await decide(item, "dismiss", "我想先整理花圃");
  assert.equal(refused.status, "dismissed");
  assert.equal(refused.currentState.place.placeId, initial);
  assert.equal(world.observe(a.id).place.id, initial);
  assert.deepEqual(store.feedbackSources(a), [source.conversation]);
  const rebuilt = new WorldProposalInbox(runtime);
  assert.equal(
    rebuilt.lookup(source, a, item.id).items[0].reason,
    refused.reason,
  );
  assert.equal(submit("decline").duplicate, true);
  assert.throws(
    () => submit("decline", { ...move, target: "hall" }),
    /IDEMPOTENCY_CONFLICT/,
  );
  assert.throws(
    () => rebuilt.lookup(context(runtime, a.id, "group:20000"), a, item.id),
    /RECORD_NOT_FOUND/,
  );
  const other = runtime.agent("agent-1");
  assert.throws(
    () =>
      rebuilt.lookup(
        context(runtime, other.id, source.conversation),
        other,
        item.id,
      ),
    /RECORD_NOT_FOUND/,
  );
  rebuilt.delivered(a, source.conversation, [{ id: item.id, revision: 1 }]);
  assert.equal(rebuilt.feedbackSources(a).length, 1);
  rebuilt.delivered(a, source.conversation, [refused]);
  assert.equal(store.feedbackSources(a).length, 0);
});

test("an approved action interrupted after native commit reconciles without moving again", async (t) => {
  const { runtime, a, subject, source, store, submit, world, decide } =
    setup(t);
  const item = submit("recover");
  const original = store.byId(a, item.id);
  const done = await decide(item, "accept", "去客厅");
  assert.equal(done.status, "executed");
  assert.equal(done.committedPlace.placeId, "living");
  const moves = () =>
    world.events().filter(({ type }) => type === "avatar.moved").length;
  const count = moves();
  // Recreate the persisted crash boundary after the native commit but before inbox settlement.
  store.db
    .prepare(
      "UPDATE habitat_world_proposals SET status='executing', revision=2, proposal=?, receipt=NULL,decided_at=NULL,review_at=? WHERE id=?",
    )
    .run(original.proposal, runtime.now(), item.id);
  const reopened = new WorldProposalInbox(runtime);
  const decision = {
    id: item.id,
    expectedRevision: 2,
    action: "accept",
    reason: "重查",
  };
  const results = await Promise.all([
    reopened.decide(subject, a, decision),
    reopened.decide(subject, a, decision),
  ]);
  assert.equal(results[0].status, "executed");
  assert.deepEqual(results[0], results[1]);
  assert.equal(results[0].reason, "去客厅");
  assert.equal(
    reopened.lookup(source, a, item.id).items[0].worldEventSeq,
    done.worldEventSeq,
  );
  assert.equal(moves(), count);
});

test("native care completion produces a second durable receipt on the same proposal", async (t) => {
  const { a, source, world, submit, decide, store, advance } = setup(t);
  seedGenesisPlant(world);
  const parameters = world
    .observe(a.id)
    .availableActions.find(({ action }) => action === "start-care");
  const item = submit("care", parameters);
  const started = await decide(item, "accept", "一起照看");
  assert.equal(started.status, "running");
  store.delivered(a, source.conversation, [started]);
  advance(2000);
  store.pollRunning(a);
  assert.deepEqual(store.feedbackSources(a), []);
  world.advance();
  store.pollRunning(a);
  assert.deepEqual(store.feedbackSources(a), [source.conversation]);
  const complete = store.lookup(source, a, item.id).items[0];
  assert.equal(complete.status, "executed");
  assert.ok(complete.revision > started.revision);
  store.delivered(a, source.conversation, [started]);
  assert.equal(store.feedbackSources(a).length, 1);
  store.delivered(a, source.conversation, [complete]);
  assert.equal(store.feedbackSources(a).length, 0);
});
