import assert from "node:assert/strict";
import test from "node:test";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, context, fixture } from "./helpers.mjs";

function setup(t) {
  const cfg = config(3);
  cfg.gaia = {
    enabled: true,
    avatarRoles: cfg.agents.map(({ id }) => id),
  };
  for (const agent of cfg.agents) agent.tools.push(...GAIA_TOOLS);
  const { runtime } = fixture(t, { cfg });
  let now = 1000;
  runtime.clock = () => new Date(now);
  runtime.initializeRuntime();
  const ctx = cfg.agents.map((agent) => context(runtime, agent.id));
  return { runtime, ctx, advance: (duration) => (now += duration) };
}

const observe = (runtime, ctx) => runtime.callTool(ctx, "gaia_observe", {});
const act = (runtime, ctx, args) => runtime.callTool(ctx, "gaia_act", args);
const status = (runtime, ctx, requestId) =>
  runtime.callTool(ctx, "gaia_action_status", { requestId });

function choose(view, action, filter = () => true) {
  const draft = view.availableActions.find(
    (item) => item.action === action && filter(item),
  );
  assert.ok(draft, "missing action: " + action);
  return draft;
}

test("the role tools project public activities and one stable visible-event cursor", async (t) => {
  const {
    runtime,
    ctx: [owner, peer],
  } = setup(t);
  const first = await observe(runtime, owner);
  assert(first.residents.some(({ agentId }) => agentId === peer.agentId));
  const draft = choose(first, "activity.create");
  const created = await act(runtime, owner, {
    ...draft,
    requestId: "public-one",
  });
  assert.equal(created.status, "succeeded");
  assert.deepEqual(await status(runtime, owner, "public-one"), created);
  assert.deepEqual(
    await act(runtime, owner, { ...draft, requestId: "public-one" }),
    created,
  );
  await assert.rejects(
    status(runtime, peer, "public-one"),
    /GAIA_ACTION_NOT_FOUND/,
  );

  const page = runtime.gaia.visibleEventsFor(
    peer.agentId,
    created.eventSeq - 1,
    1,
  );
  const direct = runtime.gaia.societyEventsFor(
    peer.agentId,
    created.eventSeq - 1,
    1,
  );
  assert.deepEqual(page, direct);
  assert.equal(page.nextAfter, created.eventSeq);
  assert.equal(page.events[0].relation, "public");
  assert.equal(page.events[0].rootSeq, created.eventSeq);
  assert.equal(
    runtime.gaia.societyEventsFor(owner.agentId, created.eventSeq - 1, 1)
      .events[0].relation,
    "participant",
  );

  const staged = await runtime.callTool(
    owner,
    "gaia_observe",
    {},
    { deferInput: true },
  );
  const exit = choose(
    await observe(runtime, peer),
    "move",
    ({ target }) => target === "hall",
  );
  await act(runtime, peer, { ...exit, requestId: "peer-hall" });
  assert.deepEqual(await runtime.directToolOutput(owner, staged), {
    status: "withheld",
  });
  const now = await observe(runtime, owner);
  assert(!now.residents.some(({ agentId }) => agentId === peer.agentId));
  const absent = runtime.gaia.visibleEventsFor(
    peer.agentId,
    created.eventSeq - 1,
    1,
  );
  assert.equal(absent.nextAfter, created.eventSeq);
  assert.deepEqual(absent.events, []);
});

test("an invited activity reaches only the intended resident's tool view and fact projection", async (t) => {
  const {
    runtime,
    ctx: [owner, invitee, bystander],
  } = setup(t);
  const create = choose(await observe(runtime, owner), "activity.create");
  const invited = await act(runtime, owner, {
    ...create,
    access: "invited",
    requestId: "private-create",
  });
  assert.equal(invited.status, "succeeded");
  const visible = await observe(runtime, bystander);
  assert.equal(JSON.stringify(visible.society).includes(invited.target), false);
  const secret = await act(runtime, bystander, {
    action: "activity.join",
    requestId: "private-forgery",
    target: invited.target,
    expectedVersion: invited.version,
  });
  assert.equal(secret.reason, "GAIA_TARGET_UNAVAILABLE");
  assert.equal(Object.hasOwn(secret, "target"), false);

  const offer = choose(
    await observe(runtime, owner),
    "activity.invite",
    ({ recipient }) => recipient === invitee.agentId,
  );
  const invitation = await act(runtime, owner, {
    ...offer,
    requestId: "specific-invite",
  });
  assert.equal(invitation.status, "succeeded");
  const accept = choose(
    await observe(runtime, invitee),
    "activity.respond",
    ({ decision }) => decision === "accept",
  );
  const joined = await act(runtime, invitee, {
    ...accept,
    requestId: "invitation-accepted",
  });
  assert.equal(joined.status, "succeeded");
  const page = runtime.gaia.visibleEventsFor(
    invitee.agentId,
    invitation.eventSeq - 1,
    1,
  );
  assert.equal(page.events.length, 1);
  assert.equal(page.events[0].relation, "participant");
  assert.equal(page.events[0].rootSeq, invited.eventSeq);
  assert.deepEqual(
    runtime.gaia.visibleEventsFor(
      bystander.agentId,
      invitation.eventSeq - 1,
      1,
    ),
    {
      events: [],
      nextAfter: invitation.eventSeq,
    },
  );
  await assert.rejects(
    status(runtime, bystander, "specific-invite"),
    /GAIA_ACTION_NOT_FOUND/,
  );
});

test("shared activity produces a giftable memento and a local agreement changes the actual facility", async (t) => {
  const {
    runtime,
    ctx: [owner, peer, bystander],
  } = setup(t);
  const doAction = async (ctx, action, requestId, filter = () => true) => {
    const draft = choose(await observe(runtime, ctx), action, filter);
    const result = await act(runtime, ctx, { ...draft, requestId });
    assert.equal(result.status, "succeeded", action);
    return result;
  };
  const started = await doAction(owner, "activity.create", "memento-start");
  await doAction(peer, "activity.join", "memento-join");
  await doAction(owner, "activity.start", "memento-begin");
  await doAction(owner, "activity.contribute", "memento-work-owner");
  await doAction(peer, "activity.contribute", "memento-work-peer");
  const done = await doAction(owner, "activity.end", "memento-finish");
  assert.equal(done.societyFact.rootSeq, started.eventSeq);
  const view = await observe(runtime, owner);
  const own = view.society.items.find(
    ({ kind, owned }) => kind === "memento" && owned,
  );
  assert.ok(own);
  const gifted = await doAction(
    owner,
    "item.offer",
    "memento-gift",
    ({ target, recipient }) => target === own.id && recipient === peer.agentId,
  );
  assert(
    !JSON.stringify((await observe(runtime, bystander)).society).includes(
      gifted.target,
    ),
  );
  const acceptance = await doAction(
    peer,
    "item.respond",
    "memento-accept",
    ({ target, decision }) => target === gifted.target && decision === "accept",
  );
  assert.equal(acceptance.societyFact.rootSeq, gifted.eventSeq);
  assert(
    (await observe(runtime, peer)).society.items.some(
      ({ id, owned }) => id === own.id && owned,
    ),
  );
  assert(
    !(await observe(runtime, owner)).society.items.some(
      ({ id }) => id === own.id,
    ),
  );

  const proposal = await doAction(owner, "proposal.create", "bench-proposal");
  await doAction(
    owner,
    "proposal.vote",
    "bench-vote-1",
    ({ target, vote }) => target === proposal.target && vote === "yes",
  );
  const adopted = await doAction(
    peer,
    "proposal.vote",
    "bench-vote-2",
    ({ target, vote }) => target === proposal.target && vote === "yes",
  );
  assert.equal(adopted.result, "adopted");
  assert.equal(
    (await observe(runtime, bystander)).society.items.find(
      ({ kind }) => kind === "bench",
    ).useLimit,
    3,
  );
});

test("the host world loop expires an open public activity without a model turn", async (t) => {
  const {
    runtime,
    ctx: [owner],
    advance,
  } = setup(t);
  const draft = choose(await observe(runtime, owner), "activity.create");
  const opened = await act(runtime, owner, {
    ...draft,
    requestId: "timer-open",
    durationMs: 1000,
  });
  assert.equal(opened.status, "succeeded");
  advance(1000);
  runtime.syncGaia();
  const view = runtime.gaia.observeFor(owner.agentId);
  assert(!view.society.activities.some(({ id }) => id === opened.target));
  assert(
    view.society.history.some(
      ({ type, rootSeq }) =>
        type === "society.activity.expired" && rootSeq === opened.eventSeq,
    ),
  );
});
