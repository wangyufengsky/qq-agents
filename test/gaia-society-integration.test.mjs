import assert from "node:assert/strict";
import test from "node:test";
import { astralToday, todayQuery } from "../src/gaia/astral-today.mjs";
import { createSocietyItem } from "../src/gaia/society-items.mjs";
import { requireActor, state } from "../src/gaia/society-state.mjs";
import { withImmediateTransaction } from "../src/core/sqlite-transaction.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, context, fixture } from "./helpers.mjs";

function setup(t) {
  const cfg = config(3);
  cfg.gaia = {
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
  assert.equal(gifted.societyFact.type, "society.item.delivered");
  assert.equal(gifted.societyFact.rootSeq, gifted.eventSeq);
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

  const trace = (who, history) =>
    runtime.callTool(who, "gaia_observe", { history });
  const giftQuery = { itemId: own.id, withResident: owner.agentId };
  const joint = await trace(peer, giftQuery);
  assert.deepEqual(
    joint.events.map((e) => e.seq),
    [gifted.eventSeq],
  );
  assert.equal(joint.nextBefore, null);
  assert.deepEqual(
    (await trace(peer, { ...giftQuery, beforeSeq: gifted.eventSeq })).events,
    [],
  );
  assert.deepEqual((await trace(bystander, giftQuery)).events, []);
  assert.deepEqual(
    (await trace(peer, { ...giftQuery, withResident: bystander.agentId }))
      .events,
    [],
  );
  assert.ok(
    (await trace(peer, { withResident: owner.agentId })).events.some(
      (e) => e.seq === done.eventSeq,
    ),
  );
  const publicLog = (q = {}) =>
    astralToday(runtime, todayQuery.parse(q)).entries;
  assert.deepEqual(publicLog({ item: own.id }), []);
  const both = (await observe(runtime, peer)).society.items.filter(
    (i) => i.owned && i.kind === "memento",
  );
  assert.equal(both.length, 2);
  for (const { id } of both)
    await doAction(
      peer,
      "item.place",
      "place-" + id,
      (a) => a.target === id && a.placement === "public",
    );
  const visible = publicLog().filter((e) => e.item);
  assert.deepEqual(
    new Set(visible.map((e) => e.item)),
    new Set(both.map((i) => i.id)),
  );
  await doAction(
    peer,
    "item.place",
    "store-again",
    (a) => a.target === own.id && a.placement === "stored",
  );
  const traceItem = publicLog({ item: own.id });
  assert.equal(traceItem.length, 1);
  assert.deepEqual(
    traceItem[0].evidence.map((p) => p.source),
    ["物品公开摆放", "物品收回"],
  );
  assert.ok(!JSON.stringify(traceItem).includes(gifted.target));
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

test("role observation paginates more than 48 items while retaining the local facility and current lease", async (t) => {
  const {
    runtime,
    ctx: [owner, outsider],
  } = setup(t);
  const world = runtime.gaia.boundWorld(owner.agentId);
  const worldState = state(world);
  withImmediateTransaction(world.db, () => {
    const holder = requireActor(world.db, owner.agentId);
    for (let index = 0; index < 51; index++)
      createSocietyItem(worldState, {
        id: "item:memento-" + String(index).padStart(2, "0"),
        owner: holder,
        itemType: "memento",
      });
    createSocietyItem(worldState, {
      id: "item:public-late",
      place: "garden",
      itemType: "memento",
    });
    createSocietyItem(worldState, {
      id: "item:outsider",
      owner: requireActor(world.db, outsider.agentId),
      itemType: "memento",
    });
  });

  const facility = "society:bench:garden";
  const start = await observe(runtime, owner);
  const bench = choose(
    start,
    "item.claim",
    ({ target }) => target === facility,
  );
  assert.equal(
    (await act(runtime, owner, { ...bench, requestId: "page-claim-bench" }))
      .status,
    "succeeded",
  );
  const seen = new Set();
  let itemAfter;
  let last;
  do {
    last = await runtime.callTool(
      owner,
      "gaia_observe",
      itemAfter ? { itemAfter } : {},
    );
    assert(last.society.items.length <= 20);
    assert.equal(last.society.itemPage.after, itemAfter ?? null);
    assert(choose(last, "item.release", ({ target }) => target === facility));
    for (const item of last.society.items) {
      if (item.id === facility) continue;
      assert(!seen.has(item.id));
      seen.add(item.id);
    }
    itemAfter = last.society.itemPage.nextAfter;
  } while (itemAfter);
  assert.equal(seen.size, 52);
  assert(!seen.has("item:outsider"));
  const privateLast = choose(
    last,
    "item.place",
    ({ target }) => target === "item:memento-50",
  );
  assert.equal(
    (
      await act(runtime, owner, {
        ...privateLast,
        requestId: "page-place-late",
      })
    ).status,
    "succeeded",
  );
  const use = choose(
    last,
    "item.claim",
    ({ target }) => target === "item:public-late",
  );
  const claimed = await act(runtime, owner, {
    ...use,
    requestId: "page-claim-late",
  });
  assert.equal(claimed.status, "succeeded");
  assert.deepEqual(
    await act(runtime, owner, { ...use, requestId: "page-claim-late" }),
    claimed,
  );
  const again = await observe(runtime, owner);
  const release = choose(
    again,
    "item.release",
    ({ target }) => target === "item:public-late",
  );
  assert.equal(
    (await act(runtime, owner, { ...release, requestId: "page-release-late" }))
      .status,
    "succeeded",
  );
  const other = await runtime.callTool(outsider, "gaia_observe", {
    itemAfter: "item:memento-47",
  });
  assert(!other.society.items.some(({ id }) => id === "item:memento-48"));
});
