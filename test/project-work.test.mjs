import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { ProjectWork } from "../src/core/project-work.mjs";
import { recallBoundary } from "../src/core/recall-boundary.mjs";
import { sourceClass } from "../src/core/outbound-policy.mjs";
import { toolAvailable } from "../src/tools/catalog.mjs";
import { safeToolFailure } from "../src/tools/errors.mjs";
import { FileStore } from "../src/tools/files.mjs";
import { fileTool } from "../src/tools/file-tools.mjs";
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
import { config, fixture } from "./helpers.mjs";

async function workFixture(t, run, options = {}) {
  const cfg = config(1);
  if (options.dsh) cfg.backends[0].type = "dsh";
  cfg.agents[0].files.enabled = true;
  cfg.agents[0].ownerIds = ["30000"];
  if (options.agentId) cfg.agents[0].id = options.agentId;
  const { runtime, root } = fixture(t, {
    cfg,
    run: options.model,
    clock: options.clock,
  });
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
  const origin = service.consoleOrigin(cfg.agents[0].id);
  const identity = runtime.memory.bind(origin.agentId).identity;
  const project = identity.saveProject(
    { title: "时钟", why: "合成项目" },
    { now: runtime.now() },
  );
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

test("ordinary work is charged atomically at admission in the role's local day", async (t) => {
  let now = Date.parse("2027-01-15T14:59:59.500Z");
  const f = await workFixture(
    t,
    async () => {
      throw Error("fixture execution failure");
    },
    { clock: () => new Date(now) },
  );
  const { agentId } = f.origin;
  const role = f.runtime.agent(agentId);
  role.workDailyLimit = 2;
  role.behavior.rhythm.timezone = "Asia/Tokyo";
  role.behavior.proactive.timezone = "UTC";
  f.runtime.conversations.request = () => ({ queued: true });
  const ctx = f.runtime.makeContext(agentId, "group:20000");
  const origin = f.service.qqOrigin(ctx, { submit: true });
  const task = (requestId, extra) => ({
    projectId: f.project.id,
    requestId,
    instruction: "办理普通工作",
    ...extra,
  });
  const submit = (id, extra) => f.service.submit(origin, task(id, extra));
  const read = (workId) => f.service.store.get(agentId, workId);
  const quota = () => f.service.view(f.origin, f.project.id).dailyQuota;
  assert.throws(() => submit("invalid", { instruction: "" }), /too_small/);
  assert.throws(
    () => submit("invalid-parent", { parentRunId: randomUUID() }),
    /PROJECT_WORK_DENIED/,
  );
  assert.equal(quota().used, 0);
  const [first, duplicate, competing] = await Promise.allSettled(
    ["same", "same", "different"].map((requestId) =>
      Promise.resolve().then(() => submit(requestId)),
    ),
  );
  const { workId } = first.value;
  assert.deepEqual(duplicate.value, { workId, repeat: true, state: "queued" });
  assert.equal(competing.reason.message, "PROJECT_WORK_BUSY");
  assert.throws(
    () => submit("same", { instruction: "不一样的要求" }),
    /PROJECT_WORK_REQUEST_CONFLICT/,
  );
  assert.deepEqual(quota(), {
    day: "2027-01-15",
    used: 1,
    limit: 2,
    remaining: 1,
  });
  await f.settle();
  assert.equal(read(workId).state, "failed");
  assert.equal(read(workId).quotaDay, "2027-01-15");
  assert.equal(read(workId).createdAt, now);
  assert.equal(quota().used, 1);
  const continuation = submit("continuation", { parentRunId: workId });
  assert.throws(() => submit("busy-at-limit"), /PROJECT_WORK_BUSY/);
  assert.equal(
    f.service.stop(origin, f.project.id, continuation.workId).stopping,
    true,
  );
  await f.settle();
  assert.equal(read(continuation.workId).parentRunId, workId);
  assert.equal(read(continuation.workId).state, "stopped");
  assert.deepEqual(quota(), {
    day: "2027-01-15",
    used: 2,
    limit: 2,
    remaining: 0,
  });
  assert.throws(
    () => submit("over-quota"),
    (error) => {
      assert.deepEqual(safeToolFailure(error), {
        code: "PROJECT_WORK_DAILY_LIMIT_REACHED",
        day: "2027-01-15",
        used: 2,
        limit: 2,
        hint: "该角色今日个人项目任务额度已用完（已用 2 / 2 次），明天自动重置；管理员任务不占额度也不受限制。",
      });
      return true;
    },
  );
  assert.equal(submit("same").workId, workId);
  now += 500;
  assert.deepEqual(quota(), {
    day: "2027-01-16",
    used: 0,
    limit: 2,
    remaining: 2,
  });
  assert.equal(submit("same").workId, workId);
  assert.equal(quota().used, 0);
  const tomorrow = submit("tomorrow");
  await f.settle();
  assert.equal(read(tomorrow.workId).quotaDay, "2027-01-16");
  assert.equal(quota().used, 1);
});

test("startup fixes legacy quota attribution before recovery rewrites interrupted work", async (t) => {
  const now = Date.parse("2027-01-15T16:10:00Z");
  const f = await workFixture(
    t,
    () => assert.fail("recovery must not replay work"),
    {
      clock: () => new Date(now),
      agentId: "administrator",
    },
  );
  const { agentId } = f.origin;
  const seed = (channel, requester, extra) => {
    const { run } = f.service.store.admit({
      workId: randomUUID(),
      projectId: f.project.id,
      agentId,
      origin: { agentId, channel, requester, conversation: "group:20000" },
      requestId: randomUUID(),
      requestHash: "legacy",
      attempt: 1,
      createdAt: now,
      state: "queued",
      deliveryState: "none",
      ...extra,
    });
    if (run.state === "queued")
      assert(
        f.service.store.update(
          { ...run, state: "done" },
          { from: "queued", occupied: false },
        ),
      );
    return run;
  };
  const tests = [
    [seed("console", "administrator"), true],
    [seed("world", "administrator"), true],
    [seed("qq", "30000"), true],
    [seed("qq", "30300"), false],
    [seed("subject", agentId), false],
    [seed("qq", agentId), false],
    [seed("qq", "30300", { quotaExempt: true }), true],
  ];
  // Seed terminal legacy rows and one interrupted writer using the same SQLite store.
  const imported = seed("subject", agentId, { historyOnly: true });
  const alreadyStamped = seed("subject", agentId, {
    historyOnly: true,
    quotaDay: "2027-01-16",
    quotaExempt: false,
  });
  const old = seed("subject", agentId, { createdAt: now - 30 * 60000 });
  const interrupted = seed("qq", "30300", { state: "running", occupied: true });
  tests.push([interrupted, false]);
  const restarted = new ProjectWork(f.runtime);
  await restarted.recover();
  const read = (run) => restarted.store.get(agentId, run.workId);
  const quota = () =>
    restarted.view(restarted.consoleOrigin(agentId), f.project.id).dailyQuota;
  for (const [run, exempt] of tests) {
    assert.equal(read(run).quotaDay, "2027-01-16");
    assert.equal(read(run).quotaExempt, exempt);
  }
  assert.equal(read(interrupted).state, "interrupted");
  assert(!Object.hasOwn(read(old), "quotaDay"));
  assert(!Object.hasOwn(read(imported), "quotaExempt"));
  assert.equal(read(alreadyStamped).quotaExempt, false);
  assert.deepEqual(quota(), {
    day: "2027-01-16",
    used: 4,
    limit: 3,
    remaining: 0,
  });
  f.runtime.agent(agentId).ownerIds = ["30300"];
  await restarted.recover();
  for (const [run, exempt] of tests)
    assert.equal(read(run).quotaExempt, exempt);
  assert.equal(quota().used, 4);
});

test("project runs keep two snapshots of the same workspace", async (t) => {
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
    assert.ok(recallBoundary(f.runtime, f.origin).allowed(meta));
    assert.equal(
      recallBoundary(f.runtime, {
        agentId: f.origin.agentId,
        conversation: "private:30000",
      }).allowed(meta),
      true,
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

test("work registers more than five files and respects the role file size limit", async (t) => {
  const files = Array.from({ length: 7 }, (_, index) => `part-${index}.txt`);
  const body = Buffer.alloc(2 * 1024 * 1024 + 1, 97);
  const f = await workFixture(t, ({ cwd }) => {
    for (const file of files)
      fs.writeFileSync(path.join(cwd, file), file === files[0] ? body : file);
    return { artifacts: files, summary: "作品已就绪。\n包含七个文件。" };
  });
  f.submit("large-pack");
  await f.settle();
  const result = f.read();
  assert.equal(result.state, "done");
  assert.equal(result.artifacts.length, files.length);
  assert.equal(result.summary, "作品已就绪。\n包含七个文件。");
  assert.equal(f.identity.project(f.project.id).steps[0].did, "作品已就绪");
  assert.equal(
    f.runtime.files.metadata(f.origin.agentId, result.artifacts[0].fileId)
      .bytes,
    body.length,
  );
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

test("an extended work turn stays visible past five minutes and delivers once", async (t) => {
  const started = Promise.withResolvers();
  const completed = Promise.withResolvers();
  const f = await workFixture(t, async ({ cwd, onProgress, timeoutMs }) => {
    assert.equal(timeoutMs, 60 * 60_000);
    onProgress("reconnecting");
    started.resolve(cwd);
    await completed.promise;
    onProgress("working");
    fs.writeFileSync(path.join(cwd, "draft.md"), "finished");
    fs.writeFileSync(path.join(cwd, "notes.md"), "notes");
    return { presentedPaths: ["draft.md"], text: "draft.md and notes.md" };
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.submit("long-work");
  await started.promise;
  t.mock.timers.tick(13 * 60_000);
  const status = f.read();
  assert.equal(status.state, "running");
  assert.equal(status.phase, "reconnecting");
  assert.equal(status.deadlineAt - status.startedAt, 60 * 60_000);
  assert.equal(status.firstDisconnectAt, status.lastActivityAt);
  completed.resolve();
  await f.settle();
  assert.equal(f.read().state, "done");
  assert.deepEqual(
    f
      .read()
      .artifacts.map((x) => x.name)
      .sort(),
    ["draft.md", "notes.md"],
  );
  assert.equal(f.read().firstDisconnectAt, status.firstDisconnectAt);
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
    f.runtime.conversations.request = () => ({ queued: true });
    const ctx = f.runtime.makeContext(f.origin.agentId, "group:20000");
    const { workId } = f.service.submit(
      f.service.qqOrigin(ctx, { submit: true }),
      {
        projectId: f.project.id,
        requestId: "timeout",
        instruction: "制作时钟",
      },
    );
    await f.settle();
    const run = f.service.store.get(f.origin.agentId, workId);
    assert.equal(run.state, "stopped");
    assert.match(run.summary, /超时/);
    assert.equal(run.deliveryState, "registered");
    assert.equal(run.artifacts.length, 0);
    assert.equal(f.service.view(f.origin, f.project.id).dailyQuota.used, 1);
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

test("changing the model on the same DSH host still permits recovery and continuation", async (t) => {
  const nativeSession = `session-${randomUUID()}`;
  const cancellations = [];
  const launches = [];
  let busy = true;
  const f = await workFixture(t, () => {}, { dsh: true });
  const { agentId } = f.origin;
  const role = f.runtime.agent(agentId);
  const backend = f.runtime.config.backends[0];
  const originalHost = "http://127.0.0.1:41001";
  backend.baseUrl = originalHost;
  role.model = "first-model";
  f.service.runnerFor = (config) => ({
    signature: "dsh-model-change-fixture",
    run({ cwd, session, onSession }) {
      launches.push({ cwd, session, model: config.model });
      if (config.model === "first-model") {
        fs.writeFileSync(path.join(cwd, "partial.txt"), "project draft");
        onSession(nativeSession);
        throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
      }
      assert.equal(
        fs.readFileSync(path.join(cwd, "partial.txt"), "utf8"),
        "project draft",
      );
      return { summary: "continued on the new model" };
    },
    quiesce: () => config.model !== "first-model",
    async recover(session, _signal, cwd) {
      cancellations.push({ session, cwd, url: config.baseUrl });
      if (busy) throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
    },
  });
  const first = f.submit("before-model-change");
  await f.settle();
  assert.equal(f.read().state, "interrupted");
  const [original] = launches;
  role.model = "second-model";
  role.effort = "medium";

  const restarted = new ProjectWork(f.runtime, f.service.runnerFor);
  const origin = restarted.consoleOrigin(agentId);
  const stop = () => restarted.stop(origin, f.project.id, first.workId);
  const submit = (requestId) =>
    restarted.submit(origin, {
      projectId: f.project.id,
      instruction: "继续项目",
      parentRunId: first.workId,
      requestId,
    });
  const previous = () => restarted.store.get(agentId, first.workId);

  await restarted.recover();
  assert.deepEqual(cancellations, [
    {
      session: nativeSession,
      cwd: restarted.cwd(previous()),
      url: originalHost,
    },
  ]);
  assert.equal(previous().occupied, false);
  const blocked = submit("old-writer-active");
  await f.settle();
  assert.equal(
    restarted.store.get(agentId, blocked.workId).errorCode,
    "PROJECT_WORK_BUSY",
  );
  assert.equal(launches.length, 1);
  assert.equal(cancellations.length, 2);

  backend.baseUrl = "http://127.0.0.1:41002";
  assert.equal((await stop()).stopping, true);
  assert.equal(cancellations.length, 2);
  backend.baseUrl = originalHost;

  busy = false;
  assert.equal((await stop()).stopping, false);
  assert.equal(previous().nativeSession, undefined);
  const continued = submit("old-writer-stopped");
  await f.settle();
  assert.equal(restarted.store.get(agentId, continued.workId).state, "done");
  assert.deepEqual(launches[1], {
    cwd: original.cwd,
    session: undefined,
    model: "second-model",
  });
});

test("a busy DSH resume cannot dispatch a replacement into the old workspace before it is idle", async (t) => {
  for (const outcome of ["idle", "cancel failed", "still busy"]) {
    await t.test(outcome, async (t) => {
      const sessions = new Map();
      const prompts = [];
      const cancellations = [];
      const ok = (value) => ({ result: { ok: true, value } });
      let busySession, client;
      let canStop = outcome === "idle";
      const dsh = nativeProjectWorkRunner("dsh-resume-fixture", (cwd) => {
        const prompt = Promise.withResolvers();
        let followed;
        client = {
          workspace: {
            create: async () => ok({ workspace: { workspaceId: "work" } }),
          },
          sessions: {
            async list() {
              return ok({
                items: [...sessions].map(([sessionId, cwd]) => ({
                  sessionId,
                  cwd,
                  agentPreset: "standard",
                  running: sessionId === busySession,
                })),
              });
            },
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
                  records: Array.from({ length: 200 }, () => ({
                    event: { type: "assistant/message" },
                  })),
                  hasMore: true,
                  projections: {
                    values: { inbox: { "next-turn": [], "next-step": [] } },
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
            if (canStop) busySession = undefined;
            else if (outcome === "cancel failed")
              throw Error("PROVIDER_UNAVAILABLE");
            return { removed: 1 };
          },
        };
        return new DshProjectWork(client, cwd);
      });
      const runner = {
        ...dsh,
        recover: (id, signal, cwd) =>
          stopDshProjectWork(client, id, signal, fs.realpathSync(cwd)),
      };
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
        f.submit("still-writing", { parentRunId: resumed.workId });
        await f.settle();
        assert.equal(f.read().state, "failed");
        assert.equal(f.read().errorCode, "PROJECT_WORK_BUSY");
        assert.deepEqual(prompts, [original]);
        canStop = true;
        f.submit("continue", { parentRunId: resumed.workId });
        await f.settle();
        assert.equal(f.read().state, "done");
        assert.equal(prompts.length, 2);
        assert.equal(prompts[1].cwd, original.cwd);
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

test("a replaced project directory cannot contribute attachments", async (t) => {
  const f = await workFixture(t, ({ cwd }) => {
    const projectRoot = path.dirname(cwd);
    const replacement = path.join(f.root, "replacement");
    fs.mkdirSync(path.join(replacement, "files"), { recursive: true });
    fs.writeFileSync(
      path.join(replacement, "files", "page.md"),
      "foreign file",
    );
    fs.renameSync(projectRoot, projectRoot + ".old");
    fs.symlinkSync(
      replacement,
      projectRoot,
      process.platform === "win32" ? "junction" : "dir",
    );
    return { summary: "Completed", artifacts: ["page.md"] };
  });
  f.submit("directory-replaced");
  await f.settle();
  const run = f.read();
  assert.equal(run.state, "done");
  assert.equal(run.summary, "Completed");
  assert.deepEqual(run.artifacts, []);
  assert.equal(
    run.artifactFailures[0].code,
    "PROJECT_WORK_WORKSPACE_UNVERIFIED",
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
  assert.equal(f.read().state, "done");
  assert.equal(f.read().artifacts.length, 0);
  assert.equal(f.read().artifactFailures.length, 1);
});

test("a materialized input that becomes protected blocks results and reuse of the shared directory", async (t) => {
  for (const protection of ["operations", "repository"]) {
    await t.test(protection, async (t) => {
      const opened = Promise.withResolvers();
      const release = Promise.withResolvers();
      let calls = 0;
      const f = await workFixture(t, async ({ cwd, inputs }) => {
        calls++;
        const original = fs.readFileSync(path.join(cwd, inputs[0]), "utf8");
        opened.resolve();
        await release.promise;
        fs.writeFileSync(
          path.join(cwd, "derived.txt"),
          "expanded: " + original,
        );
        return { summary: original, artifacts: ["derived.txt"] };
      });
      const { agentId } = f.origin;
      const files = f.runtime.files;
      const policy = f.runtime.agent(agentId).files;
      const bytes = Buffer.from("fixture explicit input");
      const { fileId } = files.put(agentId, bytes, "source.txt", policy);
      const first = f.submit("protection-transition", { inputs: [fileId] });
      await opened.promise;
      files.put(
        agentId,
        bytes,
        "protected.txt",
        policy,
        {},
        protection === "operations",
        protection === "repository" ? ["example/private"] : [],
      );
      assert.equal(f.service.publicFile(agentId, fileId), false);
      release.resolve();
      await f.settle();
      const result = f.read();
      assert.equal(result.state, "failed");
      assert.equal(result.errorCode, "RECALL_SOURCE_NOT_ALLOWED");
      assert.notEqual(result.summary, bytes.toString());
      assert.deepEqual(result.artifacts, []);
      assert.deepEqual(
        files.scan(agentId).items.map((item) => item.fileId),
        [fileId],
      );

      const restarted = new ProjectWork(f.runtime, f.service.runnerFor);
      await restarted.recover();
      restarted.submit(restarted.consoleOrigin(agentId), {
        projectId: f.project.id,
        requestId: "continued-without-new-input",
        instruction: "继续工作",
        parentRunId: first.workId,
      });
      await f.settle();
      assert.equal(calls, 1);
      assert.equal(
        restarted.view(restarted.consoleOrigin(agentId), f.project.id).latest
          .errorCode,
        "RECALL_SOURCE_NOT_ALLOWED",
      );
    });
  }
});

test("deleting a public generated input does not block shared project continuation", async (t) => {
  const calls = [];
  const f = await workFixture(t, ({ cwd }) => {
    calls.push(cwd);
    fs.writeFileSync(path.join(cwd, "work.txt"), "round " + calls.length);
    return { artifacts: ["work.txt"] };
  });
  const { agentId } = f.origin;
  const files = f.runtime.files;
  const policy = f.runtime.agent(agentId).files;
  const { fileId } = files.put(
    agentId,
    Buffer.from("public input"),
    "source.txt",
    policy,
    { kind: "generated-text" },
  );
  f.submit("first", { inputs: [fileId] });
  await f.settle();
  assert.equal(f.read().state, "done");
  files.deleteGenerated(agentId, fileId, () => {
    assert(f.service.publicFile(agentId, fileId));
  });
  f.submit("continue");
  await f.settle();
  assert.deepEqual(calls, [calls[0], calls[0]]);
  assert.equal(f.read().state, "done");
  assert.equal(f.read().artifacts.length, 1);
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
  assert.equal(data.tables.project_work_deliveries, undefined);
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

test("DSH stops preserve the project directory and only keep session IDs when still busy", async (t) => {
  const cases = [
    { trigger: "stop", idle: true },
    { trigger: "stop", idle: false },
    { trigger: "stop", idle: true, truncated: true, omitPaging: true },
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
            async list() {
              confirmed.push(session);
              return ok({
                items: [
                  {
                    sessionId: session,
                    cwd,
                    agentPreset: "standard",
                    running: !sessionIdle,
                  },
                ],
              });
            },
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
              const records = [];
              if (checking) {
                if (truncated)
                  for (let i = 0; i < 200; i++)
                    records.push({ event: { type: "assistant/message" } });
                if (truncated && sessionIdle && !omitPaging)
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
      if (!idle) {
        f.submit("while-writing", { parentRunId: first.workId });
        await f.settle();
        assert.equal(f.read().errorCode, "PROJECT_WORK_BUSY");
        assert.equal(runs.length, 1);
        const retry = () =>
          f.service.stop(f.origin, f.project.id, first.workId);
        assert.equal((await retry()).stopping, true);
        assert.equal(
          f.service.store.get(agentId, first.workId).nativeSession,
          oldSession,
        );
        sessionIdle = true;
        assert.equal((await retry()).stopping, false);
      }
      f.submit("continue", { parentRunId: first.workId });
      await f.settle();
      assert.equal(f.read().state, "done");
      assert.equal(runs.length, 2);
      assert.equal(runs[1].session, undefined);
      assert.equal(runs[1].cwd, runs[0].cwd);
      assert.equal(
        fs.readFileSync(path.join(runs[1].cwd, "partial.txt"), "utf8"),
        "old work",
      );
    });
  }
});

test(
  "a delayed DSH admission is cancelled on its own session after the project is interrupted",
  { concurrency: 2 },
  async (t) => {
    await Promise.all(
      ["stop", "permissions"].map((action) =>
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
                list: async () =>
                  ok({
                    items: [
                      {
                        sessionId: workSession,
                        cwd,
                        agentPreset: "standard",
                        running: false,
                      },
                    ],
                  }),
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
          assert(ctx.requestEvents.has(archived.id));
          const origin = f.service.qqOrigin(ctx);
          const { workId } = f.service.submit(origin, {
            projectId: f.project.id,
            instruction: "写时钟",
            requestId: "late-native-admission",
          });
          const id = await prompt.promise;
          try {
            if (action === "stop") f.service.stop(origin, f.project.id, workId);
            else {
              const policy = f.runtime.agent(agentId).files;
              await f.runtime.changeFilePermissions(
                agentId,
                {
                  ...policy,
                  enabled: false,
                },
                f.runtime.configStore.revision,
              );
              await f.runtime.changeFilePermissions(
                agentId,
                policy,
                f.runtime.configStore.revision,
              );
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

test("interrupted and legacy work continue in the shared project directory", async (t) => {
  const seen = [];
  const f = await workFixture(t, ({ cwd, session }) => {
    seen.push({ cwd, session });
    assert.equal(
      fs.readFileSync(path.join(cwd, "clock.html"), "utf8"),
      "prior work",
    );
    assert.equal(
      fs.readFileSync(path.join(cwd, "inputs-format.md"), "utf8"),
      "guide",
    );
    if (seen.length === 1)
      assert(!fs.existsSync(path.join(cwd, `inputs-${legacyId}`)));
    return {
      artifacts: ["clock.html", "inputs-format.md"],
      session: "new-session",
    };
  });
  const { agentId } = f.origin;
  const legacyId = randomUUID();
  const oldCwd = f.service.workspaceDirectory(agentId, legacyId);
  fs.mkdirSync(oldCwd, { recursive: true });
  fs.writeFileSync(path.join(oldCwd, "clock.html"), "prior work");
  fs.writeFileSync(path.join(oldCwd, "inputs-format.md"), "guide");
  fs.mkdirSync(path.join(oldCwd, `inputs-${legacyId}`));
  fs.writeFileSync(
    path.join(oldCwd, `inputs-${legacyId}`, "1-file.txt"),
    "old attachment",
  );
  const { run } = f.service.store.admit({
    workId: legacyId,
    workspaceId: legacyId,
    projectId: f.project.id,
    agentId,
    origin: f.origin,
    configSignature: f.service.backend(agentId).signature,
    requestId: "legacy",
    state: "queued",
    deliveryState: "none",
    attempt: 1,
  });
  assert(
    f.service.store.update(
      { ...run, state: "running" },
      { from: "queued", occupied: true },
    ),
  );
  await f.service.recover();
  assert.equal(f.service.store.get(agentId, legacyId).state, "interrupted");
  const first = f.submit("resume");
  await f.settle();
  assert.equal(f.read().state, "done");
  assert.equal(seen[0].cwd, fs.realpathSync(f.service.cwd(run)));
  assert.equal(seen[0].session, undefined);
  assert(
    f
      .read()
      .artifacts.some(
        ({ relativePath }) => relativePath === "inputs-format.md",
      ),
  );
  assert(fs.existsSync(path.join(oldCwd, "clock.html")));
  f.submit("next", { parentRunId: first.workId });
  await f.settle();
  assert.equal(seen[1].cwd, seen[0].cwd);
  assert.equal(seen[1].session, "new-session");
});

test("legacy workspace migration retains explicit inputs after staging files were removed", async (t) => {
  const bytes = Buffer.from("public legacy input");
  let calls = 0;
  const f = await workFixture(t, ({ cwd }) => {
    calls++;
    assert.deepEqual(fs.readFileSync(path.join(cwd, "draft.txt")), bytes);
    return { summary: "Draft retained" };
  });
  const { agentId } = f.origin;
  const files = f.runtime.files;
  const policy = f.runtime.agent(agentId).files;
  const { fileId } = files.put(agentId, bytes, "input.txt", policy);
  const workId = randomUUID();
  const oldCwd = f.service.workspaceDirectory(agentId, workId);
  fs.mkdirSync(oldCwd, { recursive: true });
  // The successful old run retained its draft but removed its temporary copy.
  fs.writeFileSync(path.join(oldCwd, "draft.txt"), bytes);
  const { run } = f.service.store.admit({
    workId,
    workspaceId: workId,
    projectId: f.project.id,
    agentId,
    origin: f.origin,
    inputs: [fileId],
    requestId: "legacy",
    state: "queued",
    deliveryState: "none",
    attempt: 1,
  });
  assert(
    f.service.store.update(
      { ...run, state: "done", deliveryState: "registered" },
      { from: "queued", occupied: false },
    ),
  );
  const migrated = f.submit("migrate");
  await f.settle();
  assert.equal(f.read().state, "done");
  assert.deepEqual(
    f.service.store.get(agentId, migrated.workId).materializedInputs,
    [fileId],
  );

  files.put(agentId, bytes, "input.txt", policy, {}, true);
  f.submit("after-protection");
  await f.settle();
  assert.equal(f.read().errorCode, "RECALL_SOURCE_NOT_ALLOWED");
  assert.equal(calls, 1);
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
  assert.equal(f.runtime.files.list(f.origin.agentId).items.length, 1);
  const b = f.submit("intro", { parentRunId: a.workId });
  await f.settle();
  assert.equal(f.read().artifacts[0].version, 2);
  f.submit("index", { parentRunId: b.workId });
  await f.settle();
  assert.equal(f.read().artifacts[0].version, 2);
});
