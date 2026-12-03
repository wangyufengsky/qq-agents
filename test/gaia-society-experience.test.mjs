import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { OpenAIBackend } from "../src/backends/openai.mjs";
import { validateConfig } from "../src/core/config.mjs";
import { allDreamSources, dreamSources } from "../src/dream/source-filter.mjs";
import { offerSocietyHistory } from "../src/gaia/experience.mjs";
import {
  queueSocietyVisit,
  societyVisitAffordances,
} from "../src/gaia/society-visits.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, context, fixture, settle } from "./helpers.mjs";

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

test("Gaia process-visit affordances use real invitation and consent before issuing a room grant", async (t) => {
  const cfg = configuration(2);
  cfg.homeSocial = { ...cfg.homeSocial, enabled: true };
  cfg.backends = [
    {
      id: "social",
      type: "openai",
      label: "Fixture social",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4.1-mini-2025-04-14",
      socialProfile: "openai-gpt-4.1-mini",
    },
  ];
  for (const role of cfg.agents) {
    role.backendId = "social";
    role.home.enabled = true;
    role.home.social.enabled = true;
  }
  const f = fixture(t, { cfg: validateConfig(cfg) });
  const r = f.runtime;
  r.clock = () => new Date(100);
  r.backendFactory = (backend, agent) => {
    let binding;
    let round = 0;
    const adapter = new OpenAIBackend(backend, agent, {
      root: f.root,
      fetch: async () => {
        const turn = binding.target.kind;
        let call;
        if (round++ === 0 && turn === "compose")
          call = [
            "home_visit_invite",
            {
              requestId: randomUUID(),
              targetAgentId: second,
              roomOwnerAgentId: second,
              purpose: "夹具来访",
              scope: ["layout"],
              selectedItems: [],
            },
          ];
        if (round === 1 && turn === "invitation")
          call = [
            "home_visit_decide",
            {
              requestId: randomUUID(),
              invitationId: binding.target.id,
              expectedInvitationRevision: 1,
              decision: "accept",
            },
          ];
        return {
          ok: true,
          json: async () => ({
            usage: { prompt_tokens: 100, completion_tokens: 20 },
            choices: [
              {
                message: call
                  ? {
                      tool_calls: [
                        {
                          id: randomUUID(),
                          type: "function",
                          function: {
                            name: call[0],
                            arguments: JSON.stringify(call[1]),
                          },
                        },
                      ],
                    }
                  : { content: "夹具结束" },
              },
            ],
          }),
        };
      },
    });
    const run = adapter.runSocial.bind(adapter);
    adapter.runSocial = (params) => {
      binding = params.binding;
      round = 0;
      return run(params);
    };
    return adapter;
  };
  r.initializeRuntime();
  const sender = context(r, first, "@subject");
  const receiver = context(r, second, "@subject");
  const compose = societyVisitAffordances(r, sender).find(
    ({ targetKind }) => targetKind === "compose",
  );
  assert.equal(compose.target, second);
  const queued = await queueSocietyVisit(r, sender, {
    ...compose,
    requestId: "fixture-compose",
  });
  assert.equal(queued.result.queued, true);
  const count = (table) =>
    r.homeSocial.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  assert.equal(count("habitat_social_invitations"), 0);
  assert.equal(count("habitat_social_visits"), 0);
  r.socialRuntime.tick();
  await settle(r);
  assert.equal(count("habitat_social_invitations"), 1);
  assert.equal(count("habitat_social_visits"), 0);

  const offered = societyVisitAffordances(r, receiver).find(
    ({ targetKind }) => targetKind === "invitation",
  );
  assert.ok(offered);
  await queueSocietyVisit(r, receiver, {
    ...offered,
    requestId: "fixture-accept",
  });
  assert.equal(count("habitat_social_visits"), 0);
  r.socialRuntime.tick();
  await settle(r);
  assert.equal(count("habitat_social_visits"), 1);
  for (const transport of r.transports.values())
    assert.equal(transport.sent.length, 0);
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
