import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { WORLD } from "../src/core/world-scope.mjs";
import { recallBoundary } from "../src/core/recall-boundary.mjs";
import {
  listSessionTranscripts,
  sessionTranscript,
} from "../src/core/session-transcripts.mjs";
import { config, fixture, settle } from "./helpers.mjs";

function move(world, agentId, target, requestId) {
  const action = world
    .observe(agentId)
    .availableActions.find(
      (entry) => entry.action === "move" && entry.target === target,
    );
  assert.ok(action);
  assert.equal(
    world.act(agentId, { ...action, requestId }).status,
    "succeeded",
  );
}

test("real world turns retain venue-labelled hearing, reject late speech, and fence replacement identity", async (t) => {
  const [a, b, c] = ["agent-0", "agent-1", "agent-2"];
  const cfg = config(3);
  cfg.agents[0].tools.push("gaia_action_status");
  cfg.gaia = {
    ...cfg.gaia,
    avatarRoles: [a, b, c],
    lifeEnabled: true,
    lifeRoles: { [a]: "world", [b]: "world", [c]: "world" },
  };
  let now = Date.UTC(2026, 7, 5, 10);
  let world;
  let spoken;
  let phase = "first";
  const inputs = new Map();
  const turnActions = [];
  const { runtime, store } = fixture(t, {
    cfg,
    clock: () => new Date(now),
    run: async ({
      agent,
      callTool,
      conversation,
      prompt,
      saveSession,
      onUsage,
      session,
    }) => {
      assert.equal(conversation, WORLD);
      inputs.set(agent.id, { prompt, session });
      const view = await callTool("gaia_observe", {});
      if (agent.id === a && phase === "first") {
        assert.equal(view.place.id, "garden");
        const speech = {
          requestId: "first-flower",
          text: "The first flower opened",
        };
        spoken = await callTool("gaia_say", speech);
        const { safeToolFailure } = await import("../src/tools/errors.mjs");
        await assert.rejects(
          callTool("gaia_say", {
            requestId: "second-flower",
            text: "Another flower",
          }),
          (error) => {
            const failure = safeToolFailure(error);
            assert.equal(failure.code, "GAIA_SPEECH_LIMIT");
            assert.match(failure.hint, /一条.*requestId/);
            return true;
          },
        );
        const check = await callTool("gaia_action_status", {
          requestId: speech.requestId,
        });
        const replay = await callTool("gaia_say", speech);
        assert.equal(check.eventSeq, spoken.eventSeq);
        assert.equal(replay.eventSeq, spoken.eventSeq);
        turnActions.push("receipt-checked");
      }
      if (agent.id === b && phase === "hearing") {
        assert.equal(view.place.id, "hall");
        move(world, b, "garden", "b-reenter");
        move(world, b, "hall", "b-return-hall");
        await assert.rejects(
          callTool("gaia_say", { requestId: "too-late", text: "Late speech" }),
          /GAIA_VERSION_CONFLICT/,
        );
        turnActions.push("stale-rejected");
      }
      onUsage({
        source: "measured",
        contextTokens: 1200,
        capacityTokens: 128000,
      });
      saveSession({ backend: "codex", id: `world-session-${agent.id}` });
      return { text: "A draft is not a broadcast" };
    },
  });
  runtime.initializeRuntime();
  world = runtime.gaia.worldFor(a);
  const firstB = world.residentPresence(b);
  move(world, c, "hall", "c-start-elsewhere");
  const releaseB = runtime.subjectExecution.acquire(b, {});
  runtime.worldResidents.wake(a, { kind: "fixture-owner-pet" });
  runtime.worldResidents.tick();
  await settle(runtime);
  assert.equal(spoken?.status, "succeeded");
  assert.equal(inputs.has(b), false);
  assert.doesNotMatch(inputs.get(c).prompt, /first flower opened/);

  move(world, b, "hall", "b-goes-hall");
  move(world, c, "garden", "c-enters-late");
  releaseB();
  phase = "hearing";
  now += 6_000;
  runtime.worldResidents.tick();
  await settle(runtime);
  const bPrompt = inputs.get(b).prompt;
  assert.match(bPrompt, /"venue":\{[^\n]*?"placeId":"hall"/);
  assert.match(
    bPrompt,
    new RegExp(
      `"placeId":"garden","visitEpoch":${firstB.visitEpoch}[^\\n]*The first flower opened`,
    ),
  );
  assert.doesNotMatch(inputs.get(c).prompt, /first flower opened/);
  assert.deepEqual(turnActions, ["receipt-checked", "stale-rejected"]);
  assert.throws(
    () => world.actionStatus(b, "too-late"),
    /GAIA_ACTION_NOT_FOUND/,
  );
  const memory = store.bind(b);
  const [heard] = memory.search(
    { conversation: WORLD, type: "event", q: "flower" },
    WORLD,
  ).items;
  assert.equal(heard.body, "The first flower opened");
  assert.equal(world.presentedResidentSpeech(b, firstB.generation).length, 1);
  assert.equal(
    world.pendingResidentSignals(b, firstB.generation).heard.length,
    0,
  );

  phase = "continue";
  now += 6_000;
  runtime.worldResidents.wake(b, { kind: "fixture-owner-pet" });
  runtime.worldResidents.tick();
  await settle(runtime);
  assert.equal(inputs.get(b).session?.id, "world-session-agent-1");
  assert.doesNotMatch(inputs.get(b).prompt, /first flower opened/);

  world.bindAvatar(b, "replacement");
  now += 6_000;
  runtime.worldResidents.wake(b, { kind: "fixture-owner-pet" });
  runtime.worldResidents.tick();
  await settle(runtime);
  assert.equal(inputs.get(b).session?.id, undefined);
  assert.doesNotMatch(inputs.get(b).prompt, /first flower opened/);
  assert.equal(
    recallBoundary(runtime, { agentId: b, conversation: "@subject" }).allowed(
      heard,
    ),
    false,
  );
});

test("world speech projection retries credit only the turn that committed speech", async (t) => {
  const agentId = "agent-0";
  const cfg = config(1);
  cfg.gaia.avatarRoles = [agentId];
  const session = { backend: "codex", id: randomUUID() };
  const speech = {
    requestId: "fixture-speech",
    text: "A synthetic world message",
  };
  const calls = [];
  let now = Date.UTC(2026, 7, 5, 10);
  let phase = "publish";
  const { root, runtime, store } = fixture(t, {
    cfg,
    clock: () => new Date(now),
    run: async ({ callTool, saveSession }) => {
      saveSession(session);
      if (phase === "publish") {
        world.db
          .exec(`CREATE TEMP TRIGGER fail_speech_commit BEFORE INSERT ON resident_speech
          BEGIN SELECT RAISE(ABORT,'fixture world commit failure'); END;`);
        await assert.rejects(
          callTool("gaia_say", speech),
          /fixture world commit failure/,
        );
        world.db.exec("DROP TRIGGER fail_speech_commit");
        assert.equal(
          world.placeChat("garden", { limit: 10 }).messages.length,
          0,
        );
        store.db
          .exec(`CREATE TEMP TRIGGER fail_speech_projection BEFORE INSERT ON model_turns
          WHEN json_type(NEW.value,'$.worldSpeech')='object'
          BEGIN SELECT RAISE(ABORT,'fixture projection failure'); END;`);
        try {
          const receipts = await Promise.all([
            callTool("gaia_say", speech),
            callTool("gaia_say", speech),
          ]);
          // Projection failure must not obscure an already committed publication.
          assert.equal(receipts[0].status, "succeeded");
          assert.ok(receipts[0].recordId);
          assert.deepEqual(receipts[1], receipts[0]);
        } finally {
          store.db.exec("DROP TRIGGER fail_speech_projection");
        }
        assert.equal(
          world.placeChat("garden", { limit: 10 }).messages.length,
          1,
        );
      }
      if (phase === "publish" || phase === "replay")
        calls.push(await callTool("gaia_say", speech));
      if (phase === "fail") {
        await assert.rejects(
          callTool("gaia_say", { ...speech, text: "Different speech" }),
          /GAIA_REQUEST_CONFLICT/,
        );
        throw Error("fixture turn failed");
      }
      return { text: speech.text };
    },
  });
  runtime.initializeRuntime();
  const world = runtime.gaia.worldFor(agentId);
  for (phase of ["publish", "replay", "quiet", "fail"]) {
    if (phase === "quiet")
      world.publishAdministratorSpeech(
        { requestId: "fixture-heard", placeId: "garden", text: speech.text },
        () => {},
      );
    runtime.worldResidents.wake(agentId, { kind: "fixture-owner-pet" });
    runtime.worldResidents.tick();
    await settle(runtime);
    now += 6000;
  }
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], calls[0]);
  assert.ok(calls[0].recordId);
  const [{ key }] = listSessionTranscripts(store.db, agentId).sessions;
  const result = await sessionTranscript({
    db: store.db,
    dataRoot: root,
    agentId,
    key,
    now,
  });
  assert.equal(result.turns.length, 4);
  assert.equal(result.turns.at(-1).status, "failed");
  assert.deepEqual(
    result.turns.map(({ delivered }) => delivered.map(({ text }) => text)),
    [[speech.text], [], [], []],
  );
  const record = store
    .bind(agentId)
    .identity.get("model_turns", result.turns[0].id);
  assert.equal(record.worldSpeech.eventSeq, calls[0].eventSeq);
  assert.equal(record.worldSpeech.worldId, calls[0].worldId);
  const residentSpeech = world
    .events()
    .filter(({ type, entityId }) => type === "resident.spoke" && entityId);
  assert.equal(residentSpeech.length, 1);
  assert.equal(residentSpeech[0].payload.frameworkSpeechTurnId, undefined);
});

test("resident mode and zero-refresh enforce opt-in and bounded autonomous activation", async (t) => {
  const [a, b, c, d] = ["agent-0", "agent-1", "agent-2", "agent-3"];
  const cfg = config(4);
  cfg.gaia = {
    ...cfg.gaia,
    avatarRoles: [a, b, c, d],
    lifeEnabled: true,
    lifeRoles: { [a]: "world", [b]: "subject", [d]: "subject" },
  };
  cfg.agents[1].subject.enabled = true;
  cfg.desktopHome.maxTurns = 1;
  cfg.desktopHome.refreshMinutes = 0;
  let now = Date.UTC(2026, 7, 5, 10);
  const ran = [];
  const { runtime } = fixture(t, {
    cfg,
    clock: () => new Date(now),
    run: async ({ agent }) => {
      ran.push(agent.id);
    },
  });
  runtime.initializeRuntime();
  const world = runtime.gaia.worldFor(a);
  world.publishResidentSpeech(world.residentPresence(a), {
    requestId: "first",
    text: "First",
  });
  runtime.worldResidents.tick();
  await settle(runtime);
  assert.deepEqual(ran, [b]);
  assert.equal(
    world.pendingResidentSignals(c, world.residentPresence(c).generation).heard
      .length,
    1,
  );
  assert.equal(
    world.pendingResidentSignals(d, world.residentPresence(d).generation).heard
      .length,
    1,
  );

  now += 60 * 60_000;
  world.publishResidentSpeech(world.residentPresence(a), {
    requestId: "second",
    text: "Second",
  });
  runtime.worldResidents.tick();
  await settle(runtime);
  assert.equal(ran.filter((id) => id === b).length, 1);
  assert.equal(
    world.pendingResidentSignals(b, world.residentPresence(b).generation).heard
      .length,
    1,
  );
});

test("the subject proposes and the resident explicitly decides through the world action authority", async (t) => {
  const [agent] = ["agent-0"];
  const cfg = config(1);
  cfg.gaia = {
    ...cfg.gaia,
    avatarRoles: [agent],
    lifeEnabled: true,
    lifeRoles: { [agent]: "world" },
  };
  cfg.agents[0].subject.enabled = true;
  cfg.agents[0].subject.inboxEnabled = true;
  cfg.agents[0].tools.push("gaia_act", "gaia_action_status");
  let world;
  let receipt;
  const { runtime } = fixture(t, {
    cfg,
    run: async ({ callTool, conversation, prompt }) => {
      assert.equal(conversation, WORLD);
      assert.match(prompt, /head-to-hall/);
      assert.match(
        prompt,
        /world-action.*subject_inbox_decide.*expectedRevision/,
      );
      assert.doesNotMatch(prompt, /garden-watering 用 garden_act/);
      receipt = await callTool("subject_inbox_decide", {
        id: proposal.id,
        action: "accept",
        reason: "I want to see who is there.",
        expectedRevision: proposal.revision,
      });
    },
  });
  runtime.initializeRuntime();
  world = runtime.gaia.worldFor(agent);
  const action = world
    .observe(agent)
    .availableActions.find(
      ({ action, target }) => action === "move" && target === "hall",
    );
  assert.ok(action);
  const proposal = await runtime.withContext(agent, "@subject", (ctx) =>
    runtime.callTool(ctx, "subject_inbox_submit", {
      requestId: "head-to-hall",
      proposal: {
        kind: "world-action",
        tool: "gaia_act",
        parameters: action,
        note: "head-to-hall",
      },
    }),
  );
  assert.equal(proposal.status, "pending");
  assert.equal(world.residentPresence(agent).placeId, "garden");
  runtime.worldResidents.tick();
  await settle(runtime);
  assert.equal(receipt?.status, "executed");
  assert.equal(world.residentPresence(agent).placeId, "hall");
});

test("explicit desktop pause carries across cutover and QQ waits for the resident model to finish", async (t) => {
  const id = "agent-0";
  const cfg = config(1);
  cfg.gaia = {
    ...cfg.gaia,
    avatarRoles: [id],
    lifeEnabled: true,
    lifeRoles: { [id]: "world" },
  };
  const input = Promise.withResolvers();
  const finish = Promise.withResolvers();
  t.after(() => finish.resolve());
  const calls = [];
  const { runtime, store } = fixture(t, {
    cfg,
    run: async ({ conversation }) => {
      calls.push(conversation);
      if (conversation === WORLD) {
        input.resolve();
        await finish.promise;
      }
    },
  });
  const memory = store.bind(id);
  memory.setState("@desktop", { paused: true });
  runtime.initializeRuntime();
  runtime.worldResidents.wake(id, { kind: "fixture-owner-pet" });
  runtime.worldResidents.tick();
  assert.equal(memory.state(WORLD).paused, true);
  assert.deepEqual(calls, []);

  memory.setState(WORLD, { ...memory.state(WORLD), paused: false });
  runtime.worldResidents.tick();
  await input.promise;
  const status = runtime.conversations.request(id, "private:30000", "private", {
    immediate: true,
  });
  assert.equal(status.queued, true);
  assert.deepEqual(calls, [WORLD]);
  finish.resolve();
  await settle(runtime);
  runtime.conversations.tick();
  await settle(runtime);
  assert.deepEqual(calls, [WORLD, "private:30000"]);
});
