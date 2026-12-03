import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { OpenAIBackend } from "../src/backends/openai.mjs";
import { WORLD } from "../src/core/world-scope.mjs";
import { PORCH } from "../src/gaia/resident-signals.mjs";
import { createDesktopRoomHost } from "../src/home/desktop-host.mjs";
import { config, fixture, settle } from "./helpers.mjs";

const SUBJECT = "@subject";
const agentId = "agent-0";
const mailTool = "desktop_role_mail_send";

function inputObjects(request) {
  const objects = [];
  const collect = (value) => {
    if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === "object") {
      objects.push(value);
      Object.values(value).forEach(collect);
    }
  };
  for (const { role, content } of request.messages) {
    if (role !== "user" || typeof content !== "string") continue;
    for (const line of content.split("\n")) {
      const start = line.search(/[[{]/);
      if (start < 0) continue;
      try {
        collect(JSON.parse(line.slice(start)));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
  }
  return objects;
}

const call = (id, args) => ({
  id,
  type: "function",
  function: { name: mailTool, arguments: JSON.stringify(args) },
});

for (const [sender, logNext] of [
  [WORLD, false],
  [SUBJECT, false],
  [SUBJECT, true],
]) {
  test(`a private draft copies an authorized source read by the real OpenAI adapter (${sender}${logNext ? " next" : ""})`, async (t) => {
    const recipient = sender === WORLD ? SUBJECT : WORLD;
    const label = sender === WORLD ? "取件号" : "菜地编号";
    const token = randomUUID().replaceAll("-", "").slice(0, 12);
    const filler = "合成文字".repeat(sender === WORLD ? 95 : 35);
    const sourceText = `${filler}${label}：${token}。请用私人嘱托带给同一角色的另一会话。`;
    const summary = logNext ? "核对了菜地" : sourceText;
    const next = logNext ? `请私人转告以下${label}：${token}` : "";
    const otherLog = "未选中日志的独立编号";
    const protectedNext = "受限日志的独立编号";
    const requestId = "source-based-draft-" + randomUUID();
    const expectedMail = (copied) => `私人抄录校对·${label}=${copied}`;
    const confidentialMarker = "私人抄录校对";
    const cfg = config(1);
    cfg.desktopHome.enabled = true;
    cfg.gaia.avatarRoles = [agentId];
    cfg.agents[0].subject.enabled = true;
    cfg.backends = [
      {
        id: "fixture",
        type: "openai",
        label: "Fixture",
        contextWindow: 128000,
        model: "fixture",
        baseUrl: "https://unreachable.example.test/v1/",
      },
    ];
    let now = Date.UTC(2026, 8, 2, 9);
    const { root, runtime, store } = fixture(t, {
      cfg,
      clock: () => new Date(now),
      createDesktopHost: createDesktopRoomHost,
    });
    const responses = [];
    const requests = [];
    let callbackError;
    const backend = new OpenAIBackend(
      runtime.config.backends[0],
      runtime.agent(agentId),
      {
        root,
        fetch: async (_url, init) => {
          try {
            const body = JSON.parse(init.body);
            requests.push(body);
            const next = responses.shift();
            assert.ok(next);
            const message = typeof next === "function" ? next(body) : next;
            return new Response(
              JSON.stringify({
                choices: [{ message }],
                usage: { prompt_tokens: 100, completion_tokens: 20 },
              }),
            );
          } catch (error) {
            callbackError = error;
            throw error;
          }
        },
      },
    );
    runtime.backends.set(agentId, backend);
    runtime.initializeRuntime();
    const world = runtime.gaia.worldFor(agentId);
    const memory = store.bind(agentId);
    const nextTurn = async (conversation, ...replies) => {
      assert.equal(responses.length, 0);
      responses.push(...replies);
      now += 31_000;
      const before = requests.length;
      if (conversation === SUBJECT) await runtime.wake(agentId, SUBJECT);
      else {
        runtime.worldResidents.tick();
        await settle(runtime);
      }
      if (callbackError) throw callbackError;
      assert.equal(responses.length, 0);
      return requests.slice(before);
    };

    let sourceId;
    if (sender === WORLD) {
      const walk = world
        .observe(agentId)
        .availableActions.find(
          ({ action, target }) => action === "move" && target === PORCH,
        );
      assert.ok(walk);
      world.act(agentId, { ...walk, requestId: randomUUID() });
      const host = runtime.desktopVisits;
      const client = randomUUID();
      const command = (action, data, options) =>
        host.command({ client, action, data }, options);
      const { connectionId, version } = command("sync", true, {
        worldDoorProtocol: 1,
      }).worldDoor;
      command("door-mode", { mode: "always", connectionId, version });
      const doorId = randomUUID();
      host.worldDoor.request(agentId, { requestId: doorId, kind: "enter" });
      assert.equal(
        command("world-door-confirm", {
          requestId: doorId,
          connectionId,
          version: version + 1,
        }).worldReceipt.status,
        "admitted",
      );
      const speech = command("send", {
        requestId: randomUUID(),
        connectionId,
        text: sourceText,
      }).worldReceipt;
      assert.equal(speech.placeId, "admin-room");
      sourceId = "heard:" + speech.eventSeq;
    } else {
      const logged = await runtime.withContext(agentId, SUBJECT, (ctx) =>
        runtime.callTool(ctx, "subject_log", {
          did: "reviewed",
          summary,
          next,
        }),
      );
      sourceId = logged.id;
      assert.ok(sourceId);
      if (logNext) {
        await runtime.withContext(agentId, SUBJECT, (ctx) =>
          runtime.callTool(ctx, "subject_log", {
            did: "reviewed",
            summary: otherLog,
          }),
        );
        memory.append({
          conversation: SUBJECT,
          kind: "subject.log",
          direction: "internal",
          body: protectedNext,
          payload: {
            did: "reviewed",
            summary: "受限日志",
            next: protectedNext,
            protectedOperations: true,
          },
          dedupe: "protected-next-decoy",
        });
        await nextTurn(sender, { content: "Continue ordinary garden work" });
      }
    }

    const prepared = await nextTurn(
      sender,
      (request) => {
        const input = inputObjects(request);
        const actual = input.find((item) =>
          sender === WORLD ? item.sourceId === sourceId : item.id === sourceId,
        );
        assert.equal(actual?.text ?? actual?.summary, summary);
        if (logNext) {
          assert.equal(actual?.next, next);
          assert.ok(input.some((item) => item.summary === otherLog));
        }
        const schema = request.tools.find(
          ({ function: tool }) => tool.name === mailTool,
        ).function.parameters;
        assert.equal(JSON.stringify(schema).includes('"text"'), false);
        return {
          tool_calls: [
            call("prepare", { action: "prepare", requestId, sourceId }),
          ],
        };
      },
      { content: "Ordinary source acknowledged" },
    );
    assert.ok(!JSON.stringify(prepared).includes(confidentialMarker));
    const preparationReceipt = prepared[1].messages.find(
      ({ tool_call_id }) => tool_call_id === "prepare",
    );
    assert.equal(JSON.parse(preparationReceipt.content).status, "prepared");
    const senderPublic = memory.state(sender).session.id;
    const senderBefore = readFileSync(backend.file(senderPublic), "utf8");

    let copied;
    const draft = await nextTurn(
      sender,
      (request) => {
        assert.equal(request.store, false);
        const record = inputObjects(request).find(
          (entry) =>
            entry.requestId === requestId &&
            entry.source?.sourceId === sourceId,
        );
        assert.ok(
          record,
          "private opening did not display the selected source",
        );
        assert.equal(
          record.source.text,
          logNext ? `${summary}\n下一步：${next}` : sourceText,
        );
        assert.ok(!JSON.stringify(request).includes(otherLog));
        assert.ok(!JSON.stringify(request).includes(protectedNext));
        copied = new RegExp(label + "：([a-f0-9]{12})").exec(
          record.source.text,
        )?.[1];
        assert.ok(
          copied,
          "private source does not include the original identifier",
        );
        return {
          content: "Private draft response " + confidentialMarker,
          tool_calls: [
            call("send", {
              action: "send",
              requestId,
              text: expectedMail(copied),
            }),
          ],
        };
      },
      { content: "Private draft done" },
    );
    assert.ok(draft.every(({ store }) => store === false));
    assert.equal(copied, token);
    assert.equal(
      readFileSync(backend.file(senderPublic), "utf8"),
      senderBefore,
    );
    const pending = runtime.desktopRoleMailbox.pending(agentId, recipient);
    assert.deepEqual(
      pending.map(({ requestId, text }) => ({ requestId, text })),
      [{ requestId, text: expectedMail(token) }],
    );

    const received = await nextTurn(recipient, (request) => {
      assert.equal(request.store, false);
      const incoming = inputObjects(request).find(
        (entry) => entry.requestId === requestId,
      );
      assert.equal(incoming?.text, expectedMail(token));
      return { content: "Private receipt " + confidentialMarker };
    });
    assert.equal(received.length, 1);
    assert.deepEqual(
      runtime.desktopRoleMailbox.pending(agentId, recipient),
      [],
    );
    assert.match(JSON.stringify(received), new RegExp(token));
    const receipt = await runtime.withContext(agentId, sender, (ctx) => {
      if (sender === WORLD)
        ctx.worldTurn = { world, presence: world.residentPresence(agentId) };
      return runtime.callTool(ctx, mailTool, { action: "status", requestId });
    });
    assert.equal(receipt.status, "received");

    for (const conversation of [sender, recipient]) {
      if (conversation === WORLD)
        runtime.worldResidents.wake(agentId, { kind: "fixture-public-wake" });
      const after = await nextTurn(conversation, {
        content: "Restore ordinary public context",
      });
      assert.ok(!JSON.stringify(after).includes(confidentialMarker));
      assert.ok(!JSON.stringify(after).includes("Private draft done"));
      const session = memory.state(conversation).session.id;
      const disk = readFileSync(backend.file(session), "utf8");
      assert.ok(!disk.includes(confidentialMarker));
      if (conversation === sender) assert.equal(session, senderPublic);
      else assert.ok(!disk.includes(token));
    }
    const speech = world.administratorRoom().messages;
    assert.deepEqual(
      speech.map(({ text }) => text),
      sender === WORLD ? [sourceText] : [],
    );
    assert.equal(
      store.db.prepare("SELECT count(*) AS n FROM deliveries").get().n,
      0,
    );
  });
}

test("private drafting offers only displayed source references and fences deleted sources", async (t) => {
  const cfg = config(2);
  cfg.gaia.avatarRoles = [agentId, "agent-1"];
  cfg.desktopHome.enabled = true;
  for (const agent of cfg.agents) agent.subject.enabled = true;
  let now = Date.UTC(2026, 8, 2, 9);
  let first, second, hidden, failure;
  let step = "select";
  const privateRequest = "draft-from-displayed-log";
  const samples = {
    first: "已核对菜地甲的合成编号",
    second: "已核对菜地乙的合成编号",
    hidden: "另一位角色的未呈现日记",
  };
  const { runtime, store } = fixture(t, {
    cfg,
    clock: () => new Date(now),
    createDesktopHost: createDesktopRoomHost,
    run: async ({ agent, conversation, prompt, callTool, privateMail }) => {
      if (agent.id !== agentId || conversation !== SUBJECT) return;
      try {
        if (step === "select") {
          assert.match(prompt, new RegExp(samples.first));
          assert.match(prompt, new RegExp(samples.second));
          assert.doesNotMatch(prompt, new RegExp(samples.hidden));
          const omitted = await callTool(mailTool, {
            action: "prepare",
            requestId: "ambiguous-selection",
          });
          assert.equal(omitted.status, "source-required");
          assert.deepEqual(
            new Set(omitted.choices.map(({ sourceId }) => sourceId)),
            new Set([first, second]),
          );
          assert.ok(
            omitted.choices.every(
              (choice) =>
                Object.keys(choice).sort().join(",") === "kind,sourceId",
            ),
          );
          const refused = await callTool(mailTool, {
            action: "prepare",
            requestId: "invalid-selection",
            sourceId: hidden,
          });
          assert.equal(refused.status, "source-unavailable");
          assert.ok(
            refused.choices.every(({ sourceId }) => sourceId !== hidden),
          );
          const selected = await callTool(mailTool, {
            action: "prepare",
            requestId: privateRequest,
            sourceId: first,
          });
          assert.equal(selected.status, "prepared");
        } else if (step === "deleted") {
          assert.equal(privateMail, true);
          assert.match(prompt, /"sourceUnavailable":true/);
          assert.doesNotMatch(prompt, new RegExp(samples.first));
          await assert.rejects(
            callTool(mailTool, {
              action: "send",
              requestId: privateRequest,
              text: "不能从已经删除的资料形成嘱托",
            }),
            /RECALL_SOURCE_NOT_ALLOWED/,
          );
        }
      } catch (error) {
        failure = error;
        throw error;
      }
    },
  });
  runtime.initializeRuntime();
  runtime.gaia.worldFor(agentId);
  const log = (id, summary) =>
    runtime.withContext(id, SUBJECT, (ctx) =>
      runtime.callTool(ctx, "subject_log", { did: "reviewed", summary }),
    );
  first = (await log(agentId, samples.first)).id;
  second = (await log(agentId, samples.second)).id;
  hidden = (await log("agent-1", samples.hidden)).id;
  const wake = async () => {
    now += 31_000;
    await runtime.wake(agentId, SUBJECT);
    if (failure) throw failure;
  };
  await wake();
  assert.equal(runtime.desktopRoleMailbox.pending(agentId, SUBJECT).length, 1);
  store.db
    .prepare(
      "DELETE FROM events WHERE agent_id=? AND id=? AND kind='subject.log'",
    )
    .run(agentId, first);
  step = "deleted";
  await wake();
  assert.deepEqual(runtime.desktopRoleMailbox.pending(agentId, WORLD), []);
});

test("a replacement resident cannot see a predecessor's prepared source", async (t) => {
  const cfg = config(1);
  cfg.gaia.avatarRoles = [agentId];
  cfg.desktopHome.enabled = true;
  cfg.agents[0].subject.enabled = true;
  let now = Date.UTC(2026, 8, 2, 9);
  let sourceId,
    replacement = false,
    checked = false,
    failure;
  const requestId = "draft-for-old-resident";
  const { runtime } = fixture(t, {
    cfg,
    clock: () => new Date(now),
    createDesktopHost: createDesktopRoomHost,
    run: async ({ prompt, callTool, privateMail }) => {
      try {
        assert.ok(!privateMail);
        if (replacement) {
          assert.doesNotMatch(prompt, new RegExp(requestId));
          checked = true;
          return;
        }
        const result = await callTool(mailTool, {
          action: "prepare",
          requestId,
          sourceId,
        });
        assert.equal(result.status, "prepared");
      } catch (error) {
        failure = error;
        throw error;
      }
    },
  });
  runtime.initializeRuntime();
  const world = runtime.gaia.worldFor(agentId);
  sourceId = (
    await runtime.withContext(agentId, SUBJECT, (ctx) =>
      runtime.callTool(ctx, "subject_log", {
        did: "reviewed",
        summary: "前一代角色核对了菜地编号",
      }),
    )
  ).id;
  await runtime.wake(agentId, SUBJECT);
  if (failure) throw failure;
  assert.equal(
    runtime.desktopRoleMailbox.pending(agentId, SUBJECT)[0]?.requestId,
    requestId,
  );
  world.bindAvatar(agentId, randomUUID());
  assert.deepEqual(runtime.desktopRoleMailbox.pending(agentId, SUBJECT), []);
  replacement = true;
  now += 31_000;
  await runtime.wake(agentId, SUBJECT);
  if (failure) throw failure;
  assert.equal(checked, true);
});
