import { withExportManifest } from "../src/memory/export-format.mjs";
import { draftScope } from "../src/core/draft-delivery.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { QQDraftStore } from "../src/memory/qq-drafts.mjs";
import { restoreExport } from "../src/memory/migrate.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  fixture,
  config,
  context,
  raw,
  sendReviewed,
  settle,
} from "./helpers.mjs";
import {
  inputDisposition,
  snapshotReviewInput,
} from "../src/core/input-review.mjs";
import { recoverDraftArchives } from "../src/core/draft-delivery.mjs";

test("entire burst exists before the first gateway submission", async (t) => {
  const cfg = config(1);
  cfg.agents[0].tools.push("qq_send_burst");
  const f = fixture(t, { cfg }),
    ctx = context(f.runtime),
    transport = f.runtime.transports.get("qq-0");
  const original = transport.send.bind(transport);
  transport.send = async (...args) => {
    const rows = f.store.db
      .prepare("SELECT value FROM qq_draft_items ORDER BY position")
      .all();
    assert.equal(rows.length, 3);
    assert.deepEqual(
      rows.map((r) => JSON.parse(r.value).text),
      ["one", "two", "three"],
    );
    return original(...args);
  };
  const result = await f.runtime.callTool(ctx, "qq_send_burst", {
    requestId: "draft-whole",
    messages: ["one", "two", "three"],
    gapMs: 0,
  });
  assert.equal(result.status, "sent");
  assert.equal(transport.sent.length, 3);
});

test("failed local archive after ACK never downgrades or resends", async (t) => {
  const f = fixture(t, { cfg: config(1) }),
    ctx = context(f.runtime),
    mem = f.store.bind("agent-0");
  const prototype = Object.getPrototypeOf(mem),
    append = prototype.append;
  let failedArchiveRequestId;
  const mocked = t.mock.method(prototype, "append", function (event) {
    if (event.kind === "message.sent" && event.body === "confirmed fixture") {
      failedArchiveRequestId = event.payload.requestId;
      throw Error("fixture archive fault");
    }
    return append.call(this, event);
  });
  const result = await f.runtime.callTool(ctx, "qq_send", {
    requestId: "draft-ack",
    text: "confirmed fixture",
  });
  assert.equal(result.status, "sent");
  assert.equal(result.archivePending, true);
  assert.equal(failedArchiveRequestId, result.requestId);
  assert.equal(mem.delivery(result.requestId).status, "sent");
  assert.equal(f.runtime.drafts.unarchived().length, 1);
  mocked.mock.restore();
  recoverDraftArchives(f.store, f.runtime.drafts);
  recoverDraftArchives(f.store, f.runtime.drafts);
  assert.equal(f.runtime.drafts.unarchived().length, 0);
  assert.equal(
    f.store.db
      .prepare("SELECT count(*) n FROM events WHERE agent_id=? AND dedupe=?")
      .get(ctx.agentId, `send:${result.requestId}:sent`).n,
    1,
  );
  assert.equal(f.runtime.transports.get("qq-0").sent.length, 1);
});

test("concurrent normal sends wait for tracked pending delivery", async (t) => {
  const f = fixture(t, { cfg: config(1) }),
    ctx = context(f.runtime),
    transport = f.runtime.transports.get("qq-0");
  const original = transport.send.bind(transport);
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  transport.send = async (...args) => {
    if (!transport.sent.length) await gate;
    return original(...args);
  };
  const first = f.runtime.callTool(ctx, "qq_send", {
    requestId: "draft-concurrent-a",
    text: "first fixture",
  });
  const second = f.runtime.callTool(ctx, "qq_send", {
    requestId: "draft-concurrent-b",
    text: "second fixture",
  });
  release();
  const results = await Promise.all([first, second]);
  assert(results.every((x) => x.status === "sent"));
  assert.equal(transport.sent.length, 2);
});

test("an old unlinked unknown receipt stays fenced without blocking new sends", async (t) => {
  const f = fixture(t, { cfg: config(1) }),
    ctx = context(f.runtime),
    transport = f.runtime.transports.get("qq-0");
  transport.failure = "fixture timeout";
  await assert.rejects(
    f.runtime.send(ctx, {
      requestId: "turn-failure:legacy-unknown",
      text: "uncertain fixture",
    }),
    /DELIVERY_UNKNOWN/,
  );
  assert.equal(
    f.store.db.prepare("SELECT count(*) n FROM qq_drafts").get().n,
    0,
  );
  transport.failure = null;
  await assert.rejects(
    f.runtime.send(ctx, {
      requestId: "turn-failure:legacy-unknown",
      text: "uncertain fixture",
    }),
    /DELIVERY_ALREADY_ATTEMPTED_UNKNOWN/,
  );
  assert.equal(
    (
      await f.runtime.callTool(ctx, "qq_send", {
        requestId: "copy-new-id",
        text: "different fixture",
      })
    ).status,
    "sent",
  );
  assert.equal(transport.sent.length, 2);
});

for (const linked of [false, true])
  test(`an unknown receipt does not block immediate follow-ups while fencing replay (linked=${linked})`, async (t) => {
    let reply;
    let sameTurn;
    const cfg = config(1);
    cfg.agents[0].behavior.maxOpenDraftsPerConversation = 1;
    const f = fixture(t, {
      cfg,
      run: async ({ callTool }) => {
        try {
          reply = await sendReviewed(
            (args) => callTool("qq_send", args),
            { requestId: "fresh-reply", text: "new answer" },
            (args) => callTool("qq_draft", args),
          );
        } catch (error) {
          reply = error;
        }
      },
    });
    const ctx = context(f.runtime);
    const transport = f.runtime.transports.get("qq-0");
    transport.failure = "fixture timeout";
    const original = {
      requestId: "old",
      ...(linked
        ? {
            segments: [
              { type: "text", text: "uncer" },
              { type: "text", text: "tain fixture" },
            ],
          }
        : { text: "uncertain fixture" }),
    };
    await assert.rejects(
      linked
        ? f.runtime.callTool(ctx, "qq_send", original)
        : f.runtime.send(ctx, original),
      /DELIVERY_UNKNOWN/,
    );
    const mem = f.store.bind("agent-0");
    const [{ requestId: oldRequestId }] = mem.unresolvedDeliveries().items;
    transport.failure = null;
    await assert.rejects(
      f.runtime.send(ctx, { ...original, requestId: oldRequestId }),
      /DELIVERY_ALREADY_ATTEMPTED_UNKNOWN/,
    );
    sameTurn = await f.runtime.send(ctx, {
      requestId: "no-new-input",
      text: "other",
    });
    assert.equal(sameTurn.status, "sent");
    await f.runtime.ingest(
      "qq-0",
      raw(21, { message: "new question", message_type: "group" }),
    );
    await settle(f.runtime);
    assert.equal(reply?.status, "sent", String(reply));
    assert.equal(mem.delivery(oldRequestId).status, "unknown");
    assert.equal(transport.sent.length, 3);
  });

test("a new context must explicitly review the saved draft even after seeing its complete opening", async (t) => {
  const cfg = config(1);
  cfg.agents[0].wake.participation = 0;
  const f = fixture(t, { cfg });
  const ctx = context(f.runtime);
  await f.runtime.ingest("qq-0", raw(1, { message: "条件已修改" }));
  const first = await f.runtime.callTool(ctx, "qq_send", {
    requestId: "draft-cross-turn",
    text: "等待核对的稿件",
  });
  assert.equal(first.actionResult, "not_sent");
  assert(first.preparation.token);
  f.runtime.abortContext(ctx, "test-ended");
  const next = context(f.runtime);
  await f.runtime.callTool(next, "conversation_read", {});
  next.openingReviewInput = new Map(next.presentedInput);
  assert.equal(next.openingReviewInput.size, 1);
  const input = {
    action: "continue",
    draftId: first.draft.draftId,
    expectedVersion: first.draft.version,
  };
  const prepared = await f.runtime.callTool(next, "qq_draft", input);
  assert.equal(prepared.actionResult, "not_sent");
  assert.notEqual(prepared.preparation.token, first.preparation.token);
  assert.equal(f.runtime.transports.get("qq-0").sent.length, 0);
  const sent = await f.runtime.callTool(next, "qq_draft", {
    ...input,
    inputReview: { token: prepared.preparation.token, decision: "continue" },
  });
  assert.equal(sent.status, "sent");
  assert.equal(f.runtime.transports.get("qq-0").sent.length, 1);
});

test("cancelling a burst during its gap leaves the remainder available without another attempt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cfg = config(1);
  cfg.agents[0].tools.push("qq_send_burst");
  const f = fixture(t, { cfg });
  const ctx = context(f.runtime);
  const p = f.runtime.callTool(ctx, "qq_send_burst", {
    requestId: "draft-cancel",
    messages: ["示例一", "示例二"],
    gapMs: 20000,
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.runtime.transports.get("qq-0").sent.length, 1);
  f.runtime.abortContext(ctx, "test-cancelled");
  const stopped = await p;
  assert.deepEqual(
    stopped.draft.items.map(({ status }) => status),
    ["sent", "unsubmitted"],
  );
  const fresh = context(f.runtime);
  const listed = await f.runtime.callTool(fresh, "qq_draft", {
    action: "list",
  });
  assert.equal(listed.items[0].draftId, stopped.draft.draftId);
  const ref = {
    draftId: stopped.draft.draftId,
    expectedVersion: stopped.draft.version,
  };
  const prepared = await f.runtime.callTool(fresh, "qq_draft", {
    ...ref,
    action: "prepare",
  });
  assert.equal(prepared.actionResult, "not_sent");
  const continued = await f.runtime.callTool(fresh, "qq_draft", {
    ...ref,
    action: "continue",
    inputReview: { token: prepared.preparation.token, decision: "continue" },
  });
  assert.equal(continued.status, "sent");
  assert.equal(f.runtime.transports.get("qq-0").sent.length, 2);
});

test("an unknown draft does not block other tools and reconciliation reuses its archive", async (t) => {
  const cfg = config(1);
  cfg.agents[0].tools.push("qq_send_poke");
  cfg.agents[0].wake.participation = 0;
  const f = fixture(t, { cfg });
  const ctx = context(f.runtime);
  const transport = f.runtime.transports.get("qq-0");
  await f.runtime.ingest("qq-0", raw(1));
  const initial = await f.runtime.callTool(ctx, "qq_send", {
    requestId: "draft-unknown",
    text: "不确定是否送达",
  });
  assert.equal(initial.preparation.state, "ready");
  transport.failure = "TIMEOUT";
  const failed = await f.runtime.callTool(ctx, "qq_draft", {
    action: "continue",
    draftId: initial.draft.draftId,
    expectedVersion: initial.draft.version,
    inputReview: { token: initial.preparation.token, decision: "continue" },
  });
  assert.equal(failed.actionResult, "unknown");
  assert.equal(failed.attemptedThisCall, true);
  transport.failure = null;
  transport.member = async () => ({ user_id: 30000 });
  transport.poke = async (conversation, userId) => {
    transport.sent.push({ conversation, poke: userId });
    return { confirmed: true };
  };
  assert.equal(failed.draft.items[0].status, "unknown");
  let poke;
  await f.runtime
    .callTool(ctx, "qq_send_poke", {
      requestId: "different-tool",
      userId: "30000",
    })
    .then(
      (result) => (poke = result),
      async (error) => {
        assert.equal(error.message, "INPUT_REVIEW_REQUIRED");
        await f.runtime.callTool(ctx, "conversation_read", {});
        poke = await f.runtime.callTool(ctx, "qq_send_poke", {
          requestId: "different-tool",
          userId: "30000",
          inputReview: { token: error.inputReview.token, decision: "continue" },
        });
      },
    );
  assert.equal(poke.actionConfirmed, true);
  const lookup = await f.runtime.callTool(ctx, "qq_delivery_status", {});
  assert.equal(lookup.items[0].status, "unknown");
  const attemptId = failed.draft.items[0].requestId;
  assert.equal(lookup.items[0].requestId, attemptId);
  const mem = f.store.bind("agent-0");
  mem.reconcileDelivery(attemptId, "sent");
  const read = await f.runtime.callTool(ctx, "qq_draft", {
    action: "read",
    draftId: failed.draft.draftId,
  });
  assert.equal(read.items[0].status, "sent");
  assert(read.items[0].recordId);
  assert.equal(f.runtime.drafts.unarchived().length, 0);
  assert.equal(transport.sent.length, 2);
  const confirmed = await sendReviewed(
    (args) => f.runtime.callTool(ctx, "qq_send", args),
    { requestId: "resolved-chat", text: "新的回复" },
    (args) => f.runtime.callTool(ctx, "qq_draft", args),
  );
  assert.equal(confirmed.status, "sent");
});

test("a role archive restores pending draft receipts conservatively and rejects broken associations", async (t) => {
  const f = fixture(t, { cfg: config(1) });
  const ctx = context(f.runtime);
  const scope = draftScope(f.runtime, ctx);
  const mem = f.store.bind(scope.agentId);
  const sent = await f.runtime.callTool(ctx, "qq_send", {
    requestId: "draft-import-sent",
    text: "归档成功",
  });
  const pending = f.runtime.drafts.stage(scope, {
    toolName: "qq_send",
    requestId: "draft-import-pending",
    items: [{ requestId: "draft-import-pending", input: { text: "保留未知" } }],
    value: {
      basis: {
        items: [
          {
            id: "fixture-event",
            seq: 1,
            kind: "message.received",
            version: "fixture-version",
          },
        ],
      },
    },
  }).draft;
  const pendingAttemptId = pending.items[0].requestId;
  f.store.transaction(() => {
    mem.reserveDelivery(pendingAttemptId, scope.conversation, {});
    f.runtime.drafts.bindDelivery(
      scope,
      { id: pending.id, revision: 1, position: 0 },
      pendingAttemptId,
    );
    mem.append({
      dedupe: `send:${pendingAttemptId}:pending`,
      connectionId: scope.connectionId,
      conversation: scope.conversation,
      senderId: scope.accountId,
      kind: "message.send-attempt",
      direction: "out",
      status: "pending",
      payload: { requestId: pendingAttemptId },
    });
  });
  const source = mem.export();
  const target = new MemoryStore(":memory:");
  t.after(() => target.close());
  target.bind("different-agent").append({
    dedupe: "other-event",
    conversation: scope.conversation,
    kind: "message.received",
  });
  restoreExport(target.bind(scope.agentId), source);
  const restored = new QQDraftStore(target);
  assert.deepEqual(restored.read(scope, pending.id).value.historicalBasis, [
    { id: "fixture-event", kind: "message.received" },
  ]);
  assert.equal(
    restored.read(scope, sent.draft.draftId).items[0].status,
    "sent",
  );
  assert.equal(restored.read(scope, pending.id).items[0].status, "unknown");
  assert.equal(
    target.bind(scope.agentId).delivery(pendingAttemptId).status,
    "unknown",
  );
  assert.throws(
    () => restored.assertEditable(scope, pending.id, 1),
    /QQ_DRAFT_IMPORTED/,
  );

  const broken = structuredClone(source);
  delete broken.tables.qq_draft_items;
  const invalid = new MemoryStore(":memory:");
  t.after(() => invalid.close());
  assert.throws(
    () => restoreExport(invalid.bind(scope.agentId), broken),
    /EXPORT_INTEGRITY_FAILED/,
  );
  broken.tables.qq_draft_items = [];
  assert.throws(
    () =>
      restoreExport(
        invalid.bind(scope.agentId),
        withExportManifest(broken, broken.tables),
      ),
    /QQ_DRAFT_INVALID/,
  );
  broken.tables.qq_draft_items = structuredClone(source.tables.qq_draft_items);
  const falseRecord = broken.tables.events.find(
    (row) => row.id === sent.recordId,
  );
  falseRecord.direction = "in";
  falseRecord.kind = "notice";
  falseRecord.message_id = "45678";
  assert.throws(
    () =>
      restoreExport(
        invalid.bind(scope.agentId),
        withExportManifest(broken, broken.tables),
      ),
    /QQ_DRAFT_ARCHIVE_MISMATCH/,
  );
});

for (const source of ["gateway", "administrator", "echo"]) {
  for (const failReview of [false, true])
    test(`confirmed delivery settles its frozen review through ${source}${failReview ? " despite a failed review projection" : ""}`, async (t) => {
      const cfg = config(1);
      Object.assign(cfg.agents[0].wake, {
        participation: 0,
        mentions: false,
        names: false,
      });
      const f = fixture(t, { cfg });
      const { runtime } = f;
      const ctx = context(runtime);
      const mem = f.store.bind(ctx.agentId);
      const transport = runtime.transports.get("qq-0");
      await runtime.ingest("qq-0", raw(901));
      const [input] = snapshotReviewInput(runtime, ctx).items;
      assert.ok(input);
      await runtime.callTool(ctx, "conversation_read", {});
      if (failReview)
        f.store.db.exec(`CREATE TEMP TRIGGER reject_delivery_review
        BEFORE UPDATE OF reviewed_deliveries ON input_versions
        BEGIN SELECT RAISE(ABORT, 'synthetic review fault'); END`);
      const text = "synthetic reply";
      if (source !== "gateway") transport.failure = "DELIVERY_UNCONFIRMED";
      const send = () =>
        sendReviewed(
          (args) => runtime.callTool(ctx, "qq_send", args),
          { requestId: "synthetic-review-reconcile", text },
          (args) => runtime.callTool(ctx, "qq_draft", args),
        );
      if (source === "gateway") {
        const receipt = await send();
        assert.equal(receipt.status, "sent");
        assert.equal(receipt.reviewRecorded, failReview ? false : undefined);
      } else
        await send().catch((error) =>
          assert.equal(error.message, "DELIVERY_UNKNOWN"),
        );
      const { request_id: requestId } = f.store.db
        .prepare("SELECT request_id FROM deliveries")
        .get();
      if (source !== "gateway") {
        assert.equal(mem.delivery(requestId).status, "unknown");
        assert.deepEqual(inputDisposition(runtime, ctx, input).deliveryIds, []);
        const receipt =
          source === "administrator"
            ? mem.reconcileDelivery(requestId, "sent", { messageId: "40001" })
            : mem.reconcileFromEcho({
                echoTime: Date.now(),
                connectionId: "qq-0",
                accountId: "10000",
                namespace: "onebot",
                conversation: ctx.conversation,
                text,
                segments: [{ type: "text", data: { text } }],
                messageId: "40001",
              });
        assert.equal(receipt.status, "sent");
        assert.equal(receipt.reviewRecorded, failReview ? false : undefined);
      }
      assert.equal(mem.delivery(requestId).status, "sent");
      assert.deepEqual(
        inputDisposition(runtime, ctx, input).deliveryIds,
        failReview ? [] : [requestId],
      );
      assert.equal(
        snapshotReviewInput(runtime, context(runtime)).items.length,
        failReview ? 1 : 0,
      );
      assert.equal(mem.delivery(requestId).message_id, "40001");
      assert.equal(transport.sent.length, 1);
    });
}
