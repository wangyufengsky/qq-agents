import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { SessionPreparationFailure } from "../src/backends/turn-failure.mjs";
import { validateConfig } from "../src/core/config.mjs";
import { PORCH } from "../src/gaia/resident-signals.mjs";
import { createDesktopRoomHost } from "../src/home/desktop-host.mjs";
import { config, fixture, settle } from "./helpers.mjs";

for (const outcome of [
  "accept",
  "decline",
  "silent",
  "expire",
  "cancel",
  "recover",
  "unknown",
]) {
  test(`an invited garden resident gets a fresh porch decision: ${outcome}`, async (t) => {
    const agentId = "agent-0";
    const seed = config(1);
    delete seed.agents[0].tools;
    const cfg = validateConfig(seed);
    cfg.desktopHome.enabled = true;
    cfg.gaia.avatarRoles = [agentId];
    assert.equal(cfg.gaia.lifeEnabled, false);
    const requestId = randomUUID();
    let now = Date.UTC(2026, 7, 5, 10);
    const places = [];
    const decisions = [];
    let stale, backendError;
    const { runtime } = fixture(t, {
      cfg,
      clock: () => new Date(now),
      createDesktopHost: createDesktopRoomHost,
      run: async ({ prompt, callTool }) => {
        try {
          const view = await callTool("gaia_observe", {});
          places.push(view.place.id);
          assert.ok(prompt.includes(requestId));
          const decide = (accept) =>
            callTool("gaia_door", { action: "decide", requestId, accept });
          if (view.place.id === "garden") {
            const move = view.availableActions.find(
              (a) => a.action === "move" && a.target === PORCH,
            );
            await callTool("gaia_act", {
              ...move,
              requestId: "meet-at-the-porch",
            });
            try {
              await decide(true);
            } catch (error) {
              stale = error.message;
            }
          } else if (outcome !== "silent") {
            decisions.push(
              (await decide(outcome === "accept" || outcome === "recover"))
                .status,
            );
          }
        } catch (error) {
          backendError = error;
        }
      },
    });
    runtime.initializeRuntime();
    const world = runtime.gaia.worldFor(agentId);
    const host = runtime.desktopVisits;
    const client = randomUUID();
    const command = (action, data) =>
      host.command({ client, action, data }, { worldDoorProtocol: 1 });
    const {
      worldDoor: { connectionId, version },
    } = command("sync", true);
    command("door-mode", { connectionId, version, mode: "welcome" });
    const credentials = { requestId, connectionId, version: version + 1 };
    const invite = () =>
      command("invite", { agentId, connectionId, requestId }).worldReceipt;
    assert.equal(invite().status, "offered");
    assert.deepEqual(invite(), invite());
    const tick = async () => {
      runtime.worldResidents.tick();
      await settle(runtime);
      if (backendError) throw backendError;
    };
    await tick();
    assert.deepEqual(places, ["garden"]);
    assert.equal(stale, "GAIA_RESIDENT_STALE");
    assert.equal(world.residentPresence(agentId).placeId, PORCH);
    let porchAttempts = 0;
    if (outcome === "recover" || outcome === "unknown") {
      const backend = runtime.backendConnections.adapter(
        runtime.agent(agentId),
      );
      const run = backend.run.bind(backend);
      backend.run = async (params) => {
        if (++porchAttempts === 1) {
          if (outcome === "recover")
            throw new SessionPreparationFailure(
              Error("temporary preparation failure"),
            );
          await params.beforeInputSubmitted?.();
          params.appendPrompt?.();
          throw Error("uncertain input handoff");
        }
        return run(params);
      };
    }
    if (outcome === "cancel")
      command("knock-answer", { ...credentials, accept: false });
    const until = now + (outcome === "expire" ? 305_000 : 6_000);
    while (now < until) {
      now = Math.min(now + 5_000, until);
      assert.equal(command("sync", true).worldDoor.connectionId, connectionId);
    }
    await tick();
    now += 6_000;
    await tick();
    if (outcome === "recover" || outcome === "unknown") {
      assert.equal(porchAttempts, outcome === "recover" ? 2 : 1);
    }
    if (["accept", "decline", "recover"].includes(outcome)) {
      assert.deepEqual(places, ["garden", PORCH]);
      assert.deepEqual(decisions, [
        outcome === "decline" ? "declined" : "accepted",
      ]);
      if (outcome !== "decline") {
        const admitted = command(
          "world-door-confirm",
          credentials,
        ).worldReceipt;
        assert.equal(admitted.status, "admitted");
        assert.deepEqual(
          command("world-door-confirm", credentials).worldReceipt,
          admitted,
        );
      }
    } else if (outcome === "silent") {
      assert.deepEqual(places, ["garden", PORCH]);
      assert.deepEqual(decisions, []);
      assert.equal(invite().status, "offered");
      now += 6_000;
      await tick();
      assert.deepEqual(places, ["garden", PORCH]);
    } else {
      assert.deepEqual(places, ["garden"]);
      assert.deepEqual(decisions, []);
      assert.equal(
        host.worldDoor.status(agentId, requestId).status,
        outcome === "cancel"
          ? "declined"
          : outcome === "unknown"
            ? "offered"
            : "expired",
      );
    }
  });
}
