import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { OpenAIBackend } from "../src/backends/openai.mjs";
import { createDesktopRoomHost } from "../src/home/desktop-host.mjs";
import {
  DesktopArchive,
  initializeDesktopArchive,
} from "../src/home/desktop-archive.mjs";
import { WORLD } from "../src/core/world-scope.mjs";
import {
  listSessionTranscripts,
  sessionTranscript,
} from "../src/core/session-transcripts.mjs";
import { config, fixture, settle } from "./helpers.mjs";

test("world recollection follows the actual listener and occurrence across location, preserves normal tools and fences replacements", async (t) => {
  const [a, b, c] = ["agent-0", "agent-1", "agent-2"];
  const cfg = config(3);
  cfg.gaia.avatarRoles = [a, b, c];
  cfg.agents[1].subject.enabled = true;
  cfg.agents[2].subject.enabled = true;
  cfg.agents[1].tools.push("gaia_act", "gaia_observe", "gaia_action_status");
  const modelInputs = [];
  let now = Date.UTC(2026, 8, 2, 9);
  const { runtime, store } = fixture(t, {
    cfg,
    clock: () => new Date(now),
    run: async ({ agent, conversation, prompt }) => {
      modelInputs.push({ agentId: agent.id, conversation, prompt });
    },
  });
  runtime.initializeRuntime();
  const world = runtime.gaia.worldFor(a);
  const initialB = world.residentPresence(b);
  const move = (id, target, requestId) => {
    const action = world
      .observe(id)
      .availableActions.find(
        (entry) => entry.action === "move" && entry.target === target,
      );
    assert.ok(action);
    assert.equal(world.act(id, { ...action, requestId }).status, "succeeded");
  };
  move(c, "hall", "c-not-listening");
  const text = "An orchard opened a lantern flower";
  const speech = world.publishResidentSpeech(world.residentPresence(a), {
    requestId: "first-flower",
    text,
  });
  move(b, "hall", "b-leaves-before-inference");
  move(c, "garden", "c-returns-late");

  const callSubject = (id, name, args) =>
    runtime.withContext(id, "@subject", (ctx) =>
      runtime.callTool(ctx, name, args),
    );
  const search = (id, conversation, query) =>
    callSubject(id, "memory_search", { conversation, query, type: "event" });
  assert.deepEqual((await search(b, WORLD, "lantern")).items, []);
  runtime.worldResidents.wake(b, { kind: "fixture-owner-interaction" });
  runtime.worldResidents.tick();
  await settle(runtime);
  const opening = modelInputs.find(
    ({ agentId, conversation }) => agentId === b && conversation === WORLD,
  );
  assert.match(opening.prompt, /"venue":\{[^\n]*?"placeId":"hall"/);
  assert.match(
    opening.prompt,
    /"placeId":"garden"[^\n]*?An orchard opened a lantern flower/,
  );
  const [heard] = (await search(b, WORLD, "lantern")).items;
  assert.equal(heard.body, text);
  assert.equal(heard.senderId, a);
  assert.equal(heard.source.placeId, "garden");
  assert.equal(heard.source.visitEpoch, initialB.visitEpoch);
  assert.equal(heard.source.eventSeq, speech.eventSeq);
  assert.equal(heard.occurredAt, new Date(now).toISOString());
  const page = await callSubject(b, "conversation_read", {
    conversation: WORLD,
  });
  assert.equal(page.markReadEligible, false);
  assert.equal(page.items[0].source.eventSeq, speech.eventSeq);
  const detail = JSON.parse(
    (await callSubject(b, "memory_read", { id: heard.id })).chunk,
  );
  assert.equal(detail.body, text);
  assert.equal(detail.payload.speaker.agentId, a);
  assert.deepEqual((await search(c, WORLD, "lantern")).items, []);
  await assert.rejects(
    callSubject(c, "memory_read", { id: heard.id }),
    /RECORD_NOT_FOUND/,
  );

  initializeDesktopArchive(store.db);
  const archive = new DesktopArchive(store);
  archive.publish({
    actor: a,
    speakerType: "agent",
    speaker: "Fixture",
    text: "Legacy desktop orchid",
    now,
    present: [a, b],
    identities: {},
    targets: [],
  });
  const old = archive.pending(b)[0];
  archive.commitOpening(b, [old]);
  assert.equal(archive.history()[0].text, "Legacy desktop orchid");
  assert.deepEqual((await search(b, "@desktop", "orchid")).items, []);
  assert.deepEqual(
    (await callSubject(b, "conversation_read", { conversation: "@desktop" }))
      .items,
    [],
  );
  await assert.rejects(
    callSubject(b, "memory_read", { id: old.id }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );

  const forged = store.bind(b).append({
    dedupe: "fixture-unproven-world-speech",
    conversation: WORLD,
    kind: "gaia.heard",
    direction: "in",
    origin: "gaia",
    body: "Unproven borrowed speech",
    payload: { ...detail.payload },
  });
  assert.deepEqual((await search(b, WORLD, "borrowed")).items, []);
  await assert.rejects(
    callSubject(b, "memory_read", { id: forged.id }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );

  const view = await callSubject(b, "gaia_observe", {});
  assert.equal(view.place.id, "hall");
  assert.ok(!view.exits.some(({ id }) => id === "admin-room"));
  const bypass = await callSubject(b, "gaia_act", {
    action: "move",
    target: "admin-room",
    expectedVersion: view.avatar.version,
    requestId: "no-ticket",
  });
  assert.equal(bypass.status, "rejected");
  assert.equal(bypass.reason, "GAIA_TARGET_UNAVAILABLE");
  assert.equal(world.residentPresence(b).placeId, "hall");
  const ordinary = view.availableActions.find(
    ({ action, target }) => action === "move" && target === "living",
  );
  assert.ok(ordinary);
  const performed = await callSubject(b, "gaia_act", {
    ...ordinary,
    requestId: "ordinary-after-recall",
  });
  assert.equal(performed.status, "succeeded");
  assert.equal((await search(b, WORLD, "lantern")).items[0].id, heard.id);
  assert.deepEqual(
    await callSubject(b, "gaia_action_status", {
      requestId: "ordinary-after-recall",
    }),
    performed,
  );

  world.bindAvatar(b, "replacement-resident");
  now += 6_000;
  assert.deepEqual((await search(b, WORLD, "lantern")).items, []);
  assert.deepEqual(
    (await callSubject(b, "conversation_read", { conversation: WORLD })).items,
    [],
  );
  await assert.rejects(
    callSubject(b, "memory_read", { id: heard.id }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  await assert.rejects(
    callSubject(b, "gaia_action_status", {
      requestId: "ordinary-after-recall",
    }),
    /GAIA_ACTION_NOT_FOUND/,
  );
});

test("the Runtime screen tool submits a private frame once and a later garden inference can still speak", async (t) => {
  const id = "agent-0";
  const cfg = config(1);
  cfg.gaia.avatarRoles = [id];
  cfg.desktopHome.enabled = true;
  cfg.desktopHome.observeDesktop = true;
  cfg.agents[0].behavior.imageInput.enabled = true;
  cfg.backends = [
    {
      id: "fixture",
      type: "openai",
      label: "Fixture",
      baseUrl: "https://unreachable.example.test/v1/",
      model: "fixture",
      vision: true,
      contextWindow: 128000,
    },
  ];
  const jpeg =
    "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjI4LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABLAAEBAAAAAAAAAAAAAAAAAAAABQEBAAAAAAAAAAAAAAAAAAAABRABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIABAAEAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AIAAok//2Q==";
  let now = Date.UTC(2026, 8, 2, 9);
  const { root, runtime, store } = fixture(t, {
    cfg,
    clock: () => new Date(now),
    createDesktopHost: createDesktopRoomHost,
  });
  const requestBodies = [];
  const tool = (id, name, args) => ({
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  });
  const messages = [
    { tool_calls: [tool("observe", "desktop_screen_view", {})] },
    {
      content: "derived-private-display",
      tool_calls: [
        tool("rest-after-private", "gaia_rest", { minutes: 15 }),
        tool("private-draft", "gaia_say", {
          requestId: "private-draft",
          text: "derived-private-display",
        }),
      ],
    },
    { content: "Understood" },
    {
      tool_calls: [
        tool("speak", "gaia_say", {
          requestId: "ordinary-garden",
          text: "The garden is quiet",
        }),
        tool("second-speech", "gaia_say", {
          requestId: "second-garden",
          text: "Second publication exceeds the turn budget",
        }),
      ],
    },
    { content: "Finished" },
  ];
  const backend = new OpenAIBackend(
    runtime.config.backends[0],
    runtime.agent(id),
    {
      root,
      fetch: async (_url, init) => {
        requestBodies.push(JSON.parse(init.body));
        const message = messages.shift();
        assert.ok(message);
        return new Response(
          JSON.stringify({
            choices: [{ message }],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          }),
          { headers: { "content-type": "application/json" } },
        );
      },
    },
  );
  runtime.backends.set(id, backend);
  runtime.initializeRuntime();
  const world = runtime.gaia.worldFor(id);
  const move = (target, requestId) => {
    const command = world
      .observe(id)
      .availableActions.find(
        (item) => item.action === "move" && item.target === target,
      );
    assert.ok(command);
    assert.equal(world.act(id, { ...command, requestId }).status, "succeeded");
  };
  move("hall", "walk-to-porch");
  const host = runtime.desktopVisits;
  const client = randomUUID();
  const command = (action, data, options) =>
    host.command({ client, action, data }, options);
  const { connectionId, version } = command(
    "sync",
    {
      visible: true,
      dragged: [],
      desktopCaptureProtocol: 1,
    },
    { worldDoorProtocol: 1 },
  ).worldDoor;
  command("door-mode", { mode: "always", connectionId, version });
  const requestId = randomUUID();
  host.worldDoor.request(id, { requestId, kind: "enter" });
  command("world-door-confirm", {
    requestId,
    connectionId,
    version: version + 1,
  });

  runtime.worldResidents.wake(id, { kind: "fixture-owner-interaction" });
  runtime.worldResidents.tick();
  let capture;
  for (let i = 0; i < 50; i++) {
    capture = host.fullDesktop.request();
    if (capture) break;
    await delay(10);
  }
  assert.ok(capture);
  const { maxBytes: _maxBytes, maxEdge: _maxEdge, ...identity } = capture;
  assert.deepEqual(
    host.fullDesktop.receive({
      ...identity,
      client,
      frames: [
        {
          displayId: "8791452310265982",
          bounds: { x: 0, y: 0, width: 16, height: 16 },
          width: 16,
          height: 16,
          data: jpeg,
        },
      ],
    }),
    { accepted: true },
  );
  await settle(runtime);
  assert.equal(requestBodies.length, 3);
  const residentMemory = store.bind(id);
  const privateTurn = residentMemory.identity.get(
    "model_turns",
    residentMemory.state(WORLD).lastTurnId,
  );
  assert.equal(privateTurn.restrictedWorldRead, true);
  assert.equal(privateTurn.worldSpeech, undefined);
  assert.ok(JSON.stringify(requestBodies[1].messages).includes(jpeg));
  assert.match(JSON.stringify(requestBodies[1].messages), /8791452310265982/);
  assert.deepEqual(
    requestBodies[1].tools.map(({ function: spec }) => spec.name),
    ["gaia_rest", "desktop_screen_view"],
  );
  const receipt = requestBodies[2].messages.find(
    ({ tool_call_id }) => tool_call_id === "rest-after-private",
  );
  assert.equal(JSON.parse(receipt.content).status, "resting");
  const restUntil = store.bind(id).state(WORLD).worldRestUntil;
  assert.equal(restUntil, now + 15 * 60_000);
  assert.deepEqual(world.administratorRoom().messages, []);
  assert.equal(
    world.db.prepare("SELECT COUNT(*) AS n FROM resident_speech").get().n,
    0,
  );

  command("leave", { requestId: randomUUID(), connectionId, agentId: id });
  move("garden", "walk-to-garden");
  now = restUntil;
  runtime.worldResidents.wake(id, { kind: "fixture-owner-interaction" });
  runtime.worldResidents.tick();
  await settle(runtime);
  assert.equal(requestBodies.length, 5);
  const afterLeaving = JSON.stringify(requestBodies.slice(3));
  assert.doesNotMatch(
    afterLeaving,
    /8791452310265982|derived-private-display|private-draft|rest-after-private/,
  );
  assert.equal(afterLeaving.includes(jpeg), false);
  assert.match(afterLeaving, /"placeId.*garden/);
  assert.equal(world.actionStatus(id, "ordinary-garden").status, "succeeded");
  assert.throws(
    () => world.actionStatus(id, "private-draft"),
    /GAIA_ACTION_NOT_FOUND/,
  );
  const memory = store.bind(id);
  const publicTurn = memory.identity.get(
    "model_turns",
    memory.state(WORLD).lastTurnId,
  );
  assert.equal(publicTurn.restrictedWorldRead, false);
  assert.equal(publicTurn.worldSpeech.text, "The garden is quiet");
  const session = memory.state(WORLD).session;
  assert.ok(session?.id);
  const [entry] = listSessionTranscripts(memory.db, id).sessions;
  assert.equal(entry.backend, "openai");
  assert.equal(entry.scope, "world");
  assert.equal(entry.count, 2);
  const transcript = await sessionTranscript({
    db: memory.db,
    dataRoot: root,
    agentId: id,
    key: entry.key,
    now,
  });
  assert.equal(transcript.source, "unavailable");
  assert.deepEqual(
    transcript.turns.map(({ id }) => id),
    [privateTurn.id, publicTurn.id],
  );
  assert.ok(
    transcript.turns[0].steps.some(
      ({ text }) => text === "desktop_screen_view",
    ),
  );
  assert.ok(transcript.turns[1].steps.some(({ text }) => text === "gaia_say"));
  assert.deepEqual(transcript.turns[1].errors, ["GAIA_SPEECH_LIMIT"]);
  assert.deepEqual(
    transcript.turns[1].delivered.map(({ text }) => text),
    ["The garden is quiet"],
  );
  assert.doesNotMatch(
    JSON.stringify(transcript),
    /8791452310265982|derived-private-display|private-draft|rest-after-private/,
  );
  const archive = readFileSync(backend.file(session.id), "utf8");
  assert.doesNotMatch(
    archive,
    /8791452310265982|derived-private-display|private-draft|rest-after-private/,
  );
  assert.equal(archive.includes(jpeg), false);
  assert.deepEqual(
    memory.search(
      { conversation: WORLD, type: "event", query: "private-display" },
      WORLD,
    ).items,
    [],
  );
});

test("three garden residents coalesce a busy listener's speech and run local cooperation through world tools", async (t) => {
  const [a, b, c] = ["agent-0", "agent-1", "agent-2"];
  const cfg = config(3);
  cfg.gaia.avatarRoles = [a, b, c];
  for (const agent of cfg.agents)
    agent.tools.push("gaia_act", "gaia_action_status");
  let now = Date.UTC(2026, 8, 2, 9);
  let phase = "create";
  let activity;
  let modelError;
  const receipts = [];
  const inputs = new Map();
  const speech = [];
  const first = "The garden bed is ready";
  const second = "I will help tend the garden bed";
  const { runtime, store } = fixture(t, {
    cfg,
    clock: () => new Date(now),
    run: async ({ agent, callTool, conversation, prompt }) => {
      try {
        assert.equal(conversation, WORLD);
        const resident = agent.id;
        const runs = inputs.get(resident) ?? [];
        const opening = prompt
          .split("\n")
          .find((line) => line.startsWith('{"venue":'));
        assert.ok(opening);
        runs.push(JSON.parse(opening));
        inputs.set(resident, runs);
        const observe = () => callTool("gaia_observe", {});
        const act = async (action, requestId) => {
          const view = await observe();
          assert.equal(view.place.id, "garden");
          assert.deepEqual(
            view.residents.map(({ agentId }) => agentId).sort(),
            [a, b, c].filter((id) => id !== resident),
          );
          const offered = view.availableActions.find(
            (item) =>
              item.action === action &&
              (action === "activity.create" || item.target === activity.target),
          );
          assert.ok(offered, action);
          const receipt = await callTool("gaia_act", { ...offered, requestId });
          assert.equal(receipt.status, "succeeded");
          assert.deepEqual(
            await callTool("gaia_action_status", { requestId }),
            receipt,
          );
          receipts.push(receipt);
          return receipt;
        };
        if (resident === a && phase === "create") {
          activity = await act("activity.create", "garden-cooperation-create");
          speech.push(
            await callTool("gaia_say", {
              requestId: "garden-ready",
              text: first,
            }),
          );
        } else if (resident === b && phase === "join") {
          await act("activity.join", "garden-cooperation-join");
          speech.push(
            await callTool("gaia_say", {
              requestId: "garden-help",
              text: second,
            }),
          );
        } else if (resident === a && phase === "start") {
          await act("activity.start", "garden-cooperation-start");
          await act("activity.contribute", "garden-cooperation-a");
        } else if (resident === b && phase === "contribute") {
          await act("activity.contribute", "garden-cooperation-b");
        } else {
          assert.equal(resident, c);
          assert.equal(phase, "listener");
        }
        return { text: "An unsubmitted garden draft" };
      } catch (error) {
        modelError = error;
        throw error;
      }
    },
  });
  runtime.initializeRuntime();
  const world = runtime.gaia.worldFor(a);
  const presence = [a, b, c].map((id) => world.residentPresence(id));
  assert.ok(presence.every(({ placeId }) => placeId === "garden"));
  const release = runtime.subjectExecution.acquire(c, {});
  const wake = async (id) => {
    assert.equal(
      runtime.worldResidents.wake(id, { kind: "fixture-owner-interaction" }),
      true,
    );
    runtime.worldResidents.tick();
    await settle(runtime);
    if (modelError) throw modelError;
    now += 6_000;
  };

  await wake(a);
  phase = "join";
  await wake(b);
  assert.equal(inputs.has(c), false);
  assert.deepEqual(
    speech.map(({ status }) => status),
    ["succeeded", "succeeded"],
  );
  assert.deepEqual(
    inputs.get(b)[0].heard.map(({ text }) => text),
    [first],
  );
  assert.deepEqual(
    world
      .pendingResidentSignals(c, presence[2].generation)
      .heard.map(({ text }) => text),
    [first, second],
  );
  assert.equal(
    world.pendingResidentSignals(a, presence[0].generation).heard[0].text,
    second,
  );

  phase = "start";
  await wake(a);
  phase = "contribute";
  await wake(b);
  assert.equal(inputs.has(c), false);
  assert.deepEqual(
    receipts.map(({ action }) => action),
    [
      "activity.create",
      "activity.join",
      "activity.start",
      "activity.contribute",
      "activity.contribute",
    ],
  );
  const actions = world
    .events(activity.eventSeq - 1, 100)
    .filter(({ type }) => type.startsWith("society.activity."));
  assert.deepEqual(
    actions.map(({ seq }) => seq),
    receipts.map(({ eventSeq }) => eventSeq),
  );

  release();
  phase = "listener";
  await wake(c);
  runtime.worldResidents.tick();
  await settle(runtime);
  assert.equal(inputs.get(c).length, 1);
  const [received] = inputs.get(c);
  assert.equal(received.venue.placeId, "garden");
  assert.equal(received.venue.visitEpoch, presence[2].visitEpoch);
  assert.deepEqual(
    received.heard.map(
      ({ eventSeq, placeId, visitEpoch, generation, speaker, text }) => ({
        eventSeq,
        placeId,
        visitEpoch,
        generation,
        speaker,
        text,
      }),
    ),
    [
      {
        eventSeq: speech[0].eventSeq,
        placeId: "garden",
        visitEpoch: presence[2].visitEpoch,
        generation: presence[2].generation,
        speaker: { agentId: a, generation: presence[0].generation },
        text: first,
      },
      {
        eventSeq: speech[1].eventSeq,
        placeId: "garden",
        visitEpoch: presence[2].visitEpoch,
        generation: presence[2].generation,
        speaker: { agentId: b, generation: presence[1].generation },
        text: second,
      },
    ],
  );
  assert.deepEqual(
    world.pendingResidentSignals(c, presence[2].generation).heard,
    [],
  );
  assert.deepEqual(
    world
      .presentedResidentSpeech(c, presence[2].generation)
      .map(({ eventSeq }) => eventSeq),
    speech.map(({ eventSeq }) => eventSeq),
  );
  assert.equal(
    store
      .bind(c)
      .search({ conversation: WORLD, type: "event", kind: "gaia.heard" }, WORLD)
      .items.length,
    2,
  );
  assert.deepEqual(
    world.db
      .prepare("SELECT text FROM resident_speech ORDER BY event_seq")
      .all()
      .map(({ text }) => text),
    [first, second],
  );
});
