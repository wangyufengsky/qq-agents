import { legacyPendingGift } from "./fixtures/gaia-pending-gift.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { downgradeWorldSchemaForTest } from "./fixtures/gaia-schema.mjs";
import { Worker } from "node:worker_threads";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import {
  societyAct,
  societyActionStatus,
  societyCommandSchema,
  societyEventsFor,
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

test("Society sends gifts atomically, transfers once, and shares only explicitly placed objects", (t) => {
  const f = fixture(t);
  jointResult(f);
  const memento = f.view(owner).items.find(({ kind }) => kind === "memento");
  const request = {
    requestId: randomUUID(),
    action: "item.offer",
    target: memento.id,
    expectedVersion: memento.version,
    recipient: guest,
  };
  f.world.db
    .exec(`CREATE TRIGGER fail_gift_receipt BEFORE INSERT ON avatar_receipts
    BEGIN SELECT RAISE(ABORT, 'gift receipt failed'); END`);
  assert.throws(
    () => societyAct(f.world, owner, request),
    /gift receipt failed/,
  );
  assert.equal(
    f.view(owner).items.find(({ id }) => id === memento.id).version,
    memento.version,
  );
  assert.equal(f.view(guest).gifts.length, 0);
  f.world.db.exec("DROP TRIGGER fail_gift_receipt");
  const delivered = succeeded(societyAct(f.world, owner, request));
  assert.equal(
    f.view(guest).gifts.find(({ id }) => id === delivered.target).status,
    "delivered",
  );
  assert.equal(f.view(other).gifts.length, 0);
  assert.deepEqual(
    societyEventsFor(f.world, other, delivered.eventSeq - 1, 1).events,
    [],
  );
  assert.equal(
    societyEventsFor(f.world, guest, delivered.eventSeq - 1, 1).events[0].type,
    "society.item.delivered",
  );
  f.restart();
  assert.deepEqual(societyAct(f.world, owner, request), delivered);
  assert.deepEqual(
    societyActionStatus(f.world, owner, request.requestId),
    delivered,
  );
  assert.throws(
    () => societyAct(f.world, owner, { ...request, recipient: other }),
    /GAIA_REQUEST_CONFLICT/,
  );
  assert.equal(
    f.world.db.prepare("SELECT count(*) AS n FROM society_gifts").get().n,
    1,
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
  const legacyCanceled = legacyPendingGift(f.world, owner, guest, item());
  assert.equal(item().reserved, true);
  succeeded(
    command(f, owner, "item.respond", legacyCanceled, { decision: "cancel" }),
  );
  const first = legacyPendingGift(f.world, owner, guest, item());
  succeeded(command(f, guest, "item.respond", first, { decision: "decline" }));
  assert.equal(item().reserved, false);
  const second = legacyPendingGift(f.world, owner, guest, item());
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

test("A pending gift from an older world keeps its acceptance receipt after restart", (t) => {
  const f = fixture(t);
  jointResult(f);
  const item = f.view(owner).items.find(({ kind }) => kind === "memento");
  const gift = legacyPendingGift(f.world, owner, guest, item);
  f.restart();
  const request = {
    requestId: "accept-existing-gift",
    action: "item.respond",
    target: gift.target,
    expectedVersion: gift.version,
    decision: "accept",
  };
  const receipt = succeeded(societyAct(f.world, guest, request));
  assert.equal(
    f.view(guest).gifts.find(({ id }) => id === gift.target).status,
    "accepted",
  );
  assert.equal(
    f.view(guest).items.find(({ id }) => id === item.id).owned,
    true,
  );
  f.restart();
  assert.deepEqual(societyAct(f.world, guest, request), receipt);
  assert.equal(
    societyEventsFor(f.world, guest, receipt.eventSeq - 1, 1).events[0].rootSeq,
    gift.eventSeq,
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

test("public join and accepting an invitation compete for the same final activity seat", async (t) => {
  const f = fixture(t);
  const activity = create(f, "public", 1_000);
  const invite = succeeded(
    command(f, owner, "activity.invite", activity, { recipient: guest }),
  );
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
            command:
              agent === guest
                ? {
                    requestId: randomUUID(),
                    action: "activity.respond",
                    target: invite.target,
                    expectedVersion: invite.version,
                    decision: "accept",
                  }
                : {
                    requestId: randomUUID(),
                    action: "activity.join",
                    target: activity.target,
                    expectedVersion: invite.activityVersion,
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
      receipts.filter(({ reason }) =>
        ["GAIA_VERSION_CONFLICT", "GAIA_SOCIETY_CAPACITY"].includes(reason),
      ).length,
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
  downgradeWorldSchemaForTest(f.world.db, 3);
  f.restart();
  assert.equal(f.world.status().worldId, worldId);
  assert.equal(
    f.world.db.prepare("PRAGMA user_version").get().user_version,
    11,
  );
  assert.deepEqual(f.world.actionStatus(owner, native.requestId), native);
  f.world.setupCommunity();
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
