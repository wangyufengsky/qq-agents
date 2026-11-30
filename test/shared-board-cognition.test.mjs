import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "../src/server.mjs";
import { listCognitions } from "../src/dream/store.mjs";
import { config, context, fixture } from "./helpers.mjs";

test("two roles can trace a shared invitation and keep their own evidence and judgments", async (t) => {
  const cfg = config(2);
  cfg.board.enabled = true;
  for (const role of cfg.agents) role.dream.enabled = true;
  const [a, b] = cfg.agents.map(({ id }) => id);
  const privateChat = "private:30000";
  const invitationBody = "周六上午在活动室画画，欢迎带自己的画材。";
  const privateTitle = "只在私聊思考的事";
  let operations,
    unread = [];
  const f = fixture(t, {
    cfg,
    run: async (p) => {
      for (const id of unread)
        await assert.rejects(
          p.callTool("memory_read", { id }),
          /DREAM_EVIDENCE_NOT_FOUND/,
        );
      for (const id of new Set(
        operations.flatMap(({ evidenceIds }) => evidenceIds),
      ))
        await p.callTool("memory_read", { id });
      await p.callTool("dream_cognition_submit", {
        schemaVersion: 1,
        operations,
        awakeningSummary: "",
        noChangesReason: null,
      });
    },
  });
  const token = randomBytes(32).toString("hex");
  const app = createServer({ runtime: f.runtime, token });
  const port = await app.listen();
  t.after(() => app.close());
  const request = (route, body) =>
    fetch("http://127.0.0.1:" + port + route, {
      ...(body && { method: "POST", body: JSON.stringify(body) }),
      headers: { "x-admin-token": token, "content-type": "application/json" },
    });
  const get = async (path, args) => {
    const res = await request(path + "?" + new URLSearchParams(args));
    assert.equal(res.status, 200);
    return res.json();
  };
  const call = (role, tool, params, conversation = "group:20000") =>
    f.runtime.callTool(context(f.runtime, role, conversation), tool, params);
  const lookup = (role, subject) =>
    listCognitions(f.store.db, role, {}).find(
      (row) => row.subject_key === subject,
    );
  const dream = async (role, changes, withheld = []) => {
    operations = changes;
    unread = withheld;
    const run = await f.runtime.dreams.run(role, { mode: "nap" });
    assert.equal(run.status, "COMMITTED", run.errorCode);
  };
  const add = (subjectKey, content, evidenceIds, scopeId = "global") => ({
    op: "ADD",
    scopeId,
    category: "reflection",
    subjectKey,
    content,
    epistemicStatus: "reported",
    importance: 0.5,
    confidence: 0.5,
    reason: "根据自己读到的记录形成。",
    evidenceIds,
  });
  const history = (role, row) =>
    get(`/api/dreams/cognitions/${row.id}/revisions`, { agentId: role });
  const dreamRef = (row) => `cognition:${row.id}:${row.version}`;
  const read = (role, row, scope) =>
    call(role, "dream_read", { id: dreamRef(row) }, scope);
  const boardRef = (entry) => ({ id: entry.id, type: "board" });
  const openRoot = (role, row, rootId) =>
    request(
      `/api/dreams/cognitions/${row.id}/evidence-root?` +
        new URLSearchParams({
          agentId: role,
          version: row.version,
          id: rootId,
        }),
    );

  const posted = await request("/api/board/post", {
    title: "周六画画邀请",
    body: invitationBody,
    requestId: "fixture-painting-invitation",
  });
  assert.equal(posted.status, 200);
  const invite = await posted.json();
  assert.equal(
    (await call(a, "board_read", { postId: invite.id })).post.body,
    invitationBody,
  );
  const restated = await call(a, "board_post", {
    title: "转述周六活动",
    body: "周六上午有画画活动，记得带画材。",
    restatesEntryId: invite.id,
  });
  const diary = await call(
    a,
    "diary_write",
    {
      title: privateTitle,
      body: "我想自己先画一张旧窗台。",
    },
    privateChat,
  );
  await dream(a, [
    add("painting:shared", "我想早点到，带水彩。", [invite.id]),
    add("painting:private", "我还想先画一张旧窗台。", [diary.id], privateChat),
  ]);
  const aShared = lookup(a, "painting:shared");
  const aPrivate = lookup(a, "painting:private");
  const aView = await read(a, aShared);
  assert.deepEqual(aView.evidenceLineage.groups, [
    { root: boardRef(invite), evidence: [boardRef(invite)] },
  ]);
  assert.deepEqual(
    (await history(a, aShared)).items[0].evidenceLineage,
    aView.evidenceLineage,
  );
  assert.equal(
    (await read(a, aPrivate, privateChat)).body,
    "我还想先画一张旧窗台。",
  );
  await assert.rejects(read(a, aPrivate), /RECALL_SOURCE_NOT_ALLOWED/);
  await assert.rejects(
    read(b, aPrivate, privateChat),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.equal(
    (
      await request(
        `/api/dreams/cognitions/${aPrivate.id}/revisions?agentId=${b}`,
      )
    ).status,
    404,
  );

  const partialThread = await call(b, "board_read", { postId: restated.id });
  assert.equal(partialThread.post.body, restated.body);
  assert.deepEqual(partialThread.post.restatement, { unavailable: true });
  assert.ok(!JSON.stringify(partialThread).includes(invite.id));
  await dream(
    b,
    [add("painting:heard", "听说周六上午可以画画。", [restated.id])],
    [invite.id, diary.id],
  );
  const heard = lookup(b, "painting:heard");
  const partial = await read(b, heard);
  assert.deepEqual(partial.evidenceLineage.unresolved, [boardRef(restated)]);
  assert.deepEqual(
    (await history(b, heard)).items[0].evidenceLineage,
    partial.evidenceLineage,
  );
  assert.equal((await openRoot(b, heard, invite.id)).status, 404);

  await call(b, "board_read", { postId: invite.id });
  const resolvedThread = await call(b, "board_read", { postId: restated.id });
  assert.deepEqual(resolvedThread.post.restatement, {
    entryId: invite.id,
    postId: invite.id,
  });
  const opinion = await call(b, "board_comment", {
    postId: restated.id,
    body: "我十一点才有空，想画速写。",
  });
  await dream(b, [
    add("painting:shared", "我十一点才有空，想带速写本。", [
      invite.id,
      restated.id,
      opinion.id,
    ]),
  ]);
  const bShared = lookup(b, "painting:shared");
  const bView = await read(b, bShared);
  assert.notEqual(bView.body, aView.body);
  assert.deepEqual(
    bView.evidenceIds.slice().sort(),
    [invite.id, restated.id, opinion.id].sort(),
  );
  assert.equal(bView.evidenceLineage.groups.length, 2);
  assert.deepEqual(
    new Set(
      bView.evidenceLineage.groups.find(({ root }) => root.id === invite.id)
        .evidence,
    ),
    new Set([boardRef(invite), boardRef(restated)]),
  );
  assert.deepEqual(
    bView.evidenceLineage.groups.find(({ root }) => root.id === opinion.id)
      .evidence,
    [boardRef(opinion)],
  );
  assert.deepEqual(
    (await history(b, bShared)).items[0].evidenceLineage,
    bView.evidenceLineage,
  );
  const opened = await openRoot(b, bShared, invite.id);
  assert.equal(opened.status, 200);
  assert.equal((await opened.json()).text, invitationBody);

  await dream(b, [
    {
      op: "REINFORCE",
      targetId: heard.id,
      expectedVersion: heard.version,
      reason: "看到了同一邀请的原文。",
      evidenceIds: [invite.id],
    },
  ]);
  assert.equal(lookup(b, "painting:heard").confidence, heard.confidence);
  assert.equal(lookup(b, "painting:heard").version, heard.version);

  const removed = await request("/api/board/remove", { id: invite.id });
  assert.equal(removed.status, 200);
  assert.equal((await openRoot(b, bShared, invite.id)).status, 404);
  const withdrawnThread = await call(b, "board_read", { postId: restated.id });
  assert.deepEqual(withdrawnThread.post.restatement, { unavailable: true });
  await assert.rejects(read(a, aShared), /RECALL_SOURCE_NOT_ALLOWED/);
  await assert.rejects(read(b, bShared), /RECALL_SOURCE_NOT_ALLOWED/);
  const remaining = await read(b, heard);
  assert.deepEqual(remaining.evidenceLineage.unresolved, [boardRef(restated)]);
  assert.ok(!JSON.stringify(remaining).includes(invite.id));
  assert.deepEqual(
    (await history(b, heard)).items[0].evidenceLineage,
    remaining.evidenceLineage,
  );
  assert.equal(
    (await get("/api/dreams/board-entry", { agentId: b, id: restated.id }))
      .body,
    restated.body,
  );
  assert.equal(
    (await read(a, aPrivate, privateChat)).body,
    "我还想先画一张旧窗台。",
  );
});
