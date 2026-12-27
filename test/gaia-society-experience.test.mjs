import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { inlineGaia } from "./fixtures/gaia-wire.mjs";
import test from "node:test";
import { allDreamSources, dreamSources } from "../src/dream/source-filter.mjs";
import { offerSocietyHistory } from "../src/gaia/experience.mjs";
import { scopedCatalog } from "../src/tools/catalog.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, context, fixture } from "./helpers.mjs";

const first = "agent-0";
const second = "agent-1";
const bystander = "agent-2";

function configuration(count = 3) {
  const cfg = config(count);
  cfg.gaia = {
    avatarRoles: cfg.agents.map(({ id }) => id),
    lifeEnabled: true,
  };
  for (const agent of cfg.agents) {
    agent.tools.push(...GAIA_TOOLS);
    agent.subject.enabled = true;
    agent.subject.offlineReview = true;
  }
  return cfg;
}

function historyRows(store, agentId) {
  return store.db
    .prepare(
      "SELECT id,payload FROM events WHERE agent_id=? AND kind='gaia.experience' AND json_type(payload,'$.societyFact')='object' ORDER BY seq",
    )
    .all(agentId)
    .map(({ id, payload }) => ({ id, ...JSON.parse(payload) }));
}

function finalize(runtime, ctx, value, maxBytes = 1_000_000) {
  return runtime.finalizeToolOutput(ctx, value, {
    maxBytes,
    encode(value) {
      const text = JSON.stringify(value);
      return { text, wire: text };
    },
  });
}

test("a shared society fact becomes separate confirmed experiences with one world root", async (t) => {
  const { runtime, store } = fixture(t, { cfg: configuration() });
  runtime.clock = () => new Date(100);
  runtime.initializeRuntime();
  const { worldId } = runtime.gaia.boundWorld(first).status();
  const allowed = new Set([first, second]);
  const events = [
    {
      seq: 2,
      rootSeq: 1,
      atMs: 0,
      type: "society.item.accepted",
      relation: "participant",
      privateBody: "synthetic field must not become searchable",
    },
  ];
  runtime.gaia.societyEventsFor = (agentId, after) => ({
    events: allowed.has(agentId) ? events.filter(({ seq }) => seq > after) : [],
    nextAfter: 2,
  });
  const stage = (ctx) =>
    offerSocietyHistory(runtime, ctx, {
      worldId,
      logicalMs: 0,
      events: events.map(({ privateBody: _private, ...fact }) => fact),
    });
  const a = context(runtime, first);
  const b = context(runtime, second);
  const c = context(runtime, bystander);
  a.turnId = "fixture-first-social-turn";
  b.turnId = "fixture-second-social-turn";

  const before = await finalize(runtime, a, stage(a));
  assert.equal(historyRows(store, first).length, 0);
  assert.equal(runtime.commitToolOutput(a, before.receipt, before.wire), true);
  assert.equal(runtime.commitToolOutput(a, before.receipt, before.wire), false);
  const replay = await finalize(runtime, a, stage(a));
  assert.equal(runtime.commitToolOutput(a, replay.receipt, replay.wire), true);
  assert.equal(historyRows(store, first).length, 1);
  assert.equal(historyRows(store, second).length, 0);

  const readDenied = await finalize(runtime, c, stage(c));
  assert.equal(readDenied.receipt, undefined);
  assert.deepEqual(JSON.parse(readDenied.wire), { status: "withheld" });
  const tooLarge = await finalize(runtime, b, stage(b), 32);
  assert.equal(tooLarge.receipt, undefined);
  const delayed = await finalize(runtime, b, stage(b));
  allowed.delete(second);
  assert.equal(
    runtime.commitToolOutput(b, delayed.receipt, delayed.wire),
    false,
  );
  assert.equal(historyRows(store, second).length, 0);
  allowed.add(second);
  const read = await finalize(runtime, b, stage(b));
  assert.equal(runtime.commitToolOutput(b, read.receipt, read.wire), true);

  const [own] = historyRows(store, first);
  const [peer] = historyRows(store, second);
  assert.notEqual(own.id, peer.id);
  assert.notEqual(own.turnId, peer.turnId);
  assert.equal(JSON.stringify(own).includes("privateBody"), false);
  assert.equal(historyRows(store, bystander).length, 0);
  const psyche = (agentId) =>
    dreamSources(runtime, { agentId, conversation: "@dream" }, allDreamSources);
  assert.equal(
    psyche(first).readLineage(own.id).roots[0].key,
    psyche(second).readLineage(peer.id).roots[0].key,
  );
  assert.equal(psyche(first).readLineage(peer.id), null);

  const continuation = context(runtime, second, "group:20001");
  const recalled = await runtime.callTool(continuation, "memory_read", {
    id: peer.id,
  });
  assert.match(
    JSON.parse(recalled.chunk).body,
    /模拟世界.*society.item.accepted/,
  );
  allowed.delete(second);
  await assert.rejects(
    runtime.callTool(continuation, "memory_read", { id: peer.id }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.equal(psyche(second).readLineage(peer.id), null);
  assert.ok(
    (
      await runtime.callTool(continuation, "diary_write", {
        title: "云",
        body: "窗外有云。",
      })
    ).id,
  );
});

test("a real shared activity creates role-scoped life opportunities and confirms a common root", async (t) => {
  const { runtime, store } = fixture(t, { cfg: configuration() });
  runtime.clock = () => new Date(100);
  runtime.initializeRuntime();
  const contexts = [first, second, bystander].map((id) => context(runtime, id));
  const [a, b, c] = contexts;
  for (const ctx of contexts) runtime.gaiaLife.tick(runtime.agent(ctx.agentId));
  const act = (ctx, args) => runtime.callTool(ctx, "gaia_act", args);
  const create = await act(a, {
    action: "activity.create",
    requestId: "activity-create",
    kind: "gathering",
    access: "invited",
    capacity: 2,
    durationMs: 60_000,
  });
  assert.equal(create.status, "succeeded");
  const invite = await act(a, {
    action: "activity.invite",
    requestId: "activity-invite",
    target: create.target,
    expectedVersion: create.version,
    recipient: second,
  });
  assert.equal(invite.status, "succeeded");
  assert.equal(historyRows(store, second).length, 0);
  runtime.gaiaLife.tick(runtime.agent(second));
  runtime.gaiaLife.tick(runtime.agent(bystander));
  const life = runtime.gaiaLife.next(runtime.agent(second));
  assert.ok(life);
  assert.equal(runtime.gaiaLife.next(runtime.agent(bystander)), undefined);
  const candidate = runtime.gaiaLife.begin(runtime.agent(second), life.id);
  assert.match(candidate.prompt, /社区/);
  assert.equal(JSON.stringify(candidate.prompt).includes(create.target), false);
  assert.equal(historyRows(store, second).length, 0);

  const accepted = await act(b, {
    action: "activity.respond",
    requestId: "activity-accept",
    target: invite.target,
    expectedVersion: invite.version,
    decision: "accept",
  });
  assert.equal(accepted.status, "succeeded");
  const current = (
    await runtime.callTool(a, "gaia_observe", {})
  ).society.activities.find(({ id }) => id === create.target);
  const started = await act(a, {
    action: "activity.start",
    requestId: "activity-start",
    target: create.target,
    expectedVersion: current.version,
  });
  assert.equal(started.status, "succeeded");
  const completed = await act(a, {
    action: "activity.end",
    requestId: "activity-end",
    target: create.target,
    expectedVersion: started.version,
  });
  assert.equal(completed.status, "succeeded");
  const result = await runtime.callTool(b, "gaia_observe", {});
  assert.ok(
    result.society.history.some(({ seq }) => seq === completed.eventSeq),
  );
  const third = await runtime.callTool(c, "gaia_observe", {});
  assert.ok(
    third.society.history.every(
      ({ seq }) => seq !== completed.eventSeq && seq !== invite.eventSeq,
    ),
  );

  const mine = historyRows(store, first).filter(
    ({ eventSeq }) => eventSeq === completed.eventSeq,
  );
  const peer = historyRows(store, second).filter(
    ({ eventSeq }) => eventSeq === completed.eventSeq,
  );
  assert.equal(mine.length, 1);
  assert.equal(peer.length, 1);
  assert.equal(mine[0].societyFact.rootSeq, create.eventSeq);
  assert.equal(peer[0].societyFact.rootSeq, create.eventSeq);
  assert.notEqual(mine[0].id, peer[0].id);
  const currentRole = context(runtime, first, "group:20001");
  const native = runtime.gaia.boundWorld(first);
  const avatar = native.db
    .prepare("SELECT entity_id FROM avatars WHERE agent_id=?")
    .get(first).entity_id;
  runtime.config.gaia.avatarRoles = [second, bystander];
  runtime.gaia.tick();
  assert.equal(runtime.gaia.boundWorld(first), undefined);
  assert.ok(
    await runtime.callTool(currentRole, "memory_read", { id: mine[0].id }),
  );
  native.db
    .prepare("DELETE FROM society_event_members WHERE seq=? AND avatar=?")
    .run(completed.eventSeq, avatar);
  await assert.rejects(
    runtime.callTool(currentRole, "memory_read", { id: mine[0].id }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.equal(historyRows(store, bystander).length, 0);
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM person_notes").get().n,
    0,
  );
});

test("a confirmed public experience survives a move, while new delivery and withdrawn history remain restricted", async (t) => {
  const { runtime, store } = fixture(t, { cfg: configuration() });
  runtime.clock = () => new Date(100);
  runtime.initializeRuntime();
  const owner = context(runtime, first),
    observer = context(runtime, bystander);
  const world = runtime.gaia.boundWorld(bystander);
  const published = await runtime.callTool(owner, "gaia_act", {
    action: "activity.create",
    requestId: "create-public-evidence",
    kind: "gathering",
    access: "public",
    capacity: 2,
    durationMs: 3000,
  });
  assert.equal(published.status, "succeeded");
  const original = await runtime.callTool(observer, "gaia_observe", {});
  assert.ok(
    original.society.history.some(
      ({ seq, relation }) =>
        seq === published.eventSeq && relation === "public",
    ),
  );
  const observed = historyRows(store, bystander).find(
    ({ societyFact }) => societyFact.seq === published.eventSeq,
  );
  assert.equal(observed.observedAvatarId, original.avatar.id);
  assert.ok(
    await runtime.callTool(observer, "memory_read", { id: observed.id }),
  );

  const started = await runtime.callTool(owner, "gaia_act", {
    action: "activity.start",
    requestId: "start-separate-public-evidence",
    target: published.target,
    expectedVersion: published.version,
  });
  assert.equal(started.status, "succeeded");
  const prepared = await runtime.callModelTool(
    observer,
    "gaia_observe",
    {},
    { deferInput: true },
  );
  const delivery = await finalize(runtime, observer, prepared);
  assert.ok(delivery.receipt);
  assert.ok(
    historyRows(store, bystander).every(
      ({ societyFact }) => societyFact.seq !== started.eventSeq,
    ),
  );

  const move = original.availableActions.find(
    ({ action, target }) => action === "move" && target === "hall",
  );
  assert.equal(
    (
      await runtime.callTool(observer, "gaia_act", {
        ...move,
        requestId: "leave-public-place",
      })
    ).status,
    "succeeded",
  );
  assert.equal(
    runtime.commitToolOutput(observer, delivery.receipt, delivery.wire),
    false,
  );
  const elsewhere = await runtime.callTool(observer, "gaia_observe", {});
  assert.ok(
    elsewhere.society.history.every(({ seq }) => seq !== started.eventSeq),
  );
  assert.ok(
    historyRows(store, bystander).every(
      ({ societyFact }) => societyFact.seq !== started.eventSeq,
    ),
  );

  const later = context(runtime, bystander, "group:20001");
  assert.ok(await runtime.callTool(later, "memory_read", { id: observed.id }));
  const dream = () =>
    dreamSources(
      runtime,
      { agentId: bystander, conversation: "@dream" },
      allDreamSources,
    );
  assert.ok(dream().readLineage(observed.id));
  assert.ok(
    (
      await runtime.callTool(later, "diary_write", {
        title: "走廊",
        body: "今天在走廊写了日记。",
      })
    ).id,
  );

  runtime.config.gaia.avatarRoles = [first, second];
  runtime.gaia.tick();
  assert.equal(runtime.gaia.boundWorld(bystander), undefined);
  assert.ok(await runtime.callTool(later, "memory_read", { id: observed.id }));
  assert.ok(dream().readLineage(observed.id));

  const generation = runtime.home.generation(bystander);
  const setGeneration = world.db.prepare(
    "UPDATE habitat_residents SET generation=? WHERE agent_id=?",
  );
  setGeneration.run(randomUUID(), bystander);
  await assert.rejects(
    runtime.callTool(later, "memory_read", { id: observed.id }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.equal(dream().readLineage(observed.id), null);
  setGeneration.run(generation, bystander);

  world.db
    .prepare("UPDATE places SET access='private',owner=? WHERE id='garden'")
    .run(first);
  await assert.rejects(
    runtime.callTool(later, "memory_read", { id: observed.id }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.equal(dream().readLineage(observed.id), null);
});

test("shared history follows both participant records at delivery without blocking unrelated actions", async (t) => {
  const { runtime, store } = fixture(t, { cfg: configuration() });
  runtime.clock = () => new Date(100);
  runtime.initializeRuntime();
  const owner = context(runtime, first);
  const query = { history: { withResident: second } };
  const world = runtime.gaia.boundWorld(first);
  for (let n = 0; n < 21; n++)
    runtime.gaia.societyActFor(first, {
      action: "exhibition.create",
      recipient: second,
      placeId: "garden",
      theme: "仅受邀者能读的主题",
      requestId: randomUUID(),
    });
  const prepared = await runtime.callModelTool(owner, "gaia_observe", query, {
    deferInput: true,
  });
  assert.equal(prepared.events.length, 20);
  assert.doesNotMatch(JSON.stringify(prepared), /仅受邀者能读的主题/);
  const delivery = await finalize(runtime, owner, prepared);
  assert.ok(delivery.receipt);
  world.db
    .prepare(
      "DELETE FROM society_event_members WHERE seq=? AND avatar=(SELECT entity_id FROM avatars WHERE agent_id=?)",
    )
    .run(prepared.events[0].seq, second);
  assert.equal(
    runtime.commitToolOutput(owner, delivery.receipt, delivery.wire),
    false,
  );
  assert.equal(historyRows(store, first).length, 0);
  const earlier = await runtime.callModelTool(
    owner,
    "gaia_observe",
    {
      history: { ...query.history, beforeSeq: prepared.nextBefore },
    },
    { deferInput: true },
  );
  const pending = await finalize(runtime, owner, earlier);
  const firstPage = await runtime.callModelTool(owner, "gaia_observe", query, {
    deferInput: true,
  });
  const firstDelivery = await finalize(runtime, owner, firstPage);
  runtime.gaia.societyActFor(first, {
    action: "exhibition.create",
    recipient: second,
    placeId: "garden",
    theme: "新增的邀请",
    requestId: randomUUID(),
  });
  assert.equal(
    runtime.commitToolOutput(owner, pending.receipt, pending.wire),
    true,
  );
  assert.equal(earlier.events.length, 1);
  assert.equal(earlier.nextBefore, null);
  assert.equal(historyRows(store, first).length, 1);
  assert.equal(
    runtime.commitToolOutput(owner, firstDelivery.receipt, firstDelivery.wire),
    true,
  );
  const other = await runtime.callTool(owner, "gaia_act", {
    action: "activity.create",
    requestId: randomUUID(),
    kind: "gathering",
    access: "public",
    capacity: 3,
    durationMs: 3000,
  });
  assert.equal(other.status, "succeeded");
});

test("Genesis resident discovers and solves, with safe history and isolated delivery revocation", async (t) => {
  const { hunt } = await import("./fixtures/hall-game.mjs");
  const { adminHallGame } = await import("../src/gaia/hall-games.mjs");
  const { worldEventPage } = await import("../src/gaia/event-page.mjs");
  const { astralToday, todayQuery } =
    await import("../src/gaia/astral-today.mjs");
  const cfg = configuration();
  cfg.desktopHome.enabled = true;
  const { runtime, store } = fixture(t, { cfg });
  runtime.clock = () => new Date(100);
  runtime.initializeRuntime();
  const world = runtime.gaia.boundWorld(first),
    owner = context(runtime, first),
    player = context(runtime, second);
  const create = (requestId) =>
    runtime.callTool(owner, "gaia_act", {
      action: "game.create",
      requestId,
      ...hunt,
    });
  const { target } = await create("hunt");
  const other = await create("other");
  assert.equal(
    (await runtime.callTool(owner, "gaia_observe", { gameDraft: target }))
      .definition.ending,
    hunt.ending,
  );
  await assert.rejects(
    runtime.callTool(player, "gaia_observe", { gameDraft: target }),
  );
  const brief = await runtime.callTool(player, "gaia_observe", {
    detail: "l0",
  });
  assert.deepEqual(Object.keys(brief.seen.games[0]).sort(), [
    "id",
    "progress",
    "status",
    "title",
  ]);
  const detail = { detail: "l1", focus: "society" };
  const view = await runtime.callTool(player, "gaia_observe", detail);
  const start = view.society.games[0].availableActions[0];
  const act = (requestId, params) =>
    runtime.callTool(player, "gaia_act", { ...start, requestId, ...params });
  const result = await act("begin", {});
  assert.doesNotMatch(
    JSON.stringify([view, result]),
    /hidden-|secret-|acceptedAnswers/,
  );
  const { runId } = result;
  for (const clueId of ["lamp", "box"])
    await act(clueId, { runId, operation: "inspect", clueId });
  const solve = (answer) =>
    act(answer === "wrong-marker" ? "guess" : "finish", {
      runId,
      operation: "solve",
      puzzleId: "moon",
      answer,
    });
  assert.match((await solve("wrong-marker")).feedback, /差一点/);
  for (let i = 0; i < 2; i++)
    assert.equal((await solve("secret-moon")).game.ending, hunt.ending);
  const { createServer } = await import("../src/server.mjs");
  const { desktopToken } = await import("../src/home/desktop-auth.mjs");
  const token = randomUUID(),
    client = randomUUID(),
    server = createServer({ runtime, token, allowLive: true });
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + (await server.listen());
  const desktop = async (path, params) =>
    (
      await fetch(base + "/api/desktop-home/" + path, {
        method: "POST",
        headers: {
          "x-desktop-home-token": desktopToken(token),
          "content-type": "application/json",
        },
        body: JSON.stringify({ client, ...params }),
      })
    ).json();
  const {
    room: { roomEpoch },
  } = await desktop("client", { action: "sync", data: false });
  const web = await (
    await fetch(base + "/api/home/habitat?agentId=" + second, {
      headers: { "x-admin-token": token },
    })
  ).json();
  for (const response of [
    web,
    await desktop("habitat", { agentId: second, roomEpoch }),
  ]) {
    assert.equal(response.view.society.games[0].progress.state, "solved");
    assert.doesNotMatch(
      JSON.stringify(response),
      /hidden-|secret-|runId|game.play/,
    );
  }
  assert.equal(
    adminHallGame(runtime, { operation: "read", gameId: target }).game.progress
      .state,
    "new",
  );
  const staged = await runtime.callTool(player, "gaia_observe", detail, {
    deferInput: true,
  });
  adminHallGame(runtime, {
    gameId: target,
    operation: "disable",
    requestId: "hide",
  });
  const replay = await runtime.callTool(player, "gaia_action_status", {
    requestId: "finish",
  });
  assert.equal(replay.societyFact.type, "society.game.solved");
  assert.equal(replay.game, undefined);
  const delivered = await finalize(runtime, player, staged);
  const scene = JSON.parse(delivered.wire);
  assert.deepEqual(
    scene.society.games.map((g) => g.id),
    [other.target],
  );
  assert.ok(scene.society.exhibitions);
  assert.equal(
    runtime.commitToolOutput(player, delivered.receipt, delivered.wire),
    true,
  );
  const rows = historyRows(store, second);
  assert.equal(
    rows.filter((x) => x.societyFact.type === "society.game.solved").length,
    1,
  );
  const history = [
    runtime.gaia.societyEventsFor(second, 0, 100),
    runtime.gaia.personalHistory(second, {}),
    worldEventPage(world.db, 0, 1000),
    astralToday(runtime, todayQuery.parse({})),
    rows,
    scene,
    ...["avatar_receipts", "hall_game_human_requests"].map((table) =>
      world.db.prepare("SELECT * FROM " + table).all(),
    ),
  ];
  assert.doesNotMatch(
    JSON.stringify(history),
    /secret-|hidden-|acceptedAnswers|wrong-marker/,
  );
});

test("Genesis delivery keeps regular observations and pages large games under the MCP limit", async (t) => {
  const { hunt } = await import("./fixtures/hall-game.mjs");
  const { finalizeMcpOutput } = await import("../src/backends/tool-output.mjs");
  const { adminHallGame } = await import("../src/gaia/hall-games.mjs");
  const { runtime } = fixture(t, {
    cfg: configuration(),
    clock: () => new Date(100),
  });
  runtime.initializeRuntime();
  const player = context(runtime, second),
    owner = context(runtime, first);
  const create = (patch) =>
    runtime.callTool(owner, "gaia_act", {
      action: "game.create",
      requestId: randomUUID(),
      ...hunt,
      ...patch,
    });
  const observe = (opts) =>
    runtime.callTool(player, "gaia_observe", opts, { deferInput: true });
  const deliver = async (value) => {
    const { wire } = await finalizeMcpOutput(
      {
        finalizeToolOutput: (v, o) => runtime.finalizeToolOutput(player, v, o),
      },
      value,
      undefined,
      65024,
    );
    return JSON.parse(wire.content[0].text);
  };
  const choices = Array.from({ length: 20 }, (_, i) => "字".repeat(115) + i);
  const puzzles = Array.from({ length: 5 }, (_, i) => ({
    id: "p" + i,
    prompt: "题".repeat(300),
    choices,
    correctAnswer: choices[0],
  }));
  for (let i = 0; i < 2; i++) await create({ puzzles });
  for (const detail of ["l1", "full"]) {
    const raw = await observe({ detail, focus: "society" });
    assert.ok(Buffer.byteLength(JSON.stringify(raw)) > 80000);
    const delivered = await deliver(raw);
    for (const field of ["items", "exhibitions", "availableActions"])
      assert.deepEqual(delivered.society[field], raw.society[field]);
    assert.equal(delivered.society.games.length, 2);
    const { id, observe: query } = delivered.society.games[1];
    const single = await deliver(await observe(query));
    assert.equal(single.society.games[0].availableActions[0].target, id);
    assert.deepEqual(single.society.games[0].puzzles[0].choices, choices);
  }
  // A legal single puzzle can be larger than one inline result.
  const gameId = (await observe({ detail: "l1", focus: "society" })).society
    .games[0].id;
  let query = { gameId, gamePart: 2 };
  let serialized = "";
  for (let i = 0; i < 20 && query; i++) {
    const piece = await inlineGaia(runtime, player, query);
    assert.equal(piece.format, "json");
    serialized += piece.fragment;
    query = piece.next;
  }
  assert.equal(query, undefined);
  const projected = JSON.parse(serialized).society.games[0];
  assert.equal(projected.gamePart, 2);
  assert.deepEqual(projected.puzzles[0].choices, choices);
  assert.equal(projected.puzzles[0].correctAnswer, undefined);
  // The single game fits, but the resident's templates take the full wire
  // over budget. Following the offered query must not loop back to itself.
  for (let i = 0; i < 24; i++)
    await runtime.callTool(player, "gaia_act", {
      requestId: randomUUID(),
      action: "template.create",
      name: "纸艺风车" + i,
      description: "纸制的花园风车",
    });
  const list = await deliver(await observe({ detail: "l1", focus: "society" }));
  for (const summary of list.society.games) {
    const single = await deliver(await observe(summary.observe));
    const game = single.society.games[0];
    assert.equal(game.id, summary.id);
    assert.equal(game.gameVersion, 1);
    assert.equal(game.availableActions[0].operation, "start");
    assert.equal(game.puzzles.length, 5);
  }
  for (let i = 0; i < 36; i++) await create({});
  const page = await deliver(await observe({ detail: "l0" }));
  const cursor = page.gamePage.nextAfter;
  adminHallGame(runtime, {
    operation: "disable",
    gameId: cursor,
    requestId: randomUUID(),
  });
  const next = await deliver(
    await observe({ detail: "l0", gameAfter: cursor }),
  );
  const last = await deliver(
    await observe({ detail: "l0", gameAfter: next.gamePage.nextAfter }),
  );
  assert.deepEqual(
    [page, next, last].map((p) => p.seen.games.length),
    [16, 16, 6],
  );
  assert.equal(
    new Set([page, next, last].flatMap((p) => p.seen.games.map((g) => g.id)))
      .size,
    38,
  );
  const staged = await observe({ detail: "full" });
  let index = 0;
  const { wire } = await runtime.finalizeToolOutput(player, staged, {
    encode(value) {
      if (index < 2)
        adminHallGame(runtime, {
          operation: "disable",
          gameId: staged.society.games[index++].id,
          requestId: randomUUID(),
        });
      const text = JSON.stringify(value);
      return { text, wire: text };
    },
  });
  assert.deepEqual(JSON.parse(wire).society.items, staged.society.items);
});

test("Genesis writes ordinary play experiences only for delivered live runs", async (t) => {
  const { hunt } = await import("./fixtures/hall-game.mjs");
  const { adminHallGame } = await import("../src/gaia/hall-games.mjs");
  const { runtime, store } = fixture(t, {
    cfg: configuration(),
    clock: () => new Date(100),
  });
  runtime.initializeRuntime();
  const player = context(runtime, second),
    owner = context(runtime, first);
  const act = (ctx, args, deferInput = false) =>
    runtime.callTool(
      ctx,
      "gaia_act",
      { requestId: randomUUID(), ...args },
      { deferInput },
    );
  for (const change of ["reset", "update", "disable", "after-encode", "none"]) {
    const { target } = await act(owner, { action: "game.create", ...hunt });
    const play = { action: "game.play", target, gameVersion: 1 };
    const { runId } = await act(player, { ...play, operation: "start" });
    const requestId = randomUUID();
    const pending = await act(
      player,
      { ...play, runId, requestId, operation: "inspect", clueId: "lamp" },
      true,
    );
    const disable = () =>
      adminHallGame(runtime, {
        operation: "disable",
        gameId: target,
        requestId: randomUUID(),
      });
    if (change === "reset")
      await act(player, { ...play, runId, operation: "reset" });
    if (change === "update")
      await act(owner, {
        action: "game.update",
        target,
        expectedVersion: 1,
        ending: "新版",
      });
    if (change === "disable") disable();
    const { wire, receipt } = await finalize(runtime, player, pending);
    assert.equal(
      Boolean(JSON.parse(wire).game),
      ["none", "after-encode"].includes(change),
    );
    if (change === "after-encode") disable();
    assert.ok(runtime.commitToolOutput(player, receipt, wire));
    const replay = await runtime.callTool(player, "gaia_action_status", {
      requestId,
    });
    assert.equal(replay.status, "succeeded");
    assert.equal(
      store.db
        .prepare(
          "SELECT count(*) n FROM events WHERE kind='gaia.experience' AND json_extract(payload,'$.requestId')=?",
        )
        .get(requestId).n,
      change === "none" ? 1 : 0,
    );
  }
});

test("Genesis oversized clues, puzzles and author drafts remain playable through bounded MCP pages", async (t) => {
  const { finalizeMcpOutput } = await import("../src/backends/tool-output.mjs");
  const { runtime, store } = fixture(t, {
    cfg: configuration(),
    clock: () => new Date(100),
  });
  runtime.initializeRuntime();
  const player = context(runtime, second),
    author = context(runtime, first);
  const stage = (ctx, args, name = "gaia_observe") =>
    runtime.callTool(ctx, name, args, { deferInput: true });
  const deliver = async (ctx, raw) => {
    const { wire, receipt } = await finalizeMcpOutput(
      { finalizeToolOutput: (v, o) => runtime.finalizeToolOutput(ctx, v, o) },
      raw,
      undefined,
      65024,
    );
    assert.ok(Buffer.byteLength(JSON.stringify(wire)) <= 65024);
    const text = wire.content[0].text;
    if (receipt) assert.ok(runtime.commitToolOutput(ctx, receipt, text));
    return JSON.parse(text);
  };
  const call = async (ctx, args, name) =>
    deliver(ctx, await stage(ctx, args, name));
  const clues = Array.from({ length: 8 }, (_, i) => ({
    id: "clue-" + i + "x".repeat(72),
    label: "灯".repeat(60),
    locationHint: "路".repeat(120),
    text: "文".repeat(499) + i,
  }));
  const choices = Array.from({ length: 20 }, (_, i) => "字".repeat(118) + i);
  const puzzles = Array.from({ length: 5 }, (_, i) => ({
    id: "p" + i,
    prompt: "题".repeat(300),
    choices,
    correctAnswer: choices[i],
    hint: "想".repeat(160),
    requiresClues: clues.map((c) => c.id),
  }));
  const { target } = await call(
    author,
    {
      action: "game.create",
      title: "大展厅",
      description: "述".repeat(400),
      clues,
      puzzles: [{ id: "q", prompt: "谁", acceptedAnswers: ["你"] }],
      requestId: randomUUID(),
    },
    "gaia_act",
  );
  await call(
    author,
    {
      action: "game.update",
      target,
      expectedVersion: 1,
      puzzles,
      requestId: randomUUID(),
    },
    "gaia_act",
  );
  const draft = await call(author, { gameDraft: target });
  assert.equal(draft.parts.length, 5);
  const editor = context(runtime, first, "@subject");
  await call(editor, draft.parts[0].observe);
  const section = editor.toolCalls.at(-1).gaia;
  assert.equal(section.form, "page");
  assert.match(section.object, /^[0-9a-f]{16}$/);
  await call(editor, draft.parts[1].observe);
  assert.equal(editor.toolCalls.at(-1).gaia.object, section.object);
  for (const { observe } of draft.parts) {
    const page = await call(author, observe);
    assert.deepEqual(page.definition.puzzles, [puzzles[observe.gamePart - 1]]);
    await assert.rejects(stage(player, observe));
  }
  const get = async (query = { gameId: target }) =>
    (await call(player, query)).society.games[0];
  const play = async (action, extra = {}) =>
    call(player, { ...action, ...extra, requestId: randomUUID() }, "gaia_act");
  let game = (await play((await get()).availableActions[0])).game;
  const runId = game.runId;
  for (const [i, clue] of clues.entries()) {
    const receipt = await play(
      game.availableActions.find((a) => a.clueId === clue.id),
    );
    game = receipt.game;
    const replay = await call(
      player,
      { requestId: receipt.requestId },
      "gaia_action_status",
    );
    for (const delivered of [game, replay.game, await get()]) {
      assert.equal(delivered.clues[i].text, clue.text);
      assert.equal(delivered.runId, runId);
      assert.equal(delivered.gameVersion, 2);
      assert.doesNotMatch(
        JSON.stringify(delivered),
        /correctAnswer|acceptedAnswers/,
      );
    }
  }
  assert.equal(game.parts.length, 5);
  const pending = await stage(player, game.parts[0].observe);
  const pendingDraft = await stage(author, draft.parts[0].observe);
  for (const { puzzleId, observe } of game.parts) {
    const page = await get(observe);
    assert.equal(page.puzzles[0].id, puzzleId);
    const action = page.availableActions.find((a) => a.puzzleId === puzzleId);
    game = (
      await play(action, {
        answer: page.puzzles[0].choices[observe.gamePart - 1],
      })
    ).game;
  }
  assert.ok(game.ending);
  assert.equal(
    historyRows(store, second).filter(
      (e) => e.societyFact.type === "society.game.solved",
    ).length,
    1,
  );
  await call(
    author,
    {
      action: "game.update",
      target,
      expectedVersion: 2,
      status: "disabled",
      requestId: randomUUID(),
    },
    "gaia_act",
  );
  assert.deepEqual((await deliver(player, pending)).society.games, []);
  assert.equal((await deliver(author, pendingDraft)).status, "withheld");
});

test("Industry rechecks individual offers on delivery and keeps private actions usable", async (t) => {
  const { finalizeMcpOutput } = await import("../src/backends/tool-output.mjs");
  const { runtime } = fixture(t, {
    cfg: configuration(),
    clock: () => new Date(100),
  });
  runtime.initializeRuntime();
  const a = context(runtime, first),
    b = context(runtime, second);
  const act = (ctx, action, params) =>
    runtime.callTool(ctx, "gaia_act", {
      action,
      requestId: randomUUID(),
      ...params,
    });
  const ask = () =>
    act(a, "commission.create", {
      recipient: second,
      title: "木花架",
      note: "字".repeat(240),
    });
  const observe = (opts) =>
    runtime.callTool(b, "gaia_observe", opts, { deferInput: true });
  const deliver = async (value) => {
    const { wire } = await finalizeMcpOutput(
      { finalizeToolOutput: (v, o) => runtime.finalizeToolOutput(b, v, o) },
      value,
      undefined,
      65024,
    );
    assert.ok(Buffer.byteLength(JSON.stringify(wire)) <= 65024);
    return JSON.parse(wire.content[0].text);
  };
  const one = await ask();
  await ask();
  const opts = { detail: "l1", focus: "society" };
  const pending = await observe(opts);
  const template = await act(b, "template.create", {
    name: "花架",
    description: "木制",
  });
  const item = await act(b, "template.craft", {
    target: template.target,
    expectedVersion: 1,
  });
  const guard = runtime.home.rooms.assertNoProtectedSource;
  runtime.home.rooms.assertNoProtectedSource = () => {
    throw Error("protected");
  };
  await assert.rejects(ask, /protected/);
  const accepted = await act(b, "commission.respond", {
    target: one.target,
    expectedVersion: 1,
    decision: "accept",
  });
  assert.equal(accepted.status, "succeeded");
  const rendered = await deliver(pending);
  assert.equal(rendered.society.commissions.length, 1);
  assert.ok(
    !rendered.society.availableActions.some((d) => d.target === one.target),
  );
  assert.equal(
    (
      await act(b, "commission.fulfill", {
        target: one.target,
        expectedVersion: 2,
        itemId: item.target,
      })
    ).status,
    "succeeded",
  );
  runtime.home.rooms.assertNoProtectedSource = guard;
  for (let i = 0; i < 65; i++) await ask();
  for (const conversation of ["@subject", "@world"]) {
    const opening = runtime.gaiaLife.personalOpening({
      agentId: second,
      turnId: randomUUID(),
      conversation,
      worldTurn: { useSharedModelBudget: true },
    });
    assert.equal(opening.match(/托你帮忙/g)?.length, 3);
  }
  const brief = await deliver(await observe({ detail: "l0" }));
  assert.equal(brief.my.commissionCount, 67);
  assert.doesNotMatch(JSON.stringify(brief), /托你帮忙|字{10}/);
  const list = await deliver(await observe(opts));
  const row = list.society.commissions[0];
  assert.equal(row.status, "requested");
  assert.equal(
    (await deliver(await observe(row.observe))).commission.note.length,
    240,
  );
});

test("Industry removes only changed readiness and its drafts while the revision stays put", async (t) => {
  const { runtime, store } = fixture(t, {
    cfg: configuration(),
    clock: () => new Date(100),
  });
  runtime.initializeRuntime();
  const world = runtime.gaia.worldFor(first);
  const a = context(runtime, first),
    b = context(runtime, second);
  const act = (action, params) =>
    runtime.callTool(a, "gaia_act", {
      action,
      requestId: randomUUID(),
      ...params,
    });
  const template = await act("template.create", {
    name: "花盆",
    description: "小花盆",
  });
  const item = await act("template.craft", {
    target: template.target,
    expectedVersion: 1,
  });
  const create = (title, exchange) =>
    act("commission.create", { title, recipient: second, exchange });
  const keep = await create("请做花架");
  const changing = await create("另做一座", {
    kind: "item",
    itemId: item.target,
  });
  const opts = { detail: "l1", focus: "society" };
  const prior = runtime.gaia.observeFor(second, b);
  const observe = () =>
    runtime.callTool(b, "gaia_observe", opts, { deferInput: true });
  const value = await observe();
  const before = historyRows(store, second).length;
  let moved = false;
  const { wire } = await runtime.finalizeToolOutput(b, value, {
    maxBytes: 65024,
    encode(data) {
      if (!moved) {
        moved = true;
        const placed = runtime.gaia.societyActFor(first, {
          action: "item.place",
          requestId: "place",
          target: item.target,
          expectedVersion: 1,
          placement: "public",
        });
        assert.equal(placed.status, "succeeded");
      }
      const text = JSON.stringify(data);
      return { wire: text, text };
    },
  });
  const result = JSON.parse(wire);
  assert.equal(runtime.gaia.sameLocalVisibility(b, prior), false);
  assert.equal(world.observe(second).avatar.id, prior.avatar.id);
  assert.deepEqual(
    result.society.commissions.map((c) => c.id),
    [keep.target],
  );
  assert.ok(
    !result.society.availableActions.some((d) => d.target === changing.target),
  );
  assert.equal(historyRows(store, second).length, before);
});

async function industryScene(t) {
  const { finalizeMcpOutput } = await import("../src/backends/tool-output.mjs");
  const { hunt } = await import("./fixtures/hall-game.mjs");
  const { runtime, store } = fixture(t, {
    cfg: configuration(),
    clock: () => new Date(100),
  });
  runtime.initializeRuntime();
  const requester = context(runtime, first),
    maker = context(runtime, second);
  const act = (who, action, params) => {
    const result = runtime.gaia.societyActFor(who, {
      action,
      requestId: randomUUID(),
      ...params,
    });
    assert.equal(result.status, "succeeded", result.reason);
    return result;
  };
  let bytes = 0;
  const observe = async (ctx, opts, max = 65024) => {
    const raw = await runtime.callTool(ctx, "gaia_observe", opts, {
      deferInput: true,
    });
    const { wire, receipt } = await finalizeMcpOutput(
      {
        finalizeToolOutput: (value, options) =>
          runtime.finalizeToolOutput(ctx, value, options),
      },
      raw,
      undefined,
      max,
    );
    bytes = Buffer.byteLength(JSON.stringify(wire));
    assert.ok(bytes <= max);
    const text = wire.content[0].text;
    if (receipt) assert.ok(runtime.commitToolOutput(ctx, receipt, text));
    return JSON.parse(text);
  };
  const make = (who) => {
    const template = act(who, "template.create", {
      name: "送检作品",
      description: "用途",
      visibility: "public",
    });
    return act(who, "template.craft", {
      target: template.target,
      expectedVersion: 1,
    }).target;
  };
  const price = make(first),
    itemId = make(second);
  act(first, "exhibition.create", { theme: "合展", placeId: "garden" });
  act(first, "game.create", hunt);
  return {
    runtime,
    store,
    requester,
    maker,
    act,
    observe,
    price,
    itemId,
    wireBytes: () => bytes,
  };
}

for (const [count, opts] of [
  [47, { detail: "l1", focus: "society" }],
  [42, { detail: "full" }],
]) {
  test(
    "Industry keeps inventory and live actions at the " +
      count +
      " template wire boundary",
    async (t) => {
      const { maker, act, observe, itemId } = await industryScene(t);
      for (let i = 2; i < count; i++)
        act(second, "template.create", {
          name: "花架" + i,
          description: "一".repeat(240),
        });
      const drafts = (data) =>
        [data.society, ...(opts.detail === "full" ? [data] : [])].map(
          (section) => section.availableActions,
        );
      const craft = (d) => d.action === "template.craft";
      const baseline = await observe(maker, opts);
      for (const actions of drafts(baseline))
        assert.equal(actions.filter(craft).length, count);
      const target = act(first, "commission.create", {
        title: "请帮我做一座带小铜铃的木花架，准备放在窗边展厅的入口处",
        recipient: second,
      }).target;
      for (const status of ["requested", "accepted"]) {
        const data = await observe(maker, opts);
        const s = data.society;
        assert.deepEqual(s.templates, baseline.society.templates);
        assert.equal(s.games.length, 1);
        assert.equal(s.items.length, 2);
        const item = s.items.find((row) => row.id === itemId && row.owned);
        assert.ok(item);
        assert.equal(s.commissions[0].status, status);
        for (const actions of drafts(data)) {
          assert.ok(actions.some(craft));
          assert.ok(actions.filter(craft).length < count);
          assert.ok(
            actions.some(
              (d) => d.action === "item.place" && d.target === itemId,
            ),
          );
          assert.ok(
            actions.some(
              (d) =>
                d.target === target &&
                (status === "requested"
                  ? d.decision === "accept"
                  : d.action === "commission.fulfill"),
            ),
          );
        }
        const detail = await observe(maker, s.commissions[0].observe);
        if (status === "requested") {
          const accept = detail.availableActions.find(
            (d) => d.decision === "accept",
          );
          act(second, accept.action, accept);
        } else {
          const fulfill = detail.availableActions.find(
            (d) => d.action === "commission.fulfill",
          );
          assert.equal(
            act(second, fulfill.action, { ...fulfill, itemId: item.id })
              .commissionStatus,
            "fulfilled",
          );
        }
      }
    },
  );
}

test("Industry pages the inbox before dropping local actions or offering blind confirmation", async (t) => {
  const { requester, maker, act, observe, price, itemId, wireBytes } =
    await industryScene(t);
  const target = act(first, "commission.create", {
    recipient: second,
    title: "花架",
    exchange: { kind: "item", itemId: price },
  }).target;
  act(second, "commission.respond", {
    target,
    expectedVersion: 1,
    decision: "accept",
  });
  act(second, "commission.fulfill", { target, expectedVersion: 2, itemId });
  const ask = (i) =>
    act(first, "commission.create", {
      title: "帮忙" + i,
      note: "字".repeat(240),
      recipient: second,
    }).target;
  const modes = [{ detail: "l1", focus: "society" }, { detail: "full" }];
  const confirms = (d) => d.decision === "confirm";
  // Keep existing work when ideas are omitted, then trim duplicate drafts before summarizing.
  for (const opts of modes) {
    const full = await observe(requester, opts);
    assert.equal(full.society.starters.length, 4);
    const focused = await observe(requester, opts, wireBytes() - 100);
    assert.equal(focused.society.starters, undefined);
    assert.deepEqual(
      focused.society.availableActions,
      full.society.availableActions,
    );
    assert.deepEqual(focused.society.commissions, full.society.commissions);
    const lean = await observe(requester, opts, wireBytes() - 100);
    assert.equal(lean.society.commissions[0].delivery.itemId, itemId);
    assert.ok(lean.society.availableActions.some(confirms));
    const summary = await observe(requester, opts, wireBytes() - 100);
    const row = summary.society.commissions[0];
    assert.equal(row.delivery, undefined);
    assert.equal(row.exchange, undefined);
    assert.equal(summary.society.availableActions.some(confirms), false);
    assert.ok(!summary.availableActions?.some(confirms));
    const detail = await observe(requester, row.observe);
    assert.equal(detail.commission.exchange.itemId, price);
    assert.equal(detail.commission.delivery.itemId, itemId);
    assert.ok(detail.availableActions.some(confirms));
  }
  for (let i = 0; i < 67; i++)
    act(second, "commission.respond", {
      target: ask(i),
      expectedVersion: 1,
      decision: "decline",
    });
  for (const opts of modes) {
    const data = await observe(requester, opts);
    const s = data.society;
    const row = s.commissions[0];
    assert.equal(row.delivery.itemId, itemId);
    assert.equal(row.exchange.itemId, price);
    assert.ok(s.availableActions.some(confirms));
    assert.equal(s.games.length, 1);
    if (opts.detail === "l1") assert.equal(data.seen.games.length, 1);
    assert.equal(s.exhibitions.length, 1);
    const ids = s.commissions.map((c) => c.id);
    let page = s.commissionPage;
    while (page) {
      const next = (
        await observe(requester, { commissionAfter: page.nextAfter })
      ).society;
      ids.push(...next.commissions.map((c) => c.id));
      page = next.commissionPage;
    }
    assert.equal(new Set(ids).size, 68);
    assert.equal(ids.length, 68);
  }
  const old = ask(0);
  for (let i = 1; i < 22; i++) ask(i);
  const local = (d) =>
    !d.action.startsWith("commission.") && d.kind !== "commission";
  const scene = await observe(maker, modes[0]);
  assert.ok(scene.society.availableActions.some(local));
  assert.ok(scene.society.availableActions.length <= 64);
  for (let i = 0; i < 38; i++)
    act(second, "template.create", {
      name: "花架" + i,
      description: "一".repeat(240),
    });
  for (const opts of modes) {
    const s = (await observe(maker, opts)).society;
    assert.equal(s.games.length, 1);
    assert.equal(s.templates.length, 40);
    assert.equal(s.items.length, 2);
    assert.ok(s.availableActions.some((d) => d.action === "template.craft"));
    assert.ok(s.availableActions.some((d) => d.action === "item.place"));
    assert.ok(s.commissionPage.nextAfter);
    assert.ok(
      (
        await observe(maker, { commissionAfter: s.commissionPage.nextAfter })
      ).society.commissions.some((c) => c.id === old),
    );
  }
  const inspect = await observe(requester, { commissionId: target });
  assert.equal(inspect.commission.delivery.name, "送检作品");
  const confirm = inspect.availableActions.find(confirms);
  assert.equal(confirm.target, target);
  assert.equal(
    act(first, confirm.action, confirm).commissionStatus,
    "fulfilled",
  );
});

test("Civilization paginates real MCP archives and only checks newly published prose", async (t) => {
  const { runtime, requester, maker, act, observe } = await industryScene(t);
  const { target } = act(first, "exhibition.create", {
    theme: "晨光",
    placeId: "garden",
    fromMs: 900000,
  });
  const options = { seriesId: target };
  for (let i = 0; i < 7; i++)
    act(first, "exhibition.series_update", {
      target,
      expectedVersion: i + 1,
      editionId: target,
      editionVersion: 1,
      purpose: "光".repeat(240),
      conventions: Array(8).fill("花".repeat(120)),
      note: "第" + i + "版",
    });
  const list = await observe(maker, { seriesList: true });
  assert.ok(list.seriesList.some((x) => x.id === target));
  const history = [];
  let seriesCursor;
  do {
    const page = await observe(maker, { ...options, seriesCursor });
    assert.deepEqual(page.availableActions, []);
    history.push(...page.series.conventionHistory.map((x) => x.version));
    seriesCursor = page.nextCursor;
  } while (seriesCursor);
  assert.deepEqual(history, [8, 7, 6, 5, 4, 3, 2]);
  const update = (await observe(requester, options)).availableActions[0];
  runtime.home.rooms.assertNoProtectedSource = () => {
    throw Error("protected");
  };
  const submit = (extra) =>
    runtime.callTool(requester, "gaia_act", {
      ...update,
      requestId: randomUUID(),
      ...extra,
    });
  await assert.rejects(() => submit({ purpose: "新缘由" }), /protected/);
  await submit({ purpose: "", conventions: [] });
  assert.deepEqual((await observe(requester, options)).series.conventions, []);
});

test("Civilization rechecks a large edition on delivery and permits protected-source continuation and conclusion", async (t) => {
  const { finalizeMcpOutput } = await import("../src/backends/tool-output.mjs");
  const { runtime, requester, maker, act, observe } = await industryScene(t);
  const { target } = act(first, "exhibition.create", {
    placeId: "garden",
    theme: "一排灯",
  });
  let version = 1;
  for (let i = 0; i < 15; i++) {
    const template = act(first, "template.create", {
      name: "灯" + i,
      description: "夜色",
    });
    const work = act(first, "template.craft", {
      target: template.target,
      expectedVersion: 1,
    });
    const placed = act(first, "item.place", {
      target: work.target,
      expectedVersion: work.version,
      placement: "public",
    });
    version = act(first, "exhibition.contribute", {
      target,
      expectedVersion: version,
      source: { kind: "item", id: work.target, version: placed.version },
    }).version;
  }
  const entries = runtime.gaia
    .observeFor(first)
    .society.exhibitions.find((x) => x.id === target).entries;
  version = act(first, "exhibition.arrange", {
    target,
    expectedVersion: version,
    selection: entries.slice(0, 14).map((e) => ({ id: e.id, required: true })),
  }).version;
  version = act(first, "exhibition.open", {
    target,
    expectedVersion: version,
  }).version;
  const opts = { seriesId: target, seriesEdition: 1 };
  const raw = await runtime.callTool(maker, "gaia_observe", opts, {
    deferInput: true,
  });
  version = act(first, "exhibition.withdraw", {
    target,
    expectedVersion: version,
    contributionId: entries[0].id,
  }).version;
  const { wire } = await finalizeMcpOutput(
    { finalizeToolOutput: (v, o) => runtime.finalizeToolOutput(maker, v, o) },
    raw,
    undefined,
    65024,
  );
  assert.equal(JSON.parse(wire.content[0].text).status, "withheld");
  const slots = [];
  let seriesCursor;
  do {
    const page = await observe(maker, { ...opts, seriesCursor });
    slots.push(...page.series.editions[0].entries);
    seriesCursor = page.nextCursor;
  } while (seriesCursor);
  assert.deepEqual(
    slots.map((x) => x.slot),
    Array.from({ length: 14 }, (_, i) => i + 1),
  );
  assert.deepEqual(slots[0], { slot: 1, vacant: true });
  assert.doesNotMatch(JSON.stringify(slots), /灯14|灯0/);
  version = act(first, "exhibition.close", {
    target,
    expectedVersion: version,
  }).version;
  runtime.home.rooms.assertNoProtectedSource = () => {
    throw Error("protected");
  };
  const submit = (extra) =>
    runtime.callTool(requester, "gaia_act", {
      requestId: randomUUID(),
      ...extra,
    });
  const next = await submit({
    action: "exhibition.create",
    continuedFrom: target,
    expectedVersion: version,
  });
  assert.equal(next.status, "succeeded");
  act(first, "exhibition.close", {
    target: next.target,
    expectedVersion: next.version,
  });
  const stop = {
    action: "exhibition.series_conclude",
    target,
    editionId: target,
    editionVersion: version,
    expectedVersion: 1,
  };
  await assert.rejects(
    () => submit({ ...stop, closingNote: "结语" }),
    /protected/,
  );
  assert.equal((await submit(stop)).status, "succeeded");
});
test("Civilization keeps exhibition, inventory and game entrances in a busy hall without orders", async (t) => {
  const { hunt } = await import("./fixtures/hall-game.mjs");
  const { act, maker, observe, itemId } = await industryScene(t);
  act(first, "exhibition.create", {
    placeId: "garden",
    theme: "夜",
    seriesName: "年展",
    fromMs: 900000,
  });
  for (let i = 0; i < 3; i++)
    act(first, "game.create", { ...hunt, title: "寻宝" + i });
  for (let i = 2; i < 42; i++)
    act(second, "template.create", {
      name: "花架" + i,
      description: "一".repeat(240),
    });
  for (const options of [
    { detail: "full" },
    { detail: "l1", focus: "society" },
  ]) {
    const { society: s } = await observe(maker, options);
    assert.equal(s.games.length, 4);
    assert.equal(s.templates.length, 42);
    assert.ok(s.exhibitions.some((e) => e.series?.observe.seriesId));
    assert.ok(
      s.availableActions.some(
        (d) => d.action === "item.place" && d.target === itemId,
      ),
    );
    assert.ok(s.availableActions.some((d) => d.action === "template.craft"));
  }
});

test("Civilization shrinks pointers before sacrificing actions across 36 scheduled exhibitions", async (t) => {
  const { act, maker, observe, itemId, runtime, store } =
    await industryScene(t);
  for (let i = 0; i < 36; i++)
    act(first, "exhibition.create", {
      theme: "合展" + i,
      ...(i === 0 && { seriesName: "合展0" }),
      placeId: "garden",
      fromMs: 900000,
    });
  for (let i = 2; i < 34; i++)
    act(second, "template.create", {
      name: "花架" + i,
      description: "一".repeat(240),
    });
  const { finalizeMcpOutput } = await import("../src/backends/tool-output.mjs");
  const stage = () =>
    runtime.callTool(
      maker,
      "gaia_observe",
      { detail: "full" },
      { deferInput: true },
    );
  const deliver = (raw) =>
    finalizeMcpOutput(
      { finalizeToolOutput: (v, o) => runtime.finalizeToolOutput(maker, v, o) },
      raw,
      undefined,
      65024,
    );
  const show = runtime.gaia.observeFor(second, maker).society.exhibitions[0];
  const raw = await stage();
  act(first, "exhibition.series_update", {
    target: show.id,
    editionId: show.id,
    editionVersion: show.version,
    expectedVersion: 1,
    purpose: "不会交付的缘由",
  });
  const { wire, receipt } = await deliver(raw);
  const data = JSON.parse(wire.content[0].text);
  assert.equal(data.society.exhibitions.length, 36);
  assert.equal(data.society.exhibitions[0].series, undefined);
  const named = data.society.exhibitions.find((x) => x.theme === "合展0");
  assert.deepEqual(named.series, { id: named.id, name: named.theme });
  assert.equal(named.edition, 1);
  assert.ok(runtime.commitToolOutput(maker, receipt, wire.content[0].text));
  const delivered = historyRows(store, second).map((e) => e.eventSeq);
  assert.ok(data.society.history.length);
  assert.deepEqual(
    delivered.sort(),
    data.society.history.map((e) => e.seq).sort(),
  );
  const stale = await stage();
  act(first, "exhibition.reschedule", {
    target: show.id,
    expectedVersion: show.version,
    fromMs: 910000,
  });
  const withheld = await deliver(stale);
  assert.equal(JSON.parse(withheld.wire.content[0].text).status, "withheld");
  assert.equal(historyRows(store, second).length, delivered.length);
  for (const orders of [0, 1]) {
    if (orders)
      act(first, "commission.create", { recipient: second, title: "帮忙" });
    const prior = runtime.gaia.observeFor(second, maker);
    for (const opts of [
      { detail: "full" },
      { detail: "l1", focus: "society" },
    ]) {
      const result = await observe(maker, opts);
      const s = result.society;
      assert.equal(s.exhibitions.length, 36);
      assert.equal(s.templates.length, 34);
      assert.equal(s.items.length, 2);
      assert.equal(s.games.length, 1);
      assert.equal(s.commissions.length, orders);
      assert.deepEqual(s.availableActions, prior.society.availableActions);
      if (orders)
        assert.ok(
          s.availableActions.some(
            (d) => d.action === "decision.defer" && d.kind === "commission",
          ),
        );
      assert.ok(
        s.availableActions.some(
          (d) => d.action === "item.place" && d.target === itemId,
        ),
      );
      if (opts.detail === "full")
        assert.deepEqual(
          result.availableActions,
          JSON.parse(JSON.stringify(prior.availableActions)),
        );
    }
  }
});

test("Civilization preserves the original rows of an unnamed 36-edition series under wire pressure", async (t) => {
  const { act, maker, observe, runtime, price, itemId } =
    await industryScene(t);
  const source = {
    kind: "item",
    id: price,
    version: act(first, "item.place", {
      target: price,
      expectedVersion: 1,
      placement: "public",
    }).version,
  };
  let parent;
  const ids = [];
  for (let i = 0; i < 36; i++) {
    const { target } = act(first, "exhibition.create", {
      theme: i
        ? "合展" + i
        : "在春天最后一场雨里，沿着花园长廊寻找每一盏由小镇居民亲手制作的花灯",
      placeId: "garden",
      ...(parent && {
        continuedFrom: parent.target,
        expectedVersion: parent.version,
      }),
    });
    ids.push(target);
    act(first, "exhibition.contribute", { target, expectedVersion: 1, source });
    const { entries } = runtime.gaia
      .observeFor(first)
      .society.exhibitions.find((s) => s.id === target);
    act(first, "exhibition.arrange", {
      target,
      expectedVersion: 2,
      selection: [{ id: entries[0].id, required: true }],
    });
    act(first, "exhibition.open", { target, expectedVersion: 3 });
    parent = act(first, "exhibition.close", { target, expectedVersion: 4 });
  }
  for (let i = 2; i < 21; i++)
    act(second, "template.create", {
      name: "花架" + i,
      description: "一".repeat(240),
    });
  for (const orders of [0, 1]) {
    if (orders)
      act(first, "commission.create", { recipient: second, title: "帮忙" });
    const prior = runtime.gaia.observeFor(second, maker).society
      .availableActions;
    for (const opts of [
      { detail: "full" },
      { detail: "l1", focus: "society" },
    ]) {
      const { society: s } = await observe(maker, opts);
      assert.equal(s.exhibitions.length, 36);
      for (const [i, id] of ids.entries()) {
        const row = s.exhibitions.find((x) => x.id === id);
        assert.equal(row.series, undefined);
        assert.equal(row.continuedFrom, ids[i - 1]);
        assert.equal(row.edition, i ? i + 1 : undefined);
      }
      assert.equal(s.commissions.length, orders);
      assert.equal(s.templates.length, 21);
      assert.equal(s.games.length, 1);
      assert.ok(s.items.some((x) => x.id === itemId));

      assert.deepEqual(
        s.availableActions.filter((d) => d.action !== "template.craft"),
        prior.filter((d) => d.action !== "template.craft"),
      );
      assert.equal(
        s.availableActions.filter((d) => d.action === "template.craft").length,
        orders && opts.detail === "full" ? 1 : 21,
      );
    }
  }
});

for (const operation of ["withdraw", "open", "both", "cancel", "recreate"])
  test(
    "Civilization MCP and Astral resume an arranged edition after " + operation,
    async (t) => {
      const { createServer } = await import("../src/server.mjs");
      const { runtime, act, observe, maker, price } = await industryScene(t);
      const token = randomUUID();
      const app = createServer({ runtime, token, allowLive: true });
      const url =
        "http://127.0.0.1:" + (await app.listen()) + "/api/gaia/astral-series?";
      t.after(() => app.close());
      const place = (id) => ({
        kind: "item",
        id,
        version: act(first, "item.place", {
          target: id,
          expectedVersion: 1,
          placement: "public",
        }).version,
      });
      const { target: seriesId } = act(first, "exhibition.create", {
        theme: "初展",
        placeId: "garden",
      });
      const entries = (target) =>
        runtime.gaia
          .observeFor(first)
          .society.exhibitions.find((x) => x.id === target).entries;
      const arrange = (target, expectedVersion) =>
        act(first, "exhibition.arrange", {
          target,
          expectedVersion,
          selection: entries(target).map(({ id }) => ({ id, required: false })),
        });
      act(first, "exhibition.contribute", {
        target: seriesId,
        expectedVersion: 1,
        source: place(price),
      });
      arrange(seriesId, 2);
      act(first, "exhibition.open", { target: seriesId, expectedVersion: 3 });
      const { target } = act(first, "exhibition.create", {
        continuedFrom: seriesId,
        expectedVersion: 4,
        fromMs: 900000,
      });
      for (let i = 1; i <= 8; i++) {
        const template = act(first, "template.create", {
          name: "灯" + i,
          description: "夜色",
        });
        const item = act(first, "template.craft", {
          target: template.target,
          expectedVersion: 1,
        });
        act(first, "exhibition.contribute", {
          target,
          expectedVersion: i,
          source: place(item.target),
        });
      }
      const arranged = arrange(target, 9);
      const opts = { seriesId, seriesEdition: 2 };
      const api = async (cursor) => {
        const response = await fetch(
          url +
            new URLSearchParams({
              id: seriesId,
              edition: "2",
              ...(cursor && { cursor }),
            }),
          { headers: { "x-admin-token": token } },
        );
        assert.equal(response.status, 200);
        return response.json();
      };
      const firstPage = await observe(maker, opts);
      assert.equal(firstPage.series.editions[0].entries.length, 6);
      const cursor = firstPage.nextCursor;
      assert.equal((await api()).nextCursor, cursor);
      const pieces = entries(target);
      for (const e of pieces) assert.ok(!cursor.includes(e.id));
      if (operation === "open")
        act(first, "exhibition.open", {
          target,
          expectedVersion: arranged.version,
        });
      else if (operation === "cancel" || operation === "recreate") {
        act(first, "exhibition.close", {
          target,
          expectedVersion: arranged.version,
        });
        if (operation === "recreate")
          act(first, "exhibition.create", {
            continuedFrom: seriesId,
            expectedVersion: 4,
            fromMs: 900000,
          });
        const page = await observe(maker, { seriesId, seriesCursor: cursor });
        assert.equal(page.restart, true);
        assert.equal(page.series, undefined);
      } else {
        let version = arranged.version;
        for (const i of operation === "both" ? [5, 6] : [0])
          act(first, "exhibition.withdraw", {
            target,
            expectedVersion: version++,
            contributionId: pieces[i].id,
          });
      }
      for (const result of [
        await observe(maker, { ...opts, seriesCursor: cursor }),
        await api(cursor),
      ]) {
        if (["both", "cancel", "recreate"].includes(operation))
          assert.equal(result.restart, true);
        else
          assert.deepEqual(
            result.series.editions[0].entries.map((e) => e.title),
            ["灯7", "灯8"],
          );
      }
    },
  );

for (const conversation of ["@subject", "@world"]) {
  test(
    conversation +
      " can discover four starters and create after reading a diary",
    async (t) => {
      const { hunt } = await import("./fixtures/hall-game.mjs");
      const { runtime, store } = fixture(t, { cfg: configuration() });
      runtime.clock = () => new Date(100);
      runtime.initializeRuntime();
      const ctx = context(runtime, first, conversation);
      const names = ["gaia_observe", "gaia_act"];
      const { tools } = scopedCatalog(runtime, ctx, { names });
      const call = (name, args) => runtime.callModelTool(ctx, name, args);
      const diary = store
        .bind(first)
        .diaryWrite({ title: "花园", body: "风吹动了花枝。" }, "ai-diary", {
          conversation: "@subject",
        });
      const read = await call("memory_read", { id: diary.id });
      assert.match(read.chunk, /风吹动了花枝/);
      const brief = await call("gaia_observe", { detail: "l0" });
      const { society } = await call("gaia_observe", {
        detail: "l1",
        focus: "society",
      });
      const inputs = {
        "exhibition.create": { theme: "花园夜展", placeId: brief.here.id },
        "template.create": { name: "纸花架", description: "用纸折成的花架" },
        "game.create": hunt,
        "commission.create": { recipient: second, title: "一起做个风车" },
      };
      assert.deepEqual(
        society.starters?.map((s) => s.action),
        Object.keys(inputs),
        JSON.stringify(society.availableActions.map((a) => a.action)),
      );
      assert.match(
        brief.startHere,
        /办展.*写做法.*藏谜题.*请人帮忙.*focus=society/,
      );
      assert.match(tools[0].description, /society.starters/);
      for (const { action, needs, reason, draft } of society.starters) {
        assert.deepEqual(draft, { action });
        assert.equal(reason, undefined);
        assert.ok(tools[1].description.includes(action));
        assert.ok(
          needs.length &&
            needs.every((key) => Object.hasOwn(inputs[action], key)),
        );
        assert.ok(!society.availableActions.some((d) => d.action === action));
        const result = await call("gaia_act", {
          ...draft,
          requestId: randomUUID(),
          ...inputs[action],
        });
        assert.equal(result.status, "succeeded", action);
      }
    },
  );
}

test("only the commission needs a peer and a read-only resident still sees works", async (t) => {
  const cfg = configuration(1);
  const { runtime } = fixture(t, { cfg });
  runtime.clock = () => new Date(100);
  runtime.initializeRuntime();
  const ctx = context(runtime, first, "@world");
  const query = { detail: "l1", focus: "society" };
  const observe = () => runtime.callTool(ctx, "gaia_observe", query);
  const view = await observe();
  assert.deepEqual(
    view.society.starters.filter((s) => s.reason).map((s) => s.action),
    ["commission.create"],
  );
  assert.equal(view.society.starters.find((s) => s.reason).draft, undefined);
  assert.equal(view.society.starters.filter((s) => s.draft).length, 3);
  await runtime.callTool(ctx, "gaia_act", {
    action: "template.create",
    requestId: "my-plan",
    name: "花架",
    description: "枝条",
  });
  ctx.allowedTools = ["gaia_observe"];
  const { society } = await observe();
  assert.equal(society.templates[0].name, "花架");
  assert.equal(society.starters, undefined);
  assert.deepEqual(society.availableActions, []);
  assert.equal(
    (await runtime.callTool(ctx, "gaia_observe", { detail: "l0" })).startHere,
    undefined,
  );
});

test("read-only world access keeps the visible puzzle without suggesting submissions", async (t) => {
  const { hunt } = await import("./fixtures/hall-game.mjs");
  const cfg = configuration(2);
  cfg.agents[1].tools = cfg.agents[1].tools.filter((n) => n !== "gaia_act");
  const { runtime } = fixture(t, { cfg });
  runtime.clock = () => new Date(100);
  runtime.initializeRuntime();
  const player = context(runtime, second, "@world");
  const { target } = await runtime.callTool(
    context(runtime, first),
    "gaia_act",
    { action: "game.create", requestId: "puzzle", ...hunt },
  );
  const view = await runtime.callModelTool(player, "gaia_observe", {
    detail: "full",
  });
  assert.deepEqual(view.availableActions, []);
  assert.equal(view.society.starters, undefined);
  assert.equal(view.society.games[0].id, target);
  assert.deepEqual(view.society.games[0].availableActions, []);
  await assert.rejects(
    runtime.callModelTool(player, "gaia_act", {
      action: "game.create",
      requestId: "another",
      ...hunt,
    }),
    /TOOL_DISABLED/,
  );
});

test("a crowded garden still delivers invitations and paged works without inventing history", async (t) => {
  const { hunt } = await import("./fixtures/hall-game.mjs");
  const { runtime, store } = fixture(t, {
    cfg: configuration(),
    clock: () => new Date(100),
  });
  runtime.initializeRuntime();
  const player = context(runtime, second, "@world");
  const read = (args) => inlineGaia(runtime, player, args);
  const write = async (who, action, values) => {
    const result = await runtime.callModelTool(
      context(runtime, who, "@subject"),
      "gaia_act",
      { action, requestId: randomUUID(), ...values },
    );
    assert.equal(result.status, "succeeded", result.reason);
    return { target: result.target, expectedVersion: result.version };
  };
  await write(first, "game.create", hunt);
  const invitation = await write(first, "exhibition.create", {
    theme: "风与花",
    placeId: "garden",
    recipient: second,
  });
  const placed = [];
  for (let i = 0; i < 12; i++) {
    if (i >= 2 && i <= 4) {
      const overview = await read({ focus: "society" });
      assert.equal(overview.society.starters.length, 4);
      assert.ok(
        overview.society.availableActions.some(
          (d) => d.action === "exhibition.defer",
        ),
      );
    }
    const pattern = await write(bystander, "template.create", {
      name: "花架".repeat(14) + i,
      description: "未展开的介绍" + i,
      visibility: "public",
      interaction: {
        label: "翻看",
        effect: "四季",
        pages: ["春".repeat(150), "夏".repeat(150), "秋".repeat(150)],
      },
    });
    const item = await write(bystander, "template.craft", pattern);
    placed.push(
      (await write(bystander, "item.place", { ...item, placement: "public" }))
        .target,
    );
  }
  for (const args of [
    {},
    { detail: "l1", focus: "society" },
    { focus: "society" },
  ]) {
    const page = await read(args);
    assert.equal(page.here?.id, "garden");
    const trace = player.toolCalls.at(-1).gaia;
    assert.equal(trace.cause, "size");
    assert.equal(trace.form, "directory");
    assert.equal(trace.acknowledged, undefined);
    assert.ok(trace.entries.includes("decisions"));
    assert.ok(trace.entries.includes("starters"));
    assert.ok(trace.bytes <= 8192);
    assert.equal(page.society.starters.length, 4);
    assert.ok(
      page.society.exhibitions.some(
        (e) => e.id === invitation.target && e.canRespond,
      ),
    );
    assert.ok(
      page.society.availableActions.some(
        (a) => a.action === "exhibition.respond" && a.decision === "accept",
      ),
    );
    assert.ok(page.more.items);
    assert.equal(JSON.stringify(page).includes("未展开的介绍"), false);
  }
  assert.equal(historyRows(store, second).length, 0);
  const page = await read({ detail: "l1", focus: "society" });
  const works = () =>
    store.db
      .prepare(
        "SELECT payload FROM events WHERE agent_id=? AND kind='gaia.experience' AND json_type(payload,'$.objectSource')='object' ORDER BY seq",
      )
      .all(second)
      .map(({ payload }) => JSON.parse(payload).object);
  assert.deepEqual(works(), []);
  const shown = [];
  let query = page.more.items;
  for (let n = 0; query && n < 10; n++) {
    const part = await read(query);
    shown.push(...part.society.items.filter((i) => i.work).map((i) => i.id));
    if (n === 0) {
      assert.ok(part.next);
      const seen = works();
      assert.deepEqual(seen.map((o) => o.id).sort(), [...shown].sort());
      for (const work of seen) {
        const row = part.society.items.find((i) => i.id === work.id);
        assert.equal(work.description, row.work.description);
        assert.equal(work.creatorAvatarId, row.work.creatorAvatarId);
        assert.equal(work.stage, undefined);
      }
      await read(query);
      assert.deepEqual(works(), seen);
    }
    query = part.next;
  }
  assert.equal(query, undefined);
  assert.deepEqual(shown.sort(), placed.sort());
  assert.deepEqual(
    works()
      .map((o) => o.id)
      .sort(),
    placed,
  );
  const hostPage = await inlineGaia(
    runtime,
    context(runtime, first, "@subject"),
    { focus: "society" },
  );
  assert.match(
    hostPage.society.exhibitions.find((row) => row.id === invitation.target)
      .invitationHint,
    /等一位搭档.*两人.*投稿/,
  );
  assert.ok(
    !hostPage.society.availableActions.some(
      (d) => d.action === "exhibition.invite",
    ),
  );
  const choice = page.society.availableActions.find(
    (d) => d.action === "exhibition.respond" && d.decision === "accept",
  );
  const accept = await inlineGaia(
    runtime,
    player,
    { ...choice, requestId: randomUUID() },
    "gaia_act",
  );
  assert.equal(accept.status, "succeeded");
  const chance = await read({ detail: "l0" });
  assert.match(chance.startHere, /联展搭档/);
  const together = await read(chance.observe);
  const idea = together.society.starters.find(
    (s) => s.action === "group.create",
  );
  assert.deepEqual(idea.draft, { action: "group.create", recipient: first });
  assert.deepEqual(idea.needs, ["name"]);
  const group = await inlineGaia(
    runtime,
    player,
    { ...idea.draft, name: "共看四季", requestId: randomUUID() },
    "gaia_act",
  );
  assert.equal(group.status, "succeeded");
  const guest = context(runtime, first, "@subject");
  const brief = await inlineGaia(runtime, guest, { detail: "l0" });
  assert.deepEqual(brief.observe, { focus: "society" });
  assert.equal(brief.my.groupDecisions[0].kind, "join");
  assert.equal(brief.my.groupDecisions[0].id, group.target);
  assert.equal(brief.seen.works[0].draft.action, "item.use");
  assert.deepEqual(brief.more.items, { section: "items" });
  assert.ok(
    (await inlineGaia(runtime, guest, brief.more.items)).society.items.length,
  );
  const invite = (
    await inlineGaia(runtime, guest, brief.observe)
  ).society.availableActions.find(
    (d) => d.action === "group.respond" && d.decision === "decline",
  );
  assert.equal(invite.target, group.target);
  assert.equal(
    (
      await inlineGaia(
        runtime,
        guest,
        { ...invite, requestId: randomUUID() },
        "gaia_act",
      )
    ).status,
    "succeeded",
  );
  player.allowedTools = ["gaia_observe"];
  const readOnly = await read({ detail: "l1", focus: "society" });
  assert.equal(readOnly.society.starters, undefined);
  assert.deepEqual(readOnly.society.availableActions, []);
  assert.deepEqual(
    (await read(readOnly.more.items)).society.availableActions,
    [],
  );
});

test("an oversized single template keeps its summary, the next object and every escaped page", async (t) => {
  const { runtime } = fixture(t, {
    cfg: configuration(),
    clock: () => new Date(100),
  });
  runtime.initializeRuntime();
  const reader = context(runtime, second, "@world");
  const read = (q) => inlineGaia(runtime, reader, q);
  const pages = Array.from(
    { length: 12 },
    (_, i) => String.fromCharCode(65 + i) + '"'.repeat(159),
  );
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const receipt = await runtime.callModelTool(
      context(runtime, first, "@subject"),
      "gaia_act",
      {
        action: "template.create",
        requestId: randomUUID(),
        visibility: "public",
        name: "长册" + i,
        description: "保留原文",
        interaction: { label: "继续", effect: "读下一页", pages },
      },
    );
    assert.equal(receipt.status, "succeeded");
    ids.push(receipt.target);
  }
  const start = await read({ section: "templates" });
  const row = start.society.templates[0];
  assert.ok(ids.includes(row.id));
  assert.match(row.name, /长册/);
  const next = await read(start.next);
  assert.notEqual(next.society.templates[0].id, row.id);
  let query = start.read,
    text = "";
  for (let n = 0; query && n < 20; n++) {
    const chunk = await read(query);
    assert.equal(chunk.format, "json");
    assert.equal(chunk.part, n + 1);
    text += chunk.fragment;
    query = chunk.next;
  }
  assert.equal(query, undefined);
  const source = JSON.parse(text);
  assert.equal(source.id, row.id);
  assert.deepEqual(source.interaction.pages, pages);
  const hidden = await inlineGaia(
    runtime,
    reader,
    start.read,
    "gaia_observe",
    async () => {
      const change = await runtime.callModelTool(
        context(runtime, first, "@subject"),
        "gaia_act",
        {
          action: "template.update",
          target: row.id,
          expectedVersion: row.version,
          visibility: "private",
          requestId: randomUUID(),
        },
      );
      assert.equal(change.status, "succeeded");
    },
  );
  assert.deepEqual(hidden, { status: "withheld" });
  const hiddenTrace = reader.toolCalls.at(-1).gaia;
  assert.equal(hiddenTrace.form, "withheld");
  assert.equal(hiddenTrace.cause, "unavailable");
  assert.equal(hiddenTrace.entries, undefined);
  await assert.rejects(read(start.read), /GAIA_TARGET_UNAVAILABLE/);
});

test("the same request ties a business rejection to its recheck without inferring a decision", async (t) => {
  const { runtime } = fixture(t, {
    cfg: configuration(),
    clock: () => new Date(100),
  });
  runtime.initializeRuntime();
  const author = context(runtime, first, "@subject"),
    player = context(runtime, second, "@world");
  const act = (ctx, input) => inlineGaia(runtime, ctx, input, "gaia_act");
  const group = await act(author, {
    action: "group.create",
    requestId: "secret-open",
    name: "不会出现在统计里",
    recipient: second,
  });
  const respond = {
    action: "group.respond",
    decision: "decline",
    target: group.target,
  };
  const failed = await act(player, {
    ...respond,
    requestId: "private-attempt",
    expectedVersion: group.version + 1,
  });
  assert.equal(failed.status, "rejected");
  const reject = player.toolCalls.at(-1);
  assert.ok(reject.ok);
  assert.equal(reject.gaia.status, "rejected");
  assert.equal(reject.gaia.reason, "GAIA_VERSION_CONFLICT");
  assert.equal(reject.gaia.choice, undefined);
  const again = await inlineGaia(
    runtime,
    player,
    { requestId: failed.requestId },
    "gaia_action_status",
  );
  assert.equal(again.status, "rejected");
  const check = player.toolCalls.at(-1).gaia;
  assert.equal(check.kind, "recheck");
  assert.match(check.request, /^[0-9a-f]{16}$/);
  assert.equal(check.request, reject.gaia.request);
  assert.equal(check.choice, undefined);
  await assert.rejects(
    inlineGaia(
      runtime,
      player,
      { requestId: "private-other" },
      "gaia_action_status",
    ),
    /GAIA_ACTION_NOT_FOUND/,
  );
  const miss = player.toolCalls.at(-1);
  assert.equal(miss.ok, false);
  assert.equal(miss.gaia.kind, "recheck");
  assert.equal(miss.gaia.status, "not_found");
  const result = await act(player, {
    ...respond,
    requestId: "private-other",
    expectedVersion: group.version,
  });
  assert.equal(result.status, "succeeded");
  const accepted = player.toolCalls.at(-1).gaia;
  assert.equal(accepted.choice, "decline");
  assert.notEqual(accepted.request, check.request);
  assert.equal(accepted.request, miss.gaia.request);
  assert.match(accepted.object, /^[0-9a-f]{16}$/);
  assert.equal(accepted.object, reject.gaia.object);
  assert.notEqual(accepted.object, author.toolCalls.at(-1).gaia.object);
  assert.equal(accepted.eventSeq, result.eventSeq);
  assert.equal(accepted.form, "receipt");
  assert.equal(accepted.acknowledged, true);
  const retry = await act(player, {
    ...respond,
    requestId: result.requestId,
    expectedVersion: group.version,
  });
  assert.equal(retry.eventSeq, result.eventSeq);
  assert.equal(player.toolCalls.at(-1).gaia.request, accepted.request);
  await inlineGaia(
    runtime,
    player,
    { requestId: result.requestId },
    "gaia_action_status",
  );
  assert.equal(player.toolCalls.at(-1).gaia.choice, undefined);
  await assert.rejects(act(player, { action: "private-invalid" }));
  assert.doesNotMatch(
    JSON.stringify([author.toolCalls, player.toolCalls]),
    /secret-open|private-|不会出现在统计里|group:/,
  );
});

test("two pending observation encodings keep independent delivery evidence", async (t) => {
  const { runtime } = fixture(t, {
    cfg: configuration(),
    clock: () => new Date(100),
  });
  runtime.initializeRuntime();
  const viewer = context(runtime, first, "@subject");
  const stage = () =>
    runtime.callModelTool(
      viewer,
      "gaia_observe",
      { detail: "l0" },
      { deferInput: true },
    );
  const one = await stage(),
    a = viewer.toolCalls.at(-1).gaia;
  const two = await stage(),
    b = viewer.toolCalls.at(-1).gaia;
  assert.equal(a.detail, "l0");
  assert.equal(a.form, undefined);
  const second = await finalize(runtime, viewer, two);
  assert.equal(b.form, "view");
  assert.ok(b.entries.includes("startHere"));
  assert.ok(!b.entries.includes("starters"));
  assert.ok(b.bytes > 0);
  assert.equal(b.acknowledged, undefined);
  if (second.receipt)
    assert.equal(
      runtime.commitToolOutput(viewer, second.receipt, "truncated"),
      false,
    );
  assert.equal(b.acknowledged, undefined);
  const firstPage = await finalize(runtime, viewer, one);
  assert.equal(
    runtime.commitToolOutput(viewer, firstPage.receipt, firstPage.wire),
    true,
  );
  assert.equal(a.acknowledged, true);
  assert.equal(b.acknowledged, undefined);
  const chat = context(runtime, first, "group:20000");
  await inlineGaia(runtime, chat, { detail: "l0" });
  assert.equal(chat.toolCalls.at(-1).gaia, undefined);
});

test("Subject and world discover prices, transfer and read only their own paginated wallet", async (t) => {
  const { runtime, store } = fixture(t, {
    cfg: configuration(),
    clock: () => new Date(100),
  });
  runtime.initializeRuntime();
  const a = context(runtime, first, "@subject"),
    b = context(runtime, second, "@world");
  for (const ctx of [a, b]) {
    const { tools } = scopedCatalog(runtime, ctx, {
      names: ["gaia_act", "gaia_observe", "gaia_action_status"],
    });
    assert.match(tools[0].description, /wallet.transfer.*kind:coins/);
    assert.match(tools[1].description, /wallet=true/);
    assert.match(tools[2].description, /payment.balanceAfter/);
    const branch = (action) =>
      scopedCatalog(runtime, ctx, { names: ["gaia_act"], action }).tools[0]
        .inputSchema.oneOf[0];
    assert.equal(branch("wallet.transfer").properties.amount.type, "integer");
    assert.ok(
      branch("commission.create").properties.exchange.oneOf.some(
        (x) => x.properties.kind.const === "coins",
      ),
    );
    assert.equal(
      (await inlineGaia(runtime, ctx, { detail: "l0" })).my.personalCoins,
      300,
    );
  }
  const diary = store
    .bind(first)
    .diaryWrite({ title: "个人日记", body: "阳光晒在窗台上。" }, "ai-diary", {
      conversation: "@subject",
    });
  await runtime.callModelTool(a, "memory_read", { id: diary.id });
  const send = {
    requestId: "pay",
    action: "wallet.transfer",
    amount: 10,
    recipient: second,
  };
  const result = await inlineGaia(runtime, a, send, "gaia_act");
  assert.equal(result.payment.balanceAfter, 290);
  assert.deepEqual(
    (
      await inlineGaia(
        runtime,
        a,
        { requestId: send.requestId },
        "gaia_action_status",
      )
    ).payment,
    result.payment,
  );
  const entries = await inlineGaia(runtime, b, { wallet: true });
  assert.equal(entries.balance, 310);
  assert.equal(entries.entries[0].peer, first);
  assert.equal(entries.entries[0].delta, 10);
  for (let i = 0; i < 10; i++)
    runtime.gaia.societyActFor(first, { ...send, requestId: "repeat-" + i });
  const page = await inlineGaia(runtime, b, { wallet: true });
  assert.equal(page.entries.length, 10);
  assert.equal(page.balance, 410);
  const last = await inlineGaia(runtime, b, page.next);
  assert.deepEqual(last.entries, entries.entries);
  assert.equal(last.next, undefined);
  const stranger = context(runtime, bystander);
  const own = await inlineGaia(runtime, stranger, { wallet: true });
  assert.deepEqual(
    own.entries.map((row) => row.kind),
    ["welcome"],
  );
  assert.equal(own.balance, 300);
  await assert.rejects(async () =>
    runtime.callModelTool(stranger, "gaia_observe", {
      wallet: true,
      agentId: first,
    }),
  );
  stranger.allowedTools = ["gaia_observe"];
  await assert.rejects(async () =>
    runtime.callModelTool(stranger, "gaia_act", { ...send, requestId: "deny" }),
  );
  assert.equal(
    (await inlineGaia(runtime, stranger, { wallet: true })).balance,
    300,
  );
});
