import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { habitatClientView } from "../src/gaia/client-view.mjs";
import { fact, requireActor, state } from "../src/gaia/society-state.mjs";
import { GameHost } from "../src/games/framework/host.mjs";
import { GameError } from "../src/games/core/value.mjs";
import { DESKTOP_CONVERSATION } from "../src/home/desktop-decision.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, context, fixture } from "./helpers.mjs";

test("actual game-domain observation resolves an unknown original request once, with role and freshness checks", async (t) => {
  const cfg = config(2);
  cfg.gaia = { enabled: true, avatarRoles: cfg.agents.map(({ id }) => id) };
  cfg.games.enabled = true;
  cfg.agents[0].allow.users.push("30001");
  cfg.desktopHome.enabled = true;
  cfg.desktopHome.toolRoles = ["agent-0"];
  cfg.agents[0].subject.enabled = true;
  cfg.agents[0].subject.offlineReview = true;
  for (const role of cfg.agents) {
    role.games.enabled = true;
    role.tools.push(...GAIA_TOOLS, "game_create", "game_close");
  }
  const { runtime, store } = fixture(t, { cfg });
  let now = 1000;
  runtime.clock = () => new Date(now);
  runtime.games = new GameHost(runtime, { launch: false });
  runtime.games.ensure();
  runtime.initializeRuntime();
  const ctx = context(runtime, "agent-0", "private:30000");
  const act = (args, actor = ctx) => runtime.callTool(actor, "gaia_act", args);
  const status = (requestId, actor = ctx) =>
    runtime.callTool(actor, "gaia_action_status", { requestId });
  const mem = store.bind(ctx.agentId);
  const event = mem.append({
    kind: "message.received",
    conversation: ctx.conversation,
    senderId: "30000",
    direction: "in",
    body: "下五子棋",
    observedAt: runtime.now(),
    payload: { trustedInput: true },
    dedupe: randomUUID(),
  });
  const game = await runtime.games.create(ctx, {
    eventId: event.id,
    requestId: randomUUID(),
    gameType: "gomoku",
    options: {},
  });
  assert.match(game.roomId, /^[0-9a-f-]{36}$/);
  for (const target of ["hall", "living"]) {
    const view = runtime.gaia.observeFor(ctx.agentId, ctx);
    const move = view.availableActions.find(
      (draft) => draft.action === "move" && draft.target === target,
    );
    assert.equal(
      (await act({ ...move, requestId: "move-" + target })).status,
      "succeeded",
    );
  }
  const games = runtime.gaia
    .observeFor(ctx.agentId, ctx)
    .services.find(({ id }) => id === "service:games");
  assert.ok(games);
  const payload = {
    action: "use-service",
    target: games.id,
    operation: "game_view",
    expectedVersion: games.version,
    requestId: "game-observe-a",
    parameters: { roomId: game.roomId },
  };
  const actualView = runtime.games.view.bind(runtime.games);
  runtime.games.view = () => {
    throw new GameError("GAME_SERVICE_UNAVAILABLE", 503);
  };
  assert.equal((await act(payload)).externalReceipt.status, "unknown");
  assert.equal((await status(payload.requestId)).status, "unknown");
  const world = runtime.gaia.boundWorld(ctx.agentId);
  assert.equal(
    world.db.prepare("SELECT count(*) AS n FROM creation_external_facts").get()
      .n,
    0,
  );

  runtime.gaia.close();
  runtime.syncGaia();
  assert.equal((await status(payload.requestId)).status, "unknown");
  runtime.games.view = actualView;
  const observed = await act(payload);
  assert.equal(observed.roomId, game.roomId);
  assert.equal(observed.externalReceipt.status, "confirmed");
  assert.equal(observed.externalReceipt.source.revision, observed.revision);
  assert.equal(observed.externalReceipt.source.eventSeq, observed.eventSeq);
  assert.equal(observed.externalReceipt.source.observedAt, observed.snapshotAt);
  assert.equal(observed.events[0].type, "creation.subworld.observed");
  const duplicate = await act({ ...payload, requestId: "game-observe-b" });
  assert.equal(
    duplicate.externalReceipt.sourceKey,
    observed.externalReceipt.sourceKey,
  );
  assert.equal(
    duplicate.externalReceipt.eventSeq,
    observed.externalReceipt.eventSeq,
  );
  assert.equal(
    runtime.gaia
      .boundWorld(ctx.agentId)
      .db.prepare("SELECT count(*) AS n FROM creation_external_facts")
      .get().n,
    1,
  );
  const wrongScope = context(runtime, "agent-0", "group:20000");
  await assert.rejects(
    status(payload.requestId, wrongScope),
    /GAIA_ACTION_NOT_FOUND/,
  );
  await assert.rejects(
    act({ ...payload, requestId: "wrong-origin" }, wrongScope),
    /GAIA_TARGET_UNAVAILABLE/,
  );
  assert.deepEqual(
    runtime.gaia.societyEventsFor(
      "agent-1",
      observed.externalReceipt.eventSeq - 1,
      1,
    ).events,
    [],
  );
  const experiences = store.db
    .prepare(
      `
    SELECT agent_id FROM events WHERE kind='gaia.experience'
    AND json_extract(payload,'$.societyFact.seq')=?
  `,
    )
    .all(observed.externalReceipt.eventSeq);
  assert.deepEqual(
    experiences.map(({ agent_id }) => agent_id),
    ["agent-0"],
  );

  const seq = observed.externalReceipt.eventSeq;
  assert.equal(observed.events[0].entityId, null);
  const historyContainsGame = ({ society }) =>
    society.history.some((event) => event.seq === seq);
  assert(historyContainsGame(await runtime.callTool(ctx, "gaia_observe", {})));
  assert(!historyContainsGame(habitatClientView(runtime, ctx.agentId).view));
  assert.deepEqual(runtime.gaia.visibleEventsFor(ctx.agentId, seq - 1, 1), {
    events: [],
    nextAfter: seq,
  });
  assert.deepEqual(
    runtime.gaia.societyEventsFor(ctx.agentId, seq - 1, 1).events,
    [],
  );
  assert.equal(
    runtime.gaia.societyEventsFor(ctx.agentId, seq - 1, 1, ctx).events[0].seq,
    seq,
  );

  const archived = store.db
    .prepare(
      "SELECT id,payload FROM events WHERE agent_id=? AND kind='gaia.experience' AND json_extract(payload,'$.societyFact.seq')=?",
    )
    .get(ctx.agentId, seq);
  assert.equal(JSON.parse(archived.payload).societyFact.entityId, undefined);
  assert(!archived.payload.includes(game.roomId));
  assert(!archived.payload.includes(observed.externalReceipt.sourceKey));
  const readExperience = (actor) =>
    runtime.callTool(actor, "memory_read", { id: archived.id });
  assert.match(
    JSON.parse((await readExperience(ctx)).chunk).body,
    /确认自己参与的事实/,
  );
  const desktop = runtime.makeContext(ctx.agentId, DESKTOP_CONVERSATION, {
    controller: new AbortController(),
    unified: true,
    kind: "chat",
  });
  for (const actor of [
    wrongScope,
    context(runtime, ctx.agentId, "private:30001"),
    context(runtime, ctx.agentId, "@subject"),
    desktop,
  ]) {
    assert(
      !historyContainsGame(await runtime.callTool(actor, "gaia_observe", {})),
    );
    await assert.rejects(readExperience(actor), /RECALL_SOURCE_NOT_ALLOWED/);
  }
  const ordinary = await runtime.callTool(wrongScope, "memory_read", {
    id: event.id,
  });
  assert.equal(JSON.parse(ordinary.chunk).body, "下五子棋");
  assert(
    (
      await runtime.callTool(wrongScope, "diary_write", {
        title: "晴天",
        body: "庭院里的天气很好。",
      })
    ).id,
  );

  const deferred = await runtime.callTool(
    ctx,
    "gaia_act",
    { ...payload, requestId: "game-observe-withdrawn" },
    { deferInput: true },
  );
  const encode = (value) => {
    const text = JSON.stringify(value);
    return { wire: text, text };
  };
  const staged = await runtime.finalizeToolOutput(ctx, deferred, { encode });
  assert(staged.receipt);
  const duringEncoding = await runtime.callTool(
    ctx,
    "gaia_observe",
    {},
    { deferInput: true },
  );
  runtime.agent(ctx.agentId).games.enabled = false;
  assert.equal(
    runtime.commitToolOutput(ctx, staged.receipt, staged.wire),
    false,
  );
  const withheld = await runtime.finalizeToolOutput(ctx, duringEncoding, {
    encode,
  });
  assert.deepEqual(JSON.parse(withheld.wire), { status: "withheld" });
  assert(!historyContainsGame(await runtime.callTool(ctx, "gaia_observe", {})));
  await assert.rejects(readExperience(ctx), /RECALL_SOURCE_NOT_ALLOWED/);
  assert.deepEqual(
    runtime.gaia.societyEventsFor(
      ctx.agentId,
      observed.externalReceipt.eventSeq - 1,
      1,
      ctx,
    ).events,
    [],
  );
  runtime.agent(ctx.agentId).games.enabled = true;
  now += 60_000;
  const stale = await act(payload);
  assert.equal(stale.externalReceipt.stale, true);
  assert.equal(Object.hasOwn(stale, "roomId"), false);

  const ordinaryActivity = await act(
    {
      action: "activity.create",
      requestId: "ordinary-public-activity",
      kind: "gathering",
      access: "public",
      capacity: 3,
      durationMs: 3000,
    },
    wrongScope,
  );
  assert.equal(ordinaryActivity.status, "succeeded");
  const currentWorld = runtime.gaia.boundWorld(ctx.agentId);
  const actor = requireActor(currentWorld.db, ctx.agentId);
  const appendExternal = currentWorld.db.prepare(
    "INSERT INTO creation_external_facts (source_hash,event_seq,room_id) VALUES (?,?,?)",
  );
  // Simulate many already-confirmed revisions for the same real game source.
  for (let index = 0; index < 30; index++) {
    const key = "fixture-revision-" + index;
    const revisionSeq = fact(
      state(currentWorld),
      "creation.subworld.observed",
      {
        target: key,
        members: [actor.avatar],
      },
    );
    appendExternal.run(key, revisionSeq, game.roomId);
  }
  const allowedHistory = (await runtime.callTool(ctx, "gaia_observe", {}))
    .society.history;
  assert.equal(allowedHistory.length, 24);
  assert(
    allowedHistory.every(({ type }) => type === "creation.subworld.observed"),
  );
  for (const view of [
    await runtime.callTool(wrongScope, "gaia_observe", {}),
    habitatClientView(runtime, ctx.agentId).view,
  ]) {
    assert(
      view.society.history.some(({ seq }) => seq === ordinaryActivity.eventSeq),
    );
    assert(
      view.society.history.every(
        ({ type }) => type !== "creation.subworld.observed",
      ),
    );
  }
});
