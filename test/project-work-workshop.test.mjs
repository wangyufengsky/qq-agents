/* global document, getComputedStyle */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { unzipSync, strFromU8 } from "fflate";
import { chromium } from "playwright-core";
import { ProjectWork } from "../src/core/project-work.mjs";
import { FileStore } from "../src/tools/files.mjs";
import { sendFile } from "../src/tools/file-tools.mjs";
import { withImmediateTransaction } from "../src/core/sqlite-transaction.mjs";
import { createServer } from "../src/server.mjs";
import { semanticInputVersion } from "../src/memory/input-state.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import {
  config,
  fixture,
  settle,
  sendReviewed,
  deliverFixtureToolOutput,
} from "./helpers.mjs";

const agentId = "agent-0";
const draft = {
  "web/index.html":
    '<meta charset=utf-8><link rel=stylesheet href="./assets/style.css"><h1>时钟</h1><img src="./clock.svg"><script type=module src="./assets/main.js"></script>',
  "web/assets/style.css": "h1{color:rgb(45, 65, 85)}",
  "web/assets/main.js": `
    const result = document.body.dataset;
    result.clockReady = "yes";
    try { result.shell = parent.localStorage.getItem("workshop-fixture"); }
    catch { result.shell = "isolated"; }
    try { result.cookie = document.cookie; }
    catch { result.cookie = "isolated"; }
    try {
      await fetch("/api/project/work", { credentials: "include" });
      result.management = "connected";
    } catch { result.management = "blocked"; }
    result.asset = (await (await fetch(new URL("../clock.svg", import.meta.url))).text()).startsWith("<svg") ? "loaded" : "missing";
  `,
  "web/clock.svg":
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><circle cx="5" cy="5" r="5"/></svg>',
  "说明.md": "# 时钟说明",
};

function setup(t, { cfg = config(1), clock, model, run } = {}) {
  cfg.agents[0].ownerIds = ["30000"];
  cfg.agents[0].files.enabled = true;
  const f = fixture(t, { cfg, clock, run: model });
  const { runtime } = f;
  runtime.files = new FileStore(path.join(f.root, "files"));
  const calls = [];
  const service = (runtime.projectWork = new ProjectWork(runtime, () => ({
    signature: "fixture",
    quiesce: async () => true,
    run: async (input) => {
      calls.push(input);
      if (run) return run(input);
      for (const [name, value] of Object.entries(draft)) {
        fs.mkdirSync(path.dirname(path.join(input.cwd, name)), {
          recursive: true,
        });
        fs.writeFileSync(path.join(input.cwd, name), value);
      }
      input.reportCheck("本地检查", 0);
      return { summary: "作品完成。", artifacts: Object.keys(draft) };
    },
  })));
  const memory = f.store.bind(agentId);
  const project = memory.identity.saveProject(
    { title: "工坊", why: "合成时钟" },
    { now: runtime.now() },
  );
  const origin = service.consoleOrigin(agentId);
  const task = (requestId, more = {}) => ({
    projectId: project.id,
    instruction: "制作时钟",
    requestId,
    ...more,
  });
  const work = () => Promise.all([...runtime.work]);
  return { ...f, service, memory, project, origin, task, work, calls };
}

async function web(t, f) {
  const token = "test-admin-token-placeholder";
  const server = createServer({ runtime: f.runtime, token });
  const base = "http://127.0.0.1:" + (await server.listen());
  t.after(() => server.close());
  const headers = {
    "x-admin-token": token,
    "content-type": "application/json",
  };
  const start = f.service.submit(f.origin, f.task("make-web"));
  await f.work();
  const scope = { agentId, projectId: f.project.id, workId: start.workId };
  const preview = (values = scope, authenticated = true) =>
    fetch(base + "/api/project/work/preview", {
      method: "POST",
      headers: authenticated ? headers : { "content-type": "application/json" },
      body: JSON.stringify(values),
    });
  const zip = (values = scope) =>
    fetch(base + "/api/project/work/zip?" + new URLSearchParams(values), {
      headers,
    });
  const markdown = (relativePath, values = scope, authenticated = true) =>
    fetch(
      base +
        "/api/project/work/markdown?" +
        new URLSearchParams({ ...values, relativePath }),
      {
        headers: authenticated ? headers : {},
      },
    );
  return { base, scope, preview, zip, markdown, headers };
}

test("preview and ZIP preserve immutable files when a project stops accepting work", async (t) => {
  const f = setup(t);
  const { base, preview, zip, scope } = await web(t, f);
  const authored = f.service.store.get(agentId, scope.workId);
  fs.writeFileSync(
    path.join(f.service.cwd(authored), "web/index.html"),
    "new unsnapshotted text",
  );
  assert.equal((await preview(scope, false)).status, 401);
  const { files } = await (await preview()).json();
  assert.deepEqual(
    files.map(({ relativePath }) => relativePath),
    ["web/index.html", "web/clock.svg", "说明.md"],
  );
  const html = files[0].url.replace("/view/", "/asset/");
  assert.equal(
    await (await fetch(base + html)).text(),
    draft["web/index.html"],
  );
  const foreignAsset = html.replace("index.html", "not-in-pack.js");
  assert.equal((await fetch(base + foreignAsset)).ok, false);
  assert.equal(
    (
      await fetch(base + html, {
        headers: { origin: "https://example.invalid" },
      })
    ).ok,
    false,
  );
  const zipResponse = await zip();
  assert.equal(zipResponse.headers.get("content-type"), "application/zip");
  const archive = unzipSync(new Uint8Array(await zipResponse.arrayBuffer()));
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(archive).map(([name, bytes]) => [name, strFromU8(bytes)]),
    ),
    draft,
  );
  const latest = f.memory.identity.project(f.project.id);
  f.memory.identity.saveProject(
    {
      id: latest.id,
      expectedRevision: latest.revision,
      status: "paused",
    },
    { now: f.runtime.now() },
  );
  assert.equal(f.service.view(f.origin, f.project.id).canSubmit, false);
  assert.throws(
    () => f.service.submit(f.origin, f.task("paused")),
    /PROJECT_WORK_DISABLED/,
  );
  assert((await fetch(base + html)).ok);
  assert((await zip()).ok);
  assert((await preview()).ok);
  const paused = f.memory.identity.project(f.project.id);
  f.memory.identity.saveProject(
    {
      id: paused.id,
      expectedRevision: paused.revision,
      status: "done",
      outcome: "作品已完成",
    },
    { now: f.runtime.now() },
  );
  assert((await zip()).ok);
  assert.equal(
    f.service.view(f.origin, f.project.id).featured.workId,
    scope.workId,
  );
});

test("Markdown uses the snapshot path when a different extension shares its bytes", async (t) => {
  const content = "# 说明\n\n" + "时钟设置。\n".repeat(1600);
  const f = setup(t, {
    run: ({ cwd, instruction }) => {
      const artifacts =
        instruction === "交付另一份"
          ? ["latest.html"]
          : ["guide.md", "guide.html"];
      for (const name of artifacts)
        fs.writeFileSync(path.join(cwd, name), content);
      return { artifacts };
    },
  });
  const { base, preview, scope, markdown: readMarkdown } = await web(t, f);
  const [markdown, html] = (await (await preview()).json()).files;
  assert.equal(markdown.fileId, html.fileId);
  assert.equal(markdown.markdown, true);
  assert.equal(markdown.url, undefined);
  assert.equal(
    (await readMarkdown(markdown.relativePath, scope, false)).status,
    401,
  );
  const first = await readMarkdown(markdown.relativePath);
  assert.equal(first.status, 200);
  assert.equal((await first.json()).text, content);

  const next = f.service.submit(
    f.origin,
    f.task("same-bytes-next-round", { instruction: "交付另一份" }),
  );
  await f.work();
  const [later] = (
    await (await preview({ ...scope, workId: next.workId })).json()
  ).files;
  assert.equal(later.fileId, markdown.fileId);
  assert.equal(
    (await (await readMarkdown(markdown.relativePath)).json()).text,
    content,
  );
  assert.equal(
    (
      await readMarkdown(markdown.relativePath, {
        ...scope,
        workId: next.workId,
      })
    ).ok,
    false,
  );
  assert.equal(
    await (await fetch(base + later.url.replace("/view/", "/asset/"))).text(),
    content,
  );
});

test("Chromium runs a multifile work in an opaque origin and leaves the console isolated", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    return t.skip("local Chromium unavailable");
  }
  const f = setup(t);
  const { base, headers } = await web(t, f);
  const view = f.service.view.bind(f.service);
  t.mock.method(f.service, "view", (...args) => ({
    ...view(...args),
    busyElsewhere: true,
  }));
  const old = f.memory.identity.saveProject(
    { title: "旧项目", why: "只有文字的个人项目" },
    { now: f.runtime.now() },
  );
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 900 } });
  page.setDefaultTimeout(10_000);
  await page.addInitScript((credential) => {
    sessionStorage.setItem("qq-unified-token", credential);
    localStorage.setItem("workshop-fixture", "synthetic-console-only");
    document.cookie = "workshop-fixture=synthetic-console-only";
  }, headers["x-admin-token"]);
  await page.goto(base + "/?view=projects&agentId=agent-0");
  await page.locator(`[data-project-open="${f.project.id}"]`).click();
  const stage = page.locator(".project-stage");
  const content = stage.frameLocator("iframe").frameLocator("iframe");
  const work = content.locator("body");
  await work.locator('xpath=self::*[@data-asset="loaded"]').waitFor();
  assert.equal(await work.getAttribute("data-clock-ready"), "yes");
  assert.equal(await work.getAttribute("data-shell"), "isolated");
  assert.equal(await work.getAttribute("data-cookie"), "isolated");
  assert.equal(await work.getAttribute("data-management"), "blocked");
  assert.equal(
    await content
      .locator("h1")
      .evaluate((node) => getComputedStyle(node).color),
    "rgb(45, 65, 85)",
  );
  assert.equal(
    await content.locator("img").evaluate((img) => img.naturalWidth),
    10,
  );
  const bounds = await stage.boundingBox();
  assert(bounds.x >= 0 && bounds.x + bounds.width <= 375);
  assert(bounds.y < (await page.locator("[data-work-task]").boundingBox()).y);
  const open = page.waitForEvent("popup");
  await stage.getByRole("link", { name: "新窗口打开" }).click();
  const popup = await open;
  await popup
    .frameLocator("iframe")
    .locator('body[data-asset="loaded"]')
    .waitFor();
  await popup.close();
  await stage.getByRole("button", { name: "web/clock.svg" }).click();
  await content.locator("circle").waitFor({ state: "attached" });
  await stage.getByRole("button", { name: "说明.md" }).click();
  assert.equal(await stage.locator("article h1").textContent(), "时钟说明");
  const download = page.waitForEvent("download");
  await stage.getByRole("button", { name: "打包下载（ZIP）" }).click();
  assert.equal((await download).suggestedFilename(), "project-work.zip");
  const current = f.memory.identity.project(f.project.id);
  f.memory.identity.saveProject(
    {
      id: current.id,
      expectedRevision: current.revision,
      status: "done",
      outcome: "完成",
    },
    { now: f.runtime.now() },
  );
  await page.locator("[data-project-refresh]").click();
  await stage.getByRole("heading", { name: "作品", exact: true }).waitFor();
  assert.equal(await page.locator("[data-work-task]").count(), 0);
  assert.equal(
    await page
      .locator(
        "[data-work-timeline] article, [data-work-timeline] details.project-run",
      )
      .count(),
    1,
  );
  await page.locator("[data-project-back]").click();
  await page.locator(`[data-project-open="${old.id}"]`).click();
  await page.getByRole("heading", { name: "旧项目", exact: true }).waitFor();
  assert.equal(await stage.isVisible(), false);
  const runnerFor = f.service.runnerFor.bind(f.service);
  t.mock.method(f.service, "runnerFor", (...args) => ({
    ...runnerFor(...args),
    run: async ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, "notes.txt"), "可下载的作品");
      return { artifacts: ["notes.txt"] };
    },
  }));
  f.service.submit(f.origin, f.task("download-only", { projectId: old.id }));
  await f.work();
  await page.locator("[data-project-refresh]").click();
  await stage.getByText("本轮作品可以打包下载。").waitFor();
  assert.equal(await stage.locator("iframe").count(), 0);
});

function requestContext(f, conversation, senderId, opts = {}) {
  const modes = opts.segments ?? [
    { type: "text", data: { text: opts.body ?? "制作时钟" } },
  ];
  const event = f.memory.append({
    conversation,
    connectionId: "qq-0",
    kind: "message.received",
    direction: "in",
    status: "observed",
    origin: "live",
    senderId,
    body: opts.body ?? "制作时钟",
    messageId: opts.id,
    dedupe: "workshop-request-" + opts.id,
    payload: {
      trustedInput: true,
      accountId: "10000",
      segments: modes,
      raw: { sender: { role: opts.rank } },
    },
  });
  const ctx = f.runtime.makeContext(agentId, conversation);
  const row = f.store.db
    .prepare("SELECT * FROM events WHERE id=?")
    .get(event.id);
  ctx.requestEvents.add(event.id);
  ctx.requestVersions = new Map([[event.id, semanticInputVersion(row)]]);
  return { event, ctx };
}

test("role requesters share the project across private chat, groups and the console", async (t) => {
  const cfg = config(1);
  cfg.agents[0].workRequesterIds = ["30300", "30400"];
  cfg.agents[0].allow.users.push("30300");
  const f = setup(t, { cfg });
  f.runtime.conversations.request = () => ({ queued: true });
  const make = (id, conversation, sender, opts) =>
    requestContext(f, conversation, sender, { id, ...opts });
  const task = (ctx, action, extra = {}) =>
    f.runtime.callTool(
      ctx,
      "project_work",
      action === "submit"
        ? f.task("request-" + extra.id, {
            action,
            parentRunId: extra.parentRunId,
            sourceEventId: extra.sourceEventId,
            instruction: "整理后执行",
          })
        : {
            action,
            projectId: f.project.id,
            ...(action === "stop" ? { workId: extra.workId } : {}),
          },
    );
  const first = f.service.submit(f.origin, f.task("from-console"));
  await f.work();
  const original = f.service.view(f.origin, f.project.id).latest;
  const normal = make("20", "private:30300", "30300");
  assert.equal((await task(normal.ctx, "status")).latest.workId, first.workId);

  for (const [id, conversation, sender] of [
    ["21", "group:20000", "30000"],
    ["22", "group:20000", "30200"],
  ]) {
    const { ctx } = make(id, conversation, sender, { rank: "admin" });
    await assert.rejects(task(ctx, "submit", { id }), /PROJECT_WORK_DENIED/);
    await assert.rejects(task(ctx, "status"), /PROJECT_WORK_DENIED/);
    await assert.rejects(
      task(ctx, "stop", { workId: first.workId }),
      /PROJECT_WORK_DENIED/,
    );
  }

  const group = make("23", "group:20000", "30300", {
    segments: [
      { type: "reply", data: { id: "20" } },
      { type: "forward", data: { id: "fixture" } },
    ],
  });
  const side = make("24", "group:20000", "30200");
  group.ctx.requestEvents.add(side.event.id);
  group.ctx.requestVersions.set(
    side.event.id,
    side.ctx.requestVersions.get(side.event.id),
  );
  await assert.rejects(
    task(group.ctx, "submit", { id: "unbound-mixed" }),
    /PROJECT_WORK_SOURCE_REQUIRED/,
  );
  await assert.rejects(
    task(group.ctx, "submit", {
      id: "wrong-sender",
      sourceEventId: side.event.id,
    }),
    /PROJECT_WORK_DENIED/,
  );
  assert.equal((await task(group.ctx, "status")).latest.workId, first.workId);

  const actual = make("28", "group:20000", "30400", { body: "做个时钟" });
  group.ctx.requestEvents.add(actual.event.id);
  group.ctx.requestVersions.set(
    actual.event.id,
    actual.ctx.requestVersions.get(actual.event.id),
  );
  const second = await task(group.ctx, "submit", {
    id: "23",
    parentRunId: first.workId,
    sourceEventId: actual.event.id,
  });
  assert.equal(
    f.service.store.get(agentId, second.workId).origin.requester,
    "30400",
  );
  await f.work();
  assert.equal(f.calls[0].cwd, f.calls[1].cwd);
  assert.equal(f.calls[1].instruction, "整理后执行");
  assert.equal(
    (await task(normal.ctx, "stop", { workId: second.workId })).state,
    "done",
  );
  const result = f.service.inbox(group.ctx)[0];
  assert.equal(result.id, second.workId);
  assert.equal(result.artifacts.length, 5);
  assert.deepEqual(
    f.service.view(f.origin, f.project.id).timeline.map(({ scope }) => scope),
    ["group", "console"],
  );
  f.store.db
    .prepare("UPDATE events SET status='recalled' WHERE id=?")
    .run(group.event.id);
  assert.equal(f.service.inbox(group.ctx)[0].id, second.workId);

  const forward = make("25", "group:20001", "30300");
  f.runtime.contexts.seen(
    forward.ctx,
    f.memory.conversation(
      { conversation: forward.ctx.conversation },
      forward.ctx.conversation,
    ).items,
  );
  const transport = f.runtime.transports.get("qq-0");
  const sent = [];
  transport.sendFile = async (conversation, bytes, name) => {
    sent.push({ conversation, name, text: bytes.toString() });
    return { confirmed: true, messageId: "40001" };
  };
  await sendReviewed(
    async (args) => {
      try {
        return await sendFile(f.runtime, forward.ctx, args);
      } catch (error) {
        throw await deliverFixtureToolOutput(
          {
            finalizeToolOutput: (value, options) =>
              f.runtime.finalizeToolOutput(forward.ctx, value, options),
            commitToolOutput: (receipt, wire) =>
              f.runtime.commitToolOutput(forward.ctx, receipt, wire),
          },
          error,
        );
      }
    },
    { ...original.artifacts[0], requestId: "publish-console-artifact" },
  );
  assert.deepEqual(sent, [
    {
      conversation: "group:20001",
      name: "index.html",
      text: draft["web/index.html"],
    },
  ]);

  const protectedTurn = make("26", "private:30300", "30300");
  for (const marker of [
    "operations-result:fixture",
    "github-private:example/private",
  ]) {
    protectedTurn.ctx.privateRead.add(marker);
    await assert.rejects(
      task(protectedTurn.ctx, "submit", { id: marker }),
      /RECALL_SOURCE_NOT_ALLOWED/,
    );
    protectedTurn.ctx.privateRead.delete(marker);
  }
  assert.equal(f.calls.length, 2);
  f.runtime.agent(agentId).workRequesterIds = [];
  const owner = make("27", "private:30000", "30000");
  assert.equal((await task(owner.ctx, "status")).latest.workId, second.workId);
});

test("recovery wakes a pending result in its source chat without replaying work", async (t) => {
  const f = setup(t);
  const wakes = [];
  f.runtime.conversations.request = (_role, conversation, reason) => {
    wakes.push([conversation, reason]);
    return { queued: true };
  };
  const { ctx } = requestContext(f, "group:20000", "30000", { id: "30" });
  const work = await f.runtime.callTool(
    ctx,
    "project_work",
    f.task("group", { action: "submit" }),
  );
  await f.work();
  wakes.length = 0;
  const reopened = new ProjectWork(f.runtime);
  await reopened.recover();
  await f.work();
  assert.deepEqual(wakes, [["group:20000", "project-work"]]);
  assert.equal(reopened.inbox(ctx)[0].id, work.workId);
  reopened.acknowledge(ctx, [work.workId]);
  await reopened.recover();
  await f.work();
  assert.equal(wakes.length, 1);
  assert.equal(f.calls.length, 1);
});

test("the subject can advance an existing project in ordinary and idle turns", async (t) => {
  const cfg = config(1);
  cfg.agents[0].subject.enabled = true;
  let f;
  let last;
  let requests = 0;
  f = setup(t, {
    cfg,
    model: async ({ conversation, callTool, tools }) => {
      if (conversation !== "@subject") return;
      assert(tools.some(({ name }) => name === "project_work"));
      last = await callTool(
        "project_work",
        f.task("subject-" + ++requests, { action: "submit" }),
      );
    },
  });
  for (let i = 0; i < 3; i++) {
    await f.runtime.wake(agentId, "@subject", [
      { reason: i ? "subject-opportunity" : "fixture" },
    ]);
    await settle(f.runtime);
    await f.work();
  }
  assert.equal(f.calls.length, 3);
  assert.equal(new Set(f.calls.map(({ cwd }) => cwd)).size, 1);
  assert.equal(
    f.memory.identity.project(f.project.id).steps[0].runId,
    last.workId,
  );
});

test("presented administrator world speech alone can delegate, with a resident-private result", async (t) => {
  const cfg = config(2);
  const peer = "agent-1";
  cfg.gaia = {
    ...cfg.gaia,
    avatarRoles: [agentId, peer],
    lifeEnabled: true,
    lifeRoles: { [agentId]: "world", [peer]: "world" },
  };
  cfg.agents[1].paused = true;
  let now = 1_800_000_000_000;
  let phase;
  let f;
  let submitted;
  let opening;
  let rejectedVisit = false;
  f = setup(t, {
    cfg,
    clock: () => new Date(now),
    model: async ({ conversation, callTool, tools, prompt }) => {
      if (conversation !== "@world") return;
      opening = prompt;
      if (phase === "observe") return;
      assert(tools.some(({ name }) => name === "project_work"));
      const task = f.task("world-" + phase, {
        action: "submit",
      });
      if (phase === "administrator")
        submitted = await callTool("project_work", task);
      else {
        await assert.rejects(
          callTool("project_work", task),
          /PROJECT_WORK_DENIED/,
        );
        if (phase === "prior-visit") {
          assert.match(prompt, /上次到访的派活/);
          rejectedVisit = true;
        }
      }
    },
  });
  f.runtime.initializeRuntime();
  const world = f.runtime.gaia.worldFor(agentId);
  function walk(role, target) {
    const move = world
      .observe(role)
      .availableActions.find(
        ({ action, target: to }) => action === "move" && to === target,
      );
    assert(move);
    assert.equal(
      world.act(role, { ...move, requestId: "walk-" + role + "-" + target })
        .status,
      "succeeded",
    );
  }
  function door(role, direction) {
    const { generation, visitEpoch } = world.residentPresence(role);
    return withImmediateTransaction(world.db, () =>
      world.moveDoorResident(
        role,
        generation,
        visitEpoch,
        direction,
        direction + "-" + role + "-" + visitEpoch,
      ),
    );
  }
  const dispatch = async () => {
    now += 6_000;
    f.runtime.worldResidents.tick();
    await settle(f.runtime);
    await f.work();
  };
  for (const role of [agentId, peer]) {
    walk(role, "hall");
    door(role, "enter");
  }
  phase = "resident";
  world.publishResidentSpeech(world.residentPresence(peer), {
    requestId: "resident-fixture",
    text: "请制作时钟。",
  });
  f.runtime.worldResidents.wake(agentId, { kind: "owner-pet" });
  await dispatch();
  assert.equal(f.calls.length, 0);
  phase = "prior-visit";
  world.publishAdministratorSpeech(
    { requestId: "prior-visit-fixture", text: "上次到访的派活。" },
    () => {},
  );
  door(agentId, "exit");
  door(agentId, "enter");
  f.runtime.worldResidents.wake(agentId, { kind: "owner-pet" });
  await dispatch();
  assert.equal(f.calls.length, 0);
  assert.equal(rejectedVisit, true);
  phase = "administrator";
  world.publishAdministratorSpeech(
    {
      requestId: "administrator-fixture",
      text: "请制作时钟。",
    },
    () => {},
  );
  await dispatch();
  assert.equal(f.calls.length, 1);
  assert.equal(
    f.service.store.get(agentId, submitted.workId).origin.channel,
    "world",
  );
  const privateContext = f.runtime.makeContext(agentId, "@subject");
  const [result] = f.service.inbox(privateContext);
  assert.equal(result.id, submitted.workId);
  assert.equal(result.summary, "作品完成。");
  assert.equal(result.artifacts.length, 5);
  assert.deepEqual(
    f.service.inbox(f.runtime.makeContext(agentId, "@world")),
    [],
  );
  phase = "observe";
  door(agentId, "exit");
  f.runtime.worldResidents.wake(agentId, { kind: "owner-pet" });
  await dispatch();
  assert.doesNotMatch(opening, /现场交给我的作品做好了|作品完成/);
  assert.equal(f.service.inbox(privateContext)[0].id, submitted.workId);
  world.bindAvatar(agentId, "replacement-generation");
  assert.equal(f.service.inbox(privateContext)[0].id, submitted.workId);
});
