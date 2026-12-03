import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { CodexBackend } from "../src/backends/codex.mjs";
import { ConfigStore } from "../src/core/config.mjs";
import { Runtime } from "../src/core/runtime.mjs";
import { createDesktopRoomHost } from "../src/home/desktop-host.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { config, FakeTransport, settle, temp } from "./helpers.mjs";

test(
  "real Codex reads a private commission in an ephemeral thread without changing the public resident session",
  {
    skip: !process.env.QQ_TEST_CODEX_AUTH,
    timeout: 180000,
  },
  async (t) => {
    const agentId = "agent-0";
    const root = temp(t);
    const cfg = config(1);
    cfg.gaia.avatarRoles = [agentId];
    cfg.desktopHome.enabled = true;
    cfg.agents[0].subject.enabled = true;
    cfg.agents[0].subject.offlineReview = true;
    cfg.backends[0].model = process.env.QQ_TEST_CODEX_MODEL || "gpt-6.2-sol";
    cfg.backends[0].effort = "low";
    const store = new MemoryStore(path.join(root, "memory.sqlite"));
    let backend;
    const runtime = new Runtime({
      memory: store,
      configStore: new ConfigStore(path.join(root, "config.json"), cfg),
      backendFactory: (settings, agent) => {
        backend = new CodexBackend(settings, agent, { root });
        const auth = path.join(backend.home, "auth.json");
        fs.copyFileSync(process.env.QQ_TEST_CODEX_AUTH, auth);
        fs.chmodSync(auth, 0o600);
        return backend;
      },
      createDesktopHost: createDesktopRoomHost,
      transportFactory: () => new FakeTransport(),
    });
    try {
      runtime.initializeRuntime();
      const world = runtime.gaia.worldFor(agentId);
      const memory = store.bind(agentId);
      const requestId = "native-private-commission";
      const text =
        "我刚把花架刷成了琥珀微蓝。收到后，可以私下告诉我你记得什么。";
      await runtime.withContext(agentId, "@subject", (ctx) =>
        runtime.callTool(ctx, "desktop_role_mail_send", { requestId, text }),
      );
      const publicBefore = memory.state("@world");
      runtime.worldResidents.tick();
      await settle(runtime);
      const receipt = await runtime.withContext(agentId, "@subject", (ctx) =>
        runtime.callTool(ctx, "desktop_role_mail_send", {
          action: "status",
          requestId,
        }),
      );
      assert.equal(receipt.status, "received");
      const publicAfter = memory.state("@world");
      assert.deepEqual(publicAfter.session, publicBefore.session);
      assert.deepEqual(
        publicAfter.disclosureTaint,
        publicBefore.disclosureTaint,
      );
      assert.deepEqual(memory.identity.list("model_turns"), []);
      assert.equal(
        world.db.prepare("SELECT count(*) AS n FROM resident_speech").get().n,
        0,
      );
      assert.equal(
        store.db.prepare("SELECT count(*) AS n FROM deliveries").get().n,
        0,
      );
      assert.equal(fs.existsSync(path.join(backend.home, "sessions")), false);
      const replies = runtime.desktopRoleMailbox.pending(agentId, "@subject");
      t.diagnostic(
        JSON.stringify({
          model: cfg.backends[0].model,
          receipt,
          replies: replies.map(({ requestId }) => requestId),
          publicWorldTurns: 0,
          qqDeliveries: 0,
        }),
      );
    } finally {
      await runtime.close();
      store.close();
    }
  },
);
