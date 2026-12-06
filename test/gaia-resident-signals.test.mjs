import { dropPrivateRoomSchemaForTest } from "./fixtures/gaia-schema.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withImmediateTransaction } from "../src/core/sqlite-transaction.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "gaia-residents-"));
  const file = join(directory, "world.sqlite");
  let now = 120_000;
  let world = new WorldKernel(file, { clock: () => now, create: true });
  world.initialize();
  world.setupCommunity();
  for (const id of ["a", "b", "c"]) world.bindAvatar(id, `${id}-1`);
  t.after(() => {
    world.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    get world() {
      return world;
    },
    advance: (ms) => {
      now += ms;
    },
    reopen() {
      world.close();
      world = new WorldKernel(file, { clock: () => now });
      world.recoverResidentSignalSubmissions();
      return world;
    },
  };
}

function move(world, agentId, target, requestId) {
  const action = world
    .observe(agentId)
    .availableActions.find(
      (entry) => entry.action === "move" && entry.target === target,
    );
  assert.ok(action);
  const receipt = world.act(agentId, { ...action, requestId });
  assert.equal(receipt.status, "succeeded");
  return receipt;
}

function door(world, agentId, direction, requestId) {
  const { generation, visitEpoch } = world.residentPresence(agentId);
  return withImmediateTransaction(world.db, () =>
    world.moveDoorResident(
      agentId,
      generation,
      visitEpoch,
      direction,
      requestId,
    ),
  );
}

test("speech freezes listeners and delivery epoch across moves, retries and identity replacement", (t) => {
  const { world } = fixture(t);
  move(world, "c", "hall", "c-left");
  const a = world.residentPresence("a");
  const b = world.residentPresence("b");
  const speech = { requestId: "flower", text: "The first flower opened" };
  const receipt = world.publishResidentSpeech(a, speech);
  move(world, "b", "hall", "b-left");
  move(world, "c", "garden", "c-arrived");
  assert.deepEqual(world.publishResidentSpeech(a, speech), receipt);
  assert.equal(world.pendingResidentSignals("a", "a-1").heard.length, 0);
  assert.equal(world.pendingResidentSignals("c", "c-1").heard.length, 0);
  assert.deepEqual(world.pendingResidentSignals("b", "b-1").heard, [
    {
      eventSeq: receipt.eventSeq,
      placeId: "garden",
      visitEpoch: b.visitEpoch,
      generation: "b-1",
      atMs: receipt.logicalMs,
      wallMs: 120_000,
      speaker: { agentId: "a", generation: "a-1" },
      text: speech.text,
    },
  ]);
  assert.ok(
    world
      .pendingResidentSignals("b", "b-1")
      .arrivals.some(
        ({ placeId, resident }) =>
          placeId === "hall" && resident.agentId === "b",
      ),
  );
  assert.throws(
    () => world.publishResidentSpeech(b, { requestId: "late", text: "Where?" }),
    /GAIA_VERSION_CONFLICT/,
  );
  move(world, "b", "garden", "b-returned");
  assert.throws(
    () => world.publishResidentSpeech(b, { requestId: "late", text: "Where?" }),
    /GAIA_VERSION_CONFLICT/,
  );
  world.bindAvatar("b", "b-2");
  assert.deepEqual(world.pendingResidentSignals("b", "b-2").heard, []);
  assert.deepEqual(world.pendingResidentSignals("b", "b-1").heard, []);
  assert.equal(
    world.markResidentSignals("b", "b-1", [receipt.eventSeq], "submitting"),
    0,
  );
});

test("uncertain submissions survive restart without replay, and per-listener claims are independent", (t) => {
  const f = fixture(t);
  let { world } = f;
  const speech = { requestId: "s", text: "Good morning" };
  const a = world.residentPresence("a");
  const receipt = world.publishResidentSpeech(a, speech);
  const ids = [receipt.eventSeq];
  assert.equal(world.markResidentSignals("b", "b-1", ids, "submitting"), 1);
  assert.equal(world.markResidentSignals("b", "b-1", ids, "submitting"), 0);
  assert.equal(world.markResidentSignals("c", "c-1", ids, "submitting"), 1);
  assert.equal(world.markResidentSignals("c", "c-1", ids, "pending"), 1);
  world = f.reopen();
  assert.deepEqual(world.publishResidentSpeech(a, speech), receipt);
  assert.equal(world.pendingResidentSignals("b", "b-1").heard.length, 0);
  assert.equal(world.pendingResidentSignals("c", "c-1").heard.length, 1);
  assert.equal(world.markResidentSignals("b", "b-1", ids, "presented"), 0);
  assert.equal(world.markResidentSignals("c", "c-1", ids, "submitting"), 1);
  assert.equal(world.markResidentSignals("c", "c-1", ids, "presented"), 1);
  assert.deepEqual(
    world.db
      .prepare(
        "SELECT state FROM resident_signals WHERE event_seq=? ORDER BY state",
      )
      .all(receipt.eventSeq)
      .map(({ state }) => state),
    ["presented", "unknown"],
  );
});

test("room speech includes only admitted residents and shares one durable speech budget", (t) => {
  const f = fixture(t);
  let { world } = f;
  world.configureAdminSpeechBudget(() => ({ maxTurns: 1, refreshMinutes: 1 }));
  for (const id of ["a", "b", "c"]) {
    move(world, id, "hall", `${id}-hall`);
    assert.ok(world.observe(id).exits.every(({ id }) => id !== "admin-room"));
  }
  door(world, "a", "enter", "admit-a");
  const preAdmission = world.publishResidentSpeech(
    world.residentPresence("a"),
    {
      requestId: "first",
      text: "Anyone here?",
    },
  );
  door(world, "b", "enter", "admit-b");
  const b = world.residentPresence("b");
  assert.throws(
    () => world.publishResidentSpeech(b, { requestId: "try", text: "Yes" }),
    /DESKTOP_BUDGET_EXHAUSTED/,
  );
  const ownerSpeech = { requestId: "hello", text: "Welcome" };
  const owner = world.publishAdministratorSpeech(ownerSpeech, () => {});
  const reply = world.publishResidentSpeech(b, {
    requestId: "reply",
    text: "Thanks",
  });
  assert.deepEqual(
    world.publishAdministratorSpeech(ownerSpeech, () => assert.fail()),
    owner,
  );
  assert.equal(world.administratorRoom().quota.remaining, 0);
  assert.deepEqual(
    world
      .pendingResidentSignals("a", "a-1")
      .heard.map(({ eventSeq }) => eventSeq),
    [owner.eventSeq, reply.eventSeq],
  );
  assert.deepEqual(
    world
      .pendingResidentSignals("b", "b-1")
      .heard.map(({ eventSeq }) => eventSeq),
    [owner.eventSeq],
  );
  assert.equal(world.pendingResidentSignals("c", "c-1").heard.length, 0);
  assert.deepEqual(
    world.administratorRoom().messages.map(({ eventSeq }) => eventSeq),
    [preAdmission.eventSeq, owner.eventSeq, reply.eventSeq],
  );
  move(world, "b", "hall", "b-left");
  assert.deepEqual(
    world.administratorRoom().residents.map(({ agentId }) => agentId),
    ["a"],
  );
  door(world, "b", "enter", "readmit-b");
  assert.throws(
    () => world.publishResidentSpeech(b, { requestId: "old", text: "Old" }),
    /GAIA_VERSION_CONFLICT/,
  );
  world = f.reopen();
  world.configureAdminSpeechBudget(() => ({ maxTurns: 1, refreshMinutes: 1 }));
  assert.equal(world.administratorRoom().quota.remaining, 0);
  f.advance(60_000);
  assert.equal(world.administratorRoom().quota.remaining, 1);
});

test("room speech freezes approved attachment descriptors without storing arbitrary media fields", (t) => {
  const { world } = fixture(t);
  move(world, "a", "hall", "a-hall");
  door(world, "a", "enter", "admit-a");
  const metadata = {
    id: "fixture-image",
    name: "Photo.png",
    mimeType: "image/png",
    bytes: 8,
  };
  const speech = {
    requestId: "owner-image",
    text: "",
    attachments: [{ ...metadata, data: "content-only" }],
  };
  const result = world.publishAdministratorSpeech(speech, () => {});
  assert.deepEqual(world.administratorSpeechStatus(speech.requestId), result);
  assert.deepEqual(
    world.pendingResidentSignals("a", "a-1").heard[0].attachments,
    [metadata],
  );
  assert.deepEqual(world.administratorRoom().messages[0].attachments, [
    metadata,
  ]);
  assert.deepEqual(world.pendingResidentSignals("b", "b-1").heard, []);
  const a = world.residentPresence("a");
  assert.throws(
    () => world.publishResidentSpeech(a, speech),
    /DESKTOP_ATTACHMENT_INVALID/,
  );
});

test("v9 speech and its presented evidence survive archive and private-room migrations", (t) => {
  const f = fixture(t);
  move(f.world, "a", "hall", "to-old-desk");
  door(f.world, "a", "enter", "enter-old-desk");
  const speech = { requestId: "old-world-speech", text: "Keep my old receipt" };
  const original = f.world.publishAdministratorSpeech(speech, () => {});
  const ids = [original.eventSeq];
  f.world.markResidentSignals("a", "a-1", ids, "submitting");
  f.world.markResidentSignals("a", "a-1", ids, "presented");
  dropPrivateRoomSchemaForTest(f.world.db);
  f.world.db.exec(`DROP INDEX resident_unarchived_signals;
    DROP INDEX events_place_speech;
    ALTER TABLE resident_signals DROP COLUMN archived;
    ALTER TABLE resident_signals DROP COLUMN priority_attempted;
    PRAGMA user_version=9;`);
  const upgraded = f.reopen();
  assert.equal(
    upgraded.db.prepare("PRAGMA user_version").get().user_version,
    11,
  );
  assert.deepEqual(
    upgraded.publishAdministratorPlaceSpeech("admin-room", speech, () =>
      assert.fail(),
    ),
    {
      worldReceipt: original,
      delivery: { placeMode: "private", deliveredCount: 1, wakeTargets: ["a"] },
    },
  );
  assert.equal(
    upgraded.presentedResidentSpeech("a", "a-1", { unarchived: true })[0]
      .eventSeq,
    original.eventSeq,
  );
  upgraded.acknowledgeResidentArchive("a", "a-1", ids);
  assert.deepEqual(
    upgraded.presentedResidentSpeech("a", "a-1", { unarchived: true }),
    [],
  );
  assert.equal(
    upgraded.presentedResidentSpeech("a", "a-1")[0].eventSeq,
    original.eventSeq,
  );
});
