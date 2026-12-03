import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { config, FakeTransport, temp, settle } from "./helpers.mjs";
import { ConfigStore, validateConfig } from "../src/core/config.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { Runtime } from "../src/core/runtime.mjs";
import { CodexBackend } from "../src/backends/codex.mjs";

test(
  "real Codex resident discovers world speech with the default tool catalogue",
  { skip: !process.env.QQ_TEST_CODEX_AUTH, timeout: 180000 },
  async (t) => {
    const root = temp(t);
    const cfg = config(3);
    cfg.gaia = {
      avatarRoles: ["agent-0", "agent-1", "agent-2"],
      lifeEnabled: true,
      lifeRoles: { "agent-1": "world" },
    };
    cfg.backends[0].model = process.env.QQ_TEST_CODEX_MODEL || "gpt-6.2-sol";
    cfg.backends[0].effort = "low";
    cfg.agents[0].paused = true;
    cfg.agents[2].paused = true;
    delete cfg.agents[1].tools;
    const store = new MemoryStore(path.join(root, "memory.sqlite"));
    const runtime = new Runtime({
      memory: store,
      configStore: new ConfigStore(
        path.join(root, "config.json"),
        validateConfig(cfg),
      ),
      backendFactory: (c, a) => {
        const backend = new CodexBackend(c, a, { root });
        fs.copyFileSync(
          process.env.QQ_TEST_CODEX_AUTH,
          path.join(backend.home, "auth.json"),
        );
        fs.chmodSync(path.join(backend.home, "auth.json"), 0o600);
        return backend;
      },
      transportFactory: () => new FakeTransport(),
    });
    try {
      for (const c of cfg.connections)
        runtime.transports.set(c.id, new FakeTransport());
      assert.ok(runtime.agent("agent-1").tools.includes("gaia_act"));
      runtime.syncGaia();
      const world = runtime.gaia.worldFor("agent-0");
      const leave = world
        .observe("agent-2")
        .availableActions.find(
          ({ action, target }) => action === "move" && target === "hall",
        );
      assert.ok(leave);
      assert.equal(
        world.act("agent-2", { ...leave, requestId: randomUUID() }).status,
        "succeeded",
      );
      const first = world.publishResidentSpeech(
        world.residentPresence("agent-0"),
        {
          requestId: randomUUID(),
          text: "刚才开的是风铃草，我怕回去记岔了。你还记得我们刚看见的那种花叫什么吗？",
        },
      );
      runtime.worldResidents.tick();
      await settle(runtime);
      const response = world.pendingResidentSignals(
        "agent-0",
        runtime.home.generation("agent-0"),
      ).heard;
      assert.equal(response.length, 1);
      assert.match(response[0].text, /风铃草/);
      assert.equal(response[0].placeId, "garden");
      assert.ok(response[0].eventSeq > first.eventSeq);
      const roleMemory = store.bind("agent-1");
      assert.ok(roleMemory.state("@world").session);
      const turns = roleMemory.identity.list("model_turns");
      assert.equal(turns.length, 1);
      const selected = turns[0].toolCalls.filter(
        ({ name, ok }) => name === "gaia_say" && ok,
      );
      assert.equal(selected.length, 1);
      const event = world.db
        .prepare("SELECT request_id FROM events WHERE seq=?")
        .get(response[0].eventSeq);
      const receipt = world.actionStatus("agent-1", event.request_id);
      assert.equal(receipt.status, "succeeded");
      assert.equal(receipt.eventSeq, response[0].eventSeq);
      const listeners = cfg.agents
        .filter(({ id }) =>
          world
            .pendingResidentSignals(id, runtime.home.generation(id))
            .heard.some(({ eventSeq }) => eventSeq === receipt.eventSeq),
        )
        .map(({ id }) => id);
      assert.deepEqual(listeners, ["agent-0"]);
      const qqSends = [...runtime.transports.values()].flatMap(
        (x) => x.sent,
      ).length;
      assert.equal(qqSends, 0);
      const qqDeliveries = store.db
        .prepare("SELECT count(*) AS n FROM deliveries")
        .get().n;
      assert.equal(qqDeliveries, 0);
      t.diagnostic(
        JSON.stringify({
          model: cfg.backends[0].model,
          turn: turns[0].id,
          tools: turns[0].toolCalls,
          receipt,
          listeners,
          reply: response[0].text,
          qqSends,
          qqDeliveries,
        }),
      );
    } finally {
      await runtime.close();
      store.close();
    }
  },
);
