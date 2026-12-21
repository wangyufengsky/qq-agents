import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { GAIA_INTENTION, GAIA_TOOLS } from "../../src/tools/names.mjs";
import { config, context, fixture, settle } from "../helpers.mjs";

export const [fish, dragon, cat] = ["agent-0", "agent-1", "agent-2"];
export const society = { detail: "l1", focus: "society" };
export const brief = { detail: "l0" };
export const ref = ({ target, version }) => ({
  target,
  expectedVersion: version,
});

export function personalTurns(t, { intention = false } = {}) {
  const cfg = config(3);
  cfg.gaia = {
    avatarRoles: [fish, dragon, cat],
    lifeEnabled: true,
    lifeRoles: { [fish]: "world" },
  };
  for (const a of cfg.agents) {
    a.tools.push(...GAIA_TOOLS);
    if (intention) a.tools.push(GAIA_INTENTION);
    a.subject.enabled = true;
    a.subject.offlineReview = true;
  }
  let now = 100;
  const calls = [];
  let action, failure;
  const { runtime, store } = fixture(t, {
    cfg,
    clock: () => new Date(now),
    run: async (p) => {
      calls.push(p);
      try {
        await action?.(p);
      } catch (error) {
        failure = error;
        throw error;
      }
      return { text: "" };
    },
  });
  runtime.initializeRuntime();
  const role = (id) => context(runtime, id, "@world");
  const read = async (id = fish, args = society) =>
    runtime.callModelTool(role(id), "gaia_observe", args);
  const act = (id, args) =>
    runtime.callModelTool(role(id), "gaia_act", {
      requestId: randomUUID(),
      ...args,
    });
  const write = async (id, args) => {
    const r = await act(id, args);
    assert.equal(r.status, "succeeded", JSON.stringify(r));
    return r;
  };
  const advance = (ms) => {
    now += ms;
    runtime.gaia.worldFor(fish).advance();
  };
  const turn = async (fn, conversation = "@world") => {
    const before = calls.length;
    action = fn;
    if (conversation === "@world") {
      const memory = store.bind(fish);
      const state = runtime.worldResidents.prepareIdentity(
        fish,
        runtime.gaia.worldFor(fish).residentPresence(fish),
      );
      memory.setState("@world", {
        ...state,
        worldNextWakeAt: now,
        worldAutonomyAt: now,
      });
      runtime.worldResidents.tick();
      await settle(runtime);
    } else await runtime.wake(fish, conversation);
    if (failure) throw failure;
    assert.equal(calls.length, before + 1);
    assert.equal(calls.at(-1).conversation, conversation);
    return calls.at(-1).prompt;
  };
  return { runtime, store, calls, role, read, act, write, advance, turn };
}
