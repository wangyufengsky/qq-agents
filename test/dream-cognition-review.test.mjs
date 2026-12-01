import assert from "node:assert/strict";
import test from "node:test";
import { recallBoundary } from "../src/core/recall-boundary.mjs";
import { config, fixture } from "./helpers.mjs";

for (const mode of ["nap", "deep"])
  test(`${mode} can narrow a belief using a recorded correction and the old original`, async (t) => {
    const cfg = config(1);
    const role = cfg.agents[0];
    role.dream.enabled = true;
    const conversation = "group:20000";
    const priorReason = "根据当天的对话暂定。";
    const oldBelief = "对方平时不希望被主动联系。";
    const current = "昨天在赶稿，平时可以叫我。";
    const narrower = "昨天赶稿时不便打扰，平时可以主动联系。";
    let first, unrelated, diary, correction, correctionSource;
    const add = (subjectKey, content, sourceId) => ({
      op: "ADD",
      scopeId: conversation,
      category: "preference",
      subjectKey,
      content,
      epistemicStatus: "reported",
      evidenceIds: [sourceId],
      importance: 0.5,
      confidence: 0.7,
      reason: priorReason,
    });
    const patch = (operations) => ({
      schemaVersion: 1,
      operations,
      awakeningSummary: "",
      noChangesReason: null,
    });
    const { runtime, store } = fixture(t, {
      cfg,
      run: async ({
        instructions,
        prompt,
        tools,
        callTool,
        finalizeToolOutput,
      }) => {
        if (!correction)
          return callTool(
            "dream_cognition_submit",
            patch([
              add("fixture:contact", oldBelief, diary.id),
              add("fixture:cake", "对方喜欢蛋糕。", unrelated.id),
            ]),
          );
        assert.match(instructions, /correctionId.*缩小内容的适用范围/);
        assert.match(prompt, new RegExp(correction.id));
        const listing = tools.find(
          ({ name }) => name === "dream_cognition_list",
        );
        assert.equal(
          listing.inputSchema.properties.correctionId.type,
          "string",
        );
        assert.match(listing.description, /摘录/);
        const late = memory.corrections.put({
          ...correction,
          id: "late-after-snapshot",
        });
        await assert.rejects(
          callTool("dream_cognition_list", { correctionId: late.id }),
          /DREAM_EVIDENCE_NOT_FOUND/,
        );
        const ctx = [...runtime.capabilities.values()].find(
          ({ runtimeKind }) => runtimeKind === "dream-cognitive",
        );
        const staged = await runtime.callFunctionalTool(
          ctx,
          "dream_cognition_list",
          {
            correctionId: correction.id,
          },
        );
        const writePayload = store.db.prepare(
          "UPDATE events SET payload=? WHERE agent_id=? AND id=?",
        );
        writePayload.run('{"protectedOperations":true}', role.id, first.id);
        await assert.rejects(
          finalizeToolOutput(staged, {
            encode: (value) => {
              const text = JSON.stringify(value);
              return { wire: text, text };
            },
          }),
          /DREAM_EVIDENCE_NOT_FOUND/,
        );
        writePayload.run("{}", role.id, first.id);
        const review = await callTool("dream_cognition_list", {
          correctionId: correction.id,
        });
        assert.equal(review.items.length, 1);
        assert.deepEqual(review.correction.original, {
          id: correctionSource.id,
          text: current,
        });
        const [previous] = review.items;
        assert.equal(previous.content, oldBelief);
        assert.equal(previous.reason, priorReason);
        assert.equal(previous.confidence, 0.7);
        assert.equal(previous.importance, 0.5);
        assert.deepEqual(previous.evidenceIds, [diary.id]);
        assert.deepEqual(previous.originals, [
          {
            id: first.id,
            text: "今天有点忙。",
          },
        ]);

        await assert.rejects(
          callTool(
            "dream_cognition_submit",
            patch([
              {
                op: "UPDATE",
                targetId: previous.id,
                expectedVersion: previous.version,
                content: narrower,
                epistemicStatus: "reported",
                evidenceIds: [first.id],
                reason: "只看了旧原话摘录。",
              },
            ]),
          ),
          /DREAM_EVIDENCE_NOT_SHOWN/,
        );
        const revised = await callTool(
          "dream_cognition_submit",
          patch([
            {
              op: "UPDATE",
              targetId: previous.id,
              expectedVersion: previous.version,
              content: narrower,
              epistemicStatus: "reported",
              evidenceIds: [correction.id],
              reason: "原话只涉及当天，用户随后明确解释了适用范围。",
            },
          ]),
        );
        assert.equal(revised.status, "accepted");
      },
    });
    const memory = store.bind(role.id);
    const event = (dedupe, body) =>
      memory.append({ dedupe, conversation, kind: "message.received", body });
    first = event("busy", "今天有点忙。");
    unrelated = event("cake", "喜欢蛋糕。");
    diary = memory.diaryWrite({
      title: "当天的交流",
      body: "对方说忙，我推测不希望被叫到。",
      evidence: [first.id],
    });
    assert.equal((await runtime.dreams.run(role.id)).status, "COMMITTED");

    correctionSource = event("correction", current);
    correction = memory.corrections.create(
      {
        personId: "30000",
        kind: "clarification",
        scope: "昨天赶稿时",
        oldBelief,
        current,
        targets: [{ id: first.id, type: "event" }],
      },
      { ...correctionSource, conversation },
      recallBoundary(runtime, runtime.makeContext(role.id, conversation)),
      new Date(runtime.now()).toISOString(),
    );
    assert.ok(correction.targets.some(({ id }) => id === diary.id));
    assert.equal(
      (await runtime.dreams.run(role.id, { mode })).status,
      "COMMITTED",
    );
    const rows = store.db
      .prepare(
        "SELECT subject_key, content, version FROM cognitions WHERE agent_id=? ORDER BY subject_key",
      )
      .all(role.id);
    assert.deepEqual(
      rows.map(({ content, version }) => [content, version]),
      [
        ["对方喜欢蛋糕。", 1],
        [narrower, 2],
      ],
    );
  });
