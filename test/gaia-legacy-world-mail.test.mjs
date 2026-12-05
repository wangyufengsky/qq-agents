import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { FrameworkKnowledge } from "../src/core/framework-knowledge.mjs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Runtime } from "../src/core/runtime.mjs";
import { ConfigStore } from "../src/core/config.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { createDesktopRoomHost } from "../src/home/desktop-host.mjs";
import { config, FakeTransport, fixture, temp } from "./helpers.mjs";

const agentId = "agent-0";
const tool = "desktop_role_mail_send";
const oldScope = "@desktop-role-mailbox:@desktop";
const clock = () => new Date(Date.UTC(2026, 10, 10, 4));
const baseline = process.env.GAIA_LEGACY_MAIL_BASELINE;
const digest = (text) => createHash("sha256").update(text).digest("hex");

function send(runtime, requestId, text, action = "send") {
  return runtime.callTool(runtime.makeContext(agentId, "@subject"), tool, {
    action,
    requestId,
    ...(text !== undefined && { text }),
  });
}

test("old mailbox receipts are inspected only within the verified identity and direction", async (t) => {
  const cfg = config(1);
  cfg.desktopHome.enabled = true;
  cfg.gaia.avatarRoles = [agentId];
  cfg.agents[0].subject.enabled = true;
  const { runtime, store } = fixture(t, {
    cfg,
    clock,
    createDesktopHost: createDesktopRoomHost,
  });
  const world = runtime.gaia.worldFor(agentId);
  const memory = store.bind(agentId);
  const { generation } = runtime.worldResidents.presence(agentId);
  const text = "ordinary archived mail";
  memory.setState(oldScope, {
    records: [
      {
        requestId: "received",
        generation,
        digest: digest(text),
        receivedAt: 10,
      },
      { requestId: "pending", generation, digest: digest(text), text, at: 11 },
      { requestId: "damaged", generation, text, at: 12 },
      {
        requestId: "replaced",
        generation: randomUUID(),
        digest: digest(text),
        receivedAt: 10,
      },
    ],
  });
  assert.deepEqual(await send(runtime, "received", text), {
    requestId: "received",
    recipient: "@world",
    status: "received",
    legacy: true,
  });
  assert.deepEqual(await send(runtime, "pending", text), {
    requestId: "pending",
    recipient: "@world",
    status: "archived",
    legacyStatus: "pending",
  });
  await assert.rejects(
    send(runtime, "received", "different text"),
    /DESKTOP_ROLE_MAIL_CONFLICT/,
  );
  assert.equal((await send(runtime, "damaged", text)).contentUnverified, true);
  assert.deepEqual(await send(runtime, "replaced", text), {
    requestId: "replaced",
    recipient: "@world",
    status: "archived",
    identityUnverified: true,
  });
  assert.equal(
    runtime.desktopRoleMailbox.hasPendingWorld(
      agentId,
      runtime.worldResidents.presence(agentId),
    ),
    false,
  );
  const reverse = runtime.makeContext(agentId, "@world");
  reverse.worldTurn = {
    world,
    presence: runtime.worldResidents.presence(agentId),
  };
  assert.deepEqual(
    await runtime.callTool(reverse, tool, {
      action: "send",
      requestId: "pending",
      text: "a genuinely new letter in the other direction",
    }),
    { requestId: "pending", recipient: "@subject", status: "queued" },
  );
  assert.equal((await send(runtime, "fresh", text)).status, "queued");
});

test(
  "the c9c52ea2 paired stores do not requeue an acknowledged or pending desktop letter on upgrade",
  {
    skip:
      !baseline &&
      "GAIA_LEGACY_MAIL_BASELINE must point to the isolated c9c52ea2 source",
  },
  async (t) => {
    assert.equal(
      new FrameworkKnowledge({ root: baseline }).version.commit,
      "c9c52ea295e62324b0f6800a40ce1159eac40efa",
    );
    const old = (name) => import(pathToFileURL(path.join(baseline, name)).href);
    const [
      { Runtime: OldRuntime },
      { MemoryStore: OldMemory },
      { ConfigStore: OldConfig },
      { createDesktopRoomHost: oldHost },
      { config: oldConfig },
    ] = await Promise.all([
      old("src/core/runtime.mjs"),
      old("src/memory/store.mjs"),
      old("src/core/config.mjs"),
      old("src/home/desktop-host.mjs"),
      old("test/helpers.mjs"),
    ]);
    const root = temp(t);
    const cfg = oldConfig(1);
    cfg.desktopHome.enabled = true;
    cfg.agents[0].subject.enabled = true;
    cfg.gaia.avatarRoles = [agentId];
    const received = {
      requestId: "old-received",
      text: "a letter submitted to the old desktop model",
    };
    const pending = {
      requestId: "old-pending",
      text: "a letter awaiting the old desktop model",
    };
    const configPath = path.join(root, "config.json");
    const memoryFile = path.join(root, "memory.sqlite");
    const oldStore = new OldMemory(memoryFile);
    const oldPolicy = new OldConfig(configPath, cfg);
    oldPolicy.save(cfg, oldPolicy.revision);
    const desktopInputs = [];
    let invitations = 0;
    const oldRuntime = new OldRuntime({
      configStore: oldPolicy,
      memory: oldStore,
      clock,
      createDesktopHost: oldHost,
      backendFactory: () => ({
        run: async (params) => {
          await params.beforeInputSubmitted?.();
          const input = params.prompt + (params.appendPrompt?.() ?? "");
          params.onInputSubmitted?.();
          const invitation = /"desktopInvitation":\{"id":"([^"]+)"/.exec(input);
          if (invitation) {
            invitations++;
            await params.callTool("desktop_invitation_decide", {
              id: invitation[1],
              action: "accept",
            });
          }
        },
        runDesktop: async (params) => {
          params.beforeInput();
          desktopInputs.push(params.prompt);
          params.onInputSubmitted();
          await params.callTool("desktop_room_decide", { action: "silent" });
        },
        close: async () => {},
      }),
    });
    let oldState, oldWorldId;
    try {
      for (const { id } of cfg.connections)
        oldRuntime.transports.set(id, new FakeTransport());
      oldRuntime.initializeRuntime();
      assert.deepEqual(
        oldRuntime.blockers(oldRuntime.agent(agentId), "@subject"),
        [],
      );
      await oldRuntime.callTool(
        oldRuntime.makeContext(agentId, "@subject"),
        tool,
        received,
      );
      const host = oldRuntime.desktopVisits;
      const client = randomUUID();
      host.command({ client, action: "sync" });
      host.command({ client, action: "invite", data: agentId });
      for (let i = 0; i < 100 && !desktopInputs.length; i++) {
        host.refresh();
        await delay(15);
      }
      assert.equal(invitations, 1);
      assert.equal(host.live.visits.has(agentId), true);
      assert.match(
        desktopInputs[0],
        /a letter submitted to the old desktop model/,
      );
      host.command({ client, action: "leave", data: agentId });
      await oldRuntime.callTool(
        oldRuntime.makeContext(agentId, "@subject"),
        tool,
        pending,
      );
      oldState = oldStore.bind(agentId).state(oldScope);
      assert.equal(oldState.records[0].receivedAt > 0, true);
      assert.equal(oldState.records[0].text, undefined);
      assert.deepEqual(oldState.records[1], {
        ...pending,
        digest: digest(pending.text),
        at: oldState.records[1].at,
      });
      oldWorldId = oldRuntime.gaia.worldFor(agentId).clockState().worldId;
      assert.equal(
        oldRuntime.gaia
          .worldFor(agentId)
          .db.prepare("PRAGMA user_version")
          .get().user_version,
        8,
      );
    } finally {
      await oldRuntime.close();
      oldStore.close();
    }

    const store = new MemoryStore(memoryFile);
    const runtime = new Runtime({
      configStore: new ConfigStore(configPath),
      memory: store,
      clock,
      createDesktopHost: createDesktopRoomHost,
      backendFactory() {
        assert.fail("no model inference should run for an archived letter");
      },
    });
    t.after(async () => {
      await runtime.close();
      store.close();
    });
    for (const { id } of runtime.config.connections)
      runtime.transports.set(id, new FakeTransport());
    runtime.initializeRuntime();
    assert.deepEqual(runtime.blockers(runtime.agent(agentId), "@subject"), []);
    const world = runtime.gaia.worldFor(agentId);
    assert.equal(world.clockState().worldId, oldWorldId);
    assert.equal(
      world.db.prepare("PRAGMA user_version").get().user_version,
      10,
    );
    const presence = runtime.worldResidents.presence(agentId);
    const worldRows = () =>
      store.db
        .prepare(
          "SELECT value FROM runtime WHERE agent_id=? AND conversation LIKE '@desktop-role-mailbox:@world:%'",
        )
        .all(agentId);
    for (const item of [received, pending]) {
      const archived = {
        requestId: item.requestId,
        recipient: "@world",
        status: "archived",
        identityUnverified: true,
      };
      assert.deepEqual(
        await send(runtime, item.requestId, item.text),
        archived,
      );
      assert.deepEqual(
        await send(runtime, item.requestId, item.text),
        archived,
      );
      assert.deepEqual(
        await send(runtime, item.requestId, "new text under the old id"),
        archived,
      );
      assert.deepEqual(
        await send(runtime, item.requestId, undefined, "status"),
        archived,
      );
      assert.deepEqual(
        await send(runtime, item.requestId, undefined, "prepare"),
        archived,
      );
    }
    assert.deepEqual(store.bind(agentId).state(oldScope), oldState);
    assert.deepEqual(worldRows(), []);
    assert.equal(
      runtime.desktopRoleMailbox.hasPendingWorld(agentId, presence),
      false,
    );
    assert.equal(runtime.worldResidents.wakes.size, 0);
    assert.equal(runtime.jobs.size, 0);
    assert.equal(
      (await send(runtime, "new-request", "a new letter")).status,
      "queued",
    );
    assert.equal(worldRows().length, 1);
  },
);
