import { legacyPendingGift } from "./fixtures/gaia-pending-gift.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import {
  societyAct,
  societyEventsFor,
  societyView,
} from "../src/gaia/society.mjs";

const a = "agent-a";
const b = "agent-b";
const c = "agent-c";

function worldFixture(t) {
  const world = new WorldKernel(":memory:", { create: true, clock: () => 100 });
  t.after(() => world.close());
  world.initialize();
  world.setupCommunity();
  for (const id of [a, b, c]) world.bindAvatar(id, "fixture-" + id);
  let sequence = 0;
  const act = (agentId, action, params, eligibleAgentIds = [a, b, c]) => {
    const result = societyAct(
      world,
      agentId,
      {
        action,
        requestId: "revocation-" + ++sequence,
        ...params,
      },
      { eligibleAgentIds },
    );
    return result;
  };
  const fact = (actor, seq) =>
    societyEventsFor(world, actor, seq - 1, 1).events[0];
  const item = (actor, id) =>
    societyView(world, actor).items.find((item) =>
      !id ? item.kind === "memento" : item.id === id,
    );
  return { world, act, fact, item };
}

function privateActivity(f) {
  const { act, world } = f;
  const create = act(a, "activity.create", {
    kind: "gathering",
    access: "invited",
    capacity: 2,
    durationMs: 30_000,
  });
  assert.equal(create.status, "succeeded");
  const invite = act(a, "activity.invite", {
    target: create.target,
    expectedVersion: create.version,
    recipient: b,
  });
  const accepted = act(b, "activity.respond", {
    target: invite.target,
    expectedVersion: invite.version,
    decision: "accept",
  });
  assert.equal(accepted.status, "succeeded");
  const activity = societyView(world, a).activities.find(
    ({ id }) => id === create.target,
  );
  const start = act(a, "activity.start", {
    target: create.target,
    expectedVersion: activity.version,
  });
  const first = act(a, "activity.contribute", {
    target: create.target,
    expectedVersion: start.version,
    contribution: "prepare",
  });
  const second = act(b, "activity.contribute", {
    target: create.target,
    expectedVersion: first.version,
    contribution: "reflect",
  });
  const result = act(a, "activity.end", {
    target: create.target,
    expectedVersion: second.version,
  });
  assert.equal(result.status, "succeeded");
  return { create, result };
}

test("public display creates its own shared lineage without revealing a private memento origin", (t) => {
  const f = worldFixture(t);
  const { create, result } = privateActivity(f);
  const keepsake = f.item(a);
  assert.equal(keepsake.originSeq, result.eventSeq);
  assert.equal(f.fact(c, result.eventSeq), undefined);
  assert.equal(f.fact(a, result.eventSeq).rootSeq, create.eventSeq);
  assert.equal(f.fact(b, result.eventSeq).rootSeq, create.eventSeq);
  const publicReceipt = f.act(a, "item.place", {
    target: keepsake.id,
    expectedVersion: keepsake.version,
    placement: "public",
  });
  assert.equal(publicReceipt.status, "succeeded");
  const outside = f.item(c, keepsake.id);
  assert.ok(outside);
  assert.equal(outside.originSeq ?? null, null);
  assert.equal(f.item(a, keepsake.id).originSeq, result.eventSeq);
  const published = f.fact(c, publicReceipt.eventSeq);
  assert.equal(published.rootSeq, publicReceipt.eventSeq);
  assert.equal(published.causeSeq, null);
  assert.equal(f.fact(a, publicReceipt.eventSeq).rootSeq, published.rootSeq);
  assert.equal(f.fact(c, result.eventSeq), undefined);
});

test("removing a pending gift donor from current Gaia eligibility prevents ownership transfer", (t) => {
  const f = worldFixture(t);
  privateActivity(f);
  const item = f.item(a);
  const gift = legacyPendingGift(f.world, a, b, item);
  const giftDrafts = (eligibleAgentIds) => {
    const view = societyView(f.world, b, f.world.observe(b), {
      eligibleAgentIds,
    });
    return {
      gift: view.gifts.find(({ id }) => id === gift.target),
      decisions: view.availableActions
        .filter(
          ({ action, target }) =>
            action === "item.respond" && target === gift.target,
        )
        .map(({ decision }) => decision),
    };
  };
  const before = giftDrafts([a, b, c]);
  assert.equal(before.gift.canAccept, true);
  assert.deepEqual(before.decisions, ["accept", "decline"]);
  const revoked = giftDrafts([b, c]);
  assert.equal(revoked.gift.canAccept, false);
  assert.deepEqual(revoked.decisions, ["decline"]);
  assert.equal(
    societyView(f.world, c, f.world.observe(c), {
      eligibleAgentIds: [b, c],
    }).gifts.some(({ id }) => id === gift.target),
    false,
  );
  const stopped = f.act(
    b,
    "item.respond",
    { target: gift.target, expectedVersion: gift.version, decision: "accept" },
    [b, c],
  );
  assert.equal(stopped.status, "rejected");
  assert.equal(stopped.reason, "GAIA_TARGET_UNAVAILABLE");
  assert.equal(f.item(a, item.id).owned, true);
  assert.equal(f.item(b, item.id), undefined);
  assert.equal(
    f.world.db
      .prepare("SELECT status FROM society_gifts WHERE id=?")
      .get(gift.target).status,
    "pending",
  );
  const declined = f.act(
    b,
    "item.respond",
    { target: gift.target, expectedVersion: gift.version, decision: "decline" },
    [b, c],
  );
  assert.equal(declined.status, "succeeded");
  assert.equal(giftDrafts([b, c]).gift.status, "declined");
  assert.equal(f.item(a, item.id).reserved, false);
  assert.equal(f.item(a, item.id).owned, true);
});

test("Guild retired contributor temporarily vacates one slot without revoking the derivative", (t) => {
  const f = worldFixture(t);
  privateActivity(f);
  const ref = (x) => ({ target: x.id ?? x.target, expectedVersion: x.version });
  const item = f.item(a);
  const placed = f.act(a, "item.place", { ...ref(item), placement: "public" });
  const draft = f.act(a, "exhibition.create", {
    theme: "夏夜",
    placeId: "garden",
  });
  const added = f.act(a, "exhibition.contribute", {
    ...ref(draft),
    source: { kind: "item", id: item.id, version: placed.version },
  });
  const view = () => societyView(f.world, c).exhibitions[0];
  const entryId = societyView(f.world, a).exhibitions[0].entries[0].id;
  const arranged = f.act(a, "exhibition.arrange", {
    ...ref(added),
    selection: [{ id: entryId, required: true }],
  });
  const open = f.act(a, "exhibition.open", ref(arranged));
  const args = {
    ...ref(open),
    entryId,
    title: "夏风",
    description: "夜晚的风",
  };
  const made = f.act(c, "exhibition.derive", args);
  assert.equal(made.status, "succeeded");
  const active = f.world.db.prepare(
    "UPDATE avatars SET resident_active=? WHERE agent_id=?",
  );
  active.run(0, a);
  assert.deepEqual(view().entries, []);
  assert.deepEqual(view().vacantSlots, [1]);
  assert.equal(f.act(c, "exhibition.derive", args, [b, c]).status, "rejected");
  assert.equal(f.item(c, made.target).work.name, "夏风");
  active.run(1, a);
  assert.equal(view().entries[0].slot, 1);
  assert.deepEqual(view().vacantSlots, []);
});
