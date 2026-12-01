import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import {
  societyAct,
  societyActionStatus,
  societyCommandSchema,
  societyEventsFor,
  societyTick,
  societyView,
} from "../src/gaia/society.mjs";

const owner = "agent-owner";
const guest = "agent-guest";
const other = "agent-other";
const bench = "society:bench:garden";

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "gaia-society-"));
  const file = path.join(dir, "gaia.sqlite");
  let wall = 100;
  const open = (create) => new WorldKernel(file, { clock: () => wall, create });
  let world = open(true);
  world.initialize();
  world.setupCommunity();
  for (const role of [owner, guest, other])
    world.bindAvatar(role, "generation:" + role);
  societyTick(world);
  t.after(() => {
    world.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    file,
    get world() {
      return world;
    },
    advance(ms) {
      wall += ms;
      world.advance();
      societyTick(world);
    },
    restart() {
      world.close();
      world = open(false);
    },
    act(role, action, params, opts) {
      return societyAct(
        world,
        role,
        { requestId: randomUUID(), action, ...params },
        opts,
      );
    },
    view(role) {
      return societyView(world, role);
    },
  };
}

function succeeded(result) {
  assert.equal(result.status, "succeeded", result.reason);
  return result;
}
function rejected(result, reason) {
  assert.equal(result.status, "rejected");
  assert.equal(result.reason, reason);
}
function command(f, role, action, entry, extra = {}) {
  return f.act(role, action, {
    target: entry.target ?? entry.id,
    expectedVersion: entry.version,
    ...extra,
  });
}
function create(f, access = "public", durationMs = 60_000) {
  return succeeded(
    f.act(owner, "activity.create", {
      kind: "gathering",
      access,
      capacity: 2,
      durationMs,
    }),
  );
}
function jointResult(f) {
  const activity = create(f);
  const joined = succeeded(command(f, guest, "activity.join", activity));
  const started = succeeded(command(f, owner, "activity.start", joined));
  const one = succeeded(
    command(f, owner, "activity.contribute", started, {
      contribution: "prepare",
    }),
  );
  const two = succeeded(
    command(f, guest, "activity.contribute", one, { contribution: "reflect" }),
  );
  const ended = succeeded(command(f, owner, "activity.end", two));
  return { activity, ended };
}

test("Society handles explicit invitations and keeps private outcomes scoped by generation", (t) => {
  const f = fixture(t);
  const created = create(f, "invited");
  assert.equal(f.view(other).activities.length, 0);
  rejected(
    command(f, other, "activity.join", created),
    "GAIA_TARGET_UNAVAILABLE",
  );
  const invite = succeeded(
    command(f, owner, "activity.invite", created, { recipient: guest }),
  );
  assert.equal(f.view(other).invitations.length, 0);
  assert.equal(f.view(guest).invitations[0].id, invite.target);
  rejected(
    command(f, other, "activity.respond", invite, { decision: "accept" }),
    "GAIA_TARGET_UNAVAILABLE",
  );
  const no = succeeded(
    command(f, guest, "activity.respond", invite, { decision: "decline" }),
  );
  assert.equal(f.view(guest).activities.length, 0);
  const page = societyEventsFor(f.world, guest, no.eventSeq - 1, 1);
  assert.equal(page.events[0].rootSeq, created.eventSeq);
  assert.equal(page.events[0].relation, "participant");
  assert.deepEqual(societyEventsFor(f.world, other, no.eventSeq - 1, 1), {
    events: [],
    nextAfter: no.eventSeq,
  });

  const forOther = succeeded(
    command(
      f,
      owner,
      "activity.invite",
      { target: created.target, version: invite.activityVersion },
      { recipient: other },
    ),
  );
  const accepted = succeeded(
    command(f, other, "activity.respond", forOther, { decision: "accept" }),
  );
  const ownView = f.view(other).activities[0];
  assert.equal(ownView.joined, true);
  succeeded(command(f, other, "activity.leave", ownView));
  assert.equal(f.view(other).activities.length, 0);
  assert.equal(
    societyActionStatus(f.world, other, accepted.requestId).eventSeq,
    accepted.eventSeq,
  );
  f.world.bindAvatar(other, "recreated-generation");
  assert.equal(
    societyActionStatus(f.world, other, accepted.requestId),
    undefined,
  );
  assert.deepEqual(societyEventsFor(f.world, other, accepted.eventSeq - 1, 1), {
    events: [],
    nextAfter: accepted.eventSeq,
  });
});

test("Society shares one evidence root and preserves a completed collaboration and its assets", (t) => {
  const f = fixture(t);
  const { activity, ended } = jointResult(f);
  const common = (role) =>
    societyEventsFor(f.world, role, ended.eventSeq - 1, 1).events[0];
  assert.equal(common(owner).rootSeq, activity.eventSeq);
  assert.equal(common(guest).rootSeq, activity.eventSeq);
  assert.equal(common(guest).relation, "participant");
  assert.equal(common(other).relation, "public");
  assert.equal(
    f.view(other).items.filter(({ kind }) => kind === "memento").length,
    0,
  );
  assert.equal(
    f.view(owner).items.find(({ id }) => id === ended.outputId).originSeq,
    ended.eventSeq,
  );
  const object = f.view(owner).items.find(({ kind }) => kind === "memento");
  f.restart();
  assert.deepEqual(
    f.view(owner).items.find(({ id }) => id === object.id),
    object,
  );
  assert.deepEqual(societyActionStatus(f.world, owner, ended.requestId), ended);
  assert.equal(
    f
      .view(owner)
      .history.filter(({ type }) => type === "society.activity.completed")
      .length,
    1,
  );
});

test("Society reserves gifts, transfers once, and shares only explicitly placed objects", (t) => {
  const f = fixture(t);
  jointResult(f);
  const memento = f.view(owner).items.find(({ kind }) => kind === "memento");
  const offered = succeeded(
    command(f, owner, "item.offer", memento, { recipient: guest }),
  );
  const reserved = f.view(owner).items.find(({ id }) => id === memento.id);
  assert.equal(reserved.reserved, true);
  rejected(
    command(f, owner, "item.place", reserved, { placement: "public" }),
    "GAIA_SOCIETY_CONFLICT",
  );
  assert.equal(f.view(other).gifts.length, 0);
  const request = {
    requestId: randomUUID(),
    action: "item.respond",
    target: offered.target,
    expectedVersion: 1,
    decision: "accept",
  };
  const accepted = succeeded(societyAct(f.world, guest, request));
  f.restart();
  assert.deepEqual(societyAct(f.world, guest, request), accepted);
  assert.throws(
    () => societyAct(f.world, guest, { ...request, decision: "decline" }),
    /GAIA_REQUEST_CONFLICT/,
  );
  assert.equal(
    f.view(owner).items.some(({ id }) => id === memento.id),
    false,
  );
  const owned = f.view(guest).items.find(({ id }) => id === memento.id);
  assert.equal(owned.owned, true);
  succeeded(command(f, guest, "item.place", owned, { placement: "public" }));
  const publicItem = f.view(other).items.find(({ id }) => id === memento.id);
  assert.equal(publicItem.owned, false);
  const lease = succeeded(command(f, other, "item.claim", publicItem));
  const current = f.view(guest).items.find(({ id }) => id === memento.id);
  rejected(
    command(f, guest, "item.place", current, { placement: "stored" }),
    "GAIA_SOCIETY_CAPACITY",
  );
  const released = succeeded(command(f, other, "item.release", lease));
  succeeded(command(f, guest, "item.place", released, { placement: "stored" }));
  assert.equal(
    f.view(other).items.some(({ id }) => id === memento.id),
    false,
  );
  assert.equal(
    f.world.db
      .prepare("SELECT count(*) n FROM society_items WHERE item_type='memento'")
      .get().n,
    2,
  );
});

test("Society declines and expires gifts without changing owners or exposing former recipients", (t) => {
  const f = fixture(t);
  jointResult(f);
  const item = () => f.view(owner).items.find(({ kind }) => kind === "memento");
  const first = succeeded(
    command(f, owner, "item.offer", item(), { recipient: guest }),
  );
  succeeded(command(f, guest, "item.respond", first, { decision: "decline" }));
  assert.equal(item().reserved, false);
  const second = succeeded(
    command(f, owner, "item.offer", item(), { recipient: guest }),
  );
  f.world.bindAvatar(guest, "next-generation");
  rejected(
    command(f, guest, "item.respond", second, { decision: "accept" }),
    "GAIA_TARGET_UNAVAILABLE",
  );
  assert.equal(f.view(guest).gifts.length, 0);
  f.advance(600_000);
  assert.equal(item().reserved, false);
  assert.equal(item().owned, true);
  assert.ok(
    f.view(owner).history.some(({ type }) => type === "society.item.expired"),
  );
});

test("Society votes with fixed electorate and resolves competing proposals by item version", (t) => {
  const f = fixture(t);
  const item = f.view(owner).items.find(({ id }) => id === bench);
  const eligibleAgentIds = [owner, guest];
  const make = (useLimit) =>
    succeeded(
      f.act(
        owner,
        "proposal.create",
        {
          target: item.id,
          expectedVersion: item.version,
          useLimit,
          durationMs: 10_000,
        },
        { eligibleAgentIds },
      ),
    );
  const first = make(3),
    second = make(4),
    withdrawn = make(1),
    expired = make(1);
  const third = f.view(other).proposals.find(({ id }) => id === first.target);
  assert.equal(third.eligibleToVote, false);
  rejected(
    command(f, other, "proposal.vote", first, { vote: "yes" }),
    "GAIA_SOCIETY_CONFLICT",
  );
  const affirm = (entry) => {
    const vote = succeeded(
      command(f, owner, "proposal.vote", entry, { vote: "yes" }),
    );
    rejected(
      command(f, owner, "proposal.vote", vote, { vote: "yes" }),
      "GAIA_SOCIETY_CONFLICT",
    );
    return succeeded(command(f, guest, "proposal.vote", vote, { vote: "yes" }));
  };
  assert.equal(affirm(first).result, "adopted");
  assert.equal(affirm(second).result, "conflicted");
  assert.equal(
    succeeded(command(f, owner, "proposal.withdraw", withdrawn)).result,
    "withdrawn",
  );
  f.advance(10_000);
  assert.equal(
    f.view(owner).proposals.find(({ id }) => id === expired.target).status,
    "expired",
  );
  assert.equal(f.view(owner).items.find(({ id }) => id === bench).useLimit, 3);
  for (const draft of f.view(owner).availableActions)
    assert.equal(
      societyCommandSchema.safeParse({ ...draft, requestId: randomUUID() })
        .success,
      true,
    );
});

test("Society writer locks arbitrate two independent connections competing for a last seat", async (t) => {
  const f = fixture(t);
  const activity = create(f, "public", 1_000);
  const gate = new SharedArrayBuffer(4);
  const workers = [guest, other].map(
    (agent) =>
      new Worker(
        new URL("./fixtures/gaia-society-worker.mjs", import.meta.url),
        {
          workerData: {
            file: f.file,
            agent,
            gate,
            command: {
              requestId: randomUUID(),
              action: "activity.join",
              target: activity.target,
              expectedVersion: 1,
            },
          },
        },
      ),
  );
  const exits = workers.map((worker) => once(worker, "exit"));
  try {
    await Promise.all(workers.map((worker) => once(worker, "message")));
    const results = workers.map((worker) => once(worker, "message"));
    const signal = new Int32Array(gate);
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
    const receipts = (await Promise.all(results)).map(([{ result }]) => result);
    assert.equal(
      receipts.filter(({ status }) => status === "succeeded").length,
      1,
    );
    assert.equal(
      receipts.filter(({ reason }) => reason === "GAIA_VERSION_CONFLICT")
        .length,
      1,
    );
    assert.equal(f.view(owner).activities[0].occupied, 2);
    assert.deepEqual(await Promise.all(exits), [[0], [0]]);
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
  f.advance(1_000);
  assert.equal(f.view(owner).activities.length, 0);
  assert.ok(
    f
      .view(owner)
      .history.some(({ type }) => type === "society.activity.expired"),
  );
  assert.notEqual(create(f).target, activity.target);
});

test("Society upgrades preexisting v3 tables without losing world identity or native receipts", (t) => {
  const f = fixture(t);
  const native = f.world.act(owner, {
    requestId: "native-before-society",
    action: "move",
    target: "hall",
    expectedVersion: 1,
  });
  const worldId = f.world.status().worldId;
  f.world.db
    .exec(`DROP TABLE society_event_members; DROP TABLE society_event_audiences;
    DROP TABLE society_electors; DROP TABLE society_proposals;
    DROP TABLE society_gifts; DROP TABLE society_item_uses; DROP TABLE society_items;
    DROP TABLE society_contributions; DROP TABLE society_activity_invites;
    DROP TABLE society_activity_members; DROP TABLE society_activities;
    DELETE FROM entities WHERE kind='society-item'; PRAGMA user_version=3;`);
  f.restart();
  assert.equal(f.world.status().worldId, worldId);
  assert.equal(f.world.db.prepare("PRAGMA user_version").get().user_version, 4);
  assert.deepEqual(f.world.actionStatus(owner, native.requestId), native);
  societyTick(f.world);
  assert.equal(f.view(guest).items[0].id, bench);
  assert.throws(
    () =>
      societyAct(f.world, owner, {
        requestId: native.requestId,
        action: "activity.create",
        kind: "gathering",
        access: "public",
        capacity: 2,
        durationMs: 1000,
      }),
    /GAIA_REQUEST_CONFLICT/,
  );
});

test("Society releases a use lease after logical expiry and invalidates a stale item revision", (t) => {
  const f = fixture(t);
  const item = f.view(owner).items.find(({ id }) => id === bench);
  const held = succeeded(command(f, owner, "item.claim", item));
  f.advance(60_000);
  const free = f.view(guest).items.find(({ id }) => id === bench);
  assert.equal(free.occupied, 0);
  assert.equal(free.version, held.version + 1);
  rejected(command(f, guest, "item.claim", held), "GAIA_VERSION_CONFLICT");
  succeeded(command(f, guest, "item.claim", free));
});
