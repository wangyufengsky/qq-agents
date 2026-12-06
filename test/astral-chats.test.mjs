import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { ADMIN_ROOM, PORCH } from "../src/gaia/resident-signals.mjs";
import { WORLD } from "../src/core/world-scope.mjs";
import { requestedByHuman } from "../src/core/outbound-policy.mjs";
import { createDesktopRoomHost } from "../src/home/desktop-host.mjs";
import { createServer } from "../src/server.mjs";
import { config, fixture, settle } from "./helpers.mjs";

function setup(t, count, run, options = {}) {
  const cfg = config(count);
  const ids = cfg.agents.map(({ id }) => id);
  cfg.gaia.avatarRoles = ids;
  cfg.desktopHome.enabled = options.desktop ?? false;
  for (const agent of cfg.agents) agent.tools.push("gaia_say");
  options.configure?.(cfg);
  let now = Date.UTC(2026, 7, 5, 10);
  const f = fixture(t, {
    cfg,
    run,
    clock: () => new Date(now),
    ...(options.desktop && { createDesktopHost: createDesktopRoomHost }),
  });
  const { runtime } = f;
  runtime.initializeRuntime();
  const world = runtime.gaia.publicWorld();
  const send = (text, mentions, placeId = "garden") =>
    runtime.desktopVisits.publishAstralMessage({
      requestId: randomUUID(),
      text,
      placeId,
      mentions,
    });
  return {
    ...f,
    world,
    ids,
    send,
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
    async dispatch() {
      runtime.worldResidents.tick();
      await settle(runtime);
    },
  };
}
function walk(world, id, target) {
  const action = world
    .observe(id)
    .availableActions.find((a) => a.action === "move" && a.target === target);
  assert.ok(action, target);
  assert.equal(
    world.act(id, { ...action, requestId: randomUUID() }).status,
    "succeeded",
  );
}
function frontPage(prompt) {
  return JSON.parse(
    prompt.split("\n").find((line) => line.startsWith('{"venue":')),
  );
}
function archive(f, id) {
  return f.store.db
    .prepare(
      `SELECT json_extract(payload,'$.eventSeq') AS seq
    FROM events WHERE agent_id=? AND conversation=? AND kind='gaia.heard' ORDER BY seq`,
    )
    .all(id, WORLD)
    .map(({ seq }) => seq);
}

test("authenticated world chat covers every real place, delivery receipts, conditional paging and credential rejection", async (t) => {
  const f = setup(t, 2);
  const [a, b] = f.ids;
  const token = randomUUID(),
    app = createServer({ runtime: f.runtime, token });
  const base = "http://127.0.0.1:" + (await app.listen());
  t.after(() => app.close());
  const get = (path, headers) =>
    fetch(base + path, { headers: { "x-admin-token": token, ...headers } });
  const post = (data, headers) =>
    fetch(base + "/api/gaia/chats/send", {
      method: "POST",
      headers: {
        "x-admin-token": token,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(data),
    });
  const first = await get("/api/gaia/chats");
  const directory = await first.json();
  const emptyRoom = directory.places.find(
    ({ kind, name }) => kind === "room" && name.startsWith("角色0"),
  );
  assert.ok(emptyRoom?.id.startsWith("room:"));
  assert.equal(emptyRoom.chatSummary, null);
  assert.deepEqual(emptyRoom.residents, []);
  f.advance(1000);
  assert.equal(
    (
      await get("/api/gaia/chats", {
        "if-none-match": first.headers.get("etag"),
      })
    ).status,
    304,
  );
  for (const placeId of ["living", "garden", emptyRoom.id, ADMIN_ROOM]) {
    const requestId = randomUUID();
    const plaintext = { requestId, placeId, text: "Welcome to this place" };
    assert.equal((await post(plaintext, { "x-admin-token": "" })).status, 401);
    assert.equal(
      (await post(plaintext, { origin: "https://example.org" })).status,
      403,
    );
    const res = await post(plaintext);
    assert.equal(res.status, 200, placeId);
    const value = await res.json();
    assert.equal(value.worldReceipt.placeId, placeId);
    if (placeId === emptyRoom.id) {
      assert.deepEqual(value.delivery, {
        placeMode: "empty",
        deliveredCount: 0,
        wakeTargets: [],
      });
      walk(f.world, a, PORCH);
      walk(f.world, a, emptyRoom.id);
      assert.equal(
        f.world
          .pendingResidentSignals(a, f.world.residentPresence(a).generation)
          .heard.some(
            ({ eventSeq }) => eventSeq === value.worldReceipt.eventSeq,
          ),
        false,
      );
    }
  }
  const page = "/api/gaia/chats/messages?placeId=garden&limit=12";
  const oldTag = (await get(page)).headers.get("etag");
  const oldDirectory = (await get("/api/gaia/chats")).headers.get("etag");
  f.advance(1000);
  assert.equal((await get(page, { "if-none-match": oldTag })).status, 304);
  assert.equal(
    (await get(page.replace("12", "11"), { "if-none-match": oldTag })).status,
    200,
  );
  const request = {
    requestId: randomUUID(),
    placeId: "garden",
    text: "Stable audience",
    mentions: [b, b],
  };
  const saved = await (await post(request)).json();
  assert.deepEqual(saved.delivery, {
    placeMode: "private",
    deliveredCount: 1,
    wakeTargets: [b],
  });
  const timeline = await (await get(page)).json();
  const newest = timeline.messages.at(-1);
  assert.equal(timeline.latestSeq, saved.worldReceipt.eventSeq);
  assert.equal(newest.eventSeq, saved.worldReceipt.eventSeq);
  assert.equal(newest.wallMs, f.now());
  const currentDirectory = await (await get("/api/gaia/chats")).json();
  const summary = currentDirectory.places.find(
    ({ id }) => id === "garden",
  ).chatSummary;
  assert.equal(summary.lastSeq, newest.eventSeq);
  assert.equal(summary.lastAtMs, newest.wallMs);
  assert.equal(summary.preview, newest.text);
  const gardenTag = (await get(page)).headers.get("etag");
  const directoryTag = (await get("/api/gaia/chats")).headers.get("etag");
  assert.notEqual(directoryTag, oldDirectory);
  walk(f.world, b, PORCH);
  assert.equal((await get(page, { "if-none-match": gardenTag })).status, 200);
  assert.equal(
    (await get("/api/gaia/chats", { "if-none-match": directoryTag })).status,
    200,
  );
  assert.deepEqual(
    await (await post({ ...request, mentions: [b] })).json(),
    saved,
  );
  for (const changed of [{ placeId: "living" }, { mentions: [a] }]) {
    const conflict = await post({ ...request, ...changed });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error, "GAIA_REQUEST_CONFLICT");
  }
  const blocked = await post({
    ...request,
    requestId: randomUUID(),
    text: "Bearer " + "x".repeat(24),
  });
  assert.equal((await blocked.json()).error, "SENSITIVE_OUTPUT_BLOCKED");
  assert.equal(
    (await post({ ...request, requestId: randomUUID(), wakeMode: "silent" }))
      .status,
    400,
  );

  const seqs = [];
  for (let index = 0; index < 28; index++)
    seqs.push(f.send("Page line " + index, [], "living").worldReceipt.eventSeq);
  let after = seqs[0] - 1;
  const received = [];
  while (received.length < seqs.length) {
    const d = await (
      await get(
        "/api/gaia/chats/messages?placeId=living&limit=12&after=" + after,
      )
    ).json();
    assert.equal(d.latestSeq, seqs.at(-1));
    received.push(...d.messages.map(({ eventSeq }) => eventSeq));
    after = d.messages.at(-1).eventSeq;
  }
  assert.deepEqual(received, seqs);
  const older = await (
    await get(
      "/api/gaia/chats/messages?placeId=living&limit=5&before=" + seqs[12],
    )
  ).json();
  assert.deepEqual(
    older.messages.map(({ eventSeq }) => eventSeq),
    seqs.slice(7, 12),
  );
});

function enterDesktop(f, id) {
  const host = f.runtime.desktopVisits,
    client = randomUUID();
  const command = (action, data, meta) =>
    host.command({ client, action, data }, meta);
  const {
    worldDoor: { connectionId, version },
  } = command("sync", true, { worldDoorProtocol: 1 });
  command("door-mode", { connectionId, version, mode: "always" });
  const requestId = randomUUID();
  host.worldDoor.request(id, { requestId, kind: "enter" });
  command("world-door-confirm", {
    requestId,
    connectionId,
    version: version + 1,
  });
  return { client, connectionId };
}

test("desktop web publication shares legacy digests and quota and notifies the native subscription", async (t) => {
  const f = setup(t, 1, undefined, { desktop: true });
  const [id] = f.ids;
  const host = f.runtime.desktopVisits;
  assert.equal(host.worldDoor.connectionId(), null);
  const offline = f.send("Leaves a desk note", [], ADMIN_ROOM);
  assert.equal(offline.delivery.placeMode, "empty");
  walk(f.world, id, PORCH);
  const { client, connectionId } = enterDesktop(f, id);
  const payloads = [];
  assert.ok(
    host.subscribe(client, connectionId, (payload) =>
      payloads.push(JSON.parse(payload)),
    ),
  );
  const token = randomUUID(),
    app = createServer({ runtime: f.runtime, token });
  const port = await app.listen();
  t.after(() => app.close());
  const post = async (requestId, text, placeId) =>
    (
      await fetch(`http://127.0.0.1:${port}/api/gaia/chats/send`, {
        method: "POST",
        headers: { "x-admin-token": token, "content-type": "application/json" },
        body: JSON.stringify({ requestId, text, placeId }),
      })
    ).json();
  const text = "An online desk note",
    requestId = randomUUID();
  const online = await post(requestId, text, ADMIN_ROOM);
  assert.equal(online.delivery.deliveredCount, 1);
  assert.ok(
    payloads
      .at(-1)
      .room.messages.some(
        ({ messageId }) =>
          messageId === "world:" + online.worldReceipt.eventSeq,
      ),
  );
  const say = (text) =>
    f.world.publishResidentSpeech(f.world.residentPresence(id), {
      text,
      requestId: randomUUID(),
    });
  const spoken = say("A resident's desk reply");
  const quota = f.world.administratorRoom().quota;
  assert.equal(quota.used, 1);
  assert.deepEqual(await post(requestId, text, ADMIN_ROOM), online);
  await post(randomUUID(), "A note in the garden", "garden");
  assert.deepEqual(f.world.administratorRoom().quota, quota);
  const attachment = {
    id: "attachment-fixture",
    name: "notes.txt",
    mimeType: "text/plain",
    bytes: 24,
  };
  const legacy = {
    requestId: "old-native-request",
    text: "An attached reply",
    replyTo: spoken.eventSeq,
    attachments: [attachment],
  };
  const oldDigest = createHash("sha256")
    .update(
      JSON.stringify(["speak", legacy.text, [attachment], spoken.eventSeq]),
    )
    .digest("hex");
  const old = f.world.publishAdministratorSpeech(legacy, () => {});
  const stored = f.world.db
    .prepare("SELECT digest FROM resident_admin_receipts WHERE request_id=?")
    .get(legacy.requestId);
  assert.equal(stored.digest, oldDigest);
  assert.deepEqual(
    f.world.publishAdministratorPlaceSpeech(ADMIN_ROOM, legacy, () =>
      assert.fail(),
    ).worldReceipt,
    old,
  );
});

test("private priority bypasses Gaia rest while explicit pause, hard sleep and busy work remain authoritative", async (t) => {
  const runs = [];
  const f = setup(t, 1, async ({ prompt }) => runs.push(frontPage(prompt)), {
    configure(cfg) {
      cfg.agents[0].behavior.rhythm = {
        enabled: true,
        timezone: "UTC",
        sleep: { start: "09:00", end: "11:00" },
        wakeJitterMs: 0,
        urgentOwners: false,
      };
      cfg.desktopHome.maxTurns = 1;
    },
  });
  const [id] = f.ids,
    memory = f.store.bind(id);
  f.runtime.worldResidents.prepareIdentity(id, f.world.residentPresence(id));
  const patchState = (update) =>
    memory.setState(WORLD, { ...memory.state(WORLD), ...update });
  patchState({
    worldBudgetUsed: 1,
    worldBudgetAt: f.now(),
    worldRestUntil: f.now() + 8 * 60 * 60_000,
  });
  const first = f.send("The private question");
  assert.deepEqual(first.delivery, {
    placeMode: "private",
    deliveredCount: 1,
    wakeTargets: [id],
  });
  await f.dispatch(); // hard sleep
  assert.equal(runs.length, 0);
  f.advance(2 * 60 * 60_000);
  patchState({ paused: true });
  await f.dispatch();
  assert.equal(runs.length, 0);
  patchState({ paused: false });
  const release = f.runtime.subjectExecution.acquire(id, {});
  await f.dispatch();
  assert.equal(runs.length, 0);
  release();
  assert.deepEqual(archive(f, id), []);
  await f.dispatch();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].worldFloor.opportunities[0].mode, "private");
  assert.deepEqual(
    runs[0].heard.map(({ eventSeq }) => eventSeq),
    [first.worldReceipt.eventSeq],
  );
  assert.deepEqual(archive(f, id), [first.worldReceipt.eventSeq]);
  assert.ok(memory.state(WORLD).worldRestUntil > f.now());
  await f.dispatch();
  assert.equal(runs.length, 1);
});

test("explicit group mentions support more than two and an absent target stays passive even with one listener", async (t) => {
  const runs = [];
  const f = setup(t, 5, async ({ agent, prompt }) =>
    runs.push([agent.id, frontPage(prompt)]),
  );
  const [a, ...others] = f.ids;
  const group = f.send("An explicit group invitation", f.ids.slice(0, 4));
  assert.deepEqual(group.delivery, {
    placeMode: "group",
    deliveredCount: 5,
    wakeTargets: f.ids.slice(0, 4),
  });
  await f.dispatch();
  assert.deepEqual(runs.map(([id]) => id).sort(), f.ids.slice(0, 4));
  for (const id of others) walk(f.world, id, PORCH);
  const absent = f.send("Specifically the missing resident", [others[0]]);
  assert.deepEqual(absent.delivery, {
    placeMode: "private",
    deliveredCount: 1,
    wakeTargets: [],
  });
  f.advance(6000);
  await f.dispatch();
  assert.equal(runs.length, 4);
  assert.equal(
    f.world
      .pendingResidentSignals(a, f.world.residentPresence(a).generation)
      .heard.at(-1).eventSeq,
    absent.worldReceipt.eventSeq,
  );
});

for (const outcome of ["silent", "reply", "failed", "left"])
  test(`five-person floor: ${outcome}`, async (t) => {
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    const runs = [];
    const f = setup(
      t,
      5,
      async ({ agent, prompt, callTool }) => {
        const frame = frontPage(prompt);
        if (!frame.worldFloor) return;
        runs.push([agent.id, frame]);
        if (agent.id === "agent-2") {
          entered.resolve();
          await release.promise;
          if (outcome === "failed") throw Error("fixture-model-failed");
          if (outcome === "reply")
            await callTool("gaia_say", {
              requestId: "floor-reply",
              text: "I can answer that",
            });
        }
      },
      {
        configure(cfg) {
          cfg.agents[2].aliases = ["观星者"];
        },
      },
    );
    t.after(() => release.resolve());
    const [backup] = f.ids;
    f.send("观星者，今天看什么？");
    f.runtime.worldResidents.tick();
    await entered.promise;
    assert.deepEqual(
      runs.map(([id]) => id),
      ["agent-2"],
    );
    assert.equal(f.store.bind(backup).state(WORLD).worldNextWakeAt, undefined);
    f.advance(5900);
    f.runtime.worldResidents.tick();
    assert.equal(runs.length, 1);
    f.advance(100);
    f.runtime.worldResidents.tick();
    assert.equal(runs.length, 1, "first resident is still generating");
    if (outcome === "left") walk(f.world, "agent-2", PORCH);
    release.resolve();
    await settle(f.runtime);
    await f.dispatch();
    assert.deepEqual(
      runs.map(([id]) => id),
      outcome === "reply" ? ["agent-2"] : ["agent-2", backup],
    );
    if (outcome !== "reply")
      assert.equal(runs[1][1].worldFloor.opportunities[0].position, "second");
  });

test("a resident speaking in flight suppresses the second chance while the first keeps its priority", async (t) => {
  const ran = [];
  const f = setup(
    t,
    3,
    async ({ agent, prompt }) => ran.push([agent.id, frontPage(prompt)]),
    {
      configure(cfg) {
        cfg.gaia.lifeEnabled = true;
        cfg.gaia.lifeRoles = { "agent-1": "world" };
      },
    },
  );
  const [first, second, inFlight] = f.ids;
  const speech = f.send("请角色0聊聊");
  assert.deepEqual(speech.delivery.wakeTargets, [first, second]);
  const release = f.runtime.subjectExecution.acquire(first, {});
  try {
    f.world.publishResidentSpeech(f.world.residentPresence(inFlight), {
      requestId: "reply-in-flight",
      text: "我先补充一句",
    });
    f.advance(6_000);
    await f.dispatch();
    assert.equal(ran.length, 1);
    assert.equal(ran[0][0], second);
    assert.equal(ran[0][1].worldFloor, undefined);
    assert.ok(
      ran[0][1].heard.some(
        ({ eventSeq }) => eventSeq === speech.worldReceipt.eventSeq,
      ),
    );
  } finally {
    release();
  }
  await f.dispatch();
  assert.deepEqual(
    ran.map(([id, frame]) => [id, frame.worldFloor?.opportunities]),
    [
      [second, undefined],
      [
        first,
        [
          {
            eventSeq: speech.worldReceipt.eventSeq,
            mode: "group",
            position: "first",
          },
        ],
      ],
    ],
  );
  f.advance(6_000);
  await f.dispatch();
  assert.equal(ran.length, 2);
});

for (const outcome of ["reply", "silent", "failed"]) {
  test(`the first resident keeps only an ordinary turn after a backup reply: ${outcome}`, async (t) => {
    const ran = [];
    const f = setup(
      t,
      2,
      async ({ agent, prompt, callTool }) => {
        const frame = frontPage(prompt);
        ran.push([agent.id, frame]);
        const backupOpportunity =
          frame.worldFloor?.opportunities[0]?.position === "second";
        if (backupOpportunity && outcome === "failed")
          throw Error("fixture-model-failed");
        if (!backupOpportunity || outcome === "reply")
          await callTool("gaia_say", {
            requestId: randomUUID(),
            text: backupOpportunity ? "候补回答" : "普通接话",
          });
      },
      {
        configure(cfg) {
          cfg.gaia.lifeEnabled = true;
          cfg.gaia.lifeRoles = { "agent-0": "world" };
        },
      },
    );
    const [first, backup] = f.ids;
    const speech = f.send("请角色0聊聊");
    const eventSeq = speech.worldReceipt.eventSeq;
    assert.deepEqual(speech.delivery.wakeTargets, [first, backup]);
    const release = f.runtime.subjectExecution.acquire(first, {});
    let reply;
    const messages = () => f.world.placeChat("garden", { limit: 10 }).messages;
    try {
      f.advance(5_999);
      await f.dispatch();
      assert.deepEqual(ran, []);
      f.advance(1);
      await f.dispatch();
      assert.deepEqual(
        ran.map(([id, frame]) => [id, frame.worldFloor?.opportunities]),
        [[backup, [{ eventSeq, mode: "group", position: "second" }]]],
      );
      if (outcome !== "reply") {
        assert.equal(messages().length, 1);
        f.advance(6_000);
        f.runtime.worldResidents.wake(backup, { kind: "floor-fixture" });
        await f.dispatch();
        assert.equal(ran.length, 2);
        assert.equal(ran[1][0], backup);
        assert.equal(ran[1][1].worldFloor, undefined);
      }
      reply = messages().find(({ speaker }) => speaker.agentId === backup);
      assert.equal(reply?.text, outcome === "reply" ? "候补回答" : "普通接话");
    } finally {
      release();
    }
    await f.dispatch();
    const [id, frame] = ran.at(-1);
    assert.equal(id, first);
    assert.deepEqual(
      frame.worldFloor?.opportunities,
      outcome === "reply"
        ? undefined
        : [{ eventSeq, mode: "group", position: "first" }],
    );
    assert.ok(frame.heard.some((message) => message.eventSeq === eventSeq));
    assert.ok(frame.heard.some(({ eventSeq }) => eventSeq === reply.eventSeq));
    if (outcome === "reply")
      assert.ok(
        messages().some(
          ({ speaker, text }) =>
            speaker.agentId === first && text === "普通接话",
        ),
      );
  });
}

test("priority query excludes the original venue and earlier visits while ordinary input keeps both receipts", async (t) => {
  const ran = [];
  const f = setup(t, 2, async ({ agent, prompt }) =>
    ran.push([agent.id, frontPage(prompt)]),
  );
  const [id] = f.ids;
  const garden = f.send("Earlier garden", [id]).worldReceipt.eventSeq;
  walk(f.world, id, PORCH);
  const priorVisit = f.send("Earlier porch", [id], PORCH).worldReceipt.eventSeq;
  walk(f.world, id, "garden");
  walk(f.world, id, PORCH);
  const current = f.send("This porch visit", [id], PORCH).worldReceipt.eventSeq;
  const presence = f.world.residentPresence(id);
  const hears = (batch) => batch.heard.map(({ eventSeq }) => eventSeq);
  assert.deepEqual(
    hears(
      f.world.pendingResidentSignals(id, presence.generation, -1, {
        priorityVisit: presence,
      }),
    ),
    [current],
  );
  assert.deepEqual(
    hears(f.world.pendingResidentSignals(id, presence.generation)),
    [garden, priorVisit, current],
  );
  const memory = f.store.bind(id);
  const state = f.runtime.worldResidents.prepareIdentity(id, presence);
  memory.setState(WORLD, { ...state, worldRestUntil: f.now() + 60_000 });
  await f.dispatch();
  assert.deepEqual(
    ran.map(([actor, frame]) => [actor, hears(frame)]),
    [[id, [current]]],
  );
  memory.setState(WORLD, { ...memory.state(WORLD), worldRestUntil: 0 });
  f.advance(6_000);
  f.runtime.worldResidents.wake(id, { kind: "fixture-owner-pet" });
  await f.dispatch();
  assert.equal(ran[1][0], id);
  assert.equal(ran[1][1].worldFloor, undefined);
  assert.deepEqual(hears(ran[1][1]), [garden, priorVisit]);
});

test("late direct mentions outrank an earlier floor delay and older passive signals archive only when submitted", async (t) => {
  const runs = [];
  const f = setup(t, 3, async ({ agent, prompt }) =>
    runs.push([agent.id, frontPage(prompt)]),
  );
  const [a, b, c] = f.ids;
  const older = Array.from(
    { length: 16 },
    (_, i) =>
      f.send("Older passive text " + i, ["absent"]).worldReceipt.eventSeq,
  );
  const group = f.send("Speak if you like");
  assert.deepEqual(group.delivery.wakeTargets, [a, b]);
  await f.dispatch();
  assert.equal(f.store.bind(b).state(WORLD).worldNextWakeAt, undefined);
  const memory = f.store.bind(b),
    initial = memory.state(WORLD);
  memory.setState(WORLD, { ...initial, worldRestUntil: f.now() + 60_000 });
  const later = f.send("For the resting resident", [b]).worldReceipt.eventSeq;
  await f.dispatch();
  const heardByB = runs
    .filter(([id]) => id === b)
    .flatMap(([, frame]) => frame.heard.map(({ eventSeq }) => eventSeq));
  assert.deepEqual(heardByB, [later]);
  assert.deepEqual(archive(f, b), [later]);
  assert.deepEqual(archive(f, c), []);
  memory.setState(WORLD, { ...memory.state(WORLD), worldRestUntil: 0 });
  f.advance(6001);
  f.runtime.worldResidents.wake(b, { kind: "local-fixture" });
  await f.dispatch();
  f.advance(6001);
  f.runtime.worldResidents.wake(b, { kind: "local-fixture" });
  await f.dispatch();
  const entries = archive(f, b);
  assert.equal(entries.filter((seq) => seq === older[0]).length, 1);
  assert.deepEqual(
    new Set(entries),
    new Set([later, ...older, group.worldReceipt.eventSeq]),
  );
  assert.deepEqual(archive(f, c), []);
});

test("ordinary replies retain their own wake behind more than one page of passive messages", async (t) => {
  const inputs = [];
  const f = setup(
    t,
    2,
    async ({ agent, prompt }) => inputs.push([agent.id, frontPage(prompt)]),
    {
      configure(cfg) {
        cfg.gaia.lifeEnabled = true;
        cfg.gaia.lifeRoles = { "agent-0": "world" };
      },
    },
  );
  const [id, peer] = f.ids;
  for (let index = 0; index < 15; index++)
    f.send("Passive backlog " + index, ["absent"]);
  await f.dispatch();
  assert.equal(inputs.length, 0);
  const verse = f.world.publishResidentSpeech(f.world.residentPresence(peer), {
    requestId: "ordinary-after-passive",
    text: "A resident reply",
  });
  await f.dispatch();
  assert.equal(inputs[0][0], id);
  assert.equal(inputs[0][1].worldFloor, undefined);
  assert.ok(
    inputs[0][1].heard.some(({ eventSeq }) => eventSeq === verse.eventSeq),
  );
});

test("a garden message brought to the desk conveys experience but only original desk text grants navigation", async (t) => {
  const results = [];
  let f, garden, desktop;
  const url = "https://example.org/fixture";
  f = setup(
    t,
    1,
    async ({ agent, prompt, callTool }) => {
      const ctx = f.runtime.running.get(agent.id + "|" + WORLD);
      assert.ok(ctx.worldAttachments);
      assert.ok(f.runtime.worldResidents.desktopCurrent(ctx));
      const request = {
        tool: "desktop_browser_control",
        args: { action: "navigate", url },
      };
      assert.ok(
        frontPage(prompt).heard.some(({ eventSeq }) => eventSeq === garden),
      );
      results.push(
        requestedByHuman(f.runtime, ctx, request, "heard:" + garden),
        requestedByHuman(f.runtime, ctx, request, "heard:" + desktop),
      );
      const unrelated = await callTool("gaia_say", {
        requestId: "unrelated-desk-speech",
        text: "See you around the garden",
      });
      results.push(unrelated.status);
    },
    { desktop: true },
  );
  const [id] = f.ids;
  garden = f.send("Read " + url).worldReceipt.eventSeq;
  walk(f.world, id, PORCH);
  enterDesktop(f, id);
  desktop = f.world.publishAdministratorSpeech(
    {
      requestId: "attached-desk-url",
      text: "Read " + url,
      attachments: [
        {
          id: "desk-fixture",
          name: "note.txt",
          mimeType: "text/plain",
          bytes: 8,
        },
      ],
    },
    () => {},
  ).eventSeq;
  await f.dispatch();
  assert.deepEqual(results, [false, true, "succeeded"]);
  assert.ok(archive(f, id).includes(garden));
});
