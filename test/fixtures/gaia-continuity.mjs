import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SessionPreparationFailure } from "../../src/backends/turn-failure.mjs";
import { WORLD } from "../../src/core/world-scope.mjs";
import { createDesktopRoomHost } from "../../src/home/desktop-host.mjs";
import { config, fixture, settle } from "../helpers.mjs";

export const [fish, dragon, other] = ["agent-0", "agent-1", "agent-2"];
export const personId = "10001";
export const chat = "private:" + personId;

export function message(
  f,
  body,
  conversation = chat,
  payload = {},
  senderId = personId,
) {
  const row = f.memory.append({
    dedupe: randomUUID(),
    connectionId: "qq-0",
    conversation,
    kind: "message.received",
    direction: "in",
    senderId,
    body,
    occurredAt: new Date(f.runtime.now()).toISOString(),
    payload: { trustedInput: true, ...payload },
  });
  f.memory.setState(conversation, {
    ...f.memory.state(conversation),
    lastReceivedSeq: row.seq,
  });
  return row;
}

export function recent(prompt) {
  const line = prompt.split("\n").find((x) => x.startsWith("别处近况（"));
  return line
    ? (JSON.parse(line.slice(line.indexOf("）：") + 2)).items ?? [])
    : [];
}

export function scene(prompt) {
  return JSON.parse(
    prompt.split("\n").find((line) => line.startsWith('{"venue":')),
  );
}

export function continuity(t, configure = () => {}, count = 3) {
  const cfg = config(count);
  cfg.gaia.avatarRoles = cfg.agents.map((a) => a.id);
  cfg.agents[2].name = cfg.agents[1].name;
  for (const agent of cfg.agents) {
    agent.contextPolicy.capacityTokens = 1000000;
    agent.allow.users.push(personId);
    agent.tools.push(
      "gaia_act",
      "person_note",
      "person_notes",
      "person_item",
      "person_items",
    );
  }
  configure(cfg);
  let now = Date.UTC(2026, 7, 5, 10);
  let action, error;
  const calls = [];
  const f = fixture(t, {
    cfg,
    ...(cfg.desktopHome.enabled && {
      createDesktopHost: createDesktopRoomHost,
    }),
    clock: () => new Date(now),
    run: async (p) => {
      calls.push(p);
      try {
        p.saveSession(p.session ?? { backend: "codex", id: randomUUID() });
        await action?.(p);
        return { text: "" };
      } catch (cause) {
        error = cause;
        throw cause;
      }
    },
  });
  const { runtime, store } = f;
  runtime.initializeRuntime();
  const world = runtime.gaia.worldFor(fish);
  const memory = store.bind(fish);
  function move(id, target) {
    const step = world
      .observe(id)
      .availableActions.find((x) => x.action === "move" && x.target === target);
    assert.ok(step);
    assert.equal(
      world.act(id, { ...step, requestId: randomUUID() }).status,
      "succeeded",
    );
  }
  function incoming(body, from = personId) {
    return memory.append({
      dedupe: randomUUID(),
      connectionId: "qq-0",
      conversation: "private:" + from,
      kind: "message.received",
      direction: "in",
      senderId: from,
      body,
      occurredAt: new Date(now).toISOString(),
    });
  }
  async function turn(conversation, fn, id = fish, ordinary = false) {
    now += 6000;
    const before = calls.length;
    action = fn;
    if (conversation === WORLD) {
      // Let the test choose when each listener actually accepts input.
      const release = cfg.gaia.avatarRoles
        .filter((x) => x !== id)
        .map((x) => runtime.subjectExecution.acquire(x, {}));
      try {
        if (ordinary) {
          const state = runtime.worldResidents.prepareIdentity(
            id,
            world.residentPresence(id),
          );
          store.bind(id).setState(WORLD, {
            ...state,
            worldNextWakeAt: now,
            worldAutonomyAt: now,
          });
        } else
          assert.equal(
            runtime.worldResidents.wake(id, { kind: "fixture" }),
            true,
          );
        runtime.worldResidents.tick();
        await settle(runtime);
      } finally {
        for (const done of release) done();
      }
    } else await runtime.wake(id, conversation);
    if (error) throw error;
    assert.equal(calls.length, before + 1);
    assert.equal(calls.at(-1).conversation, conversation);
    return calls.at(-1);
  }
  return {
    ...f,
    calls,
    world,
    memory,
    move,
    incoming,
    turn,
    advance: (ms) => {
      now += ms;
    },
  };
}

export async function rejectOpening(f, conversation, who = personId) {
  const adapter = f.runtime.backendConnections.adapter(f.runtime.agent(fish));
  const run = adapter.run;
  let preview;
  adapter.run = async (p) => {
    await p.beforeInputSubmitted?.();
    preview = p.prompt + (p.appendPrompt?.() ?? "");
    throw new SessionPreparationFailure(Error("fixture-preview"));
  };
  try {
    if (conversation === WORLD) {
      f.runtime.worldResidents.wake(fish, { kind: "fixture" });
      f.runtime.worldResidents.tick();
      await settle(f.runtime);
    } else await f.runtime.wake(fish, conversation);
  } finally {
    adapter.run = run;
  }
  assert.equal(
    f.memory.identity.get(
      "model_turns",
      f.memory.state(conversation).lastTurnId,
    ).elsewhere,
    undefined,
  );
  assert.ok(!f.memory.state(conversation).elsewhereShown?.[who]);
  return preview;
}
