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

test("appointments keep the confirmed slot through counters, conflicts and cancellation without reserving an activity", (t) => {
  const f = fixture(t);
  const fromMs = 7 * 86400000;
  const slot = { placeId: "garden", fromMs, untilMs: fromMs + 60000 };
  const ask = { ...slot, recipient: guest, requestId: "one-week" };
  rejected(
    f.act(owner, "appointment.propose", { ...slot, recipient: owner }),
    "GAIA_TARGET_UNAVAILABLE",
  );
  const room = f.world.db
    .prepare("SELECT room_id AS id FROM avatars WHERE agent_id=?")
    .get(owner);
  rejected(
    f.act(owner, "appointment.propose", {
      ...slot,
      recipient: guest,
      placeId: room.id,
    }),
    "GAIA_TARGET_UNAVAILABLE",
  );
  const first = succeeded(f.act(owner, "appointment.propose", ask));
  assert.throws(
    () => f.act(owner, "appointment.propose", { ...ask, placeId: "hall" }),
    /GAIA_REQUEST_CONFLICT/,
  );
  assert.deepEqual(f.act(owner, "appointment.propose", ask), first);
  assert.deepEqual(societyActionStatus(f.world, owner, ask.requestId), first);
  assert.equal(f.view(other).appointments.length, 0);
  assert.deepEqual(
    societyEventsFor(f.world, other, first.eventSeq - 1, 1).events,
    [],
  );
  const reply = (role, entry, decision = "accept") =>
    command(f, role, "appointment.respond", entry, { decision });
  rejected(reply(other, first), "GAIA_TARGET_UNAVAILABLE");
  rejected(reply(owner, first), "GAIA_TARGET_UNAVAILABLE");
  const agreed = succeeded(reply(guest, first));
  const change = succeeded(
    command(f, guest, "appointment.reschedule", agreed, {
      ...slot,
      placeId: "hall",
    }),
  );
  f.restart();
  const row = () =>
    f.view(owner).appointments.find((x) => x.id === first.target);
  assert.equal(row().confirmed.placeId, "garden");
  assert.equal(row().pending.placeId, "hall");
  rejected(reply(owner, agreed), "GAIA_VERSION_CONFLICT");
  const kept = succeeded(reply(owner, change, "decline"));
  assert.equal(row().confirmed.placeId, "garden");
  assert.equal(row().pending, undefined);
  const second = succeeded(
    f.act(owner, "appointment.propose", { ...slot, recipient: other }),
  );
  succeeded(reply(other, second));
  assert.deepEqual(row().conflicts, [second.target]);
  assert.deepEqual(f.view(guest).appointments[0].conflicts, []);
  const activity = create(f);
  const full = succeeded(command(f, other, "activity.join", activity));
  rejected(
    command(f, guest, "activity.join", activity),
    "GAIA_VERSION_CONFLICT",
  );
  rejected(command(f, guest, "activity.join", full), "GAIA_SOCIETY_CAPACITY");
  assert.equal(row().confirmed.placeId, "garden");
  const counter = succeeded(
    command(f, guest, "appointment.reschedule", kept, {
      ...slot,
      placeId: "hall",
    }),
  );
  const accepted = succeeded(reply(owner, counter));
  assert.equal(row().confirmed.placeId, "hall");
  const pending = succeeded(
    command(f, owner, "appointment.reschedule", accepted, slot),
  );
  succeeded(command(f, guest, "appointment.cancel", pending));
  rejected(reply(guest, pending), "GAIA_VERSION_CONFLICT");
  assert.equal(row(), undefined);
  assert.equal(f.view(guest).appointments.length, 0);
  f.world.bindAvatar(other, "next-generation");
  assert.deepEqual(f.view(other).appointments, []);
  assert.deepEqual(f.view(owner).appointments, []);
  assert.equal(
    societyCommandSchema.safeParse({
      action: "activity.create",
      kind: "gathering",
      access: "public",
      capacity: 2,
      durationMs: 3600001,
      requestId: "week",
    }).success,
    false,
  );
});

test("appointment acceptance and rescheduling serialize on one revision", async (t) => {
  const f = fixture(t);
  const slot = { placeId: "garden", fromMs: 5000, untilMs: 8000 };
  const first = succeeded(
    f.act(owner, "appointment.propose", { recipient: guest, ...slot }),
  );
  const gate = new SharedArrayBuffer(4);
  const workers = [owner, guest].map(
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
              target: first.target,
              expectedVersion: first.version,
              ...(agent === owner
                ? { action: "appointment.reschedule", ...slot, placeId: "hall" }
                : { action: "appointment.respond", decision: "accept" }),
            },
          },
        },
      ),
  );
  try {
    await Promise.all(workers.map((w) => once(w, "message")));
    const results = workers.map((w) => once(w, "message"));
    const flag = new Int32Array(gate);
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
    const receipts = (await Promise.all(results)).map(([{ result }]) => result);
    assert.equal(receipts.filter((x) => x.status === "succeeded").length, 1);
    assert.equal(
      receipts.filter((x) => x.reason === "GAIA_VERSION_CONFLICT").length,
      1,
    );
    const [item] = f.view(guest).appointments;
    assert.equal(item.version, 2);
    assert.deepEqual(
      [item.confirmed?.placeId, item.pending?.placeId],
      receipts[0].status === "succeeded"
        ? [undefined, "hall"]
        : ["garden", undefined],
    );
  } finally {
    await Promise.all(workers.map((w) => w.terminate()));
  }
});

test("declining a private exhibition drops the invitation without exposing old revisions", (t) => {
  const f = fixture(t);
  const draft = succeeded(
    f.act(owner, "exhibition.create", {
      theme: "未公开的主题",
      recipient: guest,
      placeId: "garden",
    }),
  );
  rejected(
    command(f, guest, "exhibition.close", draft),
    "GAIA_TARGET_UNAVAILABLE",
  );
  const declined = succeeded(
    command(f, guest, "exhibition.respond", draft, { decision: "decline" }),
  );
  assert.deepEqual(f.view(guest).exhibitions, []);
  rejected(
    command(f, guest, "exhibition.respond", draft, { decision: "accept" }),
    "GAIA_TARGET_UNAVAILABLE",
  );
  const end = succeeded(command(f, owner, "exhibition.close", declined));
  assert.equal(end.phase, "canceled");
  assert.doesNotMatch(JSON.stringify(f.view(other)), /未公开的主题/);
});

test("an exhibition spans days and restarts without reserving a gathering or copying a private draft", (t) => {
  const f = fixture(t);
  jointResult(f);
  const put = (role) => {
    const item = f
      .view(role)
      .items.find((x) => x.kind === "memento" && x.owned);
    const placed = succeeded(
      command(f, role, "item.place", item, { placement: "public" }),
    );
    return { kind: "item", id: item.id, version: placed.version };
  };
  const show = (role = owner) => f.view(role).exhibitions[0];
  let draft = succeeded(
    f.act(owner, "exhibition.create", {
      theme: "来自远方",
      placeId: "garden",
      recipient: guest,
    }),
  );
  const act = (role, name, params = {}) =>
    command(f, role, "exhibition." + name, draft, params);
  const commit = (role, name, params) =>
    (draft = succeeded(act(role, name, params)));
  assert.equal(show(other), undefined);
  assert.ok(show(guest).canRespond);
  rejected(
    act(other, "respond", { decision: "accept" }),
    "GAIA_TARGET_UNAVAILABLE",
  );
  commit(guest, "respond", { decision: "accept" });
  const first = put(owner);
  rejected(
    act(guest, "contribute", { source: first }),
    "GAIA_TARGET_UNAVAILABLE",
  );
  const before = draft;
  const add = { source: first, requestId: "selected-once" };
  assert.equal(
    societyCommandSchema.safeParse({
      ...add,
      action: "exhibition.contribute",
      target: before.target,
      expectedVersion: before.version,
      source: { kind: "project", id: "private-draft" },
    }).success,
    false,
  );
  commit(owner, "contribute", add);
  assert.deepEqual(
    command(f, owner, "exhibition.contribute", before, add),
    draft,
  );
  rejected(
    act(owner, "contribute", { source: first }),
    "GAIA_SOCIETY_CONFLICT",
  );
  f.advance(86400000);
  f.restart();
  const second = put(guest);
  commit(guest, "contribute", { source: second });
  const entries = show().entries;
  assert.equal(entries.length, 2);
  assert.ok(entries[1].atMs > entries[0].atMs);
  assert.equal(f.view(guest).activities.length, 0);
  const selection = entries.map(({ id }) => ({ id, required: true }));
  rejected(act(guest, "arrange", { selection }), "GAIA_TARGET_UNAVAILABLE");
  commit(owner, "arrange", { selection });
  assert.deepEqual(publicExhibitions(f.world.db), []);
  assert.equal(show(other), undefined);
  rejected(act(owner, "leave"), "GAIA_TARGET_UNAVAILABLE");
  commit(owner, "transfer");
  assert.equal(show().owner, true);
  commit(guest, "respond", { decision: "accept" });
  assert.equal(show(guest).owner, true);
  rejected(act(owner, "open"), "GAIA_TARGET_UNAVAILABLE");
  const opened = commit(guest, "open", {
    opening: { capacity: 2, durationMs: 5000 },
  });
  assert.ok(opened.activityId);
  assert.equal(show(other).entries.length, 2);
  assert.equal(show(other).opening.joined, 1);
  assert.equal(show(other).opening.id, opened.activityId);
  const meeting = f.view(other).activities[0];
  const joined = succeeded(command(f, other, "activity.join", meeting));
  assert.equal(show(other).opening.joined, 2);
  const started = succeeded(command(f, guest, "activity.start", joined));
  const one = succeeded(
    command(f, guest, "activity.contribute", started, {
      contribution: "prepare",
    }),
  );
  const two = succeeded(
    command(f, other, "activity.contribute", one, { contribution: "reflect" }),
  );
  const result = succeeded(command(f, guest, "activity.end", two));
  assert.equal(show(other).opening.resultSeq, result.eventSeq);
  assert.equal(show(other).opening.status, "completed");
  assert.equal(show(other).phase, "open");
  assert.equal(
    f.view(guest).items.filter((x) => x.kind === "memento" && x.owned).length,
    2,
  );
  assert.equal(
    f.view(owner).items.filter((x) => x.kind === "memento" && x.owned).length,
    1,
  );
  assert.equal(
    f.view(other).items.filter((x) => x.kind === "memento" && x.owned).length,
    1,
  );
  create(f);
  rejected(
    act(guest, "withdraw", { contributionId: entries[0].id }),
    "GAIA_TARGET_UNAVAILABLE",
  );
  commit(owner, "leave");
  assert.equal(show(other).entries.length, 1);
  commit(guest, "close");
  assert.equal(show(other).phase, "ended");
  commit(guest, "withdraw", { contributionId: entries[1].id });
  assert.deepEqual(show(other).entries, []);
  assert.ok(
    f
      .view(other)
      .history.filter((x) => x.type.startsWith("society.exhibition."))
      .every((x) => !x.payload),
  );
  assert.equal(
    f.view(other).history.filter((x) => x.type === "society.exhibition.opened")
      .length,
    1,
  );
});

for (const required of [true, false])
  test(
    "exhibition rechecks " +
      (required ? "required" : "optional") +
      " public items before opening",
    (t) => {
      const f = fixture(t);
      jointResult(f);
      let draft = succeeded(
        f.act(owner, "exhibition.create", {
          theme: "风从海上来",
          placeId: "garden",
          recipient: guest,
        }),
      );
      const commit = (who, name, params) =>
        (draft = succeeded(
          command(f, who, "exhibition." + name, draft, params),
        ));
      commit(guest, "respond", { decision: "accept" });
      const placed = [];
      for (const who of [owner, guest]) {
        const item = f
          .view(who)
          .items.find((x) => x.kind === "memento" && x.owned);
        const entry = succeeded(
          command(f, who, "item.place", item, { placement: "public" }),
        );
        placed.push(entry);
        commit(who, "contribute", {
          source: { kind: "item", id: item.id, version: entry.version },
        });
      }
      const view = (who = owner) => f.view(who).exhibitions[0];
      commit(owner, "arrange", {
        selection: view().entries.map(({ id }, i) => ({
          id,
          required: i === 0 || required,
        })),
      });
      const stored = succeeded(
        command(f, guest, "item.place", placed[1], { placement: "stored" }),
      );
      succeeded(
        command(f, guest, "item.place", stored, { placement: "public" }),
      );
      assert.equal(view().entries[1].available, false);
      commit(owner, "open");
      if (required) {
        assert.equal(draft.change, "materials-changed");
        assert.equal(view().phase, "preparing");
        assert.equal(view(other), undefined);
        commit(owner, "arrange", {
          selection: [{ id: view().entries[0].id, required: true }],
        });
        commit(owner, "open");
      }
      assert.equal(view(other).entries.length, 1);
      succeeded(
        command(f, owner, "item.place", placed[0], { placement: "stored" }),
      );
      assert.deepEqual(view(other).entries, []);
      commit(owner, "close");
      assert.deepEqual(view(other).entries, []);
    },
  );

import {
  exhibitionTrace,
  residentExhibitionTodos,
  publicExhibitions,
} from "../src/gaia/exhibitions.mjs";
function scheduled(f, fromMs = 5000) {
  return succeeded(
    f.act(owner, "exhibition.create", {
      recipient: guest,
      theme: "星光",
      placeId: "garden",
      fromMs,
    }),
  );
}
function exhibitItem(f, who, draft) {
  const item = f.view(who).items.find((x) => x.kind === "memento" && x.owned);
  const placed = succeeded(
    command(f, who, "item.place", item, { placement: "public" }),
  );
  return succeeded(
    command(f, who, "exhibition.contribute", draft, {
      source: { kind: "item", id: item.id, version: placed.version },
    }),
  );
}
test("Continuum counter, recovery, independent transfer, expiry and one opening", (t) => {
  const f = fixture(t);
  jointResult(f);
  const start = scheduled(f);
  const counter = succeeded(
    command(f, guest, "exhibition.reschedule", start, { fromMs: 9000 }),
  );
  assert.equal(f.view(owner).exhibitions[0].invitationHint, undefined);
  const accept = { decision: "accept", requestId: randomUUID() };
  const agreed = succeeded(
    command(f, owner, "exhibition.respond", counter, accept),
  );
  assert.deepEqual(
    command(f, owner, "exhibition.respond", counter, accept),
    agreed,
  );
  rejected(
    command(f, owner, "exhibition.respond", counter, { decision: "accept" }),
    "GAIA_VERSION_CONFLICT",
  );
  const first = exhibitItem(f, guest, agreed);
  const proposal = succeeded(
    command(f, owner, "exhibition.reschedule", first, {
      fromMs: 12000,
      expiresAtMs: 6000,
    }),
  );
  const transfer = succeeded(
    command(f, owner, "exhibition.transfer", proposal),
  );
  succeeded(
    command(f, guest, "exhibition.respond", transfer, {
      transfer: true,
      decision: "accept",
    }),
  );
  assert.equal(f.view(guest).exhibitions[0].pending.mine, false);
  assert.doesNotMatch(
    JSON.stringify(publicExhibitions(f.world.db)),
    /12000|pending|invite/,
  );
  f.world.db.exec("DROP TABLE society_exhibition_schedules");
  const old = new WorldKernel(f.file, { readOnly: true });
  try {
    old.clockState();
  } finally {
    old.close();
  }
  f.restart();
  const index = () =>
    f.world.db.prepare("SELECT * FROM society_exhibition_schedules").all();
  assert.equal(index()[0].due_ms, 6000);
  f.advance(6100);
  const show = f.view(owner).exhibitions[0];
  assert.equal(show.confirmed.fromMs, 9000);
  assert.equal(show.pending, undefined);
  assert.equal(index()[0].due_ms, 9000);
  exhibitItem(f, owner, show);
  f.advance(3000);
  f.restart();
  f.advance(5000);
  assert.equal(index().length, 0);
  assert.equal(f.view(other).exhibitions[0].entries.length, 2);
  assert.equal(f.view(other).activities.length, 0);
  const trace = exhibitionTrace(f.world.db, start.target);
  assert.ok(
    trace.some((e) => e.previousPending === 5000 && e.reason === "reschedule"),
  );
  assert.equal(
    trace.filter((e) => e.type === "society.exhibition.opened").length,
    1,
  );
});
test("Continuum expired invitation can be renewed beyond the summary window and withdrawn", (t) => {
  const f = fixture(t);
  const start = scheduled(f);
  f.advance(5100);
  const avatar = f.world.observe(guest).avatar.id;
  const todos = (now) => residentExhibitionTodos(f.world.db, avatar, now);
  assert.equal(todos(5200).length, 1);
  const mine = () =>
    residentExhibitionTodos(f.world.db, f.world.observe(owner).avatar.id, 5200);
  assert.match(mine()[0].text, /你之前约/);
  const next = succeeded(
    f.act(owner, "exhibition.create", {
      renewedFrom: start.target,
      fromMs: 8000,
    }),
  );
  assert.deepEqual(mine(), []);
  assert.equal(todos(5200).length, 1);
  assert.equal(todos(5200)[0].target, next.target);
  succeeded(command(f, owner, "exhibition.close", next));
  assert.deepEqual(todos(5001 + 48 * 3600000), []);
  f.advance(49 * 3600000);
  const renewed = succeeded(
    f.act(guest, "exhibition.create", {
      renewedFrom: start.target,
      fromMs: 51 * 3600000,
    }),
  );
  assert.equal(f.view(owner).exhibitions[0].theme, "星光");
  succeeded(command(f, guest, "exhibition.close", renewed));
  f.advance(3 * 3600000);
  assert.deepEqual(publicExhibitions(f.world.db), []);
  assert.equal(f.view(guest).exhibitions[0].phase, "canceled");
});
test("Continuum empty and missing required shows consume the deadline until repaired", (t) => {
  for (const required of [false, true]) {
    const f = fixture(t);
    jointResult(f);
    let last = succeeded(
      command(f, guest, "exhibition.respond", scheduled(f), {
        decision: "accept",
      }),
    );
    const view = () => f.view(owner).exhibitions[0];
    if (required) {
      last = exhibitItem(f, owner, last);
      last = exhibitItem(f, guest, last);
      const entries = view().entries;
      succeeded(
        command(f, owner, "exhibition.arrange", last, {
          selection: entries.map(({ id }) => ({ id, required: true })),
        }),
      );
      succeeded(
        command(f, guest, "item.place", entries[1].source, {
          placement: "stored",
        }),
      );
    }
    f.advance(5100);
    f.restart();
    f.advance(100);
    assert.equal(
      view().openBlockedReason,
      required ? "missing-required" : "empty",
    );
    assert.equal(
      f.world.db
        .prepare("SELECT count(*) n FROM society_exhibition_schedules")
        .get().n,
      0,
    );
    if (required) {
      const hint = residentExhibitionTodos(
        f.world.db,
        f.world.observe(owner).avatar.id,
        5200,
      )[0].text;
      assert.match(hint, /负责人重新选择展品/);
      assert.doesNotMatch(hint, /补展品或改时间/);
    }
    if (required)
      succeeded(
        command(f, owner, "exhibition.arrange", view(), {
          selection: [{ id: view().entries[0].id, required: true }],
        }),
      );
    else {
      assert.match(
        residentExhibitionTodos(
          f.world.db,
          f.world.observe(owner).avatar.id,
          5200,
        )[0].text,
        /补展品或改时间/,
      );
      exhibitItem(f, owner, view());
    }
    assert.equal(view().phase, "open");
  }
});

test("Continuum concurrent replies serialize and a write at opening settles the old slot first", async (t) => {
  const f = fixture(t);
  jointResult(f);
  const start = scheduled(f);
  const gate = new SharedArrayBuffer(4);
  const workers = [1, 2].map(
    () =>
      new Worker(
        new URL("./fixtures/gaia-society-worker.mjs", import.meta.url),
        {
          workerData: {
            file: f.file,
            agent: guest,
            gate,
            command: {
              requestId: randomUUID(),
              action: "exhibition.respond",
              target: start.target,
              expectedVersion: 1,
              decision: "accept",
            },
          },
        },
      ),
  );
  try {
    await Promise.all(workers.map((w) => once(w, "message")));
    const results = workers.map((w) => once(w, "message"));
    const flag = new Int32Array(gate);
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
    const receipts = (await Promise.all(results)).map(([{ result }]) => result);
    assert.equal(
      receipts.filter((r) => r.reason === "GAIA_VERSION_CONFLICT").length,
      1,
    );
    const added = exhibitItem(
      f,
      owner,
      receipts.find((r) => r.status === "succeeded"),
    );
    const wall = f.world.clock();
    const now = f.world.clockState().logicalMs;
    f.world.clock = () => wall + 5000 - now;
    rejected(
      command(f, guest, "exhibition.reschedule", added, { fromMs: 8000 }),
      "GAIA_VERSION_CONFLICT",
    );
    assert.equal(f.view(owner).exhibitions[0].phase, "open");
  } finally {
    await Promise.all(workers.map((w) => w.terminate()));
  }
});

function confirmedShow(f, fromMs = 5000) {
  return succeeded(
    command(f, guest, "exhibition.respond", scheduled(f, fromMs), {
      decision: "accept",
    }),
  );
}
for (const required of [true, false])
  test(
    "Continuum preserves explicit selection after withdrawing the last pick required=" +
      required,
    (t) => {
      const f = fixture(t);
      jointResult(f);
      const added = exhibitItem(
        f,
        guest,
        exhibitItem(f, owner, confirmedShow(f)),
      );
      const view = () => f.view(owner).exhibitions[0];
      const [one, two] = view().entries;
      const arranged = succeeded(
        command(f, owner, "exhibition.arrange", added, {
          selection: [{ id: one.id, required }],
        }),
      );
      succeeded(
        command(f, owner, "exhibition.withdraw", arranged, {
          contributionId: one.id,
        }),
      );
      f.restart();
      assert.deepEqual(publicExhibitions(f.world.db)[0].entries, []);
      assert.deepEqual(f.view(other).exhibitions[0].entries, []);
      const hint = () =>
        residentExhibitionTodos(
          f.world.db,
          f.world.observe(owner).avatar.id,
          f.world.clockState().logicalMs,
        )[0].text;
      assert.match(hint(), /摆好了 0 件.*负责人重新选择展品/);
      f.advance(5100);
      assert.notEqual(view().phase, "open");
      assert.match(hint(), /负责人重新选择展品/);
      succeeded(
        command(f, owner, "exhibition.arrange", view(), {
          selection: [{ id: two.id, required }],
        }),
      );
      f.restart();
      f.advance(1000);
      assert.equal(view().phase, "open");
      assert.equal(
        exhibitionTrace(f.world.db, added.target).filter(
          (e) => e.type === "society.exhibition.opened",
        ).length,
        1,
      );
    },
  );
for (const decision of ["accept", "decline"])
  test(
    "Continuum never infers transfer while a time is pending " + decision,
    (t) => {
      const f = fixture(t);
      const proposed = succeeded(
        command(f, guest, "exhibition.reschedule", confirmedShow(f), {
          fromMs: 7000,
        }),
      );
      const offer = succeeded(
        command(f, owner, "exhibition.transfer", proposed),
      );
      const before = f.view(guest).exhibitions[0];
      for (const args of [{ decision }, { decision, transfer: false }]) {
        rejected(
          command(f, guest, "exhibition.respond", offer, args),
          "GAIA_TARGET_UNAVAILABLE",
        );
        assert.deepEqual(f.view(guest).exhibitions[0], before);
      }
      succeeded(
        command(f, guest, "exhibition.respond", offer, {
          decision,
          transfer: true,
        }),
      );
      const after = f.view(guest).exhibitions[0];
      assert.equal(after.owner, decision === "accept");
      assert.deepEqual(after.pending, before.pending);
      assert.deepEqual(after.confirmed, before.confirmed);
      const only = succeeded(
        command(f, owner, "exhibition.transfer", confirmedShow(f)),
      );
      succeeded(command(f, guest, "exhibition.respond", only, { decision }));
      assert.equal(f.view(guest).exhibitions[0].owner, decision === "accept");
    },
  );
test("Continuum cancellation at zero has no reschedule action", (t) => {
  const f = fixture(t);
  succeeded(command(f, owner, "exhibition.close", confirmedShow(f)));
  assert.equal(f.view(owner).exhibitions[0].canReschedule, false);
});
for (const mode of ["book", "revoked", "photo", "mixed"])
  test("Continuum offline advancement defers host sources " + mode, (t) => {
    const f = fixture(t);
    const db = f.world.db;
    const book = { kind: "book", id: randomUUID(), publishedAt: 100 };
    const photo = { kind: "photo", id: randomUUID() };
    const tools = ["story_circle"];
    const runtime = {
      config: { gaia: { avatarRoles: [owner, guest] } },
      agent: () => ({ tools }),
      gaia: {
        exhibitionPhoto: () => ({ owner, generation: "generation:" + owner }),
      },
    };
    db.exec(
      "CREATE TABLE habitat_story_books(id TEXT,shelf TEXT,document TEXT)",
    );
    db.prepare("INSERT INTO habitat_story_books VALUES(?,'library',?)").run(
      book.id,
      JSON.stringify({
        title: "花",
        publishedAt: 100,
        paragraphs: [{ author: { key: "generation:" + owner } }],
      }),
    );
    let last = confirmedShow(f, 9000);
    const act = (action, params) =>
      (last = succeeded(
        f.act(
          owner,
          "exhibition." + action,
          { target: last.target, expectedVersion: last.version, ...params },
          { exhibit: { runtime, bookAccess: true } },
        ),
      ));
    for (const source of mode === "mixed"
      ? [book, photo]
      : [mode === "photo" ? photo : book])
      act("contribute", { source });
    if (mode === "mixed")
      act("arrange", {
        selection: f
          .view(owner)
          .exhibitions[0].entries.map((e) => ({ id: e.id, required: true })),
      });
    const otherShow = confirmedShow(f, 9500);
    f.restart();
    f.advance(10000);
    f.advance(100);
    const view = (id) => f.view(owner).exhibitions.find((e) => e.id === id);
    assert.equal(view(otherShow.target).openBlockedReason, "empty");
    assert.equal(view(last.target).version, last.version);
    assert.equal(f.world.clockState().logicalMs, 10100);
    if (mode === "revoked" || mode === "mixed") tools.length = 0;
    f.restart();
    f.world.exhibitionRuntime = runtime;
    f.advance(1);
    f.advance(1);
    const show = view(last.target);
    assert.equal(show.version, last.version + 1);
    if (mode === "revoked" || mode === "mixed")
      assert.equal(
        show.openBlockedReason,
        mode === "mixed" ? "missing-required" : "empty",
      );
    else assert.equal(show.phase, "open");
  });

test("Continuum all optional picks unavailable need reselection before and after the deadline", (t) => {
  const f = fixture(t);
  jointResult(f);
  const last = exhibitItem(f, owner, confirmedShow(f));
  const view = () => f.view(owner).exhibitions[0];
  const entry = view().entries[0];
  succeeded(
    command(f, owner, "exhibition.arrange", last, {
      selection: [{ id: entry.id, required: false }],
    }),
  );
  succeeded(
    command(f, owner, "item.place", entry.source, { placement: "stored" }),
  );
  const check = () => {
    const hint = residentExhibitionTodos(
      f.world.db,
      f.world.observe(owner).avatar.id,
      f.world.clockState().logicalMs,
    )[0].text;
    assert.match(hint, /负责人重新选择展品/);
    assert.doesNotMatch(hint, /补展品或改时间|到点就开场/);
  };
  check();
  f.advance(5100);
  check();
  assert.equal(view().openBlockedReason, "selection-empty");
});

test("Guild natural path: handover, independent derivative, remote withdrawal, gift and solo encore", (t) => {
  const f = fixture(t);
  jointResult(f);
  const step = (who, name, prior, params) =>
    succeeded(command(f, who, "exhibition." + name, prior, params));
  const start = succeeded(
    f.act(owner, "exhibition.create", {
      theme: "海风",
      seriesName: "月展",
      placeId: "garden",
      recipient: guest,
      fromMs: 5000,
    }),
  );
  const agreed = step(guest, "respond", start, { decision: "accept" });
  const both = exhibitItem(f, guest, exhibitItem(f, owner, agreed));
  const changed = step(guest, "reschedule", both, { fromMs: 8000 });
  const taken = step(guest, "respond", step(owner, "transfer", changed), {
    transfer: true,
    decision: "accept",
  });
  step(owner, "leave", taken, { keepContributions: true });
  f.restart();
  f.advance(5100);
  const first = f.view(other).exhibitions[0];
  assert.equal(first.phase, "open");
  assert.deepEqual(
    first.entries.map((e) => e.authorName),
    [owner, guest],
  );
  const derive = {
    entryId: first.entries[0].id,
    title: "拾光",
    description: "一小片云",
    requestId: randomUUID(),
  };
  const work = step(other, "derive", first, derive);
  assert.deepEqual(step(other, "derive", first, derive), work);
  const next = {
    continuedFrom: first.id,
    expectedVersion: first.version,
    fromMs: 10000,
    requestId: randomUUID(),
  };
  const second = succeeded(f.act(guest, "exhibition.create", next));
  assert.deepEqual(f.act(guest, "exhibition.create", next), second);
  rejected(
    f.act(guest, "exhibition.create", { ...next, requestId: randomUUID() }),
    "GAIA_SOCIETY_CONFLICT",
  );
  const invite = step(guest, "invite", second, { recipient: other });
  const declined = step(other, "respond", invite, { decision: "decline" });
  const canceled = step(
    guest,
    "cancel_invite",
    step(guest, "invite", declined, { recipient: owner }),
  );
  const counter = step(
    other,
    "reschedule",
    step(guest, "invite", canceled, { recipient: other }),
    { fromMs: 12000, expiresAtMs: 9000 },
  );
  assert.equal(f.view(guest).exhibitions[0].confirmed.fromMs, 10000);
  const move = f.world
    .observe(owner)
    .availableActions.find((x) => x.action === "move");
  succeeded(f.world.act(owner, { ...move, requestId: randomUUID() }));
  const remote = f.view(owner).exhibitions.find((x) => x.id === first.id);
  assert.deepEqual(remote, {
    id: first.id,
    version: first.version,
    entries: [{ id: derive.entryId, mine: true }],
  });
  rejected(
    command(f, owner, "exhibition.withdraw", remote, {
      contributionId: first.entries[1].id,
    }),
    "GAIA_TARGET_UNAVAILABLE",
  );
  const remove = { contributionId: derive.entryId, requestId: randomUUID() };
  const withdrawn = step(owner, "withdraw", remote, remove);
  assert.deepEqual(step(owner, "withdraw", remote, remove), withdrawn);
  rejected(
    command(f, other, "exhibition.derive", withdrawn, {
      ...derive,
      requestId: randomUUID(),
    }),
    "GAIA_TARGET_UNAVAILABLE",
  );
  const published = publicExhibitions(f.world.db).find(
    (s) => s.id === first.id,
  );
  assert.deepEqual(published.vacantSlots, [1]);
  assert.equal(published.phase, "open");
  assert.equal(published.entries[0].slot, 2);
  assert.equal(published.entries[0].authorName, guest);
  succeeded(command(f, other, "item.offer", work, { recipient: guest }));
  const received = f.view(guest).items.find((i) => i.id === work.target);
  assert.equal(received.work.creatorName, other);
  assert.equal(received.work.derivedFrom.originalAuthorName, owner);
  assert.deepEqual(Object.keys(received.work.derivedFrom).sort(), [
    "entryId",
    "exhibitionId",
    "originalAuthorAvatarId",
    "originalAuthorName",
    "sourceKind",
  ]);
  const placed = succeeded(
    command(f, guest, "item.place", received, { placement: "public" }),
  );
  step(guest, "contribute", counter, {
    source: { kind: "item", id: received.id, version: placed.version },
  });
  f.advance(5100);
  const encore = publicExhibitions(f.world.db).find(
    (s) => s.id === second.target,
  );
  assert.equal(encore.phase, "open");
  assert.equal(encore.edition, 2);
  assert.equal(encore.entries[0].credit, owner);
  assert.equal(encore.entries[0].authorName, other);
  assert.equal(encore.entries[0].title, "拾光");
});
test("Guild ended handover preserves history and concurrent continuation reuses a canceled edition", async (t) => {
  const f = fixture(t);
  jointResult(f);
  exhibitItem(
    f,
    owner,
    succeeded(
      command(f, guest, "exhibition.respond", scheduled(f), {
        decision: "accept",
      }),
    ),
  );
  f.advance(5100);
  const closed = succeeded(
    command(f, owner, "exhibition.close", f.view(owner).exhibitions[0]),
  );
  const offer = succeeded(command(f, owner, "exhibition.transfer", closed));
  const done = succeeded(
    command(f, guest, "exhibition.respond", offer, {
      decision: "accept",
      transfer: true,
    }),
  );
  assert.equal(f.view(owner).exhibitions[0].owner, true);
  const args = {
    continuedFrom: done.target,
    expectedVersion: done.version,
    seriesName: "春天",
  };
  rejected(f.act(owner, "exhibition.create", args), "GAIA_TARGET_UNAVAILABLE");
  const gate = new SharedArrayBuffer(4);
  const workers = [1, 2].map(
    () =>
      new Worker(
        new URL("./fixtures/gaia-society-worker.mjs", import.meta.url),
        {
          workerData: {
            file: f.file,
            agent: guest,
            gate,
            command: {
              action: "exhibition.create",
              requestId: randomUUID(),
              ...args,
            },
          },
        },
      ),
  );
  try {
    await Promise.all(workers.map((w) => once(w, "message")));
    const results = workers.map((w) => once(w, "message"));
    const flag = new Int32Array(gate);
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
    const receipts = (await Promise.all(results)).map(([{ result }]) => result);
    assert.equal(receipts.filter((x) => x.status === "succeeded").length, 1);
    succeeded(
      command(
        f,
        guest,
        "exhibition.close",
        receipts.find((x) => x.status === "succeeded"),
      ),
    );
    const retry = succeeded(f.act(guest, "exhibition.create", args));
    succeeded(
      command(f, guest, "exhibition.reschedule", retry, { fromMs: 8000 }),
    );
    assert.equal(f.view(guest).exhibitions[0].edition, 2);
  } finally {
    await Promise.all(workers.map((w) => w.terminate()));
  }
});

test("Guild opens legacy exhibitions read-only and upgrades the first withdrawal without a migration", (t) => {
  const f = fixture(t);
  jointResult(f);
  exhibitItem(f, owner, confirmedShow(f));
  f.advance(10000);
  const db = f.world.db;
  const before = f.view(owner).exhibitions[0];
  assert.equal(before.phase, "open");
  db.exec(
    "UPDATE events SET payload=json_remove(payload,'$.vacantSlots','$.entries[0].slot') WHERE type='society.exhibition.revised'; DROP TABLE society_exhibition_schedules",
  );
  const old = new WorldKernel(f.file, { readOnly: true });
  try {
    assert.equal(publicExhibitions(old.db)[0].entries[0].slot, 1);
    assert.equal(
      old.db
        .prepare(
          "SELECT json_type(payload,'$.vacantSlots') AS slots FROM events WHERE type='society.exhibition.revised' ORDER BY seq DESC LIMIT 1",
        )
        .get().slots,
      null,
    );
  } finally {
    old.close();
  }
  f.restart();
  succeeded(
    command(f, owner, "exhibition.withdraw", before, {
      contributionId: before.entries[0].id,
    }),
  );
  assert.deepEqual(publicExhibitions(f.world.db)[0].vacantSlots, [1]);
  assert.deepEqual(publicExhibitions(f.world.db)[0].entries, []);
});

for (const retired of [false, true])
  test(
    "Guild unanswered ended handover does not veto continuation retired=" +
      retired,
    (t) => {
      const f = fixture(t);
      jointResult(f);
      exhibitItem(f, owner, confirmedShow(f));
      f.advance(5100);
      const closed = succeeded(
        command(f, owner, "exhibition.close", f.view(owner).exhibitions[0]),
      );
      const offer = succeeded(command(f, owner, "exhibition.transfer", closed));
      if (retired) f.world.releaseResidents((id) => id === guest);
      f.advance(86400000);
      f.restart();
      assert.equal(f.view(owner).exhibitions[0].canContinue, true);
      assert.match(
        residentExhibitionTodos(
          f.world.db,
          f.world.observe(owner).avatar.id,
          86405100,
        )[0].text,
        /直接续办/,
      );
      const params = {
        continuedFrom: offer.target,
        expectedVersion: offer.version,
      };
      succeeded(f.act(owner, "exhibition.create", params));
      const parent = f
        .view(owner)
        .exhibitions.find((x) => x.id === offer.target);
      assert.equal(parent.transferPending, false);
      assert.equal(parent.phase, "ended");
      assert.equal(parent.owner, true);
      assert.equal(parent.version, offer.version + 1);
      if (retired) f.world.bindAvatar(guest, "generation:" + guest);
      rejected(
        command(f, guest, "exhibition.respond", offer, {
          transfer: true,
          decision: "accept",
        }),
        "GAIA_VERSION_CONFLICT",
      );
      assert.deepEqual(
        residentExhibitionTodos(
          f.world.db,
          f.world.observe(guest).avatar.id,
          86405100,
        ),
        [],
      );
    },
  );

test("Guild unselected submission remains withdrawable locally, away and after reinvitation", (t) => {
  const f = fixture(t);
  jointResult(f);
  const both = exhibitItem(f, guest, exhibitItem(f, owner, confirmedShow(f)));
  const [a, b] = f.view(owner).exhibitions[0].entries;
  const arranged = succeeded(
    command(f, owner, "exhibition.arrange", both, {
      selection: [{ id: a.id, required: true }],
    }),
  );
  const left = succeeded(
    command(f, guest, "exhibition.leave", arranged, {
      keepContributions: true,
    }),
  );
  const check = () => {
    const view = f.view(guest);
    const show = view.exhibitions[0];
    assert.deepEqual(
      show.entries.filter((e) => e.mine),
      [{ id: b.id, mine: true }],
    );
    assert.ok(
      view.availableActions.some(
        (x) =>
          x.action === "exhibition.withdraw" &&
          x.contributionId === b.id &&
          x.expectedVersion === show.version,
      ),
    );
    assert.ok(!show.owner);
  };
  check();
  succeeded(
    f.world.act(guest, {
      ...f.world
        .observe(guest)
        .availableActions.find((x) => x.action === "move"),
      requestId: randomUUID(),
    }),
  );
  check();
  const again = succeeded(
    command(f, owner, "exhibition.invite", left, { recipient: guest }),
  );
  check();
  const opened = succeeded(
    command(f, owner, "exhibition.open", again, {
      opening: { capacity: 2, durationMs: 60000 },
    }),
  );
  check();
  const args = { contributionId: b.id, requestId: randomUUID() };
  const withdraw = () =>
    succeeded(command(f, guest, "exhibition.withdraw", opened, args));
  const result = withdraw();
  assert.deepEqual(withdraw(), result);
  assert.deepEqual(societyActionStatus(f.world, guest, args.requestId), result);
  assert.ok(!("phase" in result) && !("activityId" in result));
  assert.deepEqual(publicExhibitions(f.world.db)[0].vacantSlots, []);
});

test("Guild old automatic selection cannot prove optional positions", (t) => {
  const f = fixture(t);
  jointResult(f);
  const last = exhibitItem(f, guest, exhibitItem(f, owner, confirmedShow(f)));
  succeeded(
    command(f, owner, "exhibition.arrange", last, {
      selection: f
        .view(owner)
        .exhibitions[0].entries.map(({ id }) => ({ id, required: false })),
    }),
  );
  f.world.releaseResidents((id) => id === owner);
  f.advance(5100);
  // Phase I retained false on both entries, even when only one resolved.
  f.world.db.exec(
    "UPDATE events SET payload=json_remove(payload,'$.vacantSlots','$.entries[0].slot','$.entries[1].slot') WHERE type='society.exhibition.revised'",
  );
  const old = new WorldKernel(f.file, { readOnly: true });
  try {
    const [show] = publicExhibitions(old.db);
    assert.deepEqual(show.vacantSlots, []);
    assert.deepEqual(
      show.entries.map((e) => e.authorName),
      [guest],
    );
    assert.equal(show.entries[0].slot, undefined);
  } finally {
    old.close();
  }
  f.restart();
  f.world.bindAvatar(owner, "generation:" + owner);
  assert.ok(
    !publicExhibitions(f.world.db)[0].entries.some(
      (e) => e.authorName === owner && e.slot,
    ),
  );
});

test("Guild retains organizer options when an invited resident departs", (t) => {
  const f = fixture(t);
  const solo = succeeded(
    f.act(owner, "exhibition.create", {
      theme: "潮",
      placeId: "garden",
      fromMs: 9000,
    }),
  );
  succeeded(command(f, owner, "exhibition.invite", solo, { recipient: guest }));
  f.world.releaseResidents((id) => id === guest);
  const [hint] = residentExhibitionTodos(
    f.world.db,
    f.world.observe(owner).avatar.id,
    100,
  );
  assert.match(hint.text, /原定.*仍有效/);
  assert.ok(hint.actions.includes("exhibition.cancel_invite"));
});

for (const mode of ["single", "repair", "oldwithdraw"])
  test(
    "Guild recovers proven positions from the first opening: " + mode,
    (t) => {
      const f = fixture(t);
      jointResult(f);
      const both = exhibitItem(
        f,
        guest,
        exhibitItem(f, owner, confirmedShow(f)),
      );
      const read = (who) => f.view(who).exhibitions[0];
      const [a, b] = read(owner).entries;
      const selection = (mode === "single" ? [a] : [a, b]).map(({ id }) => ({
        id,
        required: mode === "oldwithdraw",
      }));
      const arrange = (prior) =>
        succeeded(
          command(f, owner, "exhibition.arrange", prior, { selection }),
        );
      arrange(both);
      if (mode === "repair")
        f.world.releaseResidents((id) => id === owner || id === guest);
      f.advance(5100);
      if (mode === "repair") {
        assert.notEqual(read(owner).phase, "open");
        for (const id of [owner, guest])
          f.world.bindAvatar(id, "generation:" + id);
        assert.equal(arrange(read(owner)).phase, "open");
      }
      const withdraw = () =>
        succeeded(
          command(f, owner, "exhibition.withdraw", read(owner), {
            contributionId: a.id,
          }),
        );
      if (mode === "oldwithdraw") withdraw();
      // Phase I wrote the same revision history without slot or vacancy fields.
      f.world.db.exec(
        "UPDATE events SET payload=json_remove(payload,'$.vacantSlots','$.entries[0].slot','$.entries[1].slot') WHERE type='society.exhibition.revised'",
      );
      f.restart();
      const derive = (e) =>
        command(f, other, "exhibition.derive", read(other), {
          entryId: e.id,
          title: "星",
          description: "星光",
        });
      const slots = () => read(other).entries.map((e) => [e.id, e.slot]);
      if (mode !== "oldwithdraw") {
        assert.deepEqual(
          slots(),
          mode === "single"
            ? [[a.id, 1]]
            : [
                [a.id, 1],
                [b.id, 2],
              ],
        );
        succeeded(derive(a));
        if (mode === "repair") succeeded(derive(b));
        else rejected(derive(b), "GAIA_TARGET_UNAVAILABLE");
        withdraw();
      }
      assert.deepEqual(slots(), mode === "single" ? [] : [[b.id, 2]]);
      assert.deepEqual(read(other).vacantSlots, [1]);
      rejected(derive(a), "GAIA_TARGET_UNAVAILABLE");
      if (mode !== "single") succeeded(derive(b));
      else rejected(derive(b), "GAIA_TARGET_UNAVAILABLE");
      assert.ok(!JSON.stringify(read(other)).includes(a.source.id));
    },
  );

test("Forge resolves the newest revision before access and freezes independent pieces", (t) => {
  const f = fixture(t);
  const baseline = new WorldKernel(f.file, { readOnly: true });
  try {
    assert.deepEqual(societyView(baseline, guest).templates, []);
    assert.equal(
      baseline.db.prepare("PRAGMA user_version").get().user_version,
      11,
    );
  } finally {
    baseline.close();
  }
  f.restart();
  const spec = { name: "木花架", description: "细木条搭成" };
  for (const bad of [
    { itemType: "flower-stand" },
    { name: "<img>" },
    { description: "https://example.org" },
    { materials: [{}] },
    { interaction: { label: "试一试", effect: "花开", script: "x" } },
  ])
    assert.throws(
      () => f.act(owner, "template.create", { ...spec, ...bad }),
      /GAIA_ACTION_INVALID/,
    );
  const first = succeeded(f.act(owner, "template.create", spec));
  assert.deepEqual(f.view(guest).templates, []);
  const shared = succeeded(
    command(f, owner, "template.update", first, { sharedWith: [guest] }),
  );
  rejected(
    command(f, guest, "template.delete", shared),
    "GAIA_TARGET_UNAVAILABLE",
  );
  const [draft] = f
    .view(guest)
    .availableActions.filter((x) => x.action === "template.craft");
  const args = { ...draft, requestId: "make" };
  const made = succeeded(f.act(guest, draft.action, args));
  const placed = succeeded(
    command(f, guest, "item.place", made, { placement: "public" }),
  );
  const newer = succeeded(
    command(f, owner, "template.update", shared, {
      name: "新花架",
      visibility: "public",
    }),
  );
  rejected(f.act(guest, draft.action, draft), "GAIA_VERSION_CONFLICT");
  const hidden = succeeded(
    command(f, owner, "template.update", newer, { sharedWith: [] }),
  );
  assert.deepEqual(f.view(guest).templates, []);
  rejected(
    command(f, owner, "template.delete", newer),
    "GAIA_VERSION_CONFLICT",
  );
  succeeded(command(f, owner, "template.delete", hidden));
  f.restart();
  assert.deepEqual(f.view(owner).templates, []);
  assert.deepEqual(f.act(guest, draft.action, args), made);
  assert.throws(
    () => f.act(guest, draft.action, { ...args, name: "改名" }),
    /GAIA_REQUEST_CONFLICT/,
  );
  rejected(
    command(f, guest, "template.craft", shared),
    "GAIA_TARGET_UNAVAILABLE",
  );
  const use = succeeded(
    command(f, other, "item.use", placed, { requestId: "look" }),
  );
  assert.match(use.feedback, /木花架/);
  assert.deepEqual(
    command(f, other, "item.use", placed, { requestId: "look" }),
    use,
  );
  succeeded(command(f, owner, "item.use", placed));
  assert.equal(
    f.world.db
      .prepare("SELECT count(*) n FROM events WHERE type='society.item.used'")
      .get().n,
    2,
  );
  const piece = f.view(owner).items.find((x) => x.id === made.target);
  assert.equal(piece.version, placed.version);
  assert.equal(piece.kind, "craft");
  assert.equal(piece.work.template.version, 2);
  assert.equal(piece.work.materials, undefined);
  rejected(
    command(
      f,
      owner,
      "item.use",
      f.view(owner).items.find((x) => x.id === bench),
    ),
    "GAIA_TARGET_UNAVAILABLE",
  );
  const stored = succeeded(
    command(f, guest, "item.place", placed, { placement: "stored" }),
  );
  succeeded(command(f, guest, "item.give", stored, { recipient: other }));
});

test("Forge serializes simultaneous crafts and charges one last wood exactly once", async (t) => {
  const { installWorldPack, creationAct } =
    await import("../src/gaia/world-packs.mjs");
  const { default: pack } = await import(
    "../src/gaia/packs/flower-stand.json",
    { with: { type: "json" } }
  );
  const f = fixture(t);
  installWorldPack(f.world, pack);
  const template = succeeded(
    f.act(owner, "template.create", {
      name: "木花架",
      description: "花枝",
      visibility: "public",
      materials: [
        { packId: pack.packId, packVersion: 1, material: "wood", count: 1 },
      ],
    }),
  );
  for (const role of [guest, other]) {
    succeeded(
      creationAct(f.world, role, {
        requestId: "wood",
        action: "materials.claim",
        packId: pack.packId,
        version: 1,
      }),
    );
    const stock = () =>
      f.world.db.prepare("SELECT sum(quantity) n FROM pack_materials").get().n;
    const count = stock();
    succeeded(command(f, role, "template.preview", template));
    assert.equal(stock(), count);
    const gate = new SharedArrayBuffer(4);
    const workers = [1, 2].map(
      (n) =>
        new Worker(
          new URL("./fixtures/gaia-society-worker.mjs", import.meta.url),
          {
            workerData: {
              file: f.file,
              agent: role,
              gate,
              command: {
                requestId: role === guest ? "same" : "make" + n,
                action: "template.craft",
                target: template.target,
                expectedVersion: 1,
              },
            },
          },
        ),
    );
    try {
      await Promise.all(workers.map((w) => once(w, "message")));
      const results = workers.map((w) => once(w, "message"));
      const flag = new Int32Array(gate);
      Atomics.store(flag, 0, 1);
      Atomics.notify(flag, 0);
      const receipts = (await Promise.all(results)).map(
        ([{ result }]) => result,
      );
      if (role === guest) assert.deepEqual(receipts[0], receipts[1]);
      else
        assert.match(
          receipts.find((r) => r.status === "rejected").feedback,
          /还差 1 份 wood/,
        );
      assert.equal(
        f.view(role).items.filter((i) => i.kind === "craft").length,
        1,
      );
    } finally {
      await Promise.all(workers.map((w) => w.terminate()));
    }
  }
});

test("Forge author can round-trip resident IDs without handing a recipe to a replacement", (t) => {
  const f = fixture(t);
  const first = succeeded(
    f.act(owner, "template.create", {
      name: "风车",
      description: "纸制",
      sharedWith: [guest],
    }),
  );
  const list = () => f.view(owner).templates[0].sharedWith;
  assert.deepEqual(list(), [guest]);
  const next = succeeded(
    command(f, owner, "template.update", first, {
      sharedWith: [...list(), other],
    }),
  );
  assert.deepEqual(list(), [guest, other]);
  succeeded(
    command(f, owner, "template.update", next, {
      sharedWith: list().filter((id) => id !== other),
    }),
  );
  assert.deepEqual(f.view(other).templates, []);
  f.world.bindAvatar(guest, "replacement");
  assert.deepEqual(list(), []);
  assert.deepEqual(f.view(guest).templates, []);
});

test("Forge legacy template members never reveal co-recipients through history", async (t) => {
  const { personalHistory } = await import("../src/gaia/society.mjs");
  const f = fixture(t);
  const first = succeeded(
    f.act(owner, "template.create", {
      name: "风车",
      description: "纸制",
      sharedWith: [guest, other],
    }),
  );
  const db = f.world.db;
  const members = db
    .prepare("SELECT count(*) n FROM society_event_members WHERE seq=?")
    .get(first.eventSeq).n;
  db.prepare(
    "INSERT OR IGNORE INTO society_event_members SELECT ?,entity_id FROM avatars",
  ).run(first.eventSeq);
  const check = () =>
    assert.deepEqual(
      personalHistory(f.world, guest, {
        withResident: other,
        itemId: first.target,
      }).events,
      [],
    );
  check();
  const revoked = succeeded(
    command(f, owner, "template.update", first, { sharedWith: [] }),
  );
  check();
  succeeded(command(f, owner, "template.delete", revoked));
  check();
  assert.equal(members, 1);
  assert.equal(
    personalHistory(f.world, owner, { itemId: first.target }).events.length,
    3,
  );
});

test("Forge text distinguishes ordinary prose from markup and network references", () => {
  const valid = (description) =>
    societyCommandSchema.safeParse({
      requestId: "text",
      action: "template.create",
      name: "作品",
      description,
    }).success;
  for (const text of [
    "木牌（宽度 < 20 cm）",
    "花架 <3",
    "手绘👩‍🎨",
    "metadata: 色卡",
    "蓝//白",
    "春日 //秋日",
  ])
    assert.ok(valid(text), text);
  for (const text of [
    "//example.org/a",
    "//192.0.2.1/path",
    "//[2001:db8::1]/",
    "https://example.org",
    "<svg onload=x>",
    "<svg/onload=x>",
    "<br/>",
    "javascript:alert(1)",
    "data:text/html,hello",
    "a\nb",
    "a\u202eb",
    "a".repeat(241),
  ])
    assert.ok(!valid(text), text);
});

test("Forge rejects explicit URL schemes regardless of the first host character", () => {
  const base = {
    requestId: "external",
    action: "template.create",
    name: "花架",
    description: "原木",
    visibility: "public",
  };
  for (const url of ["https://🌸.example/", "https://%65xample.org/"]) {
    for (const field of [
      { description: url },
      { interaction: { label: "看花", effect: url } },
    ])
      assert.equal(
        societyCommandSchema.safeParse({ ...base, ...field }).success,
        false,
        JSON.stringify(field),
      );
  }
});

test("Forge bulk templates leave drafts for local use and exhibition invitations", (t) => {
  const f = fixture(t);
  const make = () =>
    succeeded(
      f.act(guest, "template.create", { name: "风车", description: "纸制" }),
    );
  const piece = succeeded(command(f, guest, "template.craft", make()));
  succeeded(command(f, guest, "item.place", piece, { placement: "public" }));
  for (let i = 0; i < 64; i++) make();
  succeeded(
    f.act(owner, "exhibition.create", {
      theme: "风",
      recipient: guest,
      placeId: "garden",
    }),
  );
  const { templates, availableActions } = f.view(guest);
  assert.equal(templates.length, 65);
  assert.equal(availableActions.length, 64);
  for (const action of ["item.use", "exhibition.respond", "template.craft"])
    assert.ok(
      availableActions.some((x) => x.action === action),
      action,
    );
});

test("Genesis validates definitions, isolates versions, runs and author privileges", async (t) => {
  const { hunt } = await import("./fixtures/hall-game.mjs");
  const { adminHallGame, hallGames, editGame } =
    await import("../src/gaia/hall-games.mjs");
  const { openWorldDatabase } = await import("../src/gaia/storage.mjs");
  const f = fixture(t);
  const human = (operation, params = {}) =>
    adminHallGame(
      {
        config: {},
        maintenance: { snapshot: () => ({}) },
        gaia: { publicWorld: () => f.world },
      },
      { gameId: target, operation, requestId: randomUUID(), ...params },
    );
  for (const patch of [
    { clues: [{ ...hunt.clues[0], requiresClueId: "lamp" }] },
    { puzzles: [{ ...hunt.puzzles[0], choices: ["a", "b"] }] },
    { clues: [hunt.clues[0], hunt.clues[0]] },
    { puzzles: [{ ...hunt.puzzles[0], requiresClues: ["none"] }] },
  ])
    rejected(
      f.act(owner, "game.create", { ...hunt, ...patch }),
      "GAIA_ACTION_INVALID",
    );
  const { target } = succeeded(f.act(owner, "game.create", hunt));
  const db = f.world.db;
  assert.throws(() => editGame(db, f.world.observe(guest).avatar.id, target));
  const play = (operation, params = {}) =>
    f.act(guest, "game.play", { operation, target, gameVersion: 1, ...params });
  const { runId } = succeeded(play("start"));
  const h = succeeded(human("start", { gameVersion: 1, requestId: "same" }));
  assert.notEqual(h.runId, runId);
  assert.equal(
    human("start", { gameVersion: 1, requestId: "same" }).runId,
    h.runId,
  );
  assert.throws(
    () => human("start", { gameVersion: 2, requestId: "same" }),
    /CONFLICT/,
  );
  assert.match(play("inspect", { runId, clueId: "box" }).feedback, /小灯/);
  assert.equal(
    play("inspect", { runId, clueId: "lamp" }).game.clues[0].text,
    "hidden-lamp",
  );
  assert.doesNotMatch(JSON.stringify(human("read")), /hidden-|secret-/);
  const humanRun = { gameVersion: 1, runId: h.runId };
  succeeded(human("inspect", { ...humanRun, clueId: "lamp" }));
  succeeded(human("disable"));
  rejected(human("reset", humanRun), "GAIA_TARGET_UNAVAILABLE");
  rejected(play("reset", { runId }), "GAIA_TARGET_UNAVAILABLE");
  assert.equal(human("read").game.progress.state, "playing");
  rejected(
    f.act(owner, "game.update", {
      target,
      expectedVersion: 2,
      status: "active",
    }),
    "GAIA_TARGET_UNAVAILABLE",
  );
  succeeded(human("enable"));
  const resumed = succeeded(human("inspect", { ...humanRun, clueId: "box" }));
  assert.equal(resumed.game.progress.found, 2);
  const answer = {
    ...humanRun,
    requestId: "finish",
    puzzleId: "moon",
    answer: "secret-moon",
  };
  for (let i = 0; i < 2; i++)
    assert.equal(succeeded(human("solve", answer)).game.ending, hunt.ending);
  assert.equal(
    db
      .prepare("SELECT count(*) n FROM events WHERE type='society.game.solved'")
      .get().n,
    1,
  );
  assert.doesNotMatch(
    JSON.stringify(db.prepare("SELECT * FROM hall_game_human_requests").all()),
    /hidden-|secret-|acceptedAnswers/,
  );
  assert.equal(f.view(guest).games[0].progress.found, 1);
  const updated = succeeded(
    f.act(owner, "game.update", { target, expectedVersion: 3, ending: "新版" }),
  );
  assert.equal(updated.gameVersion, 2);
  assert.match(play("start", { runId }).feedback, /重开/);
  const reset = succeeded(play("reset", { gameVersion: 2, runId }));
  assert.notEqual(reset.runId, runId);
  rejected(
    play("inspect", { gameVersion: 2, runId, clueId: "lamp" }),
    "GAIA_VERSION_CONFLICT",
  );
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  db.exec(
    "DROP TABLE hall_game_runs;DROP TABLE hall_game_human_requests;DROP TABLE hall_games",
  );
  const old = openWorldDatabase(f.file, { readOnly: true });
  try {
    assert.deepEqual(hallGames(old, "garden"), []);
  } finally {
    old.close();
  }
  f.restart();
  assert.equal(
    f.world.db.prepare("PRAGMA user_version").get().user_version,
    11,
  );
  assert.deepEqual(f.view(guest).games, []);
});

test("Genesis isolates inconsistent clues, puzzle dependencies and completion metadata", async (t) => {
  const { hunt } = await import("./fixtures/hall-game.mjs");
  const f = fixture(t);
  const { target } = f.act(owner, "game.create", hunt);
  const neighbor = f.act(owner, "game.create", hunt);
  succeeded(
    f.act(guest, "game.play", { target, gameVersion: 1, operation: "start" }),
  );
  for (const [clues, solved] of [
    [["box"], []],
    [[], ["moon"]],
    [["lamp", "box"], ["moon"]],
  ]) {
    f.world.db
      .prepare(
        "UPDATE hall_game_runs SET discovered_clues=?,solved_puzzles=? WHERE game_id=?",
      )
      .run(JSON.stringify(clues), JSON.stringify(solved), target);
    const view = f.view(guest);
    assert.deepEqual(
      view.games.map((g) => g.id),
      [neighbor.target],
    );
    assert.doesNotMatch(JSON.stringify(view), /hidden-|secret-ending/);
  }
});

import { personalHistory } from "../src/gaia/society.mjs";
import { installWorldPack, creationAct } from "../src/gaia/world-packs.mjs";
import standPack from "../src/gaia/packs/flower-stand.json" with { type: "json" };
function piece(f, who) {
  const template = succeeded(
    f.act(who, "template.create", {
      name: "花架",
      description: "木制",
      interaction: { label: "摇一摇", effect: "铃响" },
    }),
  );
  const item = succeeded(command(f, who, "template.craft", template));
  succeeded(command(f, who, "template.delete", template));
  return {
    itemId: item.target,
    templateId: template.target,
    templateVersion: 1,
  };
}
function order(f, exchange, who = guest) {
  const { itemId, ...spec } = piece(f, who);
  const created = succeeded(
    f.act(owner, "commission.create", {
      recipient: who,
      title: "私下约请",
      exchange,
      ...spec,
    }),
  );
  const accepted = succeeded(
    command(f, who, "commission.respond", created, { decision: "accept" }),
  );
  const result = succeeded(
    command(f, who, "commission.fulfill", accepted, { itemId }),
  );
  return { ...result, itemId };
}
test("Industry free delivery preserves interactive authorship after template deletion", (t) => {
  const f = fixture(t);
  const old = new WorldKernel(f.file, { readOnly: true });
  try {
    assert.deepEqual(societyView(old, owner).commissions, []);
  } finally {
    old.close();
  }
  const done = order(f);
  assert.equal(done.commissionStatus, "fulfilled");
  const item = f.view(owner).items.find((i) => i.id === done.itemId);
  assert.equal(item.work.creatorName, guest);
  const placed = succeeded(
    command(f, owner, "item.place", item, { placement: "public" }),
  );
  const show = succeeded(
    command(f, guest, "exhibition.respond", scheduled(f), {
      decision: "accept",
    }),
  );
  succeeded(
    command(f, owner, "exhibition.contribute", show, {
      source: { kind: "item", id: item.id, version: placed.version },
    }),
  );
  assert.match(
    succeeded(command(f, other, "item.use", placed)).feedback,
    /铃响/,
  );
  assert.equal(f.view(owner).exhibitions[0].entries[0].authorName, guest);
  assert.equal(f.view(other).commissions.length, 0);
  assert.equal(
    f.view(owner).items.find((i) => i.id === item.id).version,
    placed.version,
  );
});
test("Industry item exchange returns, replays and rolls both transfers back on write failures", (t) => {
  const f = fixture(t),
    db = f.world.db;
  const payment = piece(f, owner).itemId;
  const d = order(f, { kind: "item", itemId: payment });
  assert.equal(f.view(owner).commissions[0].delivery.creatorName, guest);
  const back = succeeded(
    command(f, owner, "commission.respond", d, { decision: "return" }),
  );
  const confirm = { decision: "confirm", requestId: "confirm" };
  rejected(
    command(f, owner, "commission.respond", d, { decision: "confirm" }),
    "GAIA_VERSION_CONFLICT",
  );
  const next = succeeded(
    command(f, guest, "commission.fulfill", back, { itemId: d.itemId }),
  );
  const run = () => command(f, owner, "commission.respond", next, confirm);
  const audits = () =>
    db
      .prepare(
        "SELECT count(*) n FROM property_transfers WHERE source='commission' AND delivery_live=0",
      )
      .get().n;
  for (const [table, condition] of [
    ["property_transfers", "(SELECT count(*) FROM property_transfers)=1"],
    ["avatar_receipts", "1"],
  ]) {
    db.exec(
      `CREATE TEMP TRIGGER fail BEFORE INSERT ON ${table} WHEN ${condition} BEGIN SELECT RAISE(ABORT,'fault'); END`,
    );
    assert.throws(run, /fault/);
    db.exec("DROP TRIGGER fail");
    assert.equal(audits(), 0);
    assert.equal(f.view(owner).commissions[0].ready, true);
  }
  const done = succeeded(run());
  assert.deepEqual(run(), done);
  assert.throws(
    () =>
      command(f, owner, "commission.cancel", next, { requestId: "confirm" }),
    /GAIA_REQUEST_CONFLICT/,
  );
  assert.equal(audits(), 2);
  assert.equal(db.prepare("SELECT count(*) n FROM society_gifts").get().n, 0);
  for (const itemId of [payment, d.itemId]) {
    for (const who of [owner, guest, other])
      for (const withResident of [undefined, guest, owner, other]) {
        const events = personalHistory(f.world, who, {
          itemId,
          withResident,
        }).events;
        assert.equal(
          events.some((e) => e.seq === done.eventSeq),
          who !== other &&
            (!withResident || withResident === (who === owner ? guest : owner)),
        );
      }
  }
});
test("Industry decline and cancellation survive peer retirement", (t) => {
  const f = fixture(t);
  const ask = () =>
    succeeded(
      f.act(owner, "commission.create", { recipient: guest, title: "请帮忙" }),
    );
  assert.equal(
    succeeded(
      command(f, guest, "commission.respond", ask(), { decision: "decline" }),
    ).commissionStatus,
    "declined",
  );
  const d = order(f, { kind: "item", itemId: piece(f, owner).itemId });
  f.world.db
    .prepare("UPDATE avatars SET resident_active=0 WHERE agent_id=?")
    .run(guest);
  succeeded(command(f, owner, "commission.cancel", d));
});
async function raceOrders(f, commands) {
  const gate = new SharedArrayBuffer(4);
  const workers = commands.map(
    (command) =>
      new Worker(
        new URL("./fixtures/gaia-society-worker.mjs", import.meta.url),
        { workerData: { file: f.file, agent: owner, gate, command } },
      ),
  );
  try {
    await Promise.all(workers.map((w) => once(w, "message")));
    const results = workers.map((w) => once(w, "message"));
    const flag = new Int32Array(gate);
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
    return (await Promise.all(results)).map(([{ result }]) => result);
  } finally {
    await Promise.all(workers.map((w) => w.terminate()));
  }
}
test("Industry serializes cancellation and competing last material, with durable refusal", async (t) => {
  const f = fixture(t);
  installWorldPack(f.world, standPack);
  const wood = {
    packId: standPack.packId,
    packVersion: 1,
    material: "wood",
    count: 1,
  };
  const exchange = { kind: "materials", materials: [wood] };
  const claim = () =>
    succeeded(
      creationAct(f.world, owner, {
        action: "materials.claim",
        requestId: randomUUID(),
        packId: wood.packId,
        version: 1,
      }),
    );
  claim();
  const confirm = (d) => ({
    action: "commission.respond",
    requestId: randomUUID(),
    target: d.target,
    expectedVersion: d.version,
    decision: "confirm",
  });
  const commands = [guest, other].map((who) =>
    confirm(order(f, exchange, who)),
  );
  const results = await raceOrders(f, commands);
  const lost = results.findIndex((r) => r.status === "rejected");
  rejected(results[lost], "GAIA_PACK_MATERIALS");
  succeeded(results[1 - lost]);
  assert.equal(
    f.world.db.prepare("SELECT sum(quantity) n FROM pack_materials").get().n,
    1,
  );
  f.world.db
    .prepare("UPDATE pack_materials SET quantity=1 WHERE quantity=0")
    .run();
  assert.deepEqual(societyAct(f.world, owner, commands[lost]), results[lost]);
  const retry = { ...commands[lost], requestId: "retry" };
  const cancel = { ...retry, requestId: "cancel", action: "commission.cancel" };
  delete cancel.decision;
  const race = await raceOrders(f, [retry, cancel]);
  assert.equal(race.filter((r) => r.status === "succeeded").length, 1);
});

import rosePack from "../src/gaia/packs/rose.json" with { type: "json" };
test("Industry combines clipping counts, protects an open pavilion and retries after replenishment", (t) => {
  const f = fixture(t),
    db = f.world.db;
  installWorldPack(f.world, rosePack);
  const row = {
    packId: rosePack.packId,
    packVersion: 1,
    material: "garden-clipping",
    count: 1,
  };
  const d = order(f, { kind: "materials", materials: [row, row] });
  const avatar = f.world.observe(owner).avatar.id;
  db.prepare("INSERT INTO pack_materials VALUES(?,?,?,?,2)").run(
    avatar,
    row.packId,
    1,
    row.material,
  );
  const root = db
    .prepare(
      "INSERT INTO events(at_ms,type,payload) VALUES(0,'creation.test',?)",
    )
    .run(JSON.stringify({ design: { id: "rose" } })).lastInsertRowid;
  db.prepare(
    "INSERT INTO creation_space_proposals VALUES('rose',?,1,'rose','fixture','garden',?,'open',100000,1,?)",
  ).run(row.packId, avatar, root);
  assert.equal(f.view(owner).commissions[0].exchange.materials[0].count, 2);
  assert.equal(f.view(owner).commissions[0].ready, false);
  assert.equal(
    f.view(owner).availableActions.some((d) => d.decision === "confirm"),
    false,
  );
  rejected(
    command(f, owner, "commission.respond", d, { decision: "confirm" }),
    "GAIA_PACK_MATERIALS",
  );
  db.exec("UPDATE pack_materials SET quantity=3");
  const back = succeeded(
    command(f, owner, "commission.respond", d, { decision: "return" }),
  );
  const again = succeeded(
    command(f, guest, "commission.fulfill", back, { itemId: d.itemId }),
  );
  succeeded(
    command(f, owner, "commission.respond", again, { decision: "confirm" }),
  );
  assert.equal(
    db.prepare("SELECT quantity FROM pack_materials WHERE avatar=?").get(avatar)
      .quantity,
    1,
  );
  assert.equal(
    db
      .prepare("SELECT quantity FROM pack_materials WHERE avatar<>?")
      .get(avatar).quantity,
    2,
  );
  succeeded(
    creationAct(f.world, guest, {
      requestId: "later",
      action: "materials.claim",
      packId: row.packId,
      version: 1,
    }),
  );
  assert.equal(
    db
      .prepare("SELECT quantity FROM pack_materials WHERE avatar<>?")
      .get(avatar).quantity,
    3,
  );
});

test("Industry keeps authorship across owners and refuses replacement avatars or stale consideration", (t) => {
  const f = fixture(t);
  const { itemId } = piece(f, other);
  succeeded(
    command(
      f,
      other,
      "item.give",
      { id: itemId, version: 1 },
      { recipient: guest },
    ),
  );
  succeeded(
    f.world.act(guest, {
      requestId: "leave",
      action: "move",
      target: "hall",
      expectedVersion: f.world.observe(guest).avatar.version,
    }),
  );
  const price = piece(f, owner).itemId;
  const ask = succeeded(
    f.act(owner, "commission.create", {
      title: "随便一件",
      recipient: guest,
      exchange: { kind: "item", itemId: price },
    }),
  );
  rejected(
    command(f, other, "commission.respond", ask, { decision: "accept" }),
    "GAIA_TARGET_UNAVAILABLE",
  );
  const accepted = succeeded(
    command(f, guest, "commission.respond", ask, { decision: "accept" }),
  );
  f.restart();
  const d = succeeded(
    command(f, guest, "commission.fulfill", accepted, { itemId }),
  );
  assert.equal(f.view(owner).commissions[0].delivery.creatorName, other);
  assert.throws(
    () =>
      command(f, owner, "commission.respond", d, {
        decision: "confirm",
        itemId,
      }),
    /GAIA_ACTION_INVALID/,
  );
  const placed = succeeded(
    command(
      f,
      owner,
      "item.place",
      { id: price, version: 1 },
      { placement: "public" },
    ),
  );
  succeeded(command(f, owner, "item.place", placed, { placement: "stored" }));
  assert.equal(f.view(owner).commissions[0].ready, false);
  assert.equal(
    f.view(owner).availableActions.some((d) => d.decision === "confirm"),
    false,
  );
  rejected(
    command(f, owner, "commission.respond", d, { decision: "confirm" }),
    "GAIA_SOCIETY_CONFLICT",
  );
  f.world.bindAvatar(guest, "new-generation");
  assert.deepEqual(f.view(guest).commissions, []);
  rejected(
    command(f, guest, "commission.cancel", d),
    "GAIA_TARGET_UNAVAILABLE",
  );
  succeeded(command(f, owner, "commission.cancel", d));
});

test("Industry inspects a native stand by pinned label without attributing it to a replacement", (t) => {
  const f = fixture(t);
  installWorldPack(f.world, standPack);
  const craft = (action, extra = {}) =>
    succeeded(
      creationAct(f.world, other, {
        action,
        requestId: randomUUID(),
        packId: standPack.packId,
        version: 1,
        ...extra,
      }),
    );
  craft("materials.claim");
  const stand = craft("item.craft", { recipeId: "flower-stand" });
  succeeded(command(f, other, "item.give", stand, { recipient: guest }));
  const ask = succeeded(
    f.act(owner, "commission.create", {
      title: "架子",
      recipient: guest,
      exchange: { kind: "item", itemId: piece(f, owner).itemId },
    }),
  );
  const accepted = succeeded(
    command(f, guest, "commission.respond", ask, { decision: "accept" }),
  );
  const delivered = succeeded(
    command(f, guest, "commission.fulfill", accepted, { itemId: stand.target }),
  );
  const inspect = () => f.view(owner).commissions[0].delivery;
  assert.equal(inspect().name, "木花架");
  assert.equal(inspect().creatorName, other);
  f.world.bindAvatar(other, "replacement");
  assert.equal(inspect().creatorName, undefined);
  assert.equal(inspect().name, "木花架");
  succeeded(
    command(f, owner, "commission.respond", delivered, { decision: "confirm" }),
  );
});

test("an organizer can contribute while one invitation is unanswered and invite another only after withdrawal", (t) => {
  const f = fixture(t);
  jointResult(f);
  const start = succeeded(
    f.act(owner, "exhibition.create", {
      theme: "月亮",
      placeId: "garden",
      recipient: guest,
    }),
  );
  const show = () => f.view(owner).exhibitions[0];
  assert.equal(show().canInvite, false);
  assert.match(show().invitationHint, /等一位搭档.*两人.*投稿/);
  // Waiting is context for an organizer who looks, not a request to act again.
  assert.deepEqual(
    residentExhibitionTodos(f.world.db, f.world.observe(owner).avatar.id, 100),
    [],
  );
  rejected(
    command(f, owner, "exhibition.invite", start, { recipient: other }),
    "GAIA_TARGET_UNAVAILABLE",
  );
  assert.deepEqual(f.view(other).exhibitions, []);
  const entry = exhibitItem(f, owner, start);
  const canceled = succeeded(
    command(f, owner, "exhibition.cancel_invite", entry),
  );
  assert.equal(show().canInvite, true);
  assert.equal(show().invitationHint, undefined);
  succeeded(
    command(f, owner, "exhibition.invite", canceled, { recipient: other }),
  );
  assert.equal(f.view(other).exhibitions[0].id, show().id);
});

test("Resident wallets backfill once, isolate generations and never spend garden money", (t) => {
  const f = fixture(t);
  const balance = (who) => f.view(who).personalCoins;
  const entries = () =>
    f.world.db.prepare("SELECT count(*) n FROM resident_coin_entries").get().n;
  f.world.db.exec(
    "DROP TABLE resident_coin_entries; INSERT INTO property_garden_accounts VALUES(1,777)",
  );
  const old = new WorldKernel(f.file, { readOnly: true });
  try {
    assert.equal(societyView(old, owner).personalCoins, undefined);
  } finally {
    old.close();
  }
  f.restart();
  assert.deepEqual([owner, guest, other].map(balance), [300, 300, 300]);
  const args = { requestId: "tip", recipient: guest, amount: 300 };
  const send = () => f.act(owner, "wallet.transfer", args);
  const sent = succeeded(send());
  assert.equal(sent.payment.balanceAfter, 0);
  assert.equal(entries(), 5);
  assert.deepEqual([owner, guest, other].map(balance), [0, 600, 300]);
  assert.equal(
    societyEventsFor(f.world, other, sent.eventSeq - 1, 1).events.length,
    0,
  );
  assert.equal(
    societyEventsFor(f.world, guest, sent.eventSeq - 1, 1).events[0].type,
    "society.wallet.transferred",
  );
  assert.equal(societyActionStatus(f.world, guest, args.requestId), undefined);
  f.world.releaseResidents((id) => id === guest);
  rejected(
    f.act(other, "wallet.transfer", { recipient: guest, amount: 1 }),
    "GAIA_TARGET_UNAVAILABLE",
  );
  f.world.bindAvatar(guest, "generation:" + guest);
  f.restart();
  assert.deepEqual(send(), sent);
  assert.deepEqual(societyActionStatus(f.world, owner, args.requestId), sent);
  assert.throws(
    () => f.act(owner, "wallet.transfer", { ...args, amount: 5 }),
    /GAIA_REQUEST_CONFLICT/,
  );
  assert.equal(entries(), 5);
  rejected(
    f.act(owner, "wallet.transfer", { recipient: guest, amount: 1 }),
    "GAIA_WALLET_LOW",
  );
  rejected(
    f.act(owner, "commission.create", {
      recipient: guest,
      title: "一朵花",
      exchange: { kind: "coins", amount: 1 },
    }),
    "GAIA_WALLET_LOW",
  );
  assert.equal(
    f.world.db.prepare("SELECT balance FROM property_garden_accounts").get()
      .balance,
    777,
  );
  assert.equal(
    f.world.db.prepare("SELECT count(*) n FROM property_garden_ledger").get().n,
    0,
  );
  assert.equal(balance(guest), 600);
  f.world.bindAvatar(guest, "new-generation");
  assert.equal(balance(guest), 300);
  assert.equal(entries(), 6);
  assert.equal(
    societyEventsFor(f.world, guest, sent.eventSeq - 1, 1).events.length,
    0,
  );
  assert.deepEqual(send(), sent);
  assert.equal(balance(guest), 300);
});

test("Resident wallet rejects forged parties, invalid prices and unavailable peers", (t) => {
  const f = fixture(t);
  const gift = {
    action: "wallet.transfer",
    recipient: guest,
    amount: 25,
    requestId: "a",
  };
  for (const amount of [-3, 0, 1.2, "15", Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(
      societyCommandSchema.safeParse({ ...gift, amount }).success,
      false,
    );
    assert.equal(
      societyCommandSchema.safeParse({
        action: "commission.create",
        requestId: "b",
        title: "一朵花",
        recipient: guest,
        exchange: { kind: "coins", amount },
      }).success,
      false,
    );
  }
  for (const extra of [
    { payer: guest },
    { owner: guest },
    { source: "garden" },
  ])
    assert.equal(
      societyCommandSchema.safeParse({ ...gift, ...extra }).success,
      false,
    );
  for (const recipient of [owner, "unknown", guest])
    rejected(
      f.act(
        owner,
        "wallet.transfer",
        { recipient, amount: 5 },
        { eligibleAgentIds: [owner, other] },
      ),
      "GAIA_TARGET_UNAVAILABLE",
    );
  assert.equal(f.view(owner).personalCoins, 300);
});

test("Coin commission confirms atomically and keeps money on return, cancellation and rollback", (t) => {
  const f = fixture(t);
  const exchange = { kind: "coins", amount: 125 };
  const d = order(f, exchange);
  const funds = () => [owner, guest].map((role) => f.view(role).personalCoins);
  assert.deepEqual(funds(), [300, 300]);
  assert.equal(d.commissionStatus, "delivered");
  assert.deepEqual(f.view(owner).commissions[0].exchange, exchange);
  assert.equal(f.view(other).commissions.length, 0);
  const back = succeeded(
    command(f, owner, "commission.respond", d, { decision: "return" }),
  );
  const next = succeeded(
    command(f, guest, "commission.fulfill", back, { itemId: d.itemId }),
  );
  rejected(
    command(f, guest, "commission.respond", next, { decision: "confirm" }),
    "GAIA_TARGET_UNAVAILABLE",
  );
  const confirm = () =>
    command(f, owner, "commission.respond", next, {
      decision: "confirm",
      requestId: "coin-payment",
    });
  for (const table of ["property_transfers", "avatar_receipts"]) {
    f.world.db.exec(
      "CREATE TEMP TRIGGER interrupt_sale BEFORE INSERT ON " +
        table +
        " BEGIN SELECT RAISE(ABORT,'payment interrupted'); END",
    );
    assert.throws(confirm, /payment interrupted/);
    f.world.db.exec("DROP TRIGGER interrupt_sale");
    assert.deepEqual(funds(), [300, 300]);
    assert.ok(f.view(guest).items.some((row) => row.id === d.itemId));
    assert.equal(f.view(owner).commissions[0].status, "delivered");
  }
  const done = succeeded(confirm());
  assert.equal(done.commissionStatus, "fulfilled");
  assert.deepEqual(done.payment, {
    amount: 125,
    recipient: guest,
    balanceAfter: 175,
    reference: d.target,
  });
  f.restart();
  assert.deepEqual(confirm(), done);
  assert.deepEqual(funds(), [175, 425]);
  assert.ok(f.view(owner).items.some((row) => row.id === d.itemId));
  const canceled = order(f, exchange);
  succeeded(command(f, owner, "commission.cancel", canceled));
  assert.deepEqual(funds(), [175, 425]);
  const stale = order(f, exchange);
  succeeded(
    command(
      f,
      guest,
      "item.place",
      { id: stale.itemId, version: 1 },
      { placement: "public" },
    ),
  );
  rejected(
    command(f, owner, "commission.respond", stale, { decision: "confirm" }),
    "GAIA_SOCIETY_CONFLICT",
  );
  assert.deepEqual(funds(), [175, 425]);
});

test("Competing payments cannot overdraw, refill keeps rejected receipts and a fresh request can settle", async (t) => {
  const f = fixture(t);
  const terms = { kind: "coins", amount: 250 };
  const d = order(f, terms);
  const confirm = {
    action: "commission.respond",
    decision: "confirm",
    requestId: "invoice",
    target: d.target,
    expectedVersion: d.version,
  };
  const send = {
    action: "wallet.transfer",
    recipient: other,
    amount: 250,
    requestId: "tip",
  };
  const commands = [confirm, send];
  const results = await raceOrders(f, commands);
  const lost = results.findIndex((row) => row.status === "rejected");
  assert.ok(lost >= 0);
  rejected(results[lost], "GAIA_WALLET_LOW");
  succeeded(results[1 - lost]);
  assert.equal(f.view(owner).personalCoins, 50);
  if (lost === 0) {
    assert.equal(f.view(owner).commissions[0].ready, false);
    assert.equal(f.view(guest).commissions[0].ready, true);
    assert.ok(f.view(guest).items.some((row) => row.id === d.itemId));
  }
  const winner = lost === 0 ? other : guest;
  succeeded(
    f.act(winner, "wallet.transfer", { recipient: owner, amount: 200 }),
  );
  const retry = commands[lost];
  assert.deepEqual(f.act(owner, retry.action, retry), results[lost]);
  succeeded(f.act(owner, retry.action, { ...retry, requestId: "again" }));
  assert.equal(f.view(owner).personalCoins, 0);
  assert.equal(f.view(guest).personalCoins + f.view(other).personalCoins, 900);
  assert.equal(f.view(owner).commissions[0].status, "fulfilled");
});
