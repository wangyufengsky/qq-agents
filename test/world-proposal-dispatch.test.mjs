import assert from "node:assert/strict";
import test from "node:test";
import {
  requestWorldProposalDispatch,
  dispatchWorldProposalFeedback,
  SUBJECT_SOURCE_FEEDBACK_WAKE,
} from "../src/core/world-proposal-dispatch.mjs";
import { DESKTOP_CONVERSATION } from "../src/home/desktop-decision.mjs";
import { DesktopTurnQueue } from "../src/home/desktop-turn-queue.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, fixture, settle } from "./helpers.mjs";

const source = "group:20000";
const other = "group:20001";
const id = "agent-0";

function setup(t, run = async () => {}) {
  const cfg = config(1);
  Object.assign(cfg.agents[0].subject, { enabled: true, inboxEnabled: true });
  let now = Date.now();
  const f = fixture(t, { cfg, run, clock: () => new Date(now) });
  const runtime = f.runtime;
  const agent = runtime.agent(id);
  const memory = f.store.bind(id);
  return { runtime, agent, memory, advance: (ms) => (now += ms) };
}

test("a ready world review resumes when the role's active conversation finalizes", async (t) => {
  const admitted = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = setup(t, async ({ conversation }) => {
    if (conversation === other) {
      admitted.resolve();
      await release.promise;
    }
  });
  t.after(release.resolve);
  const { runtime } = f;
  let proposed = false;
  Object.assign(runtime.subjectInbox.worldProposals, {
    pending: () => (proposed ? [{}] : []),
    feedbackSources: () => [],
  });
  const dispatch = runtime.subjectInbox.dispatch.bind(runtime.subjectInbox);
  let attempts = 0;
  runtime.subjectInbox.dispatch = (agent) => {
    if (!proposed) return dispatch(agent);
    assert.equal(runtime.running.size, 0);
    attempts++;
    proposed = false;
    return true;
  };
  const ordinary = runtime.wake(id, other);
  await admitted.promise;
  proposed = true;
  requestWorldProposalDispatch(runtime, id);
  await settle(runtime);
  assert.equal(attempts, 0);
  release.resolve();
  await ordinary;
  await new Promise(setImmediate);
  assert.equal(attempts, 1);
});

test("an unseen source receipt uses the ordinary conversation queue, with no synthetic inbound event", async (t) => {
  const prompts = [];
  const f = setup(t, async ({ prompt, callTool }) => {
    prompts.push(prompt);
    await assert.rejects(
      callTool("qq_send", {
        text: "模型可读回执，但本轮没有新的发言额度。",
        requestId: "feedback-with-exhausted-chat-budget",
      }),
      /REPLY_BURST_LIMIT/,
    );
  });
  const { runtime, agent, memory } = f;
  let awaiting = true;
  Object.assign(runtime.subjectInbox.worldProposals, {
    pending: () => [],
    feedbackSources: () => (awaiting ? [source] : []),
  });
  memory.setState(source, { paused: true });
  assert.equal(dispatchWorldProposalFeedback(runtime, agent), false);
  assert.equal(prompts.length, 0);
  const quota = agent.maxConsecutiveSends ?? agent.maxSendsPerTurn;
  memory.setState(source, { replyBatchSends: quota });
  requestWorldProposalDispatch(runtime, id);
  requestWorldProposalDispatch(runtime, id);
  await new Promise(setImmediate);
  await settle(runtime);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /subject-inbox-feedback/);
  assert.equal(memory.state(source).lastReceivedSeq, undefined);
  assert.equal(memory.state(source).replyInputSeq ?? 0, 0);
  assert.equal(memory.state(source).replyBatchSends, quota);
  assert.equal(runtime.transports.get(agent.connectionId).sent.length, 0);
  const attempts = () => prompts.length;
  assert.equal(dispatchWorldProposalFeedback(runtime, agent), false);
  assert.equal(attempts(), 1);
  awaiting = false;
  f.advance(31_000);
  assert.equal(dispatchWorldProposalFeedback(runtime, agent), false);
  assert.equal(attempts(), 1);
});

test("desktop feedback leaves the pending receipt alone while away and uses the current visit on return", (t) => {
  const { runtime, agent } = setup(t);
  runtime.config.desktopHome.enabled = true;
  let visit;
  const sent = [];
  runtime.desktopVisits.proposalFeedbackVisit = () => visit;
  runtime.desktopVisits.requestProposalFeedback = () => {
    sent.push(visit);
    return true;
  };
  Object.assign(runtime.subjectInbox.worldProposals, {
    feedbackSources: () => [DESKTOP_CONVERSATION],
  });
  assert.equal(dispatchWorldProposalFeedback(runtime, agent), false);
  visit = "visit-1";
  assert.equal(dispatchWorldProposalFeedback(runtime, agent), true);
  assert.equal(dispatchWorldProposalFeedback(runtime, agent), false);
  visit = undefined;
  assert.equal(dispatchWorldProposalFeedback(runtime, agent), false);
  visit = "visit-2";
  assert.equal(dispatchWorldProposalFeedback(runtime, agent), true);
  assert.deepEqual(sent, ["visit-1", "visit-2"]);
});

test("desktop queue coalesces receipt wakes without treating failed input as read", () => {
  const queue = new DesktopTurnQueue();
  const event = { kind: SUBJECT_SOURCE_FEEDBACK_WAKE };
  assert.equal(queue.enqueue(id, event), false);
  const first = queue.enter(id);
  queue.enqueue(id, event, first);
  queue.enqueue(id, event, first);
  const turn = queue.take(id);
  assert.deepEqual(turn.events, [event]);
  assert.equal(queue.quota().remaining, 6);
  queue.finish(turn, { submitted: false });
  assert.equal(queue.take(id), undefined);
  queue.leave(id);
  const second = queue.enter(id);
  assert.equal(queue.enqueue(id, event, first), false);
  assert.equal(queue.enqueue(id, event, second), true);
  assert.deepEqual(queue.take(id).events, [event]);
});

test("a group world proposal wakes the same subject, executes, and returns the result to its group unaided", async (t) => {
  const cfg = config(1);
  cfg.gaia = { avatarRoles: [id] };
  const [agent] = cfg.agents;
  agent.home.enabled = true;
  Object.assign(agent.subject, { enabled: true, inboxEnabled: true });
  agent.tools.push(...GAIA_TOOLS);
  const prompted = [];
  let submitted, decided;
  const f = fixture(t, {
    cfg,
    run: async ({ conversation, prompt, callTool }) => {
      prompted.push({ conversation, prompt });
      if (conversation === source && !submitted) {
        const avatar = f.runtime.gaia.observeFor(id).avatar;
        submitted = await callTool("subject_inbox_submit", {
          requestId: "dispatch-world-movement",
          proposal: {
            kind: "world-action",
            tool: "gaia_act",
            parameters: {
              action: "move",
              target: "living",
              expectedVersion: avatar.version,
            },
          },
        });
      } else if (conversation === "@subject") {
        const items = (await callTool("subject_inbox_list", {})).items;
        const item = items.find(({ id }) => id === submitted?.id);
        if (item) {
          decided = await callTool("subject_inbox_decide", {
            id: item.id,
            expectedRevision: item.revision,
            action: "accept",
            reason: "现场航路可达，去客厅看看",
          });
        }
      }
    },
  });
  f.runtime.initializeRuntime();
  const world = f.runtime.gaia.worldFor(id);
  world.setupCommunity();
  const avatar = world.observe(id).avatar;
  assert.equal(
    world.act(id, {
      requestId: "fixture-enter-hall",
      action: "move",
      target: "hall",
      expectedVersion: avatar.version,
    }).status,
    "succeeded",
  );
  assert.equal((await f.runtime.wake(id, source)).status, "completed-no-send");
  for (let i = 0; i < 5 && prompted.length < 3; i++) {
    await new Promise(setImmediate);
    await settle(f.runtime);
  }
  assert.equal(decided?.status, "executed");
  assert.equal(f.runtime.gaia.observeFor(id).place.id, "living");
  assert.deepEqual(
    prompted.map(({ conversation }) => conversation),
    [source, "@subject", source],
  );
  assert.match(prompted[2].prompt, /现场航路可达/);
  assert.match(prompted[2].prompt, /executed/);
  assert.deepEqual(
    f.runtime.subjectInbox.worldProposals.feedbackSources(agent),
    [],
  );
  assert.equal(f.runtime.transports.get(agent.connectionId).sent.length, 0);
});
