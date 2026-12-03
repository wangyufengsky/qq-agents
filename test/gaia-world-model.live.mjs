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
  "real Codex resident replies to a garden message from its persistent world session",
  { skip: !process.env.QQ_TEST_CODEX_AUTH, timeout: 180000 },
  async (t) => {
    const root = temp(t);
    const cfg = config(2);
    cfg.gaia = {
      avatarRoles: ["agent-0", "agent-1"],
      lifeEnabled: true,
      lifeRoles: { "agent-1": "world" },
    };
    cfg.backends[0].model = process.env.QQ_TEST_CODEX_MODEL || "gpt-6.2-sol";
    cfg.backends[0].effort = "low";
    cfg.agents[0].paused = true;
    cfg.agents[1].persona =
      "你是花园验收居民。听到花开的消息，先用 gaia_observe 看花园，再用 gaia_say 告诉同伴你听到了，把花的名字写出来。";
    cfg.agents[1].tools.push("gaia_observe", "gaia_act", "gaia_action_status");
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
      runtime.syncGaia();
      const world = runtime.gaia.worldFor("agent-0");
      const first = world.publishResidentSpeech(
        world.residentPresence("agent-0"),
        {
          requestId: randomUUID(),
          text: "风铃草开了，你听到我说的是哪一种花吗？",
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
      assert.ok(store.bind("agent-1").state("@world").session);
      assert.equal(
        [...runtime.transports.values()].flatMap((x) => x.sent).length,
        0,
      );
    } finally {
      await runtime.close();
      store.close();
    }
  },
);
