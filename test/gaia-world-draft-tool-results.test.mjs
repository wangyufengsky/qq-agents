import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { OpenAIBackend } from "../src/backends/openai.mjs";
import { WORLD } from "../src/core/world-scope.mjs";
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

const call = (id, name, args) => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

const toolOutput = (request, id) =>
  JSON.parse(
    request.messages.find(({ tool_call_id }) => tool_call_id === id).content,
  );

for (const sourceTool of ["subject_log", "work_note", "work_notes"]) {
  test(`a subject can bind an actually delivered ${sourceTool} result before private drafting`, async (t) => {
    const token = randomUUID();
    const sourceText = `菜地编号：${token}`;
    const requestId = "draft-" + randomUUID();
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
        maxToolRounds: 8,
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
            callbackError ??= error;
            throw error;
          }
        },
      },
    );
    runtime.backends.set(agentId, backend);
    runtime.initializeRuntime();
    runtime.gaia.worldFor(agentId);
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

    const appendLog = (summary, protection = {}) =>
      memory.append({
        conversation: SUBJECT,
        dedupe: randomUUID(),
        kind: "subject.log",
        direction: "internal",
        status: "observed",
        body: summary,
        payload: { summary, ...protection },
      });
    const evidence = appendLog("记录菜地变化").id;
    const note = {
      body: sourceText,
      evidence: [evidence],
      uncertainty: "待验证",
    };
    const saved =
      sourceTool === "work_note"
        ? memory.identity.saveNote(
            { ...note, status: "completed" },
            SUBJECT,
            now,
          )
        : undefined;
    const prepare = (id, sourceId, key = requestId) =>
      call(id, mailTool, { action: "prepare", requestId: key, sourceId });

    let sourceId;
    let skippedId;
    let protectedId;
    const ordinary = await nextTurn(
      SUBJECT,
      () => {
        // This row was written after the opening and is not in this model request.
        skippedId = appendLog("未向模型呈现的编号").id;
        const results = [prepare("unseen", skippedId, "unseen-draft")];
        if (sourceTool === "subject_log")
          results.push(
            call("source", sourceTool, {
              did: "reviewed",
              summary: "检视菜地",
              next: sourceText,
            }),
          );
        if (sourceTool === "work_note")
          results.push(
            call("source", sourceTool, { ...note, id: saved.id }),
            prepare("early", saved.id, "early-draft"),
          );
        if (sourceTool === "work_notes") {
          memory.identity.saveNote(note, SUBJECT, now);
          results.push(call("source", sourceTool, {}));
        }
        const protectedNote = memory.identity.saveNote(
          { ...note, body: "随后撤权的材料", status: "completed" },
          SUBJECT,
          now,
        );
        protectedId = protectedNote.id;
        results.push(
          call("protected", "work_note", {
            ...note,
            id: protectedNote.id,
            body: protectedNote.body,
          }),
        );
        return { tool_calls: results };
      },
      (request) => {
        assert.equal(
          toolOutput(request, "unseen").status,
          "source-unavailable",
        );
        if (saved)
          assert.equal(
            toolOutput(request, "early").status,
            "source-unavailable",
          );
        const output = toolOutput(request, "source");
        const source = sourceTool === "work_notes" ? output.items[0] : output;
        assert.equal(source.next ?? source.body, sourceText);
        sourceId = source.id;
        assert.ok(sourceId);
        return { tool_calls: [prepare("prepare", sourceId)] };
      },
      (request) => {
        assert.equal(toolOutput(request, "prepare").status, "prepared");
        const protectedNote = toolOutput(request, "protected");
        assert.equal(protectedNote.body, "随后撤权的材料");
        assert.equal(protectedNote.id, protectedId);
        memory.identity.saveNote(
          { ...note, id: protectedId, body: protectedNote.body },
          SUBJECT,
          now,
          { protectedOperations: true },
        );
        return {
          tool_calls: [
            prepare("protected-prepare", protectedNote.id, "protected-draft"),
          ],
        };
      },
      (request) => {
        assert.equal(
          toolOutput(request, "protected-prepare").code,
          "HOME_SOURCE_DENIED",
        );
        return { content: "Ordinary preparation complete" };
      },
    );
    const prefix = "私人抄录·";
    assert.ok(!JSON.stringify(ordinary).includes(prefix));
    const draft = await nextTurn(
      SUBJECT,
      (request) => {
        assert.equal(request.store, false);
        const record = inputObjects(request).find(
          (entry) => entry.requestId === requestId,
        );
        assert.equal(record?.source.sourceId, sourceId);
        const copied = /菜地编号：([a-f0-9-]+)/.exec(record.source.text)?.[1];
        assert.ok(copied);
        return {
          tool_calls: [
            call("send", mailTool, {
              action: "send",
              requestId,
              text: prefix + copied,
            }),
          ],
        };
      },
      { content: "Private draft complete" },
    );
    assert.ok(draft.every(({ store }) => store === false));
    await nextTurn(WORLD, (request) => {
      assert.equal(request.store, false);
      const delivered = inputObjects(request).find(
        (entry) => entry.requestId === requestId,
      );
      assert.equal(delivered?.text, prefix + token);
      return { content: "Private receipt complete" };
    });
    assert.deepEqual(runtime.desktopRoleMailbox.pending(agentId, WORLD), []);
  });
}
