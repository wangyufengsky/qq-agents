import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { ADMIN_ROOM, PORCH } from "../src/gaia/resident-signals.mjs";
import { WorldDoor } from "../src/gaia/world-door.mjs";
import { createServer } from "../src/server.mjs";

import { createDesktopRoomHost } from "../src/home/desktop-host.mjs";
import {
  config as runtimeConfig,
  fixture as runtimeFixture,
} from "./helpers.mjs";

function fixture(t) {
  let now = 100_000;
  const directory = mkdtempSync(join(tmpdir(), "world-door-"));
  const file = join(directory, "world.sqlite");
  const clock = () => now;
  let world = new WorldKernel(file, { create: true, clock });
  const generation = new Map([
    ["a", "a-1"],
    ["b", "b-1"],
  ]);
  const host = {
    desktopUnified: true,
    client: { worldDoorProtocol: 1 },
    live: { room: { epoch: randomUUID() } },
    connected: () => Boolean(host.client),
    notify() {},
    syncWorldRoom() {},
    catalog: () => [{ id: "a" }, { id: "b" }],
    runtime: {
      config: { gaia: { avatarRoles: ["a", "b"] } },
      gaia: {
        publicWorld: () => world,
        worldFor: () => world,
        gardenPropertyWorld: () => world,
      },
      home: { generation: (id) => generation.get(id) },
      now: clock,
    },
  };
  world.initialize();
  world.setupCommunity();
  for (const [id, identity] of generation) world.bindAvatar(id, identity);
  t.after(() => {
    world.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const door = new WorldDoor(host);
  const credentials = () => {
    const { connectionId, version } = door.snapshot();
    return { connectionId, version };
  };
  return {
    get world() {
      return world;
    },
    door,
    host,
    credentials,
    setMode: (mode) => door.setMode({ ...credentials(), mode }),
    advance: (ms) => {
      now += ms;
    },
    move: (id, target) => {
      const action = world
        .observe(id)
        .availableActions.find(
          ({ action, target: next }) => action === "move" && next === target,
        );
      assert.ok(action);
      assert.equal(
        world.act(id, { ...action, requestId: randomUUID() }).status,
        "succeeded",
      );
    },
    replace: (id) => {
      generation.set(id, id + "-2");
      world.bindAvatar(id, generation.get(id));
    },
    restart: () => {
      world.close();
      world = new WorldKernel(file, { clock });
      host.live.room.epoch = randomUUID();
      door.reconcile();
    },
  };
}

test("a knock requires both an owner answer and current native confirmation", (t) => {
  const f = fixture(t);
  f.move("a", PORCH);
  f.setMode("welcome");
  const requestId = randomUUID();
  const credentials = { requestId, ...f.credentials() };
  const knock = f.door.request("a", { requestId, kind: "knock" });
  assert.equal(knock.status, "pending");
  assert.equal(f.door.status("b", requestId).status, "unknown");
  assert.throws(() => f.door.confirm(credentials), /DESKTOP_VISIT_UNAVAILABLE/);
  assert.equal(
    f.door.answer({ ...credentials, accept: true }).status,
    "accepted",
  );
  assert.equal(f.world.residentPresence("a").placeId, PORCH);
  const admitted = f.door.confirm(credentials);
  assert.equal(admitted.status, "admitted");
  assert.equal(f.world.residentPresence("a").placeId, ADMIN_ROOM);
  assert.equal(f.door.isHere("a", f.world.residentPresence("a")), true);
  assert.deepEqual(f.door.confirm(credentials), admitted);

  f.restart();
  assert.equal(f.world.residentPresence("a").placeId, PORCH);
  assert.equal(f.door.isHere("a"), false);
  assert.deepEqual(f.door.status("a", requestId), admitted);
  assert.deepEqual(f.door.confirm(credentials), admitted);
  assert.equal(f.world.residentPresence("a").placeId, PORCH);
});

test("a changed door, later porch visit, expired offer or new identity rejects stale confirmation", (t) => {
  const f = fixture(t);
  f.move("a", PORCH);
  const enter = () => {
    const requestId = randomUUID();
    f.door.request("a", { requestId, kind: "enter" });
    return { requestId, ...f.credentials() };
  };
  f.setMode("always");
  const oldMode = enter();
  f.setMode("busy");
  f.setMode("always");
  assert.throws(() => f.door.confirm(oldMode), /DESKTOP_VISIT_UNAVAILABLE/);
  const away = enter();
  f.move("a", "garden");
  f.move("a", PORCH);
  assert.throws(() => f.door.confirm(away), /DESKTOP_VISIT_UNAVAILABLE/);
  const timed = enter();
  f.advance(5 * 60_000);
  assert.equal(f.door.status("a", timed.requestId).status, "expired");
  assert.throws(() => f.door.confirm(timed), /DESKTOP_VISIT_UNAVAILABLE/);
  const replaced = enter();
  f.replace("a");
  assert.equal(f.door.status("a", replaced.requestId).status, "unknown");
  assert.throws(() => f.door.confirm(replaced), /DESKTOP_VISIT_UNAVAILABLE/);
});

test("an invitation requires a decision and disconnection evicts only occupants", (t) => {
  const f = fixture(t);
  f.move("a", PORCH);
  f.setMode("busy");
  const requestId = randomUUID();
  const credentials = { requestId, ...f.credentials() };
  assert.equal(
    f.door.request("a", { requestId, kind: "invite" }).status,
    "offered",
  );
  assert.throws(
    () => f.door.answer({ ...credentials, accept: true }),
    /DESKTOP_VISIT_UNAVAILABLE/,
  );
  assert.equal(
    f.door.decide("a", { requestId, accept: true }).status,
    "accepted",
  );
  assert.equal(f.door.confirm(credentials).status, "admitted");
  f.host.client = null;
  f.door.reconcile();
  assert.equal(f.world.residentPresence("a").placeId, PORCH);
  assert.equal(f.world.residentPresence("b").placeId, "garden");
});

test("desktop host requires the native protocol and uses Gaia as the only room writer", (t) => {
  const cfg = runtimeConfig(2);
  cfg.desktopHome.enabled = true;
  cfg.gaia.avatarRoles = ["agent-0", "agent-1"];
  const { runtime } = runtimeFixture(t, {
    cfg,
    createDesktopHost: createDesktopRoomHost,
  });
  const host = runtime.desktopVisits;
  host.archive.publish({
    actor: "@administrator",
    speakerType: "administrator",
    speaker: "管理员",
    text: "legacy text",
    now: 10,
    present: [],
    identities: {},
    targets: [],
  });
  const world = runtime.gaia.worldFor("agent-0");
  const walk = world
    .observe("agent-0")
    .availableActions.find(
      ({ action, target }) => action === "move" && target === PORCH,
    );
  assert.ok(walk);
  world.act("agent-0", { ...walk, requestId: randomUUID() });
  const client = randomUUID();
  const command = (action, data, options) =>
    host.command({ client, action, data }, options);
  assert.deepEqual(command("sync", true), {
    enabled: true,
    desktopUpgradeRequired: true,
  });
  const opened = command("sync", true, { worldDoorProtocol: 1 });
  const { connectionId, version } = opened.worldDoor;
  command("door-mode", { connectionId, version, mode: "always" });
  const requestId = randomUUID();
  host.worldDoor.request("agent-0", { requestId, kind: "enter" });
  const admitted = command("world-door-confirm", {
    requestId,
    connectionId,
    version: version + 1,
  });
  assert.equal(admitted.worldReceipt.status, "admitted");
  assert.equal(
    admitted.room.roles.find(({ id }) => id === "agent-0").state,
    "here",
  );
  assert.ok(host.live.visits.get("agent-0"));
  assert.equal(host.live.queue, undefined);
  assert.throws(
    () => command("send", "obsolete native message"),
    /DESKTOP_VISIT_UNAVAILABLE/,
  );
  const speech = {
    requestId: randomUUID(),
    connectionId,
    text: "hello from desktop",
  };
  const sent = command("send", speech);
  assert.deepEqual(command("send", speech).worldReceipt, sent.worldReceipt);
  assert.equal(world.administratorRoom().messages.length, 1);
  assert.equal(host.archive.history().length, 1);
  assert.equal(sent.room.messages[0].historical, true);
  assert.equal(sent.room.messages[0].text, "legacy text");
  assert.equal(
    world.pendingResidentSignals("agent-0", runtime.home.generation("agent-0"))
      .heard.length,
    1,
  );
  assert.equal(
    world.pendingResidentSignals("agent-1", runtime.home.generation("agent-1"))
      .heard.length,
    0,
  );
  command("disconnect");
  assert.equal(world.residentPresence("agent-0").placeId, PORCH);
});

test("operator speech uses the native lease and shares idempotency with native speech", async (t) => {
  const cfg = runtimeConfig(1);
  cfg.desktopHome.enabled = true;
  cfg.gaia.avatarRoles = ["agent-0"];
  const { runtime } = runtimeFixture(t, {
    cfg,
    createDesktopHost: createDesktopRoomHost,
  });
  const token = randomUUID();
  const server = createServer({ runtime, token, allowLive: true });
  const port = await server.listen();
  t.after(() => server.close());
  const host = runtime.desktopVisits;
  const client = randomUUID();
  const room = host.command(
    { client, action: "sync", data: true },
    { worldDoorProtocol: 1 },
  );
  const speech = {
    requestId: randomUUID(),
    text: "shared text",
    connectionId: room.worldDoor.connectionId,
  };
  const post = (headers, body = speech) =>
    fetch(`http://127.0.0.1:${port}/api/desktop-home/message`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  assert.equal((await post({})).status, 401);
  const admin = { "x-admin-token": token };
  const wrongConnection = await post(admin, {
    ...speech,
    connectionId: randomUUID(),
  });
  assert.equal(
    (await wrongConnection.json()).error,
    "DESKTOP_VISIT_UNAVAILABLE",
  );
  const response = await post(admin);
  assert.equal(response.status, 200);
  const { worldReceipt } = await response.json();
  assert.deepEqual(
    host.command({ client, action: "send", data: speech }).worldReceipt,
    worldReceipt,
  );
  assert.equal(
    runtime.gaia.publicWorld().administratorRoom().messages.length,
    1,
  );
  host.command({ client, action: "disconnect" });
  assert.equal(
    (await (await post(admin, { ...speech, requestId: randomUUID() })).json())
      .error,
    "DESKTOP_VISIT_UNAVAILABLE",
  );
});

test("removing the final avatar does not reactivate the old room after reopening", (t) => {
  const f = fixture(t);
  f.door.reconcile();
  f.host.runtime.config.gaia.avatarRoles = [];
  f.restart();
  assert.equal(new WorldDoor(f.host).enabled, true);
});

test("an ordinary native file is sent once to in-room recipients and keeps its content aboard the visit", async (t) => {
  const cfg = runtimeConfig(2);
  cfg.desktopHome.enabled = true;
  cfg.gaia.avatarRoles = ["agent-0", "agent-1"];
  cfg.agents[0].files = { enabled: true, receive: true };
  cfg.agents[1].files = { enabled: true, receive: true };
  const { runtime } = runtimeFixture(t, {
    cfg,
    createDesktopHost: createDesktopRoomHost,
  });
  const host = runtime.desktopVisits;
  const world = runtime.gaia.worldFor("agent-0");
  const walk = world
    .observe("agent-0")
    .availableActions.find(
      ({ action, target }) => action === "move" && target === PORCH,
    );
  world.act("agent-0", { ...walk, requestId: randomUUID() });
  const client = randomUUID();
  const command = (action, data, options) =>
    host.command({ client, action, data }, options);
  const { connectionId, version } = command("sync", true, {
    worldDoorProtocol: 1,
  }).worldDoor;
  command("door-mode", { connectionId, version, mode: "always" });
  const requestId = randomUUID();
  host.worldDoor.request("agent-0", { requestId, kind: "enter" });
  command("world-door-confirm", {
    requestId,
    connectionId,
    version: version + 1,
  });
  const upload = {
    client,
    roomEpoch: connectionId,
    requestId: randomUUID(),
    name: "hello.txt",
    data: Buffer.from("unrestricted text from administrator").toString(
      "base64",
    ),
  };
  const sent = await host.attach(upload);
  assert.deepEqual((await host.attach(upload)).worldReceipt, sent.worldReceipt);
  const messages = world.administratorRoom().messages;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].attachments[0].name, "hello.txt");
  assert.equal(messages[0].attachments[0].text, undefined);
  const heard = (id) =>
    world.pendingResidentSignals(id, runtime.home.generation(id)).heard;
  assert.equal(heard("agent-1").length, 0);
  const first = runtime.agent("agent-0");
  const project = (visit) =>
    host.attachments.project(heard(first.id), runtime.config, first, visit);
  assert.equal(
    project(host.live.visits.get(first.id)).messages[0].attachments[0].text,
    "unrestricted text from administrator",
  );
  command("leave", {
    requestId: randomUUID(),
    connectionId,
    agentId: first.id,
  });
  assert.equal(
    project(host.live.visits.get(first.id)).messages[0].attachments[0]
      .contentUnavailable,
    true,
  );
});

test("owner can cancel a pending invitation and an out-of-date version cannot approve or confirm", (t) => {
  const f = fixture(t);
  f.move("a", PORCH);
  f.setMode("welcome");
  const requestId = randomUUID();
  f.door.request("a", { requestId, kind: "invite" });
  const credentials = { ...f.credentials(), requestId };
  const stale = { ...credentials, version: credentials.version - 1 };
  assert.throws(
    () => f.door.answer({ ...stale, accept: false }),
    /DESKTOP_VISIT_UNAVAILABLE/,
  );
  assert.equal(f.door.status("a", requestId).status, "offered");
  assert.equal(
    f.door.answer({ ...credentials, accept: false }).status,
    "declined",
  );
  assert.throws(
    () => f.door.decide("a", { requestId, accept: true }),
    /DESKTOP_VISIT_UNAVAILABLE/,
  );

  const knockId = randomUUID();
  f.door.request("a", { requestId: knockId, kind: "knock" });
  assert.throws(
    () => f.door.answer({ ...stale, requestId: knockId, accept: true }),
    /DESKTOP_VISIT_UNAVAILABLE/,
  );
  assert.equal(f.door.status("a", knockId).status, "pending");
  f.door.answer({ ...credentials, requestId: knockId, accept: true });
  assert.throws(
    () => f.door.confirm({ ...stale, requestId: knockId }),
    /DESKTOP_VISIT_UNAVAILABLE/,
  );
  assert.equal(f.world.residentPresence("a").placeId, PORCH);
});

test("native bubble reply is a world speech linked to a current visit, with an idempotent receipt", (t) => {
  const cfg = runtimeConfig(1);
  cfg.desktopHome.enabled = true;
  cfg.gaia.avatarRoles = ["agent-0"];
  const { runtime } = runtimeFixture(t, {
    cfg,
    createDesktopHost: createDesktopRoomHost,
  });
  const host = runtime.desktopVisits;
  const role = "agent-0";
  const world = runtime.gaia.worldFor(role);
  const walk = world
    .observe(role)
    .availableActions.find(
      ({ action, target }) => action === "move" && target === PORCH,
    );
  world.act(role, { ...walk, requestId: randomUUID() });
  const client = randomUUID();
  const route = (action, data, options) =>
    host.command({ client, action, data }, options);
  const sync = () => route("sync", true, { worldDoorProtocol: 1 });
  const { connectionId, version } = sync().worldDoor;
  route("door-mode", { mode: "always", connectionId, version });
  const admit = () => {
    const requestId = randomUUID();
    host.worldDoor.request(role, { kind: "enter", requestId });
    route("world-door-confirm", {
      requestId,
      connectionId,
      version: version + 1,
    });
  };
  admit();
  const speakingVisit = world.residentPresence(role);
  const speak = (text) =>
    world.publishResidentSpeech(world.residentPresence(role), {
      requestId: randomUUID(),
      text,
    });
  const spoken = speak("hello from the committed visit");
  const bubble = sync().room.recentBubbles[0];
  assert.equal(bubble.bubbleId, "world:" + spoken.eventSeq);
  assert.equal(bubble.canReply, true);
  assert.equal(sync().room.bubbles[role].bubbleId, bubble.bubbleId);
  const reply = {
    requestId: randomUUID(),
    connectionId,
    roomEpoch: connectionId,
    bubbleId: bubble.bubbleId,
    text: "hello from administrator",
  };
  const sent = route("bubble-reply", reply).worldReceipt;
  assert.deepEqual(route("bubble-reply", reply).worldReceipt, sent);
  const heard = world.pendingResidentSignals(
    role,
    runtime.home.generation(role),
  ).heard;
  assert.equal(heard.length, 1);
  assert.equal(heard[0].replyTo, spoken.eventSeq);
  assert.equal(
    world.db
      .prepare("SELECT cause_seq AS cause FROM events WHERE seq=?")
      .get(sent.eventSeq).cause,
    spoken.eventSeq,
  );
  assert.equal(host.archive.history().length, 0);
  assert.throws(
    () =>
      route("bubble-reply", {
        ...reply,
        requestId: randomUUID(),
        roomEpoch: randomUUID(),
      }),
    /DESKTOP_VISIT_UNAVAILABLE/,
  );

  route("leave", { requestId: randomUUID(), connectionId, agentId: role });
  admit();
  assert.equal(sync().room.recentBubbles[0].canReply, false);
  assert.equal(sync().room.bubbles[role], undefined);
  assert.throws(
    () =>
      world.publishResidentSpeech(speakingVisit, {
        requestId: randomUUID(),
        text: "late result from former visit",
      }),
    /GAIA_VERSION_CONFLICT/,
  );
  assert.equal(sync().room.bubbles[role], undefined);
  assert.deepEqual(route("bubble-reply", reply).worldReceipt, sent);
  assert.throws(
    () => route("bubble-reply", { ...reply, requestId: randomUUID() }),
    /DESKTOP_VISIT_UNAVAILABLE/,
  );
});
