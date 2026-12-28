/* global document, getComputedStyle, window */
import { inlineGaia } from "./fixtures/gaia-wire.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { unzipSync, strFromU8 } from "fflate";
import { chromium } from "playwright-core";
import { validateConfig } from "../src/core/config.mjs";
import { safeToolFailure } from "../src/tools/errors.mjs";
import { ProjectWork } from "../src/core/project-work.mjs";
import { createSocietyItem } from "../src/gaia/society-items.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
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
    '<meta charset=utf-8><link rel=stylesheet href="./assets/style.css"><h1>时钟</h1><img src="./clock.svg"><button>敲钟</button><output></output><script type=module src="./assets/main.js"></script>',
  "web/assets/style.css": "h1{color:rgb(45, 65, 85)}",
  "web/assets/main.js": `
    const result = document.body.dataset;
    result.clockReady = "yes";
    document.querySelector("button").onclick=()=>document.querySelector("output").textContent="叮！";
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

function setup(
  t,
  { cfg = config(1), clock, model, run, draftFiles = draft } = {},
) {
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
      if (
        input.agentId === "agent-1" &&
        input.inputs.some((s) => s.includes("/website/"))
      ) {
        const src = path.join(input.cwd, "inputs-" + input.workId, "website");
        const from = path.join(src, "web/logic.js");
        const logic = fs
          .readFileSync(from, "utf8")
          .replace("海石竹", "山茶")
          .replace("野蔷薇", "茉莉");
        fs.cpSync(path.join(src, "web"), path.join(input.cwd, "web"), {
          recursive: true,
        });
        fs.writeFileSync(path.join(input.cwd, "web/logic.js"), logic);
        return {
          summary: "改作完成",
          artifacts: input.inputs.map((p) => p.split("/website/")[1]),
        };
      }
      for (const [name, value] of Object.entries(draftFiles)) {
        fs.mkdirSync(path.dirname(path.join(input.cwd, name)), {
          recursive: true,
        });
        fs.writeFileSync(path.join(input.cwd, name), value);
      }
      input.reportCheck("本地检查", 0);
      return { summary: "作品完成。", artifacts: Object.keys(draftFiles) };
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

function quota(f, projectId = f.project.id) {
  return f.service.view(f.origin, projectId).dailyQuota;
}

function addRequest(ctx, other) {
  ctx.requestEvents.add(other.event.id);
  ctx.requestVersions.set(
    other.event.id,
    other.ctx.requestVersions.get(other.event.id),
  );
}

function reached(used, limit, administratorSourceAvailable = false) {
  return (error) => {
    const failure = safeToolFailure(error);
    assert.equal(failure.code, "PROJECT_WORK_DAILY_LIMIT_REACHED");
    assert.equal(failure.used, used);
    assert.equal(failure.limit, limit);
    assert.match(failure.day, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(
      failure.hint.includes(
        "若本任务确由管理员发起，请传入管理员该条消息的 sourceEventId 重试",
      ),
      administratorSourceAvailable,
    );
    assert.match(
      failure.hint,
      limit === 0
        ? /每日限额已设为 0/
        : new RegExp(`已用 ${used} / ${limit} 次`),
    );
    return true;
  };
}

test("admitted chats share work and deliver artifacts across groups and the console", async (t) => {
  const cfg = config(1);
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

  const group = make("23", "group:20000", "30400", {
    rank: "admin",
    segments: [
      { type: "reply", data: { id: "20" } },
      { type: "forward", data: { id: "fixture" } },
    ],
  });
  const second = await task(group.ctx, "submit", {
    id: "23",
    parentRunId: first.workId,
    sourceEventId: group.event.id,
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

test("QQ project work uses current requests, with ordinary quota across chats and projects", async (t) => {
  const cfg = config(2);
  cfg.agents[0].allow.users.push("30300");
  cfg.agents[1].files.enabled = true;
  const f = setup(t, { cfg });
  f.runtime.conversations.request = () => ({ queued: true });
  const { runtime, service } = f;
  const make = (id, conversation, senderId, rank) =>
    requestContext(f, conversation, senderId, { id, rank });
  const submit = (ctx, id, extra) =>
    runtime.callTool(
      ctx,
      "project_work",
      f.task(id, { action: "submit", ...extra }),
    );
  const record = (workId) => service.store.get(agentId, workId);
  const member = make("member", "private:30300", "30300");
  const group = make("group-member", "group:20000", "30200", "admin");
  const administrator = make("group-owner", "group:20000", "30000");
  const ownerPrivate = make("private-owner", "private:30000", "30000");
  const autonomous = runtime.makeContext(agentId, "private:30000");
  const newProject = f.memory.identity.saveProject(
    { title: "第二项", why: "共用角色额度" },
    { now: runtime.now() },
  );
  for (const { ctx } of [member, group, administrator])
    assert(
      runtime
        .toolsFor(runtime.agent(agentId), ctx.conversation)
        .includes("project_work"),
    );
  assert(
    !runtime
      .toolsFor(runtime.agent(agentId), "private:30400")
      .includes("project_work"),
  );
  const foreign = make("foreign", "group:20001", "30000");
  addRequest(group.ctx, foreign);
  const recalled = make("recalled", "group:20000", "30000");
  addRequest(group.ctx, recalled);
  f.store.db
    .prepare("UPDATE events SET status='recalled' WHERE id=?")
    .run(recalled.event.id);
  const older = make("older", "group:20000", "30000");
  addRequest(group.ctx, administrator);
  for (const sourceEventId of [
    "missing",
    older.event.id,
    foreign.event.id,
    recalled.event.id,
  ])
    await assert.rejects(
      submit(group.ctx, "invalid", { sourceEventId }),
      /PROJECT_WORK_DENIED/,
    );
  await assert.rejects(
    submit(ownerPrivate.ctx, "wrong-private-source", {
      sourceEventId: member.event.id,
    }),
    /PROJECT_WORK_DENIED/,
  );
  const wrongPeer = make("wrong-peer", "private:30300", "30000");
  addRequest(member.ctx, wrongPeer);
  await assert.rejects(
    submit(member.ctx, "wrong-private-peer", {
      sourceEventId: wrongPeer.event.id,
    }),
    /PROJECT_WORK_DENIED/,
  );
  assert.equal(quota(f).used, 0);

  const privateWork = await submit(member.ctx, "private", {
    sourceEventId: member.event.id,
  });
  await f.work();
  assert.equal(record(privateWork.workId).origin.requester, "30300");
  assert.equal(record(privateWork.workId).quotaExempt, false);
  const mixed = await submit(group.ctx, "mixed");
  await f.work();
  assert.equal(record(mixed.workId).origin.requester, agentId);
  assert.equal(record(mixed.workId).quotaExempt, false);
  const callback = await submit(autonomous, "callback", {
    projectId: newProject.id,
  });
  await f.work();
  assert.equal(record(callback.workId).origin.requester, agentId);
  assert.equal(record(callback.workId).quotaExempt, false);
  assert.equal(quota(f).used, 3);
  assert.deepEqual(quota(f), quota(f, newProject.id));
  const role = runtime.agent(agentId);
  await assert.rejects(submit(group.ctx, "mixed-full"), reached(3, 3, true));
  for (const ctx of [member.ctx, autonomous])
    await assert.rejects(submit(ctx, "full"), reached(3, 3));
  await assert.rejects(
    submit(group.ctx, "explicit-member-full", {
      sourceEventId: group.event.id,
    }),
    reached(3, 3),
  );
  assert.equal(
    (
      await runtime.callTool(autonomous, "project_work", {
        action: "status",
        projectId: f.project.id,
      })
    ).latest.workId,
    mixed.workId,
  );

  role.workDailyLimit = 0;
  await assert.rejects(submit(group.ctx, "mixed-zero"), reached(3, 0, true));
  await assert.rejects(submit(autonomous, "autonomous-zero"), reached(3, 0));
  for (const [ctx, sourceEventId] of [
    [ownerPrivate.ctx, ownerPrivate.event.id],
    [administrator.ctx, undefined],
    [group.ctx, administrator.event.id],
  ]) {
    const accepted = await submit(
      ctx,
      "owner-" + ctx.conversation + "-" + sourceEventId,
      { sourceEventId },
    );
    await f.work();
    assert.equal(record(accepted.workId).quotaExempt, true);
  }
  const queued = service.submit(f.origin, f.task("console-zero"));
  assert.throws(
    () =>
      service.submit(
        service.qqOrigin(ownerPrivate.ctx, { submit: true }),
        f.task("owner-busy"),
      ),
    /PROJECT_WORK_BUSY/,
  );
  const stopped = await runtime.callTool(autonomous, "project_work", {
    action: "stop",
    projectId: f.project.id,
    workId: queued.workId,
  });
  assert.equal(stopped.stopping, true);
  await f.work();
  assert.equal(record(queued.workId).state, "stopped");
  assert.equal(record(queued.workId).quotaExempt, true);
  assert.equal(quota(f).used, 3);
  const peer = "agent-1";
  const peerProject = f.store
    .bind(peer)
    .identity.saveProject(
      { title: "另一角色的项目", why: "独立额度" },
      { now: runtime.now() },
    );
  const peerCtx = runtime.makeContext(peer, "group:20000");
  await submit(peerCtx, "peer", { projectId: peerProject.id });
  await f.work();
  assert.equal(
    service.view(service.consoleOrigin(peer), peerProject.id).dailyQuota.used,
    1,
  );
  assert.equal(quota(f).used, 3);
});

test("work quota replaces the retired field and accepts nonnegative safe integers", () => {
  const cfg = config(1);
  const [role] = cfg.agents;
  delete role.workDailyLimit;
  role.workRequesterIds = { obsolete: true };
  const [defaultRole] = validateConfig(cfg).agents;
  assert.equal(defaultRole.workDailyLimit, 3);
  assert(!Object.hasOwn(defaultRole, "workRequesterIds"));
  for (const value of [0, 1001, Number.MAX_SAFE_INTEGER]) {
    role.workDailyLimit = value;
    assert.equal(validateConfig(cfg).agents[0].workDailyLimit, value);
  }
  for (const value of [-1, 1.5, "3", Number.MAX_SAFE_INTEGER + 1]) {
    role.workDailyLimit = value;
    assert.throws(() => validateConfig(cfg), /workDailyLimit/);
  }
  role.workDailyLimit = 3;
  role.unrecognizedSetting = true;
  assert.throws(() => validateConfig(cfg), /unrecognizedSetting/);
});

test("saving 3 → 0 → 3 preserves the chat session and active project work", async (t) => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const f = setup(t, {
    run: async ({ signal }) => {
      started.resolve(signal);
      await finish.promise;
      return { summary: "项目完成" };
    },
  });
  const token = "test-admin-token-placeholder";
  const server = createServer({ runtime: f.runtime, token, allowLive: true });
  const base = "http://127.0.0.1:" + (await server.listen());
  t.after(() => server.close());
  const headers = {
    "x-admin-token": token,
    "content-type": "application/json",
  };
  const save = async (limit) => {
    const next = structuredClone(f.runtime.config);
    next.agents[0].workDailyLimit = limit;
    const response = await fetch(base + "/api/config", {
      method: "PUT",
      headers,
      body: JSON.stringify({ config: next, revision: f.configStore.revision }),
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.reconnectRequired, false);
    assert.equal(
      JSON.parse(fs.readFileSync(f.configStore.file)).agents[0].workDailyLimit,
      limit,
    );
    assert.equal(f.runtime.config.agents[0].workDailyLimit, limit);
  };
  f.runtime.conversations.request = () => ({ queued: true });
  const conversation = "group:20000";
  f.memory.setState(conversation, {
    ...f.memory.state(conversation),
    session: { backend: "codex", id: "quota-fixture-session" },
  });
  const ctx = f.runtime.makeContext(agentId, conversation);
  const submit = (id) =>
    f.runtime.callTool(ctx, "project_work", f.task(id, { action: "submit" }));
  const { workId } = await submit("before-save");
  const signal = await started.promise;
  try {
    await save(0);
    assert.equal(f.runtime.capability(ctx.token), ctx);
    assert.equal(ctx.controller.signal.aborted, false);
    assert.equal(signal.aborted, false);
    assert.equal(f.service.store.get(agentId, workId).state, "running");
    assert.equal(
      f.memory.state(conversation).session.id,
      "quota-fixture-session",
    );
    const view = await fetch(
      base +
        "/api/project/work?" +
        new URLSearchParams({
          agentId,
          projectId: f.project.id,
        }),
      { headers },
    ).then((response) => response.json());
    assert.equal(view.canSubmit, true);
    assert.deepEqual(view.dailyQuota, {
      ...quota(f),
      used: 1,
      limit: 0,
      remaining: 0,
    });
  } finally {
    finish.resolve();
    await f.work();
  }
  assert.equal(f.service.store.get(agentId, workId).state, "done");
  await assert.rejects(submit("after-zero"), reached(1, 0));
  const consoleResult = await fetch(base + "/api/project/work", {
    method: "POST",
    headers,
    body: JSON.stringify({
      ...f.task("console-at-zero"),
      action: "submit",
      agentId,
    }),
  });
  assert.equal(consoleResult.status, 200);
  const consoleWork = await consoleResult.json();
  await f.work();
  assert.equal(
    f.service.store.get(agentId, consoleWork.workId).quotaExempt,
    true,
  );
  assert.equal(quota(f).used, 1);
  await save(3);
  const resumed = await submit("after-three");
  await f.work();
  assert.equal(f.service.store.get(agentId, resumed.workId).state, "done");
  assert.equal(f.runtime.capability(ctx.token), ctx);
  assert.equal(
    f.memory.state(conversation).session.id,
    "quota-fixture-session",
  );
  assert.equal(quota(f).used, 2);
});

test("the subject can advance an existing project in ordinary and idle turns", async (t) => {
  const cfg = config(1);
  cfg.agents[0].subject.enabled = true;
  let f;
  let last;
  let requests = 0;
  let failure;
  f = setup(t, {
    cfg,
    model: async ({ conversation, callTool, tools }) => {
      if (conversation !== "@subject") return;
      assert(tools.some(({ name }) => name === "project_work"));
      try {
        last = await callTool(
          "project_work",
          f.task("subject-" + ++requests, { action: "submit" }),
        );
      } catch (error) {
        failure = safeToolFailure(error);
      }
    },
  });
  for (let i = 0; i < 4; i++) {
    await f.runtime.wake(agentId, "@subject", [
      { reason: i ? "subject-opportunity" : "fixture" },
    ]);
    await settle(f.runtime);
    await f.work();
  }
  assert.equal(f.calls.length, 3);
  assert.equal(failure?.code, "PROJECT_WORK_DAILY_LIMIT_REACHED");
  assert.equal(failure.used, 3);
  assert.doesNotMatch(failure.hint, /sourceEventId/);
  assert.equal(new Set(f.calls.map(({ cwd }) => cwd)).size, 1);
  assert.equal(
    f.memory.identity.project(f.project.id).steps[0].runId,
    last.workId,
  );
});

test("world tools only offer project work with a working runner", (t) => {
  const cfg = config(1);
  cfg.gaia = {
    ...cfg.gaia,
    avatarRoles: [agentId],
    lifeEnabled: true,
    lifeRoles: { [agentId]: "world" },
  };
  const { runtime, service } = setup(t, { cfg });
  runtime.initializeRuntime();
  const role = runtime.agent(agentId);
  const names = () => runtime.toolsFor(role, "@world");
  assert(names().includes("project_work"));
  t.mock.method(service, "runnerFor", () => undefined);
  assert(names().includes("gaia_observe"));
  assert(!names().includes("project_work"));
});

test("world work shares quota, with exemptions only for current on-site administrator speech", async (t) => {
  const cfg = config(2);
  const peer = "agent-1";
  cfg.gaia = {
    ...cfg.gaia,
    avatarRoles: [agentId, peer],
    lifeEnabled: true,
    lifeRoles: { [agentId]: "world", [peer]: "world" },
  };
  cfg.agents[0].tools.push(...GAIA_TOOLS);
  cfg.agents[1].paused = true;
  let now = 1_800_000_000_000;
  let phase;
  let f;
  let opening;
  let worldCall;
  let worldTools;
  let outcome;
  f = setup(t, {
    cfg,
    clock: () => new Date(now),
    model: async ({ conversation, callTool, tools, prompt }) => {
      if (conversation === "@subject" && phase === "subject") {
        outcome = await callTool(
          "project_work",
          f.task("subject-shared", { action: "submit" }),
        );
      }
      if (conversation !== "@world") return;
      opening = prompt;
      if (!worldCall) return;
      worldTools = tools.map(({ name }) => name);
      try {
        outcome = await worldCall(callTool, prompt);
      } catch (error) {
        outcome = error;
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
  const regular = f.runtime.makeContext(agentId, "group:20000");
  await f.runtime.callTool(
    regular,
    "project_work",
    f.task("qq-shared", { action: "submit" }),
  );
  await f.work();
  phase = "subject";
  f.runtime.agent(agentId).subject.enabled = true;
  await f.runtime.wake(agentId, "@subject", [{ reason: "fixture" }]);
  await settle(f.runtime);
  await f.work();
  assert.equal(quota(f).used, 2);
  phase = "world";
  const second = f.memory.identity.saveProject(
    { title: "世界的项目", why: "跨项目共用额度" },
    { now: f.runtime.now() },
  );
  const projectId = second.id;
  const trigger = async (run) => {
    outcome = undefined;
    worldCall = run;
    await dispatch();
    assert.notEqual(outcome, undefined, "expected a presented world turn");
    assert.equal(new Set(worldTools).size, worldTools.length);
    assert(worldTools.includes("project_work"));
    return outcome;
  };
  const submit = (id, sourceEventId) => (callTool) =>
    callTool(
      "project_work",
      f.task(id, { action: "submit", projectId, sourceEventId }),
    );
  const administrator = (requestId, text) =>
    world.publishAdministratorSpeech({ requestId, text }, () => {});
  const peerSpeech = (requestId) =>
    world.publishResidentSpeech(world.residentPresence(peer), {
      requestId,
      text: "请制作时钟。",
    });

  f.runtime.worldResidents.wake(agentId, { kind: "owner-pet" });
  const autonomous = await trigger(submit("world-autonomous"));
  const autonomousRun = f.service.store.get(agentId, autonomous.workId);
  assert.equal(autonomousRun.origin.requester, agentId);
  assert.equal(autonomousRun.quotaExempt, false);
  assert.equal(quota(f, projectId).used, 3);

  peerSpeech("resident-fixture");
  f.runtime.worldResidents.wake(agentId, { kind: "owner-move" });
  reached(3, 3)(await trigger(submit("resident-full")));

  const old = administrator("prior-visit-fixture", "上次到访的派活。");
  door(agentId, "exit");
  door(agentId, "enter");
  f.runtime.worldResidents.wake(agentId, { kind: "owner-pet" });
  const prior = await trigger(async (callTool, prompt) => {
    assert.match(prompt, /上次到访的派活/);
    assert(!prompt.includes(`"sourceEventId":"heard:${old.eventSeq}"`));
    await assert.rejects(
      submit("old-world-id", `heard:${old.eventSeq}`)(callTool),
      /PROJECT_WORK_DENIED/,
    );
    return submit("prior-visit")(callTool);
  });
  reached(3, 3)(prior);

  const pure = administrator("administrator-fixture", "请制作时钟。");
  const pureWork = await trigger(submit("administrator"));
  assert.equal(f.service.store.get(agentId, pureWork.workId).quotaExempt, true);
  assert.match(opening, new RegExp(`"sourceEventId":"heard:${pure.eventSeq}"`));
  assert.equal(quota(f).used, 3);

  f.runtime.agent(agentId).workDailyLimit = 4;
  peerSpeech("resident-mixed-budget");
  administrator("administrator-mixed-budget", "同轮打个招呼。");
  const mixed = await trigger(submit("mixed-with-budget"));
  assert.equal(f.service.store.get(agentId, mixed.workId).quotaExempt, false);
  assert.equal(quota(f).used, 4);

  f.runtime.agent(agentId).workDailyLimit = 0;
  const mixedPeer = peerSpeech("resident-mixed");
  const menu = administrator("administrator-mixed", "请继续制作时钟。");
  const submitted = await trigger(async (callTool, prompt) => {
    const sourceEventId = `heard:${menu.eventSeq}`;
    assert(prompt.includes(`"sourceEventId":"${sourceEventId}"`));
    await assert.rejects(
      submit("mixed-ordinary")(callTool),
      reached(4, 0, true),
    );
    await assert.rejects(
      submit("mixed-explicit-peer", `heard:${mixedPeer.eventSeq}`)(callTool),
      reached(4, 0),
    );
    await assert.rejects(
      submit("earlier-world-id", `heard:${pure.eventSeq}`)(callTool),
      /PROJECT_WORK_DENIED/,
    );
    await assert.rejects(
      submit("invalid-world-id", "heard:missing")(callTool),
      /PROJECT_WORK_DENIED/,
    );
    return submit("mixed-administrator", sourceEventId)(callTool);
  });
  assert.equal(
    f.service.store.get(agentId, submitted.workId).origin.channel,
    "world",
  );
  assert.equal(
    f.service.store.get(agentId, submitted.workId).quotaExempt,
    true,
  );
  assert.equal(quota(f).used, 4);

  f.runtime.worldResidents.wake(agentId, { kind: "owner-pet" });
  assert.equal(
    await trigger(async (callTool) => {
      const view = await callTool("project_work", {
        action: "status",
        projectId,
      });
      assert.equal(view.latest.workId, submitted.workId);
      const paths = view.latest.artifacts.map((a) => a.relativePath);
      const preview = await callTool("gaia_act", {
        ...view.webPreview.draft,
        requestId: "check-clock",
        files: paths.filter((p) => /\.(css|js|svg)$/.test(p)),
        placeId: "garden",
        name: "花园钟",
        description: "现场改完，挂在花园。",
      });
      assert.equal(preview.status, "succeeded");
      const site = await callTool("gaia_act", {
        action: "web.publish",
        requestId: "publish-clock",
        previewId: preview.requestId,
      });
      assert.equal(site.status, "succeeded");
      const society = await callTool("gaia_observe", {
        detail: "l1",
        focus: "society",
      });
      assert.ok(
        society.society.websites.some((s) => s.id === site.target && s.owned),
      );
      assert.equal(quota(f).used, 4);
      const stopped = await callTool("project_work", {
        action: "stop",
        projectId,
        workId: submitted.workId,
      });
      assert.equal(stopped.state, "done");
      door(agentId, "exit");
      await assert.rejects(
        callTool("project_work", { action: "status", projectId }),
        /GAIA_RESIDENT_STALE/,
      );
      return true;
    }),
    true,
  );
  const privateContext = f.runtime.makeContext(agentId, "@subject");
  const result = f.service
    .inbox(privateContext)
    .find(({ id }) => id === submitted.workId);
  assert.equal(result.summary, "作品完成。");
  assert.equal(result.artifacts.length, 5);
  assert.deepEqual(
    f.service.inbox(f.runtime.makeContext(agentId, "@world")),
    [],
  );
  worldCall = null;
  f.runtime.worldResidents.wake(agentId, { kind: "owner-pet" });
  await dispatch();
  assert.doesNotMatch(opening, /现场交给我的作品做好了|作品完成/);
  assert(
    f.service.inbox(privateContext).some(({ id }) => id === submitted.workId),
  );
  world.bindAvatar(agentId, "replacement-generation");
  assert(
    f.service.inbox(privateContext).some(({ id }) => id === submitted.workId),
  );
});

async function webAuthor(t, draftFiles = draft) {
  const cfg = config(3);
  cfg.gaia = {
    ...cfg.gaia,
    avatarRoles: [agentId, "agent-1", "agent-2"],
    lifeEnabled: true,
  };
  for (const agent of cfg.agents) {
    agent.files.enabled = true;
    agent.subject.enabled = true;
    agent.subject.offlineReview = true;
    agent.home.enabled = true;
    agent.tools.push(...GAIA_TOOLS);
  }
  let now = 1800000000000;
  let step;
  const f = setup(t, {
    cfg,
    draftFiles,
    clock: () => new Date(now),
    model: async ({ conversation, callTool, tools, prompt }) => {
      if (conversation === "@subject" && step)
        await step(callTool, tools, prompt);
    },
  });
  f.runtime.initializeRuntime();
  const w = await web(t, f);
  const turn = async (callback, identity = agentId) => {
    let error;
    let result;
    step = async (call, tools, prompt) => {
      try {
        result = await callback(call, tools, prompt);
      } catch (e) {
        error = e;
      }
    };
    await f.runtime.wake(identity, "@subject", [{ reason: "fixture" }]);
    await settle(f.runtime);
    step = undefined;
    if (error) throw error;
    assert.notEqual(result, undefined);
    return result;
  };
  const selection = {
    projectId: f.project.id,
    workId: w.scope.workId,
    entry: "web/index.html",
    files: ["web/assets/style.css", "web/assets/main.js", "web/clock.svg"],
    name: "小镇时钟",
    description: "看看街角的时间。",
    placeId: "garden",
  };
  const publish = async (call, tag, details = {}, target = {}) => {
    const preview = await call("gaia_act", {
      action: "web.preview",
      requestId: "check-" + tag,
      ...selection,
      ...details,
    });
    assert.equal(preview.status, "succeeded", JSON.stringify(preview));
    assert.deepEqual(preview.files, [
      selection.entry,
      ...selection.files,
      ...(details.logic ? [details.logic] : []),
    ]);
    const result = await call("gaia_act", {
      action: "web.publish",
      requestId: "show-" + tag,
      previewId: preview.requestId,
      ...target,
    });
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    return result;
  };
  const open = async (receipt) =>
    fetch(w.base + "/api/gaia/astral-web", {
      method: "POST",
      headers: w.headers,
      body: JSON.stringify({
        target: receipt.target,
        version: receipt.version,
      }),
    });
  return {
    ...f,
    ...w,
    turn,
    selection,
    publish,
    open,
    advance: (ms) => (now += ms),
  };
}

test("a published site is an explicit project snapshot with a replaceable, revocable entrance", async (t) => {
  const f = await webAuthor(t);
  const original = (await (await f.preview()).json()).files.find(
    (p) => p.relativePath === f.selection.entry,
  ).url;
  const [first, neighbor] = await f.turn(async (call, tools) => {
    const spec = tools.find((t) => t.name === "gaia_act");
    assert.match(
      spec.description,
      /主人格或世界回合有 project_work.*web\.preview/,
    );
    for (const name of ["web.preview", "web.publish", "web.withdraw"]) {
      assert.ok(spec.description.includes(name), name);
      assert.ok(JSON.stringify(spec.inputSchema).includes(name), name);
    }
    assert.match(
      tools.find((t) => t.name === "project_work").description,
      /web\.preview/,
    );
    assert.match(
      tools.find((t) => t.name === "gaia_observe").description,
      /society\.websites/,
    );
    const site = await f.publish(call, "first");
    const replay = await call("gaia_act", {
      action: "web.publish",
      requestId: "show-first",
      previewId: "check-first",
    });
    assert.equal(replay.eventSeq, site.eventSeq);
    const missing = await call("gaia_act", {
      action: "web.preview",
      ...f.selection,
      files: ["private.txt"],
      requestId: "missing",
    });
    assert.equal(missing.status, "rejected");
    return [site, await f.publish(call, "other", { name: "另一座钟" })];
  });
  const visit = () =>
    f.runtime.callModelTool(
      f.runtime.makeContext("agent-1", "@world"),
      "gaia_observe",
      { detail: "l1", focus: "society" },
    );
  const nearby = await f.runtime.callModelTool(
    f.runtime.makeContext("agent-1", "@world"),
    "gaia_observe",
    { detail: "l0" },
  );
  assert.deepEqual(nearby.seen.websites[0], {
    id: first.target,
    version: first.version,
    name: "小镇时钟",
  });
  const view = (await visit()).society.websites;
  assert.equal(view.length, 2);
  assert.equal(view.find((s) => s.id === first.target).name, "小镇时钟");
  assert.doesNotMatch(
    JSON.stringify(view),
    /说明|\.html|projectId|fileId|ticket/,
  );
  const other = f.runtime.makeContext("agent-1", "@world");
  const ref = { target: first.target, expectedVersion: first.version };
  assert.equal(
    (
      await f.runtime.callModelTool(other, "gaia_act", {
        action: "web.withdraw",
        requestId: "foreign",
        ...ref,
      })
    ).status,
    "rejected",
  );
  f.advance(21 * 60_000);
  assert.notEqual((await fetch(f.base + original)).status, 200);
  f.runtime.gaia.close();
  const opened = await (await f.open(first)).json();
  const url = new URL(opened.url, f.base);
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /时钟/);
  assert.equal((await fetch(new URL("clock.svg", url))).status, 200);
  assert.notEqual((await fetch(new URL("../说明.md", url))).status, 200);
  const reader = f.runtime.makeContext("agent-1", "@world");
  const pending = await f.runtime.callTool(
    reader,
    "gaia_observe",
    { detail: "l1", focus: "society" },
    { deferInput: true },
  );
  const replacement = await f.turn((call) =>
    f.publish(call, "again", { name: "暮色时钟" }, ref),
  );
  assert.equal(replacement.version, 2);
  assert.deepEqual(await f.runtime.directToolOutput(reader, pending), {
    status: "withheld",
  });
  assert.notEqual((await fetch(url)).status, 200);
  const latest = await (await f.open(replacement)).json();
  const withdrawn = await f.turn((call) =>
    call("gaia_act", {
      action: "web.withdraw",
      requestId: "close",
      target: first.target,
      expectedVersion: 2,
    }),
  );
  assert.equal(withdrawn.status, "succeeded");
  assert.notEqual((await fetch(f.base + latest.url)).status, 200);
  assert.deepEqual(
    (await visit()).society.websites.map((s) => s.id),
    [neighbor.target],
  );
  assert.equal((await f.open(neighbor)).status, 200);
});

// A new sandboxed frame can expose its DOM before Chromium routes pointer
// events to its surface. Confirm the hit inside the document, never retry an action.
async function clickWebButton(button) {
  const hit = await button.evaluateHandle((el) => {
    const pointer = { ready: false };
    el.addEventListener("pointermove", () => (pointer.ready = true), {
      once: true,
    });
    return pointer;
  });
  const deadline = Date.now() + 12000;
  do {
    await button.hover();
    if (await hit.evaluate((pointer) => pointer.ready)) return button.click();
  } while (Date.now() < deadline);
  assert.fail("Pointer did not reach the web button");
}

test("a visitor opens the selected HTML, CSS, script and image in an isolated Astral frame", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    return t.skip("local Chromium unavailable");
  }
  const f = await webAuthor(t);
  const [site, neighbor] = await f.turn(async (call) => [
    await f.publish(call, "garden"),
    await f.publish(call, "neighbor", { name: "池边钟楼" }),
  ]);
  const response = await fetch(f.base + "/api/gaia/astral-world", {
    headers: f.headers,
  });
  assert.equal(response.status, 200);
  const garden = (await response.json()).places.find((p) => p.id === "garden");
  assert.equal(garden.websites[0].id, site.target);
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(12000);
  await page.addInitScript((credential) => {
    if (window === window.top)
      sessionStorage.setItem("qq-unified-token", credential);
  }, f.headers["x-admin-token"]);
  await page.goto(f.base + "/home-space/#place/garden");
  const card = page.locator(".astral-site").filter({ hasText: "小镇时钟" });
  const addTable = (id) =>
    createSocietyItem(
      { db: f.runtime.gaia.layoutDatabase() },
      { id, itemType: "table", place: "garden", portable: false },
    );
  const changeLayout = async (id) => {
    addTable(id);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page
      .locator('[data-instance="' + id + '"]')
      .first()
      .waitFor({ state: "attached" });
  };
  await card.getByRole("button", { name: "打开" }).click();
  const content = card.frameLocator("iframe");
  const work = content.locator("body");
  await content.locator('body[data-asset="loaded"]').waitFor();
  assert.equal(await work.getAttribute("data-shell"), "isolated");
  assert.equal(await work.getAttribute("data-cookie"), "isolated");
  assert.equal(await work.getAttribute("data-management"), "blocked");
  assert.equal(
    await content
      .locator("h1")
      .evaluate((node) => getComputedStyle(node).color),
    "rgb(45, 65, 85)",
  );
  assert.ok(
    await content.locator("img").evaluate((node) => node.naturalWidth > 0),
  );
  assert.ok(
    await card.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
  );
  if (process.env.XINGYU_SCREENSHOT_DIR)
    await page.screenshot({
      path: path.join(process.env.XINGYU_SCREENSHOT_DIR, "public-site.png"),
    });
  await clickWebButton(content.getByRole("button", { name: "敲钟" }));
  assert.equal(await content.locator("output").textContent(), "叮！");
  const next = page.locator(".astral-site").filter({ hasText: "池边钟楼" });
  assert.equal(await next.count(), 1);
  const withdrawn = await f.turn((call) =>
    call("gaia_act", {
      action: "web.withdraw",
      requestId: "close-neighbor",
      target: neighbor.target,
      expectedVersion: neighbor.version,
    }),
  );
  assert.equal(withdrawn.status, "succeeded");
  // A change to the garden can trigger a full repaint in the same refresh.
  addTable("garden-table");
  // Use the same refresh as reconnecting, without delaying the suite for a poll.
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await next.waitFor({ state: "detached" });
  assert.equal(await card.locator("dialog[open] iframe").count(), 1);
  assert.equal(await content.locator("output").textContent(), "叮！");
  await page.keyboard.press("Shift+Tab");
  const close = card.getByRole("button", { name: "收起" });
  assert.ok(
    await close.evaluate((el) => el.ownerDocument.activeElement === el),
  );
  await page.keyboard.press("Enter");
  await card.locator("iframe").waitFor({ state: "detached" });
  assert.equal(await card.locator("iframe").count(), 0);
  await page
    .locator('#astral-place [data-instance="garden-table"]')
    .waitFor({ state: "attached", timeout: 5000 });
  const open = card.getByRole("button", { name: "打开" });
  assert.ok(await open.evaluate((el) => el.ownerDocument.activeElement === el));
  await changeLayout("new-table");
  assert.ok(await open.evaluate((el) => el === el.ownerDocument.activeElement));
  const hold = Promise.withResolvers();
  await page.route(
    "**/api/gaia/astral-web",
    async (route) => {
      await hold.promise;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    const start = page.waitForRequest("**/api/gaia/astral-web");
    await page.keyboard.press("Enter");
    await start;
    await changeLayout("another-table");
    assert.equal(await open.isDisabled(), true);
  } finally {
    hold.resolve();
  }
  await content.locator('body[data-asset="loaded"]').waitFor();
  const gone = await f.turn((call) =>
    call("gaia_act", {
      action: "web.withdraw",
      requestId: "withdraw-current",
      target: site.target,
      expectedVersion: site.version,
    }),
  );
  assert.equal(gone.status, "succeeded");
  addTable("second-table");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await card.waitFor({ state: "detached" });
  assert.equal(await page.locator(".astral-site-view").count(), 0);
});

test("the author can read a diary, skip an unavailable attachment and publish during one turn", async (t) => {
  const f = await webAuthor(t);
  const first = await f.turn((call) => f.publish(call, "initial"));
  const target = { target: first.target, expectedVersion: first.version };
  const note = f.memory.diaryWrite(
    { title: "时钟", body: "我想把新时钟放在花园里。" },
    "ai-diary",
    { conversation: "@subject" },
  );
  const run = f.service.store.get(agentId, f.scope.workId);
  const privateId = run.artifacts.find(
    (a) => a.relativePath === "说明.md",
  ).fileId;
  const meta = f.runtime.files.metadata.bind(f.runtime.files);
  const result = await f.turn(async (call) => {
    const read = await call("memory_read", { id: note.id });
    assert.match(read.chunk, /新时钟/);
    const checked = await call("gaia_act", {
      action: "web.preview",
      requestId: "with-note",
      ...f.selection,
      files: ["说明.md"],
    });
    assert.equal(checked.status, "succeeded");
    t.mock.method(f.runtime.files, "metadata", (id, fileId) => {
      const value = meta(id, fileId);
      return fileId === privateId
        ? { ...value, protectionUnknown: true }
        : value;
    });
    const current = await call("project_work", {
      action: "status",
      projectId: f.project.id,
    });
    assert.ok(current.webPreview.paths.includes("web/clock.svg"));
    assert.ok(!current.webPreview.paths.includes("说明.md"));
    const blocked = await call("gaia_act", {
      action: "web.publish",
      requestId: "protected-note",
      ...target,
      previewId: checked.requestId,
    });
    assert.equal(blocked.status, "rejected");
    const ticket = await (await f.open(first)).json();
    assert.match(await (await fetch(f.base + ticket.url)).text(), /时钟/);
    return f.publish(call, "clock", {}, target);
  });
  assert.equal((await f.open(result)).status, 200);
  const [site] = f.runtime.gaia
    .layoutDatabase()
    .prepare("SELECT count(*) n FROM web_versions")
    .all();
  assert.equal(site.n, 2);
  assert.equal(result.version, first.version + 1);
});

const guideLogic = `
 function observe(state){
   return {text:["海石竹","野蔷薇","蓝刺头"][state.page??0],actions:[{id:"next",label:"下一页"}]};
 }
 function act(state,action){
   if(action!=="next") return state;
   return {...state,page:((state.page??0)+1)%3};
 }`;
const guideSite = {
  name: "花间册",
  description: "按页读三种花",
  logic: "web/logic.js",
};
const guideFiles = {
  ...draft,
  "web/index.html":
    '<!doctype html><html lang="zh-CN"><meta charset=utf-8><meta name=viewport content="width=device-width"><link rel=stylesheet href="./assets/style.css"><header>花间册</header><h1></h1><button>翻一页</button><script src="./assets/main.js"></script></html>',
  "web/assets/style.css":
    "body{margin:0;background:#f7f1dd;color:#23473e;text-align:center;padding:2rem}header{letter-spacing:0.6rem}h1{font:36px serif}button{padding:10px 22px;border-radius:32px;background:#245349;color:white;border:0;font-size:1rem}",
  "web/assets/main.js": `
 window.addEventListener("message",({ports,data})=>{
   if(data.type!=="gaia.play")return;
   const [host]=ports;
   host.onmessage=({data})=>document.querySelector("h1").textContent=data.text;
   document.querySelector("button").onclick=()=>host.postMessage("next");
 });`,
  "web/logic.js": guideLogic,
};
function playWeb(f, identity) {
  const ctx = f.runtime.makeContext(
    identity,
    identity === agentId ? "@subject" : "@world",
  );
  const call = (name, args) => f.runtime.callModelTool(ctx, name, args);
  return {
    call,
    ctx,
    read: (site) => call("gaia_observe", { websiteId: site.target }),
    act: (site, requestId, actionId = "next") =>
      call("gaia_act", {
        action: "web.act",
        requestId,
        target: site.target,
        expectedVersion: site.version,
        actionId,
      }),
    human: async (site, requestId) => {
      const response = await fetch(f.base + "/api/gaia/astral-web-play", {
        method: "POST",
        headers: f.headers,
        body: JSON.stringify({
          target: site.target,
          expectedVersion: site.version,
          ...(requestId && { requestId, actionId: "next" }),
        }),
      });
      assert.equal(response.status, 200);
      return response.json();
    },
  };
}

async function loseWebReply(page, panel, button) {
  let lost;
  await page.route(
    "**/api/gaia/astral-web-play",
    async (route) => {
      const reply = await route.fetch();
      lost = {
        id: route.request().postDataJSON().requestId,
        result: await reply.json(),
      };
      await route.abort();
    },
    { times: 1 },
  );
  await clickWebButton(button);
  await panel.getByText(/还没收到结果/).waitFor();
  assert.ok(lost.id);
  return lost;
}

test("published logic drives the same page for a visitor and a resident with independent bookmarks", async (t) => {
  const f = await webAuthor(t, guideFiles);
  const [site, plain] = await f.turn(async (call, tools) => {
    for (const [name, keys] of [
      ["gaia_act", ["web.act", "actionId", "logic"]],
      ["gaia_observe", ["websiteId"]],
    ]) {
      const spec = tools.find((v) => v.name === name);
      for (const key of keys) {
        assert.ok(spec.description.includes(key), key);
        assert.ok(JSON.stringify(spec.inputSchema).includes(key), key);
      }
    }
    const help = tools.find((v) => v.name === "gaia_act").description;
    assert.match(
      help,
      /observe\(state,clock\).*act\(state,actionId,clock\).*gaia\.play.*postMessage/,
    );
    return [
      await f.publish(call, "guide", guideSite),
      await f.publish(call, "ordinary"),
    ];
  });
  const b = playWeb(f, "agent-1");
  const a = playWeb(f, agentId);
  const guest = f.runtime.makeContext("agent-1", "@world");
  const nearby = (
    await f.runtime.callModelTool(guest, "gaia_observe", { detail: "l0" })
  ).seen.websites;
  const entry = nearby.find((s) => s.id === site.target);
  assert.equal(entry.playable, true);
  assert.equal(entry.version, site.version);
  assert.ok(
    (await f.runtime.callModelTool(guest, "gaia_observe", entry.observe))
      .website.page,
  );
  const simple = await b.read(plain);
  assert.equal(simple.website.description, f.selection.description);
  assert.equal(simple.website.page, undefined);
  assert.deepEqual(simple.availableActions, []);
  const here = await b.call("gaia_observe", { detail: "l1", focus: "society" });
  assert.equal(
    here.society.websites.find((w) => w.id === site.target).playable,
    true,
  );
  const start = await b.read(site);
  assert.equal(start.website.page.text, "海石竹");
  assert.deepEqual(start.website.page, (await b.human(site)).page);
  const [button] = start.availableActions;
  assert.equal(button.actionId, "next");
  const old = b.ctx.token;
  f.runtime.rotateCapability(b.ctx);
  await assert.rejects(
    b.act(site, "invalid-button", old),
    /SENSITIVE_OUTPUT_BLOCKED/,
  );
  assert.equal(
    f.runtime.gaia.societyStatus("agent-1", "invalid-button"),
    undefined,
  );
  const once = await b.call("gaia_act", { ...button, requestId: "first" });
  assert.equal(once.page.text, "野蔷薇");
  assert.deepEqual(await b.act(site, "first"), once);
  assert.equal((await b.human(site)).page.text, "海石竹");
  const clicked = await b.human(site, "turn");
  assert.deepEqual(clicked.page, once.page);
  assert.deepEqual(await b.human(site, "turn"), clicked);
  assert.equal((await a.read(site)).website.page.text, "海石竹");
  assert.equal(
    (await b.act(site, "missing", "other")).reason,
    "GAIA_ACTION_INVALID",
  );
  assert.equal((await b.act(site, "again")).page.text, "蓝刺头");
  f.runtime.gaia.close();
  f.runtime.syncGaia();
  assert.equal((await b.read(site)).website.page.text, "蓝刺头");
  assert.equal((await b.human(site)).page.text, "野蔷薇");
  const reader = f.runtime.makeContext("agent-1", "@world");
  const pending = await f.runtime.callTool(
    reader,
    "gaia_observe",
    { websiteId: site.target },
    { deferInput: true },
  );
  const withdraw = await a.call("gaia_act", {
    action: "web.withdraw",
    target: site.target,
    expectedVersion: site.version,
    requestId: "withdraw",
  });
  assert.equal(withdraw.status, "succeeded");
  assert.deepEqual(await f.runtime.directToolOutput(reader, pending), {
    status: "withheld",
  });
  assert.equal(
    (await b.call("gaia_action_status", { requestId: "first" })).page,
    undefined,
  );
  assert.equal((await b.human(site, "turn")).page, undefined);
  assert.equal((await b.read(plain)).website.name, f.selection.name);
  assert.equal(f.calls.length, 1);
});

test("a bad page cannot block the next action or replace the last good save", async (t) => {
  const f = await webAuthor(t, {
    ...guideFiles,
    "web/stuck.js":
      'function observe(s){return {text:s.n?"second":"first",actions:["go","bad"]}} function act(s,id){if(id==="bad")while(true){} return {n:1}}',
    "web/broken.js": 'function observe(){throw Error("fixture guest output")}',
  });
  const [stuck, broken, good] = await f.turn(async (call) => [
    await f.publish(call, "stuck", { logic: "web/stuck.js" }),
    await f.publish(call, "broken", { logic: "web/broken.js" }),
    await f.publish(call, "good", guideSite),
  ]);
  const b = playWeb(f, "agent-1");
  assert.equal((await b.act(stuck, "open", "go")).page.text, "second");
  const rejected = await b.act(stuck, "loop", "bad");
  assert.equal(rejected.reason, "GAIA_WEB_LOGIC_FAILED");
  assert.equal((await b.read(stuck)).website.page.text, "second");
  const fault = await b.read(broken);
  assert.equal(fault.website.error, "GAIA_WEB_LOGIC_FAILED");
  assert.doesNotMatch(JSON.stringify(fault), /fixture guest output/);
  const recovered = await b.act(good, "continue");
  assert.equal(recovered.page.text, "野蔷薇");
  assert.equal(f.calls.length, 1);
});

test("an Astral web reader accepts host controls and the author's button, then continues without Chromium", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    return t.skip("local Chromium unavailable");
  }
  const html = guideFiles["web/index.html"];
  const f = await webAuthor(t, {
    ...guideFiles,
    "web/index.html": html.replace(
      "</button>",
      '</button><p><a href="./large.html">大字版</a></p>',
    ),
    "web/large.html": html
      .replace("花间册", "大字版")
      .replace("<h1>", '<h1 style="font-size:44px">'),
  });
  f.selection.files.push("web/large.html");
  const site = await f.turn((call) => f.publish(call, "read", guideSite));
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(12000);
  await page.addInitScript((token) => {
    if (window === window.top)
      sessionStorage.setItem("qq-unified-token", token);
  }, f.headers["x-admin-token"]);
  await page.goto(f.base + "/home-space/#place/garden");
  const card = page.locator(".astral-site").filter({ hasText: "花间册" });
  await card.getByRole("button", { name: "打开" }).click();
  const panel = card.locator(".astral-web-controls");
  const frame = card.frameLocator("iframe");
  await frame.getByText("海石竹").waitFor();
  const lost = await loseWebReply(
    page,
    panel,
    panel.getByRole("button", { name: "下一页" }),
  );
  assert.equal(lost.result.page.text, "野蔷薇");
  const retry = page.waitForRequest("**/api/gaia/astral-web-play");
  await clickWebButton(frame.getByRole("button", { name: "翻一页" }));
  assert.equal((await retry).postDataJSON().requestId, lost.id);
  await panel.getByText("野蔷薇").waitFor();
  await frame.getByText("野蔷薇").waitFor();
  assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  if (process.env.XINGYU_SCREENSHOT_DIR) {
    // A cross-origin frame can paint one compositor frame after its DOM changes.
    await frame
      .locator("h1")
      .evaluate(
        () =>
          new Promise((resolve) =>
            globalThis.requestAnimationFrame(() =>
              globalThis.requestAnimationFrame(resolve),
            ),
          ),
      );
    await page.screenshot({
      path: path.join(process.env.XINGYU_SCREENSHOT_DIR, "web-reader.png"),
    });
  }
  const next = panel.getByRole("button", { name: "下一页" });
  await next.focus();
  for (const label of ["蓝刺头", "海石竹", "野蔷薇"]) {
    await page.keyboard.press("Enter");
    await panel.getByText(label).waitFor();
    await frame.getByText(label).waitFor();
    assert.ok(
      await next.evaluate((el) => el.ownerDocument.activeElement === el),
    );
  }
  await clickWebButton(frame.getByRole("button", { name: "翻一页" }));
  await panel.getByText("蓝刺头").waitFor();
  await frame.getByText("蓝刺头").waitFor();
  await frame.getByRole("link", { name: "大字版" }).click();
  await frame.locator("header").getByText("大字版").waitFor();
  await frame.getByText("蓝刺头").waitFor();
  // After a cross-document navigation Chromium can still hit-test the old frame surface.
  await frame.getByRole("button", { name: "翻一页" }).press("Enter");
  await panel.getByText("海石竹").waitFor();
  const reload = page.waitForEvent("framenavigated", (f) =>
    f.url().endsWith("/web/large.html"),
  );
  await frame.locator("header").evaluate(() => globalThis.location.reload());
  await reload;
  await frame.getByText("海石竹").waitFor();
  await frame.getByRole("button", { name: "翻一页" }).press("Enter");
  await panel.getByText("野蔷薇").waitFor();
  await next.click();
  await frame.getByText("蓝刺头").waitFor();
  f.runtime.config.globalPaused = true;
  await next.click();
  await panel.getByText(/现在只能阅读/).waitFor();
  assert.equal(await next.count(), 0);
  await frame.getByText("蓝刺头").waitFor();
  f.runtime.config.globalPaused = false;
  await card.getByRole("button", { name: "收起" }).click();
  await browser.close();
  const b = playWeb(f, "agent-1");
  assert.equal((await b.act(site, "read-alone")).page.text, "野蔷薇");
  assert.equal((await b.human(site)).page.text, "蓝刺头");
});
test("an existing static website survives the additive save schema", async (t) => {
  const f = await webAuthor(t);
  const plain = await f.turn((call) => f.publish(call, "archive"));
  const db = f.runtime.gaia.layoutDatabase();
  db.exec(
    "DROP TABLE web_saves; ALTER TABLE web_versions DROP COLUMN settings;",
  );
  f.runtime.gaia.close();
  f.runtime.syncGaia();
  assert.equal((await f.open(plain)).status, 200);
  assert.equal(
    (await playWeb(f, "agent-1").read(plain)).website.playable,
    false,
  );
  assert.equal(
    f.runtime.gaia
      .layoutDatabase()
      .prepare("SELECT COUNT(*) n FROM web_saves")
      .get().n,
    0,
  );
});

test("concurrent steps cannot overwrite a newer bookmark or commit across editions", async (t) => {
  const { prepareWebStep, commitWebStep } =
    await import("../src/gaia/web-play.mjs");
  const f = await webAuthor(t, guideFiles);
  const published = await f.turn((call) => f.publish(call, "first", guideSite));
  const db = f.runtime.gaia.layoutDatabase();
  const { target, version: expectedVersion } = published;
  const ref = { target, expectedVersion };
  const run = () => prepareWebStep(db, "admin", { ...ref, actionId: "next" });
  const [earlier, late] = await Promise.all([run(), run()]);
  assert.equal(commitWebStep(db, "admin", ref, earlier).page.text, "野蔷薇");
  assert.throws(() => commitWebStep(db, "admin", ref, late), {
    message: "GAIA_VERSION_CONFLICT",
  });
  const pending = await run();
  const next = await f.turn((call) =>
    f.publish(call, "second", guideSite, ref),
  );
  assert.throws(() => commitWebStep(db, "admin", ref, pending), {
    message: "GAIA_TARGET_UNAVAILABLE",
  });
  assert.equal((await playWeb(f, "agent-1").human(next)).page.text, "海石竹");
});

test("readers can still see the page when actions are unavailable, then continue from the same bookmark", async (t) => {
  const f = await webAuthor(t, guideFiles);
  const site = await f.turn((call) => f.publish(call, "read-only", guideSite));
  const b = playWeb(f, "agent-1");
  b.ctx.allowedTools = ["gaia_observe"];
  const read = await b.read(site);
  assert.equal(read.website.page.text, "海石竹");
  assert.deepEqual(read.website.page.actions, []);
  assert.deepEqual(read.availableActions, []);
  await assert.rejects(
    b.act(site, "no-permission"),
    /TOOL_DISABLED|TOOL_NOT_ALLOWED/,
  );
  const first = await b.human(site, "click-1");
  f.runtime.config.globalPaused = true;
  const during = await b.human(site);
  assert.equal(during.page.text, first.page.text);
  assert.equal(during.readOnly, true);
  assert.deepEqual(during.page.actions, []);
  const click = await fetch(f.base + "/api/gaia/astral-web-play", {
    method: "POST",
    headers: f.headers,
    body: JSON.stringify({
      target: site.target,
      expectedVersion: site.version,
      actionId: "next",
      requestId: "paused-click",
    }),
  });
  assert.equal((await click.json()).error, "PAUSED");
  f.runtime.config.globalPaused = false;
  assert.equal((await b.human(site, "click-2")).page.text, "蓝刺头");
});

test("a published copy becomes a separate project input with attribution and its own logic", async (t) => {
  const f = await webAuthor(t, guideFiles);
  const other = "agent-1";
  const project = f.store
    .bind(other)
    .identity.saveProject(
      { title: "花木志", why: "把读页改成图鉴" },
      { now: f.runtime.now() },
    );
  const task = (site, requestId) => ({
    action: "submit",
    requestId,
    projectId: project.id,
    instruction: "用我挑的花改成图鉴",
    remix: { id: site.target, version: site.version },
  });
  const [closed, open] = await f.turn(async (call) => [
    await f.publish(call, "private-license", guideSite),
    await f.publish(call, "shared-license", { ...guideSite, allowRemix: true }),
  ]);
  const role = f.runtime.agent(other);
  const allTools = role.tools;
  role.tools = allTools.filter((name) => name !== "gaia_act");
  const denied = await f.turn(async (call) => {
    await assert.rejects(call("project_work", task(open, "without-grant")), {
      message: "PROJECT_WORK_DENIED",
    });
    return call("project_work", { action: "status", projectId: project.id });
  }, other);
  assert.equal(denied.dailyQuota.used, 0);
  role.tools = allTools;
  const note = f.store
    .bind(other)
    .diaryWrite(
      { title: "上次逛花园", body: "想把新认识的花收进图鉴。" },
      "ai-diary",
      { conversation: "@subject" },
    );
  const w = await f.turn(async (call, tools) => {
    for (const [name, fields] of [
      ["project_work", ["remix"]],
      ["gaia_act", ["allowRemix", "rooms", "web.switch"]],
      ["gaia_observe", ["room"]],
    ]) {
      const tool = tools.find((x) => x.name === name);
      for (const field of fields) {
        assert.ok(tool.description.includes(field), field);
        assert.ok(
          JSON.stringify(tool.inputSchema).includes(JSON.stringify(field)),
          field,
        );
      }
    }
    assert.match(
      (await call("memory_read", { id: note.id })).chunk,
      /新认识的花/,
    );
    await assert.rejects(call("project_work", task(closed, "closed")), {
      message: "GAIA_TARGET_UNAVAILABLE",
    });
    assert.equal(
      (await call("project_work", { action: "status", projectId: project.id }))
        .dailyQuota.used,
      0,
    );
    return call("project_work", task(open, "take"));
  }, other);
  await f.work();
  assert.equal(f.calls.length, 2);
  assert.notEqual(f.calls[1].cwd, f.calls[0].cwd);
  assert.equal(f.calls[1].inputs.length, 5);
  assert.ok(
    f.calls[1].inputs.every(
      (file) =>
        !file.includes("说明") &&
        file.startsWith("inputs-" + w.workId + "/website/web/"),
    ),
  );
  const original = playWeb(f, agentId);
  assert.equal((await original.read(open)).website.page.text, "海石竹");
  const updated = await f.turn((call) =>
    f.publish(
      call,
      "third",
      { ...guideSite, name: "四时花" },
      { target: open.target, expectedVersion: 1 },
    ),
  );
  assert.equal(updated.version, 2);
  const edited = await f.turn(async (call) => {
    assert.equal((await call("project_work", task(open, "take"))).repeat, true);
    await assert.rejects(call("project_work", task(open, "another")), {
      message: "GAIA_TARGET_UNAVAILABLE",
    });
    const state = await call("project_work", {
      action: "status",
      projectId: project.id,
    });
    assert.equal(state.latest.derivedFrom.id, open.target);
    assert.equal(state.dailyQuota.used, 1);
    return f.publish(call, "guide-copy", {
      ...guideSite,
      projectId: project.id,
      workId: w.workId,
      name: "图鉴",
    });
  }, other);
  const c = playWeb(f, "agent-2");
  const current = (await c.read(edited)).website;
  assert.deepEqual(current.derivedFrom, {
    id: open.target,
    version: 1,
    name: guideSite.name,
    authorName: f.runtime.agent(agentId).name,
  });
  assert.equal(current.authorName, f.runtime.agent(other).name);
  assert.equal(current.page.text, "山茶");
  assert.equal((await c.act(edited, "one-more")).page.text, "茉莉");
  assert.equal(f.calls.length, 2);
});

const greenhouseFiles = {
  ...guideFiles,
  "web/index.html": guideFiles["web/index.html"]
    .replace("花间册", "林间温室")
    .replace("翻一页", "浇水")
    .replace(
      "<h1>",
      '<svg width="100" height="88" aria-label="幼苗" viewBox="0 0 112 96"><circle cx="56" cy="45" r="44" fill="#ffdb99"/><path fill="#248161" d="M55 56Q17 60 16 22Q50 22 55 56 M56 42Q56 7 92 9Q91 39 56 42"/><path stroke="#175b43" stroke-width="4" d="M56 66V35"/><path fill="#be6740" d="M31 61H81L73 89H39Z"/><path stroke="#953f29" stroke-width="7" d="M27 62H85"/></svg><h1>',
    ),
  "web/assets/style.css":
    guideFiles["web/assets/style.css"] +
    "body{padding:1rem;background:#f1f4df} svg{margin-top:18px} h1{margin:10px 0 20px;font-size:26px}",
  "web/assets/main.js": `
 window.addEventListener("message",({ports,data})=>{
   if(data.type!=="gaia.play")return;
   const [host]=ports;
   const button=document.querySelector("button");
   host.onmessage=({data})=>{
     const [action]=data.actions;
     document.querySelector("h1").textContent=data.text;
     button.textContent=action.label;
     button.onclick=()=>host.postMessage(action.id);
   };
 });`,
  "web/garden.js": `
  function observe(s,clock){
   const ready=s.water && clock-s.last>=3000;
   return {text:"水量 "+(s.water??0)+(ready?" · 新芽":""),actions:[{id:"water",label:"浇水"}]};
  }
  function act(s,id,clock){return {...s,water:(s.water??0)+1,last:clock};}
 `,
  "web/bloom.js": `
  function observe(s){return {text:s.plant?"牡丹开了":"空花盆",actions:[{id:"plant",label:"种花"}]};}
  function act(s){return {plant:true};}
 `,
};
const glass = {
  name: "林间温室",
  description: "一起照料幼苗",
  logic: "web/garden.js",
  rooms: ["南窗", "北窗"],
};
function roomPlay(f, who, room) {
  const play = playWeb(f, who);
  const read = (site) =>
    play.call("gaia_observe", { websiteId: site.target, room });
  const act = async (site, requestId) => {
    const move = (await read(site)).availableActions[0];
    assert.equal(move.room, room);
    return play.call("gaia_act", { ...move, requestId });
  };
  return { read, act, call: play.call };
}
test("two neighbors enter one greenhouse, switch versions and preserve both sets of plants", async (t) => {
  const f = await webAuthor(t, greenhouseFiles);
  const publish = (tag, options = {}, site) =>
    f.turn((call) =>
      f.publish(
        call,
        tag,
        { ...glass, ...options },
        site ? { target: site.target, expectedVersion: site.version } : {},
      ),
    );
  const one = await publish("one");
  const visitor = playWeb(f, "agent-1");
  const brief = await visitor.call("gaia_observe", { detail: "l0" });
  const nearby = brief.seen.websites.find((s) => s.id === one.target);
  assert.deepEqual(nearby.rooms, glass.rooms);
  const shared = await visitor.call("gaia_observe", {
    ...nearby.observe,
    room: nearby.rooms[0],
  });
  assert.equal(shared.availableActions[0].room, "南窗");
  const a = roomPlay(f, agentId, "南窗");
  const b = roomPlay(f, "agent-1", "南窗");
  assert.equal((await a.act(one, "water")).page.text, "水量 1");
  assert.equal((await b.read(one)).website.page.text, "水量 1");
  assert.equal(
    (await playWeb(f, "agent-1").read(one)).website.page.text,
    "水量 0",
  );
  assert.equal(
    (await roomPlay(f, agentId, "北窗").read(one)).website.page.text,
    "水量 0",
  );
  await assert.rejects(roomPlay(f, agentId, "未开放").read(one));
  const world = f.runtime.gaia.worldFor(agentId);
  f.advance(4000);
  world.advance();
  f.runtime.gaia.close();
  f.runtime.syncGaia();
  const c = roomPlay(f, "agent-1", "南窗");
  assert.equal((await c.read(one)).website.page.text, "水量 1 · 新芽");
  const two = await publish("two", { logic: "web/bloom.js" }, one);
  assert.equal((await c.read(two)).website.page.text, "空花盆");
  assert.equal((await c.act(two, "rose")).page.text, "牡丹开了");
  const swap = (play, site, version) =>
    play.call("gaia_act", {
      action: "web.switch",
      requestId: globalThis.crypto.randomUUID(),
      target: site.target,
      expectedVersion: site.version,
      version,
    });
  assert.equal((await swap(c, two, 1)).status, "rejected");
  const owner = roomPlay(f, agentId, "南窗");
  assert.equal((await swap(owner, two, 99)).status, "rejected");
  const back = await swap(owner, two, 1);
  assert.equal(back.version, 1);
  assert.equal((await c.act(back, "water-more")).page.text, "水量 2");
  const { createGaiaCheckpoint, restoreGaiaCheckpoint } =
    await import("../src/gaia/checkpoint.mjs");
  const { WorldKernel } = await import("../src/gaia/kernel.mjs");
  const { prepareWebStep, commitWebStep } =
    await import("../src/gaia/web-play.mjs");
  const source = path.join(f.root, "greenhouse-checkpoint"),
    destination = path.join(f.root, "greenhouse-restored");
  const mainFile = (db) => db.prepare("PRAGMA database_list").get().file;
  await createGaiaCheckpoint({
    world: mainFile(f.runtime.gaia.layoutDatabase()),
    memory: mainFile(f.store.db),
    destination: source,
  });
  await restoreGaiaCheckpoint({ source, destination });
  const restored = new WorldKernel(path.join(destination, "gaia.sqlite"));
  try {
    const args = {
      target: one.target,
      expectedVersion: one.version,
      room: "南窗",
    };
    const step = await prepareWebStep(restored.db, "admin", {
      ...args,
      actionId: "water",
    });
    assert.equal(
      commitWebStep(restored.db, "admin", args, step).page.text,
      "水量 3",
    );
  } finally {
    restored.close();
  }
  assert.equal((await c.read(back)).website.page.text, "水量 2");
  const again = await swap(owner, back, 2);
  assert.equal((await c.read(again)).website.page.text, "牡丹开了");
  const old = await swap(owner, again, 1);
  const latest = await publish("three", {}, old);
  assert.equal(latest.version, 3);
  assert.equal((await c.read(latest)).website.page.text, "水量 0");
  const list = await owner.call("gaia_observe", {
    detail: "l1",
    focus: "society",
  });
  assert.deepEqual(
    list.society.websites.find((site) => site.id === one.target).editions,
    [3, 2, 1],
  );
  assert.equal(f.calls.length, 1);
});
test("the owner and a neighbor tend the same save, while a personal pot remains separate", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    return t.skip("local Chromium unavailable");
  }
  const f = await webAuthor(t, greenhouseFiles);
  const garden = await f.turn((call) => f.publish(call, "green", glass));
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(12000);
  await page.addInitScript((token) => {
    if (window === window.top)
      sessionStorage.setItem("qq-unified-token", token);
  }, f.headers["x-admin-token"]);
  await page.goto(f.base + "/home-space/#place/garden");
  const card = page.locator(".astral-site").filter({ hasText: "林间温室" });
  const select = card.getByRole("combobox", { name: "选择存档" });
  const open = card.getByRole("button", { name: "打开" });
  const close = card.getByRole("button", { name: "收起" });
  const panel = card.locator(".astral-web-controls");
  await select.selectOption("南窗");
  await open.click();
  await panel.getByText("水量 0", { exact: true }).waitFor();
  const greenhouse = card.frameLocator("iframe");
  await greenhouse.getByText("水量 0", { exact: true }).waitFor();
  const lost = await loseWebReply(
    page,
    panel,
    greenhouse.getByRole("button", { name: "浇水" }),
  );
  assert.equal(lost.result.page.text, "水量 1");
  const a = roomPlay(f, "agent-1", "南窗");
  const { prepareWebStep, commitWebStep } =
    await import("../src/gaia/web-play.mjs");
  const water = {
    target: garden.target,
    expectedVersion: garden.version,
    room: "南窗",
    actionId: "water",
  };
  const db = f.runtime.gaia.layoutDatabase();
  const pending = await prepareWebStep(db, "admin", water);
  assert.equal((await a.act(garden, "water-too")).page.text, "水量 2");
  assert.throws(() => commitWebStep(db, "admin", water, pending), {
    message: "GAIA_VERSION_CONFLICT",
  });
  await panel.getByRole("button", { name: "刷新进度" }).click();
  await panel.getByText("水量 2", { exact: true }).waitFor();
  await greenhouse.getByText("水量 2", { exact: true }).waitFor();
  await panel.getByText(/浇水.*还没收到结果/).waitFor();
  const retry = page.waitForRequest("**/api/gaia/astral-web-play");
  const waterButton = panel.getByRole("button", { name: "浇水" });
  await waterButton.click();
  assert.equal((await retry).postDataJSON().requestId, lost.id);
  await panel.getByText(/上次操作已确认/).waitFor();
  assert.equal((await a.read(garden)).website.page.text, "水量 2");
  assert.equal(await panel.locator("p").textContent(), "水量 2");
  await greenhouse.getByText("水量 2", { exact: true }).waitFor();
  assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  if (process.env.XINGYU_SCREENSHOT_DIR) {
    await greenhouse
      .locator("body")
      .evaluate(
        () =>
          new Promise((resolve) =>
            globalThis.requestAnimationFrame(() =>
              globalThis.requestAnimationFrame(resolve),
            ),
          ),
      );
    await page.screenshot({
      path: process.env.XINGYU_SCREENSHOT_DIR + "/web-greenhouse.png",
    });
  }
  await waterButton.click();
  await panel.getByText("水量 3", { exact: true }).waitFor();
  await close.click();
  await select.selectOption("");
  await open.click();
  await panel.getByText("水量 0", { exact: true }).waitFor();
});

test("a long web page keeps the receipt, controls and a single save on retries", async (t) => {
  const f = await webAuthor(t, {
    ...guideFiles,
    "web/logic.js": `
    function observe(s){return {text:s.n?"海".repeat(2999)+"🌸":"首页",actions:["next"]}}
    function act(s){return {n:(s.n??0)+1}}
  `,
  });
  const { runtime } = f;
  const site = await f.turn((call) => f.publish(call, "long", guideSite));
  const { ctx } = playWeb(f, "agent-1");
  const read = (args) => inlineGaia(runtime, ctx, args);
  const act = (cmd) => inlineGaia(runtime, ctx, cmd, "gaia_act");
  const status = (requestId) =>
    inlineGaia(runtime, ctx, { requestId }, "gaia_action_status");
  const q = { websiteId: site.target };
  const initial = await read(q);
  assert.equal(initial.website.page.text, "首页");
  const requestId = "next-original",
    cmd = { ...initial.availableActions[0], requestId };
  const original = await act(cmd);
  assert.equal(original.status, "succeeded");
  assert.equal(original.target, site.target);
  assert.equal(original.version, site.version);
  assert.equal(original.requestId, requestId);
  assert.deepEqual(original.observe, q);
  const receipt = ctx.toolCalls.at(-1).gaia;
  assert.equal(receipt.form, "short-receipt");
  assert.equal(receipt.cause, "size");
  assert.equal(receipt.status, "succeeded");
  assert.ok(receipt.bytes <= 8192);
  assert.equal(receipt.object, ctx.toolCalls.at(-2).gaia.object);
  assert.deepEqual(await status(requestId), original);
  const recheck = ctx.toolCalls.at(-1).gaia;
  assert.equal(recheck.kind, "recheck");
  assert.equal(recheck.status, "succeeded");
  assert.equal(recheck.request, receipt.request);
  assert.equal(recheck.form, "short-receipt");
  assert.deepEqual(await act(cmd), original);
  let text = "",
    query = original.observe,
    button;
  for (let i = 0; query && i < 12; i++) {
    const result = await read(query);
    if (!i) assert.ok(result.next);
    text += result.website.page.text;
    button ??= result.availableActions[0];
    query = result.next;
  }
  assert.equal(query, undefined);
  assert.equal(text, "海".repeat(2999) + "🌸");
  assert.equal(button.actionId, "next");
  let part = original.readPage,
    encoded = "";
  for (let i = 0; part && i < 15; i++) {
    const page = await inlineGaia(runtime, ctx, part, "gaia_action_status");
    const piece = ctx.toolCalls.at(-1).gaia;
    assert.equal(piece.form, "fragment");
    assert.equal(piece.request, receipt.request);
    encoded += page.fragment;
    part = page.next;
  }
  assert.equal(JSON.parse(encoded).text, text);
  assert.equal(JSON.parse(encoded).actions[0].id, "next");
  const save = () =>
    runtime.gaia
      .worldFor("agent-1")
      .db.prepare("select revision from web_saves")
      .all()
      .map((s) => s.revision);
  assert.deepEqual(save(), [1]);
  const records = runtime.memory
    .bind("agent-1")
    .db.prepare(
      "SELECT body FROM events WHERE kind='gaia.experience' AND agent_id=? AND json_extract(payload,'$.requestId')=?",
    )
    .all("agent-1", requestId);
  assert.equal(records.length, 1);
  assert.ok(!records[0].body.includes("海"));
  assert.equal(
    (await act({ ...button, requestId: "actually-advance" })).status,
    "succeeded",
  );
  assert.deepEqual(save(), [2]);
  const next = (await read(q)).next;
  const hidden = await inlineGaia(
    runtime,
    ctx,
    next,
    "gaia_observe",
    async () => {
      const owner = playWeb(f, agentId);
      const result = await owner.call("gaia_act", {
        action: "web.withdraw",
        target: site.target,
        expectedVersion: site.version,
        requestId: "withdraw",
      });
      assert.equal(result.status, "succeeded");
      assert.equal(owner.ctx.toolCalls.at(-1).gaia.choice, "withdraw");
    },
  );
  assert.deepEqual(hidden, { status: "withheld" });
  const after = await status(requestId);
  assert.equal(after.status, "succeeded");
  assert.equal(after.withdrawn, true);
  assert.equal(after.page, undefined);
  assert.equal(after.observe, undefined);
  const noPage = ctx.toolCalls.at(-1).gaia;
  assert.equal(noPage.status, "succeeded");
  assert.equal(noPage.withdrawn, true);
  assert.equal(noPage.request, receipt.request);
  assert.equal(noPage.choice, undefined);
  await assert.rejects(
    inlineGaia(runtime, ctx, original.readPage, "gaia_action_status"),
    /GAIA_TARGET_UNAVAILABLE/,
  );
  const unavailable = ctx.toolCalls.at(-1);
  assert.equal(unavailable.code, "GAIA_TARGET_UNAVAILABLE");
  assert.equal(unavailable.gaia.request, receipt.request);
  assert.equal(unavailable.gaia.status, undefined);
  assert.equal(unavailable.gaia.form, undefined);
});

test("a long preview file selection is recoverable before publication", async (t) => {
  const files = Array.from(
    { length: 29 },
    (_, i) => "web/" + "好".repeat(44) + "/" + "花".repeat(54) + i + ".txt",
  );
  const f = await webAuthor(t, {
    "web/index.html": "clock",
    ...Object.fromEntries(files.map((path) => [path, "ok"])),
  });
  await f.turn(async (call) => {
    const ctx = f.runtime.running.get(agentId + "|@subject");
    const args = {
      ...f.selection,
      action: "web.preview",
      files,
      requestId: "preview-30",
    };
    const result = await inlineGaia(f.runtime, ctx, args, "gaia_act");
    const again = await inlineGaia(
      f.runtime,
      ctx,
      { requestId: args.requestId },
      "gaia_action_status",
    );
    assert.equal(result.status, "succeeded");
    assert.equal(result.fileCount, 30);
    assert.deepEqual(again.readSelection, {
      requestId: args.requestId,
      part: 1,
    });
    let next = again.readSelection,
      text = "";
    for (let n = 0; n < 20 && next; n++) {
      const page = await inlineGaia(f.runtime, ctx, next, "gaia_action_status");
      assert.equal(page.part, n + 1);
      text += page.fragment;
      next = page.next;
    }
    assert.equal(next, undefined);
    const selection = JSON.parse(text);
    assert.deepEqual(selection.files, [args.entry, ...files]);
    assert.equal(selection.bytes, result.bytes);
    const view = await call("gaia_observe", { detail: "l0" });
    assert.equal(view.seen.websites, undefined);
    return result;
  });
});

test("a registered page can be rediscovered after a newer order, previewed and explicitly published", async (t) => {
  const files = {
    "web/about.html": "<p>另一页</p>",
    ...draft,
    "web/tasks.csv": "not supported",
  };
  const f = await webAuthor(t, files);
  const { projectId, workId, entry, name, description, placeId } = f.selection;
  delete files[entry];
  delete files["web/about.html"];
  const newer = f.service.submit(f.origin, f.task("write-note"));
  await f.work();
  await f.turn(async (call, tools, prompt) => {
    assert.match(prompt, /有登记的网页/);
    assert.match(
      tools.find((t) => t.name === "project_work").description,
      /入口|entry/,
    );
    const view = await call("project_work", { action: "status", projectId });
    assert.equal(view.latest.workId, newer.workId);
    assert.ok(!view.latest.artifacts.some((a) => a.relativePath === entry));
    const hint = view.webPreview;
    assert.deepEqual(hint.draft, {
      action: "web.preview",
      projectId,
      workId,
      entry,
      files: [],
    });
    assert.ok(hint.paths.includes("web/clock.svg"));
    assert.ok(hint.paths.includes("web/about.html"));
    assert.ok(!hint.paths.includes(entry));
    assert.ok(!hint.paths.includes("web/tasks.csv"));
    const preview = await call("gaia_act", {
      ...hint.draft,
      requestId: "test-html",
      files: [entry, "web/clock.svg"],
      name,
      description,
      placeId,
    });
    assert.equal(preview.status, "succeeded");
    assert.deepEqual(preview.files, [entry, "web/clock.svg"]);
    const read = async () =>
      (await call("gaia_observe", { detail: "l0" })).seen.websites;
    assert.equal(await read(), undefined);
    const posted = await call("gaia_act", {
      action: "web.publish",
      previewId: preview.requestId,
      requestId: "publish-html",
    });
    assert.equal((await read())[0].id, posted.target);
    return posted;
  });
  assert.equal(f.service.view(f.origin, projectId).webPreview, undefined);
});

test("a project with only notes gets no web preview suggestion", async (t) => {
  const f = await webAuthor(t, { "note.md": "只有笔记" });
  await f.turn(async (call, tools, prompt) => {
    assert.doesNotMatch(prompt, /有登记的网页/);
    const status = await call("project_work", {
      action: "status",
      projectId: f.project.id,
    });
    assert.equal(status.webPreview, undefined);
    return status;
  });
});

test("a project stays readable without a web cue after losing the route or its entry", async (t) => {
  const f = await webAuthor(t);
  const role = f.runtime.agent(agentId);
  const all = role.tools;
  const check = () =>
    f.turn(async (call, tools, prompt) => {
      assert.doesNotMatch(prompt, /有登记的网页/);
      const status = await call("project_work", {
        action: "status",
        projectId: f.project.id,
      });
      assert.equal(status.webPreview, undefined);
      assert.ok(
        status.latest.artifacts.some(
          (file) => file.relativePath === "web/clock.svg",
        ),
      );
      return status;
    });
  role.tools = all.filter((t) => t !== "gaia_act");
  assert.ok(
    (await check()).latest.artifacts.some(
      (file) => file.relativePath === f.selection.entry,
    ),
  );
  role.tools = all;
  const run = f.service.store.get(agentId, f.scope.workId);
  const withdrawn = run.artifacts.find(
    (a) => a.relativePath === f.selection.entry,
  ).fileId;
  const meta = f.runtime.files.metadata.bind(f.runtime.files);
  t.mock.method(f.runtime.files, "metadata", (owner, id) =>
    id === withdrawn
      ? { ...meta(owner, id), protectionUnknown: true }
      : meta(owner, id),
  );
  assert.ok(
    !(await check()).latest.artifacts.some(
      (file) => file.relativePath === f.selection.entry,
    ),
  );
});
