import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { OpenAIBackend } from "../src/backends/openai.mjs";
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
  let prepared, sent, answered, callbackError;
  const { runtime, store } = fixture(t, {
    cfg: policy(),
    clock: () => new Date(now),
    createDesktopHost: createDesktopRoomHost,
    run: async ({
      agent,
      callTool,
      conversation,
      prompt,
      tools,
      privateMail,
    }) => {
      try {
        incoming.push({ id: agent.id, conversation, prompt });
        assert.ok(tools.some(({ name }) => name === tool));
        if (agent.id !== agentId) return;
        if (conversation === subject && !sent) {
          if (!privateMail)
            prepared = await callTool(tool, {
              action: "prepare",
              requestId: mail.requestId,
            });
          else {
            assert.match(prompt, new RegExp(mail.requestId));
            sent = await callTool(tool, { action: "send", ...mail });
          }
        }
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
  assert.deepEqual(prepared, {
    requestId: mail.requestId,
    recipient: WORLD,
    status: "prepared",
  });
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
    !store
      .bind(agentId)
      .state(WORLD)
      .disclosureTaint?.some((id) =>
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

test("both OpenAI mail directions use private preparation without contaminating existing public sessions", async (t) => {
  const cfg = policy();
  cfg.backends = [
    {
      id: "fixture",
      type: "openai",
      label: "Fixture",
      model: "fixture",
      contextWindow: 128000,
      baseUrl: "https://unreachable.example.test/v1/",
    },
  ];
  let now = Date.UTC(2026, 8, 2, 9);
  const { root, runtime, store } = fixture(t, {
    cfg,
    clock: () => new Date(now),
    createDesktopHost: createDesktopRoomHost,
  });
  const sentBodies = [];
  const toolCall = (id, name, args) => ({
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  });
  const replies = [];
  const backend = new OpenAIBackend(
    runtime.config.backends[0],
    runtime.agent(agentId),
    {
      root,
      fetch: async (_url, init) => {
        sentBodies.push(JSON.parse(init.body));
        const message = replies.shift();
        assert.ok(message);
        return new Response(
          JSON.stringify({
            choices: [{ message }],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          }),
        );
      },
    },
  );
  runtime.backends.set(agentId, backend);
  runtime.initializeRuntime();
  const world = runtime.gaia.worldFor(agentId);
  const memory = store.bind(agentId);
  const next = async (conversation, ...messages) => {
    assert.equal(replies.length, 0);
    replies.push(...messages);
    now += 31_000;
    const start = sentBodies.length;
    if (conversation === subject) await runtime.wake(agentId, subject);
    else {
      runtime.worldResidents.tick();
      await settle(runtime);
    }
    assert.equal(replies.length, 0);
    return sentBodies.slice(start);
  };

  runtime.worldResidents.wake(agentId, { kind: "fixture-owner-interaction" });
  await next(WORLD, { content: "World public baseline" });
  const worldSession = memory.state(WORLD).session.id;
  const worldPublic = readFileSync(backend.file(worldSession), "utf8");

  const subjectPreparation = await next(
    subject,
    {
      tool_calls: [
        toolCall("prepare", tool, {
          action: "prepare",
          requestId: mail.requestId,
        }),
      ],
    },
    { content: "Subject public baseline" },
  );
  const sourceCatalog = subjectPreparation[0].tools.find(
    ({ function: definition }) => definition.name === tool,
  );
  assert.doesNotMatch(
    JSON.stringify(sourceCatalog.function.parameters),
    /"text"/,
  );
  assert.equal(JSON.stringify(subjectPreparation).includes(mail.text), false);
  const subjectSession = memory.state(subject).session.id;
  const subjectPublic = readFileSync(backend.file(subjectSession), "utf8");

  const subjectSending = await next(
    subject,
    {
      content: "Derived subject confidential note",
      tool_calls: [toolCall("send-mail", tool, { action: "send", ...mail })],
    },
    { content: "Private draft complete" },
  );
  assert.ok(subjectSending.every(({ store }) => store === false));
  assert.match(
    JSON.stringify(subjectSending[0].messages),
    /待撰写.*first-commission/,
  );
  assert.ok(
    subjectSending[1].messages.some(
      ({ role, content }) => role === "tool" && content.includes("queued"),
    ),
  );
  assert.equal(memory.state(subject).session.id, subjectSession);
  assert.equal(
    readFileSync(backend.file(subjectSession), "utf8"),
    subjectPublic,
  );

  const worldReceiving = await next(
    WORLD,
    {
      content: "Derived world confidential note",
      tool_calls: [
        toolCall("blocked-copy", "gaia_say", {
          requestId: "forbidden",
          text: mail.text,
        }),
        toolCall("private-reply", tool, { action: "send", ...reply }),
      ],
    },
    { content: "Private acknowledgment complete" },
  );
  assert.ok(worldReceiving.every(({ store }) => store === false));
  assert.ok(JSON.stringify(worldReceiving[0].messages).includes(mail.text));
  assert.ok(
    worldReceiving[0].tools.every(({ function: definition }) =>
      [tool, "gaia_observe"].includes(definition.name),
    ),
  );
  assert.ok(
    worldReceiving[1].messages.some(
      ({ role, content }) =>
        role === "tool" && content.includes("RECALL_SOURCE_NOT_ALLOWED"),
    ),
  );
  assert.ok(
    worldReceiving[1].messages.some(
      ({ role, content }) => role === "tool" && content.includes("queued"),
    ),
  );
  assert.equal((await write(runtime, mail)).status, "received");
  assert.equal(memory.state(WORLD).session.id, worldSession);
  assert.equal(readFileSync(backend.file(worldSession), "utf8"), worldPublic);

  const subjectReceiving = await next(subject, {
    content: "Derived private acknowledgment",
  });
  assert.equal(subjectReceiving[0].store, false);
  assert.ok(JSON.stringify(subjectReceiving).includes(reply.text));
  assert.equal(memory.state(subject).session.id, subjectSession);
  assert.equal(
    readFileSync(backend.file(subjectSession), "utf8"),
    subjectPublic,
  );

  runtime.worldResidents.wake(agentId, { kind: "fixture-owner-interaction" });
  const worldNext = await next(
    WORLD,
    {
      tool_calls: [
        toolCall("ordinary", "gaia_say", {
          requestId: "fresh-public-reply",
          text: "Ordinary public reply",
        }),
      ],
    },
    { content: "Public world turn complete" },
  );
  const subjectNext = await next(subject, {
    content: "Continue public subject work",
  });
  assert.equal(memory.state(WORLD).session.id, worldSession);
  assert.equal(memory.state(subject).session.id, subjectSession);
  assert.match(JSON.stringify(worldNext), /World public baseline/);
  assert.match(JSON.stringify(subjectNext), /Subject public baseline/);
  for (const artifact of [
    JSON.stringify(worldNext),
    JSON.stringify(subjectNext),
    readFileSync(backend.file(worldSession), "utf8"),
    readFileSync(backend.file(subjectSession), "utf8"),
    JSON.stringify(store.db.prepare("SELECT body,payload FROM events").all()),
    JSON.stringify(
      store.db
        .prepare("SELECT value FROM runtime WHERE conversation IN (?,?)")
        .all(WORLD, subject),
    ),
  ])
    assert.doesNotMatch(
      artifact,
      /Private garden commission|Private resident acknowledgment|Derived (subject|world|private)|Private draft complete/,
    );
  assert.deepEqual(
    world.db
      .prepare("SELECT text FROM resident_speech ORDER BY event_seq")
      .all()
      .map(({ text }) => text),
    ["Ordinary public reply"],
  );
});

test("a Subject draft can individually reference a visible own work note and a same-generation world mailbox receipt", async (t) => {
  const cfg = policy();
  cfg.agents[0].subject.inboxEnabled = true;
  let noteId,
    mailed,
    prepareError,
    draftError,
    evidenceId,
    prepared = false;
  const privateInputs = [];
  const noteText = "主体备忘：" + "合成内容".repeat(95) + "菜地编号 M-483。";
  const mailText =
    "世界居民递话：" + "合成内容".repeat(95) + "水桶编号 W-287。";
  const { runtime, store } = fixture(t, {
    cfg,
    createDesktopHost: createDesktopRoomHost,
    run: async ({ conversation, prompt, callTool, privateMail }) => {
      if (privateMail) {
        privateInputs.push(prompt);
        if (!prompt.includes("transfer-note")) return;
        try {
          store.bind(agentId).identity.saveNote(
            {
              id: noteId,
              body: noteText.replace("M-483", "M-484"),
              evidence: [evidenceId],
              uncertainty: "编号等待复核。",
            },
            subject,
            runtime.now(),
          );
          await assert.rejects(
            callTool(tool, {
              action: "send",
              requestId: "transfer-note",
              text: "旧编号 M-483",
            }),
            /RECALL_SOURCE_NOT_ALLOWED/,
          );
        } catch (error) {
          draftError = error;
          throw error;
        }
        return;
      }
      if (conversation === WORLD && !mailed) {
        mailed = await callTool("subject_mail", {
          action: "send",
          requestId: "world-note-identifier",
          text: mailText,
        });
        return;
      }
      if (conversation !== subject || prepared) return;
      try {
        const preview = prompt
          .split("\n")
          .find((line) => line.startsWith("空闲时间素材："));
        assert.match(preview, /主体备忘：合成内容/);
        assert.doesNotMatch(preview, /菜地编号 M-483/);
        assert.match(prompt, /水桶编号 W-287/);
        for (const [requestId, sourceId] of [
          ["transfer-note", noteId],
          ["transfer-delivered-mail", mailed.id],
        ]) {
          assert.equal(
            (await callTool(tool, { action: "prepare", requestId, sourceId }))
              .status,
            "prepared",
          );
        }
      } catch (error) {
        prepareError = error;
        throw error;
      }
      prepared = true;
    },
  });
  runtime.initializeRuntime();
  const memory = store.bind(agentId);
  const evidence = memory.append({
    conversation: subject,
    kind: "subject.log",
    direction: "internal",
    body: "此前核对过主体自留花园记录。",
    payload: { summary: "此前核对过主体自留花园记录。" },
    dedupe: "verified-own-note-evidence",
  });
  evidenceId = evidence.id;
  noteId = memory.identity.saveNote(
    { body: noteText, evidence: [evidence.id], uncertainty: "编号等待复核。" },
    subject,
    runtime.now(),
  ).id;
  runtime.worldResidents.wake(agentId, { kind: "owner-pet" });
  runtime.worldResidents.tick();
  await settle(runtime);
  assert.ok(mailed?.id);
  if (!prepared) {
    await runtime.wake(agentId, subject);
    await settle(runtime);
  }
  if (prepareError) throw prepareError;
  assert.equal(prepared, true);
  for (let i = 0; i < 2 && privateInputs.length < 2; i++) {
    await runtime.wake(agentId, subject);
    await settle(runtime);
  }
  if (draftError) throw draftError;
  assert.equal(privateInputs.length, 2);
  assert.match(privateInputs[0], /菜地编号 M-483/);
  assert.doesNotMatch(privateInputs[0], /水桶编号 W-287/);
  assert.match(privateInputs[1], /水桶编号 W-287/);
  assert.doesNotMatch(privateInputs[1], /菜地编号 M-483/);
});
