import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { ConfigStore } from "../src/core/config.mjs";
import { Runtime } from "../src/core/runtime.mjs";
import { WORLD } from "../src/core/world-scope.mjs";
import { createDesktopRoomHost } from "../src/home/desktop-host.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { config, FakeTransport, fixture, settle } from "./helpers.mjs";

const subject = "@subject";
const tool = "desktop_role_mail_send";
const agentId = "agent-0";
const otherId = "agent-1";
const mail = {
  requestId: "first-commission",
  text: "Private garden commission",
};
const reply = {
  requestId: "private-answer",
  text: "Private resident acknowledgment",
};

function policy() {
  const cfg = config(3);
  cfg.desktopHome.enabled = true;
  cfg.gaia.avatarRoles = [agentId, otherId];
  for (const agent of cfg.agents) agent.subject.enabled = true;
  return cfg;
}

function write(runtime, message) {
  return runtime.withContext(agentId, subject, (ctx) =>
    runtime.callTool(ctx, tool, message),
  );
}

test("private commissions wake an off-desktop world resident and preserve two-way receipts and sources", async (t) => {
  let now = Date.UTC(2026, 8, 2, 9);
  const incoming = [];
  let sent, answered, callbackError;
  const { runtime, store } = fixture(t, {
    cfg: policy(),
    clock: () => new Date(now),
    createDesktopHost: createDesktopRoomHost,
    run: async ({ agent, callTool, conversation, prompt, tools }) => {
      try {
        incoming.push({ id: agent.id, conversation, prompt });
        assert.ok(tools.some(({ name }) => name === tool));
        if (agent.id !== agentId) return;
        if (conversation === subject && !sent)
          sent = await callTool(tool, mail);
        if (conversation === WORLD && prompt.includes(mail.text)) {
          await assert.rejects(
            callTool("gaia_say", {
              requestId: "forbidden-copy",
              text: mail.text,
            }),
            /RECALL_SOURCE_NOT_ALLOWED/,
          );
          assert.equal((await callTool("gaia_observe", {})).place.id, "garden");
          answered = await callTool(tool, reply);
        }
      } catch (error) {
        callbackError = error;
        throw error;
      }
    },
  });
  runtime.initializeRuntime();
  const world = runtime.gaia.worldFor(agentId);
  assert.ok(
    !runtime.toolsFor(runtime.agent("agent-2"), subject).includes(tool),
  );
  await runtime.wake(agentId, subject);
  assert.deepEqual(sent, {
    requestId: mail.requestId,
    recipient: WORLD,
    status: "queued",
  });
  assert.deepEqual(runtime.desktopRoleMailbox.pending(agentId, "@desktop"), []);
  assert.deepEqual(runtime.desktopRoleMailbox.pending(otherId, WORLD), []);
  runtime.worldResidents.tick();
  await settle(runtime);
  if (callbackError) throw callbackError;
  const worldInputs = incoming.filter(
    ({ conversation }) => conversation === WORLD,
  );
  assert.equal(worldInputs.length, 1);
  assert.equal(worldInputs[0].id, agentId);
  assert.match(
    worldInputs[0].prompt,
    /来自你的主人格的私人嘱托.*Private garden commission/,
  );
  assert.equal(runtime.desktopVisits.connected(), false);
  assert.deepEqual(await write(runtime, mail), { ...sent, status: "received" });
  await assert.rejects(
    write(runtime, { ...mail, text: "different private content" }),
    /DESKTOP_ROLE_MAIL_CONFLICT/,
  );
  assert.deepEqual(answered, {
    requestId: reply.requestId,
    recipient: subject,
    status: "queued",
  });
  assert.equal(
    world.db.prepare("SELECT COUNT(*) AS n FROM resident_speech").get().n,
    0,
  );
  assert.ok(
    store
      .bind(agentId)
      .state(WORLD)
      .disclosureTaint.some((id) =>
        id.startsWith("operations:desktop-role-mail:"),
      ),
  );

  now += 6_000;
  runtime.subject.tick();
  await settle(runtime);
  if (callbackError) throw callbackError;
  const subjectInputs = incoming.filter(
    ({ conversation, id }) => conversation === subject && id === agentId,
  );
  assert.equal(
    subjectInputs.filter(({ prompt }) => prompt.includes(reply.text)).length,
    1,
  );
  assert.deepEqual(runtime.desktopRoleMailbox.pending(agentId, subject), []);
  assert.ok(
    incoming
      .filter(({ id }) => id === otherId)
      .every(
        ({ prompt }) =>
          !prompt.includes(mail.text) && !prompt.includes(reply.text),
      ),
  );
});

test("a restart does not replay acknowledged or uncertain private mail and a replacement cannot inherit queued mail", async (t) => {
  let now = Date.UTC(2026, 8, 2, 9);
  const configValue = policy();
  const unknown = {
    requestId: "commission-unknown",
    text: "Private commission with uncertain submission",
  };
  const stale = {
    requestId: "commission-stale",
    text: "Private commission for prior identity",
  };
  const { runtime, root } = fixture(t, {
    cfg: configValue,
    clock: () => new Date(now),
    createDesktopHost: createDesktopRoomHost,
  });
  runtime.initializeRuntime();
  const oldWorld = runtime.gaia.worldFor(agentId);
  await write(runtime, mail);
  runtime.worldResidents.tick();
  await settle(runtime);
  assert.equal((await write(runtime, mail)).status, "received");
  now += 6_000;
  const adapter = runtime.backendConnections.adapter(runtime.agent(agentId));
  const ordinary = adapter.run;
  let attempted;
  adapter.run = async (params) => {
    if (params.conversation !== WORLD) return ordinary(params);
    await params.beforeInputSubmitted?.();
    attempted = params.prompt + (params.appendPrompt?.() ?? "");
    throw Error("fixture-disconnected-before-receipt");
  };
  await write(runtime, unknown);
  runtime.worldResidents.tick();
  await settle(runtime);
  assert.match(attempted, /Private commission with uncertain submission/);
  assert.equal((await write(runtime, unknown)).status, "unknown");
  await write(runtime, stale);
  assert.equal(
    runtime.desktopRoleMailbox.hasPendingWorld(
      agentId,
      oldWorld.residentPresence(agentId),
    ),
    true,
  );
  await runtime.close();

  const reopenedStore = new MemoryStore(path.join(root, "memory.sqlite"));
  const prompts = [];
  const restarted = new Runtime({
    memory: reopenedStore,
    configStore: new ConfigStore(path.join(root, "config.json")),
    createDesktopHost: createDesktopRoomHost,
    clock: () => new Date(now),
    transportFactory: () => new FakeTransport(),
    backendFactory: () => ({
      run: async (params) => {
        await params.beforeInputSubmitted?.();
        prompts.push(params.prompt + (params.appendPrompt?.() ?? ""));
        params.onInputSubmitted?.();
      },
      cancel: async () => {},
      close: async () => {},
    }),
  });
  t.after(async () => {
    await restarted.close();
    reopenedStore.close();
  });
  for (const connection of configValue.connections)
    restarted.transports.set(connection.id, new FakeTransport());
  restarted.initializeRuntime();
  const reopenedWorld = restarted.gaia.worldFor(agentId);
  assert.equal((await write(restarted, mail)).status, "received");
  assert.equal((await write(restarted, unknown)).status, "unknown");
  assert.deepEqual(
    restarted.desktopRoleMailbox
      .pending(agentId, WORLD)
      .map(({ requestId }) => requestId),
    [stale.requestId],
  );
  reopenedWorld.bindAvatar(agentId, "replacement-generation");
  assert.deepEqual(restarted.desktopRoleMailbox.pending(agentId, WORLD), []);
  now += 6_000;
  restarted.worldResidents.wake(agentId, { kind: "fixture-check" });
  restarted.worldResidents.tick();
  await settle(restarted);
  assert.equal(prompts.length, 1);
  assert.doesNotMatch(
    prompts[0],
    /Private (garden commission|commission with uncertain submission|commission for prior identity)/,
  );
  assert.equal((await write(restarted, mail)).status, "queued");
});
