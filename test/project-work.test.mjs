import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { ProjectWork } from "../src/core/project-work.mjs";
import { presentationVersion } from "../src/core/input-review.mjs";
import { recallBoundary } from "../src/core/recall-boundary.mjs";
import { prepareMessageImages } from "../src/core/message-images.mjs";
import { sourceClass } from "../src/core/outbound-policy.mjs";
import { toolAvailable } from "../src/tools/catalog.mjs";
import { FileStore } from "../src/tools/files.mjs";
import { fileTool, sendFile } from "../src/tools/file-tools.mjs";
import { semanticInputVersion } from "../src/memory/input-state.mjs";
import { withExport } from "../src/memory/export.mjs";
import { restoreExport } from "../src/memory/migrate.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import {
  nativeProjectWorkRunner,
  projectWorkResult,
} from "../src/backends/project-work-native.mjs";
import {
  DshProjectWork,
  stopDshProjectWork,
} from "../src/backends/project-work-dsh.mjs";
import {
  finalizeMcpOutput,
  toolOutputText,
} from "../src/backends/tool-output.mjs";
import { MediaAssetStore } from "../src/multimodal/asset-store.mjs";
import { AntigravityMedia } from "../src/backends/antigravity-media.mjs";
import { gif } from "./gif-fixture.mjs";
import { config, fixture } from "./helpers.mjs";

async function workFixture(t, run, options = {}) {
  const cfg = config(1);
  if (options.dsh) cfg.backends[0].type = "dsh";
  cfg.agents[0].files.enabled = true;
  cfg.agents[0].ownerIds = ["30000"];
  const { runtime, root } = fixture(t, { cfg, run: options.model });
  runtime.files = new FileStore(path.join(root, "files"));
  const runner = {
    signature: "test",
    run,
    quiesce: async () => true,
    ...options.runner,
  };
  const service = (runtime.projectWork = new ProjectWork(
    runtime,
    () => runner,
    options,
  ));
  const origin = service.consoleOrigin("agent-0");
  const identity = runtime.memory.bind(origin.agentId).identity;
  const project = identity.saveProject(
    { title: "时钟", why: "合成项目" },
    { now: runtime.now() },
  );
  service.setEnabled(origin, project.id, true, project.revision);
  const submit = (requestId, more = {}) =>
    service.submit(origin, {
      projectId: project.id,
      requestId,
      instruction: "写一份时钟",
      ...more,
    });
  const read = () => service.view(origin, project.id).latest;
  const settle = () => Promise.all([...runtime.work]);
  return {
    root,
    runtime,
    service,
    origin,
    identity,
    project,
    runner,
    submit,
    read,
    settle,
  };
}

test("work runs reuse only the matching origin and keep two artifact snapshots", async (t) => {
  const calls = [];
  const f = await workFixture(t, ({ cwd, session, reportCheck }) => {
    calls.push({ cwd, session });
    const text = session
      ? "<title>Night clock</title>"
      : "<title>Clock</title>";
    fs.writeFileSync(path.join(cwd, "clock.html"), text);
    reportCheck("html", 0);
    return {
      summary: "时钟已写好。",
      artifacts: ["clock.html"],
      session: "clock-session",
    };
  });
  const first = f.submit("first");
  assert.deepEqual(f.submit("first"), { ...first, repeat: true });
  assert.throws(
    () => f.submit("first", { instruction: "改另一件事" }),
    /PROJECT_WORK_REQUEST_CONFLICT/,
  );
  assert.throws(() => f.submit("busy"), /PROJECT_WORK_BUSY/);
  await f.settle();
  const v1 = f.read();
  assert.equal(v1.state, "done");
  assert.equal(v1.deliveryState, "registered");
  assert.deepEqual(v1.checks, [{ name: "html", exitCode: 0 }]);
  assert.deepEqual(v1.changes, ["clock.html"]);
  assert.equal(f.identity.project(f.project.id).steps[0].runId, first.workId);
  f.submit("second", { parentRunId: first.workId });
  await f.settle();
  const v2 = f.read();
  assert.deepEqual(
    calls.map(({ session }) => session),
    [undefined, "clock-session"],
  );
  assert.equal(calls[0].cwd, calls[1].cwd);
  assert.equal(v2.artifacts[0].version, 2);
  assert.notEqual(v2.artifacts[0].fileId, v1.artifacts[0].fileId);
  for (const [version, text] of [
    [v1, "Clock"],
    [v2, "Night clock"],
  ]) {
    const { meta, buffer } = f.runtime.files.read(
      f.origin.agentId,
      version.artifacts[0].fileId,
      2000,
    );
    assert.equal(buffer.toString(), `<title>${text}</title>`);
    assert.equal(sourceClass(f.runtime, f.origin, meta.fileId), "project-work");
    assert.ok(recallBoundary(f.runtime, f.origin).allowed(meta));
    assert.equal(
      recallBoundary(f.runtime, {
        agentId: f.origin.agentId,
        conversation: "private:30000",
      }).allowed(meta),
      false,
    );
  }
});

test("work registers safe named artifacts despite bad items and infers only mentioned changes", async (t) => {
  const f = await workFixture(t, ({ cwd, inputs, session }) => {
    if (session) {
      fs.writeFileSync(path.join(cwd, "report.html"), "second");
      fs.writeFileSync(path.join(cwd, "note.html"), "not for delivery");
      return projectWorkResult(
        "已生成 report.html。旧版 clock.html 保留。../note.html 仅作路径示例。",
        session,
      );
    }
    fs.writeFileSync(path.join(cwd, "clock.html"), "first");
    return projectWorkResult(
      "已完成 " +
        JSON.stringify({
          artifacts: [
            "../outside.html",
            null,
            inputs[0],
            "clock.html",
            "missing.html",
          ],
        }) +
        " 可交付。",
      "clock-session",
    );
  });
  const source = f.runtime.files.put(
    f.origin.agentId,
    Buffer.from("source file"),
    "source.txt",
    f.runtime.agent(f.origin.agentId).files,
  );
  const { workId } = f.submit("first", { inputs: [source.fileId] });
  await f.settle();
  const first = f.read();
  assert.deepEqual(
    first.artifacts.map(({ name }) => name),
    ["clock.html"],
  );
  assert.deepEqual(first.artifactFailures, [
    { item: 1, code: "FILE_PATH_DENIED" },
    { item: 2, code: "INVALID_FILE_NAME" },
    { item: 3, code: "FILE_PATH_DENIED" },
    { item: 5, code: "FILE_NOT_FOUND" },
  ]);
  f.submit("second", { parentRunId: workId });
  await f.settle();
  const second = f.read();
  assert.deepEqual(
    second.artifacts.map(({ name }) => name),
    ["report.html"],
  );
  assert.deepEqual(second.changes, ["note.html", "report.html"]);
});

test("a stopped run keeps files and rejects a late native result", async (t) => {
  const began = Promise.withResolvers(),
    delayed = Promise.withResolvers();
  const f = await workFixture(t, ({ cwd }) => {
    fs.writeFileSync(path.join(cwd, "clock.html"), "partial");
    began.resolve(cwd);
    return delayed.promise;
  });
  const { workId } = f.submit("first");
  const cwd = await began.promise;
  assert.equal(f.service.stop(f.origin, f.project.id, workId).stopping, true);
  await f.settle();
  delayed.resolve({ artifacts: ["clock.html"] });
  assert.equal(f.read().state, "stopped");
  assert.equal(f.read().artifacts.length, 0);
  assert.equal(
    fs.readFileSync(path.join(cwd, "clock.html"), "utf8"),
    "partial",
  );
  assert.equal(f.identity.project(f.project.id).steps.length, 0);
});

test("expiry stops the attempt and registers a distinct timeout result", async (t) => {
  const f = await workFixture(
    t,
    ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, "partial.html"), "unfinished clock");
      return new Promise(() => {});
    },
    { timeoutMs: 20 },
  );
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    const { workId } = f.submit("timeout");
    await f.settle();
    const run = f.service.store.get(f.origin.agentId, workId);
    assert.equal(run.state, "stopped");
    assert.match(run.summary, /超时/);
    assert.equal(run.deliveryState, "registered");
    assert.equal(run.artifacts.length, 0);
    assert.equal(
      fs.readFileSync(path.join(f.service.cwd(run), "partial.html"), "utf8"),
      "unfinished clock",
    );
  } finally {
    clearTimeout(keepAlive);
  }
});

test("restart marks work interrupted, never replays it, and clears the writer", async (t) => {
  for (const nativeSession of [undefined, "session-fixture"]) {
    await t.test(
      nativeSession ? "local DSH session" : "legacy record",
      async (t) => {
        const stopped = [];
        let executions = 0;
        const runner = {
          signature: "dsh-fixture",
          async run() {
            executions++;
            return { summary: "执行完成" };
          },
          async quiesce() {},
          async recover(session) {
            stopped.push(session);
          },
        };
        const f = await workFixture(t, runner.run, { runner, dsh: true });
        const { agentId } = f.origin;
        const { signature } = f.service.backend(agentId);
        const workId = randomUUID();
        const { run } = f.service.store.admit({
          workId,
          projectId: f.project.id,
          agentId,
          origin: f.origin,
          originKey: f.service.key(f.origin),
          requestId: "before-crash",
          requestHash: "fixture",
          configSignature: signature,
          backend: "dsh",
          attempt: 1,
          createdAt: f.runtime.now(),
          state: "queued",
          deliveryState: "none",
          readSet: [],
          inputReceipts: [],
        });
        assert.ok(
          f.service.store.update(
            { ...run, state: "running", nativeSession },
            { from: "queued", occupied: true },
          ),
        );
        const restarted = new ProjectWork(f.runtime, () => runner);
        await restarted.recover();
        const recovered = restarted.store.get(agentId, workId);
        assert.equal(recovered.occupied, false);
        assert.equal(recovered.state, "interrupted");
        assert.equal(executions, 0);
        assert.deepEqual(stopped, nativeSession ? [nativeSession] : []);
        const other = f.identity.saveProject(
          { title: "新项目", why: "测试角色占用" },
          { now: f.runtime.now() },
        );
        const origin = restarted.consoleOrigin(agentId);
        restarted.setEnabled(origin, other.id, true, other.revision);
        const submit = () =>
          restarted.submit(origin, {
            projectId: other.id,
            instruction: "继续另一项工作",
            requestId: "after-crash",
          });
        const next = submit();
        await f.settle();
        assert.equal(restarted.store.get(agentId, next.workId).state, "done");
        assert.equal(executions, 1);
      },
    );
  }
});

test("a rejected native resume falls back only before input admission", async (t) => {
  const calls = [];
  const f = await workFixture(t, ({ cwd, session }) => {
    calls.push({ cwd, session });
    if (session)
      throw Object.assign(Error("resume failed"), {
        code: "PROJECT_WORK_RESUME_REJECTED",
        inputSubmitted: false,
      });
    return { session: "known-session" };
  });
  const { workId } = f.submit("first");
  await f.settle();
  f.submit("next", { parentRunId: workId });
  await f.settle();
  assert.deepEqual(
    calls.map(({ session }) => session),
    [undefined, "known-session", undefined],
  );
  assert.equal(new Set(calls.map(({ cwd }) => cwd)).size, 1);
  assert.equal(f.read().resetSession, true);
});

test("a busy DSH resume cannot dispatch a replacement into the old workspace before it is idle", async (t) => {
  for (const outcome of ["idle", "cancel failed", "still busy"]) {
    await t.test(outcome, async (t) => {
      const sessions = new Map();
      const prompts = [];
      const cancellations = [];
      const ok = (value) => ({ result: { ok: true, value } });
      let busySession;
      const runner = nativeProjectWorkRunner("dsh-resume-fixture", (cwd) => {
        const prompt = Promise.withResolvers();
        let followed;
        return new DshProjectWork(
          {
            workspace: {
              create: async () => ok({ workspace: { workspaceId: "work" } }),
            },
            sessions: {
              async create({ sessionId }) {
                sessions.set(sessionId, cwd);
                return ok({ sessionId });
              },
              async prompt(args) {
                prompts.push({ sessionId: args.sessionId, cwd });
                prompt.resolve(args.content);
                return ok({ accepted: true });
              },
            },
            events: {
              follow: (id) => (followed = id),
              forget() {},
              async *mux(_args, signal) {
                const busy = followed === busySession;
                const frame = (type, fields) => ({
                  payload: { type, sessionId: followed, ...fields },
                });
                yield frame("session/snapshot", {
                  snapshot: {
                    header: {
                      id: followed,
                      cwd: sessions.get(followed),
                      agentPreset: "standard",
                    },
                    records: busy ? [{ event: { type: "turn/start" } }] : [],
                    projections: {
                      values: {
                        inbox: {
                          "next-turn": busy ? ["queued"] : [],
                          "next-step": [],
                        },
                      },
                    },
                  },
                });
                if (busy || signal.aborted) return;
                const content = await prompt.promise;
                const event = (type, data) =>
                  frame("session/event", {
                    event: { type, data: { turn: 1, ...data } },
                  });
                yield event("turn/start", {});
                yield event("user/message", {
                  source: { kind: "user" },
                  content,
                });
                yield event("assistant/message", {
                  message: {
                    content: [
                      {
                        type: "text",
                        text: '{"summary":"完成","artifacts":[]}',
                      },
                    ],
                  },
                });
                yield event("turn/end", { reason: { kind: "completed" } });
              },
            },
            async stopSessionWork(id, { signal }) {
              signal.throwIfAborted();
              cancellations.push(id);
              if (outcome === "cancel failed")
                throw Error("PROVIDER_UNAVAILABLE");
              if (outcome === "idle") busySession = undefined;
              return { removed: 1 };
            },
          },
          cwd,
        );
      });
      const f = await workFixture(t, runner.run, { runner, dsh: true });
      const first = f.submit("first");
      await f.settle();
      const [original] = prompts;
      assert.equal(f.read().state, "done");
      busySession = original.sessionId;

      const resumed = f.submit("resume", { parentRunId: first.workId });
      await f.settle();
      assert.deepEqual(cancellations, [original.sessionId]);
      if (outcome === "idle") {
        assert.equal(f.read().state, "done");
        assert.equal(f.read().resetSession, true);
        assert.equal(prompts.length, 2);
        assert.notEqual(prompts[1].sessionId, original.sessionId);
        assert.equal(prompts[1].cwd, original.cwd);
      } else {
        assert.deepEqual(prompts, [original]);
        assert.equal(f.read().state, "interrupted");
        assert.equal(f.read().canStop, true);
        const record = f.service.store.get(f.origin.agentId, resumed.workId);
        assert.equal(record.nativeSession, original.sessionId);
        f.submit("continue", { parentRunId: resumed.workId });
        await f.settle();
        assert.equal(f.read().state, "done");
        assert.equal(prompts.length, 2);
        assert.notEqual(prompts[1].cwd, original.cwd);
      }
    });
  }
});

test("artifact snapshots reject traversal, symlinks, hard links, sensitive names and size", async (t) => {
  const { root, runtime } = await workFixture(t, () => {});
  const cwd = path.join(root, "work"),
    outside = path.join(root, "outside");
  fs.mkdirSync(cwd);
  fs.writeFileSync(outside, "sentinel");
  fs.writeFileSync(path.join(cwd, "credentials.json"), "fixture");
  fs.writeFileSync(path.join(cwd, "clock.html"), "clock");
  fs.linkSync(outside, path.join(cwd, "hard-link"));
  const denied = [
    outside,
    "../outside",
    "./clock.html",
    "hard-link",
    "credentials.json",
  ];
  try {
    fs.symlinkSync(outside, path.join(cwd, "symlink"), "file");
    denied.push("symlink");
  } catch (error) {
    if (process.platform !== "win32" || error.code !== "EPERM") throw error;
  }
  for (const name of denied)
    assert.throws(
      () => runtime.files.snapshot(cwd, name, 50),
      /FILE_PATH_DENIED/,
    );
  assert.throws(
    () => runtime.files.snapshot(cwd, "clock.html", 4),
    /FILE_TOO_LARGE/,
  );
});

test("project work has no ordinary or protected bridge tools", async (t) => {
  const { runtime } = await workFixture(t, () => {});
  const role = runtime.agent("agent-0");
  role.operations.enabled = true;
  for (const name of [
    "board_read",
    "ops_run",
    "protected_work_submit",
    "file_read",
    "qq_send_file",
  ])
    assert.equal(
      toolAvailable(role, name, "@project-work:fixture", runtime.config),
      false,
    );
  assert.equal(
    toolAvailable(
      role,
      "protected_work_submit",
      "@work:fixture",
      runtime.config,
    ),
    true,
  );
  assert.equal(
    sourceClass(runtime, { agentId: role.id }, "@project-work:fixture"),
    "project-work",
  );
});

test("an archived owner private request registers one result only in its own inbox", async (t) => {
  const f = await workFixture(t, ({ cwd }) => {
    fs.writeFileSync(path.join(cwd, "clock.html"), "owner clock");
    return { artifacts: ["clock.html"] };
  });
  const agentId = f.origin.agentId;
  const memory = f.runtime.memory.bind(agentId);
  f.runtime.conversations.request = () => ({ queued: true });
  const archived = memory.append({
    conversation: "private:30000",
    connectionId: "qq-0",
    kind: "message.received",
    direction: "in",
    status: "observed",
    origin: "live",
    body: "写时钟",
    senderId: "30000",
    messageId: "90000",
    dedupe: "fixture-owner-work",
    payload: {
      trustedInput: true,
      accountId: "10000",
      messageNamespace: "onebot",
    },
  });
  const owner = f.runtime.makeContext(agentId, "private:30000");
  const row = memory.db
    .prepare("SELECT * FROM events WHERE id=?")
    .get(archived.id);
  owner.requestEvents = new Set([archived.id]);
  owner.requestVersions = new Map([[archived.id, semanticInputVersion(row)]]);
  const another = memory.append({
    conversation: "private:30000",
    connectionId: "qq-0",
    kind: "message.received",
    direction: "in",
    status: "observed",
    origin: "live",
    body: "做成网页",
    senderId: "30000",
    messageId: "90001",
    dedupe: "fixture-owner-work-second",
    payload: {
      trustedInput: true,
      accountId: "10000",
      messageNamespace: "onebot",
    },
  });
  assert.throws(
    () => f.service.qqOrigin(owner, archived.id, [another.id]),
    /PROJECT_WORK_DENIED/,
  );
  const secondRow = memory.db
    .prepare("SELECT * FROM events WHERE id=?")
    .get(another.id);
  owner.requestEvents.add(another.id);
  owner.requestVersions.set(another.id, semanticInputVersion(secondRow));
  const origin = f.service.qqOrigin(owner, archived.id, [another.id]);
  const source = f.runtime.files.put(
    agentId,
    Buffer.from("input fixture"),
    "input.txt",
    f.runtime.agent(agentId).files,
  );
  const { workId } = f.service.submit(origin, {
    projectId: f.project.id,
    requestId: "owner-work",
    instruction: "制作单页 HTML 时钟",
    inputs: [source.fileId],
  });
  await f.settle();
  const run = f.service.store.get(agentId, workId);
  assert.deepEqual(
    run.readSet.flatMap(({ eventId }) => (eventId ? [eventId] : [])),
    [archived.id, another.id],
  );
  f.service.registerResult({ ...run, deliveryState: "pending" });
  assert.deepEqual(memory.state(owner.conversation).projectWorkInbox, [workId]);
  const [result] = f.service.inbox(owner);
  assert.equal(result.id, workId);
  assert.equal(result.artifacts.length, 1);
  assert.equal(f.service.view(f.origin, f.project.id).latest, null);
  assert.throws(
    () => f.service.stop(f.origin, f.project.id, workId),
    /PROJECT_WORK_DENIED/,
  );
  const meta = f.runtime.files.metadata(agentId, result.artifacts[0].fileId);
  assert.equal(recallBoundary(f.runtime, owner).allowed(meta), true);
  assert.equal(recallBoundary(f.runtime, f.origin).allowed(meta), false);
  fs.writeFileSync(
    path.join(f.runtime.files.dir(agentId), source.fileId + ".blocked"),
    "fixture",
  );
  assert.deepEqual(f.service.inbox(owner), []);
  assert.equal(recallBoundary(f.runtime, owner).allowed(meta), false);
  f.service.acknowledge(owner, [workId]);
  assert.deepEqual(f.service.inbox(owner), []);
  f.runtime.agent(agentId).ownerIds = [];
  assert.equal(recallBoundary(f.runtime, owner).allowed(meta), false);
});

test("owner QQ work separates restored protection from actual long-chat dependencies", async (t) => {
  let executions = 0;
  const { runtime, service, project, settle } = await workFixture(
    t,
    ({ cwd }) => {
      executions++;
      fs.writeFileSync(path.join(cwd, "report.txt"), "project result");
      return { artifacts: ["report.txt"] };
    },
  );
  const agentId = "agent-0";
  const conversation = "private:30000";
  const memory = runtime.memory.bind(agentId);
  const appendEvidence = (dedupe, payload, body = "报告素材") =>
    memory.append({
      conversation,
      kind: "fixture.evidence",
      dedupe,
      payload,
      body,
    });
  const previous = runtime.makeContext(agentId, conversation);
  const historyIds = Array.from(
    { length: 120 },
    (_, i) =>
      appendEvidence(
        `fixture-project-normal-${i}`,
        {},
        i === 1 || i === 2 ? "无关旧消息" : "报告素材",
      ).id,
  );
  previous.privateRead.add("context:" + conversation);
  for (const id of historyIds) previous.privateRead.add(id);
  previous.persistTaint();
  const [earliestId, unrelatedId, laterUnrelatedId] = historyIds;
  const recall = memory.db.prepare(
    "UPDATE events SET status='recalled' WHERE id=?",
  );
  recall.run(unrelatedId);
  runtime.conversations.request = () => ({ queued: true });
  const ownerMessage = {
    conversation,
    connectionId: "qq-0",
    kind: "message.received",
    direction: "in",
    status: "observed",
    origin: "live",
    senderId: "30000",
  };
  const replySource = memory.append({
    ...ownerMessage,
    body: "按单页排版",
    messageId: "90001",
    dedupe: "fixture-project-old-quote",
    payload: { trustedInput: true, accountId: "10000" },
  });
  memory.setState(conversation, {
    ...memory.state(conversation),
    readThroughSeq: replySource.seq,
  });
  const request = memory.append({
    ...ownerMessage,
    body: "整理一份报告",
    messageId: "90002",
    dedupe: "fixture-project-source-request",
    payload: {
      trustedInput: true,
      accountId: "10000",
      segments: [{ type: "reply", data: { id: "90001" } }],
    },
  });
  const event = memory.db.prepare("SELECT * FROM events WHERE id=?");
  const makeContext = () => {
    const ctx = runtime.makeContext(agentId, conversation);
    ctx.allowedTools = ["memory_read", "memory_search", "project_work"];
    ctx.requestEvents.add(request.id);
    ctx.requestVersions = new Map([
      [request.id, semanticInputVersion(event.get(request.id))],
    ]);
    ctx.openingReviewInput = new Map([
      [replySource.id, presentationVersion(runtime, ctx, replySource.id)],
      [request.id, presentationVersion(runtime, ctx, request.id)],
    ]);
    return ctx;
  };
  const operations = appendEvidence("fixture-project-operations", {
    protectedOperations: true,
  });
  const quoted = appendEvidence("fixture-project-quote", {
    app: { source: { eventId: operations.id } },
  });
  const call = (ctx, args) =>
    runtime.callTool(ctx, "project_work", {
      projectId: project.id,
      sourceEventId: request.id,
      ...args,
    });
  const submit = (ctx) =>
    call(ctx, {
      action: "submit",
      requestId: "fixture-project",
      instruction: "写报告",
    });
  const cleanState = memory.state(conversation);
  for (const marker of [
    "operations-result:fixture",
    "github-private:fixture-owner/fixture-repo",
    quoted.id,
  ]) {
    const prior = makeContext();
    prior.privateRead.add(marker);
    prior.persistTaint();
    const restored = makeContext();
    assert.ok(restored.privateRead.has(marker));
    await assert.rejects(submit(restored), /RECALL_SOURCE_NOT_ALLOWED/);
    assert.equal((await call(restored, { action: "status" })).latest, null);
    memory.setState(conversation, cleanState);
  }
  await settle();
  assert.equal(executions, 0);

  const ctx = makeContext();
  assert.deepEqual(
    [...ctx.privateRead],
    ["context:" + conversation, ...historyIds],
  );
  const read = await runtime.callTool(ctx, "memory_read", { id: earliestId });
  assert.equal(JSON.parse(read.chunk).body, "报告素材");
  let search = { conversation, query: "报告素材", type: "event", limit: 50 };
  while (search) {
    const page = await runtime.callTool(ctx, "memory_search", search);
    search = page.continueWith?.arguments;
  }
  const { workId } = await submit(ctx);
  await settle();
  assert.equal(executions, 1);
  const [
    {
      artifacts: [artifact],
    },
  ] = service.inbox(ctx);
  const meta = runtime.files.metadata(agentId, artifact.fileId);
  const [delivery] = service.store.deliveries(agentId, artifact.fileId);
  const run = service.store.get(agentId, workId);
  assert.deepEqual(
    new Set(run.contextEventIds),
    new Set([earliestId, ...historyIds.slice(3), replySource.id]),
  );
  assert.deepEqual(run.readSet, [{ conversation, eventId: request.id }]);
  assert.deepEqual(meta.sources, [
    { conversation, eventId: request.id },
    { kind: "project-work", runId: workId },
  ]);
  assert.equal(delivery.runId, workId);
  assert.equal(delivery.sources, undefined);
  assert.equal(
    (await fileTool(runtime, ctx, "file_read", artifact)).contentRead,
    true,
  );

  const sends = [];
  runtime.transports.get("qq-0").sendFile = async (target, data, name) => {
    sends.push({ target, text: data.toString(), name });
    return { confirmed: true, fileId: "fixture-file" };
  };
  const send = (requestId) =>
    sendFile(runtime, ctx, { ...artifact, requestId });
  await send("fixture-send");
  assert.deepEqual(sends, [
    { target: conversation, text: "project result", name: "report.txt" },
  ]);

  recall.run(laterUnrelatedId);
  assert.deepEqual(
    service.inbox(ctx).map(({ id }) => id),
    [workId],
  );
  memory.append({
    conversation,
    kind: "action.confirmed",
    status: "confirmed",
    dedupe: "fixture-project-source-recalled",
    payload: { actionKind: "recall", recalledEventId: earliestId },
  });
  assert.deepEqual(service.inbox(ctx), []);
  await assert.rejects(
    fileTool(runtime, ctx, "file_read", artifact),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.throws(
    () => send("fixture-send-after-recall"),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.equal(sends.length, 1);
});

for (const source of [
  "scene neighbor",
  "scene quote",
  "QQ image",
  "automatic image",
  "ACP image",
  "QQ attachment text",
]) {
  test(`owner project work inherits the displayed ${source} and rechecks its recall`, async (t) => {
    const { runtime, root, service, project, settle } = await workFixture(
      t,
      ({ cwd }) => {
        fs.writeFileSync(path.join(cwd, "report.txt"), "fixture result");
        return { artifacts: ["report.txt"] };
      },
    );
    const agentId = "agent-0";
    const conversation = "private:30000";
    const memory = runtime.memory.bind(agentId);
    runtime.conversations.request = () => ({ queued: true });
    runtime
      .agent(agentId)
      .tools.push("qq_image_read", "memory_related", "file_read");
    const append = (
      messageId,
      body,
      occurredAt,
      segments = [],
      scope = conversation,
    ) =>
      memory.append({
        conversation: scope,
        connectionId: "qq-0",
        kind: "message.received",
        direction: "in",
        status: "observed",
        origin: "live",
        body,
        occurredAt,
        senderId: "30000",
        messageId,
        dedupe: `display-fixture-${messageId}`,
        payload: {
          trustedInput: true,
          accountId: "10000",
          segments,
          timeKnown: true,
        },
      });
    const quote = append("41", "旧引用正文", "2026-01-01T00:00:00Z");
    const withdrawnBody = "夹具已撤回的原文不应出现在工具输出";
    const withdrawn = append("47", withdrawnBody, "2026-01-01T00:00:05Z", [
      { type: "reply", data: { id: "41" } },
    ]);
    const protectedNeighbor = append(
      "48",
      "夹具受保护相邻记录",
      "2026-01-01T00:00:07Z",
    );
    memory.db
      .prepare("UPDATE events SET payload=? WHERE id=?")
      .run(
        JSON.stringify({ protectedOperations: true, timeKnown: true }),
        protectedNeighbor.id,
      );
    const neighbor = append("42", "相邻旧正文", "2026-01-02T00:00:00Z");
    const anchor = append("43", "查询定位词", "2026-01-02T00:00:05Z", [
      { type: "reply", data: { id: "41" } },
      { type: "reply", data: { id: "47" } },
    ]);
    memory.append({
      conversation,
      connectionId: "qq-0",
      kind: "message.recalled",
      direction: "in",
      status: "observed",
      origin: "live",
      dedupe: "display-fixture-withdrawn",
      payload: {
        trustedInput: true,
        raw: { notice_type: "friend_recall", message_id: "47" },
      },
    });
    const imageSegment = [
      { type: "image", data: { url: "https://example.com/fixture.gif" } },
    ];
    const image = append("44", "旧图片", "2026-01-03T00:00:00Z", imageSegment);
    const foreignImage = append(
      "45",
      "外会话图片",
      "2026-01-03T00:00:00Z",
      imageSegment,
      "group:20000",
    );
    append("49", "外会话定位词", "2026-01-03T00:00:05Z", [], "group:20000");
    if (source !== "automatic image")
      memory.setState(conversation, { readThroughSeq: image.seq });
    const owner = append("46", "整理一份报告", "2026-01-04T00:00:00Z");
    const ctx = runtime.makeContext(agentId, conversation);
    const row = memory.db
      .prepare("SELECT * FROM events WHERE id=?")
      .get(owner.id);
    ctx.requestEvents.add(owner.id);
    ctx.requestVersions = new Map([[owner.id, semanticInputVersion(row)]]);
    const read = (name, args, options) =>
      runtime.callTool(ctx, name, args, options);
    let recalled;
    if (source.endsWith("image"))
      runtime.media = new MediaAssetStore(path.join(root, "media"), {
        fetchBuffer: async () => gif([{}, { color: 1 }]),
      });
    if (source === "automatic image") {
      Object.assign(runtime.agent(agentId).behavior.imageInput, {
        enabled: true,
        maxImages: 4,
        animationFrames: 1,
      });
      ctx.allowedTools = runtime.toolsFor(runtime.agent(agentId), conversation);
      ctx.turnId = "fixture-automatic-image";
      memory.identity.put("model_turns", {
        id: ctx.turnId,
        status: "running",
      });
      const omitted = append(
        "50",
        "提交前已撤回的图片",
        "2026-01-04T00:00:01Z",
        imageSegment,
      );
      const prepared = {
        prompt: "fixture",
        estimatedAdded: 0,
        newMessages: [image, owner, omitted],
      };
      const input = await prepareMessageImages(
        runtime,
        ctx,
        { type: "codex" },
        prepared,
      );
      assert.ok(
        input.images.some(({ eventId, data }) => eventId === image.id && data),
        input.images.map(({ label }) => label).join("\n"),
      );
      assert.ok(
        input.images.some(
          ({ eventId, data }) => eventId === omitted.id && data,
        ),
      );
      assert.deepEqual([...ctx.projectWorkReadIds], []);
      memory.db
        .prepare("UPDATE events SET status='recalled' WHERE id=?")
        .run(omitted.id);
      input.beforeSubmit();
      assert.ok(
        input.images
          .filter(({ eventId }) => eventId === omitted.id)
          .every(({ data }) => !data),
      );
      input.submitted();
      assert.deepEqual([...ctx.projectWorkReadIds], [image.id]);
      recalled = image;
    } else if (source.endsWith("image")) {
      const finalize = {
        finalizeToolOutput: (result, options) =>
          runtime.finalizeToolOutput(ctx, result, options),
      };
      const deferred = (id) =>
        read("qq_image_read", { id }, { deferInput: true });
      await assert.rejects(deferred(owner.id), /IMAGE_NOT_FOUND/);
      const omitted = await finalizeMcpOutput(
        finalize,
        await deferred(image.id),
        ({ content }) => ({
          content: content.filter(({ type }) => type !== "image"),
        }),
      );
      assert.equal(omitted.receipt, undefined);
      const foreign = await finalizeMcpOutput(
        finalize,
        await deferred(foreignImage.id),
      );
      assert.equal(foreign.receipt, undefined);
      if (source === "ACP image") {
        const media = new AntigravityMedia(root, true);
        t.after(() => media.close());
        const presented = await finalizeMcpOutput(
          finalize,
          await deferred(image.id),
          (value) => media.fromTool(value, ctx.controller.signal),
        );
        assert.equal(presented.receipt, undefined);
        assert.ok(presented.wire.content.every(({ type }) => type === "text"));
        assert.deepEqual([...ctx.projectWorkReadIds], []);
        const [grant] = media.catalog();
        media.completeRead(grant.path);
      } else {
        const presented = await finalizeMcpOutput(
          finalize,
          await deferred(image.id),
        );
        assert.deepEqual([...ctx.projectWorkReadIds], []);
        assert.ok(presented.wire.content.some(({ type }) => type === "image"));
        assert.ok(
          runtime.commitToolOutput(
            ctx,
            presented.receipt,
            toolOutputText(presented.wire),
          ),
        );
      }
      assert.deepEqual([...ctx.projectWorkReadIds], [image.id]);
      recalled = image;
    } else if (source === "QQ attachment text") {
      const attachment = runtime.files.put(
        agentId,
        Buffer.from("夹具附件正文"),
        "source.txt",
        runtime.agent(agentId).files,
        { kind: "qq-attachment", conversation, eventId: neighbor.id },
      );
      const result = await read("file_read", { fileId: attachment.fileId });
      assert.equal(result.text, "夹具附件正文");
      assert.deepEqual([...ctx.projectWorkReadIds], [neighbor.id]);
      recalled = neighbor;
    } else {
      const { items } = await read("memory_search", {
        conversation,
        query: "查询定位词",
        contextBefore: 1,
        contextAfter: 0,
      });
      assert.deepEqual(
        items.map(({ id }) => id),
        [anchor.id],
      );
      const [match] = items;
      assert.ok(match.scene.messages.some(({ id }) => id === neighbor.id));
      assert.ok(match.scene.quoted.some(({ id }) => id === quote.id));
      assert.equal(
        match.scene.quoted.find(({ id }) => id === withdrawn.id).status,
        "recalled",
      );
      assert.ok(!JSON.stringify(items).includes(withdrawnBody));
      const foreign = await read("memory_search", {
        conversation: "group:20000",
        query: "外会话定位词",
        contextBefore: 1,
      });
      assert.ok(
        foreign.items[0].scene.messages.some(
          ({ id }) => id === foreignImage.id,
        ),
      );
      assert.deepEqual(
        new Set(ctx.projectWorkReadIds),
        new Set([anchor.id, neighbor.id, quote.id]),
      );
      const pageCtx = runtime.makeContext(agentId, conversation);
      const withheld = await runtime.callTool(pageCtx, "memory_search", {
        conversation,
        query: withdrawnBody,
        contextAfter: 1,
      });
      assert.equal(withheld.items[0].status, "recalled");
      assert.ok(!JSON.stringify(withheld.items).includes(withdrawnBody));
      const page = await runtime.callTool(pageCtx, "conversation_read", {
        limit: 12,
      });
      const related = await runtime.callTool(pageCtx, "memory_related", {
        id: withdrawn.id,
      });
      assert.equal(
        page.items.find(({ id }) => id === withdrawn.id).status,
        "recalled",
      );
      assert.equal(
        related.items.find(({ record }) => record.id === withdrawn.id).record
          .status,
        "recalled",
      );
      assert.ok(!JSON.stringify([page, related]).includes(withdrawnBody));
      assert.ok(!pageCtx.projectWorkReadIds.has(withdrawn.id));
      recalled = source === "scene neighbor" ? neighbor : quote;
    }

    const { workId } = await read("project_work", {
      action: "submit",
      projectId: project.id,
      sourceEventId: owner.id,
      requestId: "fixture-display-source",
      instruction: "整理报告",
    });
    await settle();
    assert.ok(
      service.store.get(agentId, workId).contextEventIds.includes(recalled.id),
    );
    const [result] = service.inbox(ctx);
    const [artifact] = result.artifacts;
    assert.equal(
      (await fileTool(runtime, ctx, "file_read", artifact)).contentRead,
      true,
    );
    memory.db
      .prepare("UPDATE events SET status='recalled' WHERE id=?")
      .run(recalled.id);
    assert.deepEqual(service.inbox(ctx), []);
    await assert.rejects(
      fileTool(runtime, ctx, "file_read", artifact),
      /RECALL_SOURCE_NOT_ALLOWED/,
    );
    assert.throws(
      () => sendFile(runtime, ctx, { ...artifact, requestId: "first-send" }),
      /RECALL_SOURCE_NOT_ALLOWED/,
    );
  });
}

test("protected inputs and a tombstoned artifact do not become work deliveries", async (t) => {
  const f = await workFixture(t, ({ cwd }) => {
    fs.writeFileSync(path.join(cwd, "clock.html"), "retired clock");
    return { artifacts: ["clock.html"] };
  });
  const { agentId } = f.origin,
    files = f.runtime.files;
  const policy = f.runtime.agent(agentId).files;
  const protectedInput = files.put(
    agentId,
    Buffer.from("protected"),
    "secret.txt",
    policy,
    {},
    true,
  );
  assert.throws(
    () => f.submit("protected-input", { inputs: [protectedInput.fileId] }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  const old = files.put(
    agentId,
    Buffer.from("retired clock"),
    "clock.html",
    policy,
    { kind: "generated-text" },
  );
  fs.writeFileSync(
    path.join(files.dir(agentId), `${old.fileId}.blocked`),
    "fixture",
  );
  f.submit("tombstone");
  await f.settle();
  assert.equal(f.read().state, "failed");
  assert.equal(f.read().artifacts.length, 0);
  assert.deepEqual(f.service.store.deliveries(agentId, old.fileId), []);
});

test("a completed pending result resumes registration and survives export without another native run", async (t) => {
  let calls = 0;
  const f = await workFixture(t, ({ cwd }) => {
    calls++;
    fs.writeFileSync(path.join(cwd, "clock.html"), "restorable fixture");
    return { artifacts: ["clock.html"] };
  });
  const { agentId } = f.origin;
  const { workId } = f.submit("first");
  await f.settle();
  const run = f.service.store.get(agentId, workId);
  assert.ok(
    f.service.store.update(
      { ...run, deliveryState: "pending" },
      { from: "done", occupied: false },
    ),
  );
  const reopened = new ProjectWork(f.runtime, () => f.runner);
  await reopened.recover();
  await reopened.recover();
  assert.equal(calls, 1);
  assert.equal(reopened.store.get(agentId, workId).deliveryState, "registered");
  assert.equal(f.identity.project(f.project.id).steps.length, 1);
  const data = await withExport(f.runtime.memory, agentId, ({ path: file }) =>
    JSON.parse(fs.readFileSync(file, "utf8")),
  );
  const target = new MemoryStore(":memory:");
  t.after(() => target.close());
  restoreExport(target.bind(agentId), data);
  const historical = target.db
    .prepare("SELECT occupied,value FROM project_work_runs WHERE id=?")
    .get(workId);
  assert.equal(historical.occupied, 0);
  const restored = JSON.parse(historical.value);
  assert.equal(restored.historyOnly, true);
  assert.equal(restored.workspaceGeneration, undefined);
  assert.equal(restored.session, undefined);
  assert.equal(restored.deliveryState, "withheld");
  const [delivery] = data.tables.project_work_deliveries;
  assert.equal(delivery.run_id, workId);
  assert.equal(
    target.db
      .prepare(
        "SELECT count(*) AS n FROM project_work_deliveries WHERE agent_id=? AND file_id=?",
      )
      .get(agentId, delivery.file_id).n,
    1,
  );
});

test("pause or file permission revocation seals a turn even after immediate resume", async (t) => {
  for (const action of ["agent", "all", "files"]) {
    await t.test(action, async (t) => {
      const started = Promise.withResolvers();
      const late = Promise.withResolvers();
      const f = await workFixture(t, ({ cwd, signal }) => {
        fs.writeFileSync(path.join(cwd, "clock.html"), "partial");
        started.resolve(signal);
        return late.promise;
      });
      f.submit("pause");
      const signal = await started.promise;
      if (action === "files") {
        const policy = f.runtime.agent(f.origin.agentId).files;
        for (const enabled of [false, true])
          await f.runtime.changeFilePermissions(
            f.origin.agentId,
            { ...policy, enabled },
            f.runtime.configStore.revision,
          );
      } else {
        const agentId = action === "all" ? "all" : f.origin.agentId;
        await f.runtime.pause(agentId, true);
        await f.runtime.pause(agentId, false);
      }
      assert.equal(signal.aborted, true);
      late.resolve({ artifacts: ["clock.html"] });
      await f.settle();
      assert.equal(f.read().state, "stopped");
      assert.deepEqual(f.read().artifacts, []);
    });
  }
});

test("an unacknowledged cancellation keeps its session available for explicit retry", async (t) => {
  const began = Promise.withResolvers();
  const retried = [];
  let calls = 0;
  const f = await workFixture(
    t,
    ({ cwd, onSession }) => {
      if (calls++) return { summary: "第二轮完成。" };
      fs.writeFileSync(path.join(cwd, "clock.html"), "partial");
      onSession("native-stop-fixture");
      began.resolve(cwd);
      return new Promise(() => {});
    },
    {
      runner: {
        async quiesce() {
          if (calls === 1) throw Error("PROVIDER_UNAVAILABLE");
        },
        async recover(session) {
          retried.push(session);
        },
      },
    },
  );
  const { workId } = f.submit("stop");
  const cwd = await began.promise;
  f.service.stop(f.origin, f.project.id, workId);
  await f.settle();
  assert.equal(f.read().state, "interrupted");
  assert.equal(f.read().canStop, true);
  const retry = await f.service.stop(f.origin, f.project.id, workId);
  assert.equal(retry.stopping, false);
  assert.deepEqual(retried, ["native-stop-fixture"]);
  assert.equal(f.read().canStop, false);
  assert.equal(
    fs.readFileSync(path.join(cwd, "clock.html"), "utf8"),
    "partial",
  );
  f.submit("next", { parentRunId: workId });
  await f.settle();
  assert.equal(f.read().state, "done");
});

async function waitUntil(check) {
  const deadline = AbortSignal.timeout(20000);
  while (!check()) await delay(20, undefined, { signal: deadline });
}

test("an admitted DSH turn must be idle before stopped work can reuse its directory", async (t) => {
  const cases = [
    { trigger: "stop", idle: true },
    { trigger: "stop", idle: false },
    { trigger: "stop", idle: false, truncated: true },
    { trigger: "stop", idle: false, truncated: true, omitPaging: true },
    { trigger: "stop", idle: true, truncated: true },
    { trigger: "timeout", idle: false },
    { trigger: "revoke", idle: false },
  ];
  for (const { trigger, idle, truncated, omitPaging } of cases) {
    const page = omitPaging ? "without paging metadata" : "truncated";
    const state = idle ? "idle" : "still active";
    const name = `${trigger}, ${state}${truncated ? `, ${page}` : ""}`;
    await t.test(name, async (t) => {
      const admitted = Promise.withResolvers();
      const cancelled = [];
      const confirmed = [];
      const runs = [];
      const ok = (value) => ({ result: { ok: true, value } });
      let session;
      let sessionIdle = idle;
      let adapter;
      const dsh = nativeProjectWorkRunner("dsh-stop-fixture", (cwd) => {
        const client = {
          workspace: {
            create: async () => ok({ workspace: { workspaceId: "work" } }),
          },
          sessions: {
            async create({ sessionId }) {
              session = sessionId;
              return ok({ sessionId });
            },
            async prompt({ sessionId }) {
              fs.writeFileSync(path.join(cwd, "partial.txt"), "old work");
              admitted.resolve(sessionId);
              return ok({ accepted: true });
            },
          },
          events: {
            follow() {},
            forget() {},
            async *mux(_args, signal) {
              const checking = cancelled.includes(session);
              if (checking) confirmed.push(session);
              const records = [];
              if (checking) {
                if (truncated)
                  for (let i = 0; i < 200; i++)
                    records.push({ event: { type: "assistant/message" } });
                if (truncated && sessionIdle)
                  records.push({ event: { type: "turn/end" } });
                if (!truncated && !sessionIdle)
                  records.push({ event: { type: "turn/start" } });
              }
              yield {
                payload: {
                  type: "session/snapshot",
                  sessionId: session,
                  snapshot: {
                    header: { id: session, cwd, agentPreset: "standard" },
                    records,
                    ...(checking && !omitPaging && { hasMore: !!truncated }),
                    projections: {
                      values: { inbox: { "next-turn": [], "next-step": [] } },
                    },
                  },
                },
              };
              if (!signal.aborted) await once(signal, "abort");
            },
          },
          async stopSessionWork(id, { signal }) {
            signal.throwIfAborted();
            cancelled.push(id);
            return { removed: 0 };
          },
        };
        adapter = new DshProjectWork(client, cwd);
        return adapter;
      });
      const runner = {
        ...dsh,
        run(options) {
          runs.push({ cwd: options.cwd, session: options.session });
          return runs.length === 1 ? dsh.run(options) : { summary: "完成" };
        },
        recover(id, signal, cwd) {
          const realCwd = fs.realpathSync(cwd);
          assert.equal(realCwd, runs[0].cwd);
          return stopDshProjectWork(adapter.client, id, signal, realCwd);
        },
      };
      const f = await workFixture(t, runner.run, { dsh: true, runner });
      if (trigger === "timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
      const first = f.submit("first");
      const oldSession = await admitted.promise;
      const { agentId } = f.origin;
      if (trigger === "stop")
        f.service.stop(f.origin, f.project.id, first.workId);
      if (trigger === "timeout") t.mock.timers.tick(f.service.timeoutMs);
      if (trigger === "revoke") {
        const policy = f.runtime.agent(agentId).files;
        for (const enabled of [false, true])
          await f.runtime.changeFilePermissions(
            agentId,
            { ...policy, enabled },
            f.runtime.configStore.revision,
          );
      }
      await f.settle();
      assert.deepEqual(cancelled, [oldSession]);
      assert.deepEqual(confirmed, [oldSession]);
      const stopped = f.service.store.get(agentId, first.workId);
      assert.equal(stopped.state, idle ? "stopped" : "interrupted");
      assert.equal(stopped.nativeSession, idle ? undefined : oldSession);
      assert.equal(stopped.occupied, false);
      f.submit("continue", { parentRunId: first.workId });
      await f.settle();
      assert.equal(f.read().state, "done");
      assert.equal(runs.length, 2);
      assert.equal(runs[1].session, undefined);
      assert.equal(runs[1].cwd === runs[0].cwd, idle);
      assert.equal(
        fs.readFileSync(path.join(runs[0].cwd, "partial.txt"), "utf8"),
        "old work",
      );
      assert.equal(fs.existsSync(path.join(runs[1].cwd, "partial.txt")), idle);
      if (trigger === "stop" && !idle) {
        const retry = () =>
          f.service.stop(f.origin, f.project.id, first.workId);
        assert.equal((await retry()).stopping, true);
        assert.equal(
          f.service.store.get(agentId, first.workId).nativeSession,
          oldSession,
        );
        sessionIdle = true;
        assert.equal((await retry()).stopping, false);
        assert.equal(
          f.service.store.get(agentId, first.workId).nativeSession,
          undefined,
        );
      }
    });
  }
});

test(
  "a delayed DSH admission is cancelled on its own session after the project is interrupted",
  { concurrency: 2 },
  async (t) => {
    await Promise.all(
      ["stop", "recall"].map((action) =>
        t.test(action, async (t) => {
          const prompt = Promise.withResolvers();
          const receipt = Promise.withResolvers();
          const cancellations = [];
          const chatTurns = [];
          const ok = (value) => ({ result: { ok: true, value } });
          let workSession;
          const runner = nativeProjectWorkRunner("dsh-local-fixture", (cwd) => {
            const client = {
              workspace: {
                create: async () => ok({ workspace: { workspaceId: "work" } }),
              },
              sessions: {
                create: async ({ sessionId }) => {
                  workSession = sessionId;
                  return ok({ sessionId });
                },
                prompt: async ({ sessionId }) => {
                  prompt.resolve(sessionId);
                  return receipt.promise;
                },
              },
              events: {
                follow() {},
                forget() {},
                async *mux(_args, signal) {
                  yield {
                    payload: {
                      type: "session/snapshot",
                      sessionId: workSession,
                      snapshot: {
                        header: {
                          id: workSession,
                          cwd,
                          agentPreset: "standard",
                        },
                        records: [],
                        projections: {
                          values: {
                            inbox: { "next-turn": [], "next-step": [] },
                          },
                        },
                      },
                    },
                  };
                  if (!signal.aborted) await once(signal, "abort");
                },
              },
              async stopSessionWork(id, { signal }) {
                signal.throwIfAborted();
                cancellations.push(id);
              },
            };
            return new DshProjectWork(client, cwd);
          });
          const f = await workFixture(t, runner.run, {
            runner,
            dsh: true,
            model: async ({ conversation }) => chatTurns.push(conversation),
          });
          const { agentId } = f.origin;
          const conversation = "private:30000";
          f.runtime.conversations.request = () => ({ queued: true });
          const archived = f.runtime.memory.bind(agentId).append({
            conversation,
            connectionId: "qq-0",
            kind: "message.received",
            direction: "in",
            status: "observed",
            origin: "live",
            body: "写时钟",
            senderId: "30000",
            messageId: "91001",
            dedupe: "late-work-request",
            payload: { trustedInput: true, accountId: "10000" },
          });
          const ctx = f.runtime.makeContext(agentId, conversation);
          f.runtime.contexts.seen(
            ctx,
            f.runtime.memory
              .bind(agentId)
              .conversation({ conversation }, conversation).items,
          );
          const origin = f.service.qqOrigin(ctx, archived.id);
          const { workId } = f.service.submit(origin, {
            projectId: f.project.id,
            instruction: "写时钟",
            requestId: "late-native-admission",
          });
          const id = await prompt.promise;
          try {
            if (action === "stop") f.service.stop(origin, f.project.id, workId);
            else {
              f.runtime.memory.db
                .prepare("UPDATE events SET status='recalled' WHERE id=?")
                .run(archived.id);
              f.service.recheck();
            }
            await f.runtime.wake(agentId, conversation);
            assert.deepEqual(chatTurns, [conversation]);
            await waitUntil(
              () =>
                f.service.store.get(agentId, workId).state === "interrupted",
            );
            const run = f.service.store.get(agentId, workId);
            assert.equal(run.occupied, false);
            assert.equal(run.nativeSession, id);
            assert.deepEqual(cancellations, []);
          } finally {
            receipt.resolve(ok({ accepted: true }));
            await f.settle();
          }
          assert.deepEqual(cancellations, [id]);
          assert.equal(
            f.service.store.get(agentId, workId).nativeSession,
            undefined,
          );
          assert.deepEqual(f.service.store.get(agentId, workId).artifacts, []);
        }),
      ),
    );
  },
);

test("restart continues in a new cwd while a detached project writer can still write", async (t) => {
  const f = await workFixture(t, ({ cwd }) => {
    fs.writeFileSync(path.join(cwd, "clock.html"), "new");
    return { artifacts: ["clock.html"] };
  });
  const { agentId } = f.origin;
  const { workId: first } = f.submit("first");
  await f.settle();
  const previous = f.service.store.get(agentId, first);
  const oldCwd = f.service.cwd(previous);
  const workId = randomUUID();
  const { run } = f.service.store.admit({
    ...previous,
    workId,
    parentRunId: first,
    requestId: "crashed",
    state: "queued",
    occupied: true,
    deliveryState: "none",
  });
  assert(
    f.service.store.update(
      { ...run, state: "running" },
      {
        from: "queued",
        occupied: true,
      },
    ),
  );
  const gate = path.join(f.root, "permit-old-write");
  const ready = path.join(f.root, "old-writer-ready");
  const done = path.join(f.root, "old-writer-done");
  const marker = path.join(oldCwd, "late.txt");
  const writer = path.join(f.root, "old-writer.cjs");
  fs.writeFileSync(
    writer,
    `const fs = require("node:fs");
    const gate = ${JSON.stringify(gate)};
    const poll = setInterval(() => {
      if (!fs.existsSync(gate)) return;
      const action = fs.readFileSync(gate, "utf8");
      if (!action) return;
      if (action === "write") fs.writeFileSync("late.txt", "old writer");
      fs.writeFileSync(${JSON.stringify(done)}, "");
      clearInterval(poll);
    }, 15);
    setTimeout(() => process.exit(1), 90000).unref();
    fs.writeFileSync(${JSON.stringify(ready)}, "");`,
  );
  fs.writeFileSync(
    path.join(oldCwd, "app-server"),
    `const {spawn} = require("node:child_process");
    const fs = require("node:fs");
    const lines = require("node:readline").createInterface({input: process.stdin});
    lines.once("line", (line) => {
      const req = JSON.parse(line);
      const child = spawn(process.execPath, [${JSON.stringify(writer)}], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
      const poll = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(ready)})) return;
        clearInterval(poll);
        console.log(JSON.stringify({id: req.id, result: {}}));
      }, 15);
    });`,
  );
  const launcher = new URL(
    "../src/backends/project-work-native.mjs",
    import.meta.url,
  ).href;
  const protocol = new URL(
    "../vendor/local-bridge/codex-rpc.mjs",
    import.meta.url,
  ).href;
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { localWorkProcess } from ${JSON.stringify(launcher)};
    import { CodexRpc } from ${JSON.stringify(protocol)};
    const {rpc} = localWorkProcess(CodexRpc, {
      cwd:${JSON.stringify(fs.realpathSync(oldCwd))}, command:process.execPath,
      args:["app-server"], env:process.env
    });
    await rpc.start();
    process.exit(0);`,
    ],
    { stdio: "ignore" },
  );
  try {
    assert.deepEqual(await once(child, "exit"), [0, null]);
    assert(fs.existsSync(ready));
    assert.equal(fs.existsSync(marker), false);
    const reopened = new ProjectWork(f.runtime, () => f.runner);
    await reopened.recover();
    const origin = reopened.consoleOrigin(agentId);
    const result = reopened.submit(origin, {
      projectId: f.project.id,
      parentRunId: workId,
      instruction: "续作",
      requestId: "after-bridge-exit",
    });
    await f.settle();
    const continued = reopened.store.get(agentId, result.workId);
    const newCwd = reopened.cwd(continued);
    assert.notEqual(newCwd, oldCwd);
    assert.equal(continued.resetSession, true);
    assert.equal(continued.state, "done");
    fs.writeFileSync(gate, "write");
    await waitUntil(() => fs.existsSync(done));
    assert.equal(fs.readFileSync(marker, "utf8"), "old writer");
    assert.equal(fs.existsSync(path.join(newCwd, "late.txt")), false);
  } finally {
    if (!fs.existsSync(gate)) fs.writeFileSync(gate, "stop");
    if (fs.existsSync(ready)) await waitUntil(() => fs.existsSync(done));
  }
});

test("a download may hold the role file lock while one native run finishes", async (t) => {
  const downloading = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const finished = Promise.withResolvers();
  let invocations = 0;
  const f = await workFixture(t, ({ cwd }) => {
    invocations++;
    fs.writeFileSync(path.join(cwd, "clock.html"), "clock");
    finished.resolve();
    return { artifacts: ["clock.html"] };
  });
  const files = f.runtime.files;
  f.runtime.agent(f.origin.agentId).files.download = true;
  files.download = async () => {
    pending.resolve();
    await downloading.promise;
    return {
      buffer: Buffer.from("attachment"),
      origin: "https://example.test",
    };
  };
  const context = f.runtime.makeContext(f.origin.agentId, "private:30000");
  const slot = fileTool(f.runtime, context, "file_download", {
    url: "https://example.test/attachment.txt",
  });
  await pending.promise;
  f.submit("first");
  await finished.promise;
  const request = f.settle();
  await assert.rejects(
    files.acquire(f.origin.agentId, () => assert.fail()),
    /FILE_TRANSFER_BUSY/,
  );
  assert.equal(f.read().state, "running");
  downloading.resolve();
  assert.equal((await slot).name, "attachment.txt");
  await request;
  assert.equal(invocations, 1);
  assert.equal(f.read().artifacts.length, 1);
});

test("continuation rechecks earlier materialized file IDs and the workspace owner", async (t) => {
  let calls = 0;
  const f = await workFixture(t, ({ cwd, inputs }) => {
    if (!calls++)
      assert.equal(
        fs.readFileSync(path.join(cwd, inputs[0]), "utf8"),
        "allowed",
      );
    return { session: "retained" };
  });
  const files = f.runtime.files;
  const { agentId } = f.origin;
  const source = files.put(
    agentId,
    Buffer.from("allowed"),
    "source.txt",
    f.runtime.agent(agentId).files,
  );
  const first = f.submit("first", { inputs: [source.fileId] });
  await f.settle();
  const second = f.submit("check", { parentRunId: first.workId });
  await f.settle();
  const run = f.service.store.get(agentId, second.workId);
  assert.deepEqual(
    run.inputReceipts.map((entry) => entry.fileId),
    [source.fileId],
  );
  const cwd = f.service.cwd(run);
  const marker = path.join(path.dirname(cwd), "owner.json");
  const original = fs.readFileSync(marker);
  fs.writeFileSync(marker, JSON.stringify({ stolen: true }));
  assert.throws(
    () => f.submit("wrong-owner", { parentRunId: second.workId }),
    /PROJECT_WORK_WORKSPACE_UNVERIFIED/,
  );
  fs.writeFileSync(marker, original);
  fs.writeFileSync(
    path.join(files.dir(agentId), source.fileId + ".blocked"),
    "fixture",
  );
  assert.throws(
    () => f.submit("revoked", { parentRunId: second.workId }),
    /PROJECT_WORK_INPUTS_REVOKED/,
  );
  fs.rmSync(cwd, { recursive: true });
  assert.throws(
    () => f.submit("missing", { parentRunId: second.workId }),
    /PROJECT_WORK_WORKSPACE_MISSING/,
  );
  assert.equal(fs.existsSync(cwd), false);
  assert.equal(calls, 2);
});

test("continuation after a cancelled or check-only run reuses the safe session and delivery version", async (t) => {
  for (const stop of [false, true]) {
    await t.test(stop ? "cancelled" : "check only", async (t) => {
      let iteration = 0;
      const middle = Promise.withResolvers();
      const sessions = [];
      const f = await workFixture(t, ({ cwd, session }) => {
        sessions.push(session);
        if (++iteration === 2) {
          middle.resolve();
          return stop ? new Promise(() => {}) : { summary: "检查通过" };
        }
        fs.writeFileSync(path.join(cwd, "clock.html"), `revision ${iteration}`);
        return { artifacts: ["clock.html"], session: "safe-session" };
      });
      const first = f.submit("first");
      await f.settle();
      const check = f.submit("check", { parentRunId: first.workId });
      await middle.promise;
      if (stop) f.service.stop(f.origin, f.project.id, check.workId);
      await f.settle();
      f.submit("revision", { parentRunId: check.workId });
      await f.settle();
      assert.deepEqual(sessions, [undefined, "safe-session", "safe-session"]);
      assert.equal(f.read().artifacts[0].version, 2);
      assert.equal(f.read().resetSession, false);
    });
  }
});

test("artifact mentions handle Han prose and explicit relative paths without matching a basename from another path", async (t) => {
  const cases = [
    ["已生成clock.html。", ["clock.html"]],
    ["文件clock.html已保存。", ["clock.html"]],
    ["已生成报告.md。", ["报告.md"]],
    ["生成了 ./clock.html", ["clock.html"]],
    [
      "展示 src/clock.html、../clock.html、src/我的clock.html、clock.html.bak。",
      [],
    ],
  ];
  for (const [response, expected] of cases) {
    await t.test(response, async (t) => {
      const f = await workFixture(t, ({ cwd }) => {
        for (const fileName of ["clock.html", "报告.md"])
          fs.writeFileSync(path.join(cwd, fileName), fileName);
        return projectWorkResult(response, "safe-session");
      });
      f.submit("text");
      await f.settle();
      assert.deepEqual(
        f.read().artifacts.map(({ name }) => name),
        expected,
      );
    });
  }
});

test("identical artifacts keep both names and independent versions while content is deduplicated", async (t) => {
  let round = 0;
  const f = await workFixture(t, ({ cwd }) => {
    round++;
    if (round === 1) fs.mkdirSync(path.join(cwd, "templates"));
    fs.writeFileSync(
      path.join(cwd, "intro.md"),
      round === 1 ? "template" : "intro expanded",
    );
    fs.writeFileSync(
      path.join(cwd, "templates", "index.md"),
      round < 3 ? "template" : "index expanded",
    );
    return {
      artifacts:
        round === 1
          ? ["intro.md", "templates/index.md"]
          : round === 2
            ? ["intro.md"]
            : ["templates/index.md"],
    };
  });
  const a = f.submit("templates");
  await f.settle();
  const first = f.read().artifacts;
  assert.deepEqual(
    first.map(({ name, relativePath, version }) => [
      name,
      relativePath,
      version,
    ]),
    [
      ["intro.md", "intro.md", 1],
      ["index.md", "templates/index.md", 1],
    ],
  );
  assert.equal(first[0].fileId, first[1].fileId);
  assert.equal(
    f.service.store.deliveries(f.origin.agentId, first[0].fileId).length,
    1,
  );
  const b = f.submit("intro", { parentRunId: a.workId });
  await f.settle();
  assert.equal(f.read().artifacts[0].version, 2);
  f.submit("index", { parentRunId: b.workId });
  await f.settle();
  assert.equal(f.read().artifacts[0].version, 2);
});

test("an input copied verbatim retains its original grant and every result entrance rechecks its revocation", async (t) => {
  let rounds = 0;
  const f = await workFixture(t, ({ cwd, inputs }) => {
    if (!rounds++) {
      fs.copyFileSync(path.join(cwd, inputs[0]), path.join(cwd, "copy.txt"));
      return { artifacts: ["copy.txt"] };
    }
    fs.writeFileSync(path.join(cwd, "derived.txt"), "derived fixture");
    return { artifacts: ["derived.txt"] };
  });
  const files = f.runtime.files;
  const { agentId } = f.origin;
  const policy = f.runtime.agent(agentId).files;
  const original = files.put(
    agentId,
    Buffer.from("template input"),
    "input.txt",
    policy,
    { kind: "administrator" },
  );
  const first = f.submit("copy", { inputs: [original.fileId] });
  await f.settle();
  assert.equal(f.read().artifacts[0].fileId, original.fileId);
  assert.ok(
    files
      .metadata(agentId, original.fileId)
      .sources.some(({ kind }) => kind === "project-work"),
  );
  const second = f.submit("extend", { parentRunId: first.workId });
  await f.settle();
  const output = files.metadata(agentId, f.read().artifacts[0].fileId);
  assert.ok(f.service.fileAllowed(f.origin, output));
  const metadata = path.join(files.dir(agentId), original.fileId + ".json");
  const changed = JSON.parse(fs.readFileSync(metadata, "utf8"));
  fs.writeFileSync(
    metadata,
    JSON.stringify({
      ...changed,
      sources: changed.sources.filter(({ kind }) => kind !== "administrator"),
    }),
  );
  assert.equal(f.service.fileAllowed(f.origin, output), false);
  changed.protectionUnknown = true;
  fs.writeFileSync(metadata, JSON.stringify(changed));
  assert.deepEqual(f.read().artifacts, []);
  assert.equal(f.service.fileAllowed(f.origin, output), false);
  assert.throws(
    () => f.submit("revoked", { parentRunId: second.workId }),
    /PROJECT_WORK_INPUTS_REVOKED/,
  );
  const run = f.service.store.get(agentId, second.workId);
  f.service.store.update(
    { ...run, deliveryState: "pending" },
    { from: "done", occupied: false },
  );
  f.service.registerResult({ ...run, deliveryState: "pending" });
  assert.equal(
    f.service.store.get(agentId, second.workId).deliveryState,
    "withheld",
  );
});

test("a project result used as input keeps the exact originating delivery grant", async (t) => {
  let round = 0;
  const f = await workFixture(t, ({ cwd }) => {
    const name = ++round === 1 ? "source.txt" : "derived.txt";
    fs.writeFileSync(path.join(cwd, name), name);
    return { artifacts: [name] };
  });
  const { agentId } = f.origin;
  const producer = f.submit("source");
  await f.settle();
  const source = f.read().artifacts[0].fileId;
  const project = f.identity.saveProject(
    { title: "另一个项目", why: "复用授权附件" },
    { now: f.runtime.now() },
  );
  f.service.setEnabled(f.origin, project.id, true, project.revision);
  const derived = f.submit("derive", {
    projectId: project.id,
    inputs: [source],
  });
  await f.settle();
  const result = () => f.service.view(f.origin, project.id).latest;
  const artifact = f.runtime.files.metadata(
    agentId,
    result().artifacts[0].fileId,
  );
  assert.equal(
    f.service.store.get(agentId, derived.workId).inputReceipts[0].grantRunId,
    producer.workId,
  );
  f.runtime.memory.db
    .prepare(
      "DELETE FROM project_work_deliveries WHERE agent_id=? AND run_id=? AND file_id=?",
    )
    .run(agentId, producer.workId, source);
  assert.equal(recallBoundary(f.runtime, f.origin).allowed(artifact), false);
  assert.deepEqual(result().artifacts, []);
});
