import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { WORLD } from "../../src/core/world-scope.mjs";
import { config, fixture, settle } from "../helpers.mjs";

export const [fish, dragon, other] = ["agent-0", "agent-1", "agent-2"];
export const personId = "10001";
export const chat = "private:" + personId;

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
  async function turn(conversation, fn, id = fish) {
    now += 6000;
    const before = calls.length;
    action = fn;
    if (conversation === WORLD) {
      // Let the test choose when each listener actually accepts input.
      const release = cfg.gaia.avatarRoles
        .filter((x) => x !== id)
        .map((x) => runtime.subjectExecution.acquire(x, {}));
      try {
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
