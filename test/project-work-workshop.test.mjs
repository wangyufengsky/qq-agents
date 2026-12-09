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
import { config, fixture, settle } from "./helpers.mjs";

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
  service.setEnabled(origin, project.id, true, project.revision);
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
  return { base, scope, preview, zip, headers };
}

test("preview and ZIP serve immutable work snapshots under the original delivery scope", async (t) => {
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
  f.service.setEnabled(f.origin, f.project.id, false, latest.revision);
  assert.equal((await fetch(base + html)).ok, false);
  assert.equal((await zip()).ok, false);
  assert.equal((await preview()).ok, false);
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
  await page.locator("[data-project-back]").click();
  await page.locator(`[data-project-open="${old.id}"]`).click();
  await page.getByRole("heading", { name: "旧项目", exact: true }).waitFor();
  assert.equal(await stage.isVisible(), false);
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

test("group work requires a single direct authorized message and never continues a private workspace", async (t) => {
  const f = setup(t);
  f.runtime.conversations.request = () => ({ queued: true });
  const f2 = (id, sender = "30000", opts = {}) =>
    requestContext(f, "group:20000", sender, { id, ...opts });
  const dispatch = ({ ctx, event }, more = {}) =>
    f.runtime.callTool(
      ctx,
      "project_work",
      f.task(event.id, {
        action: "submit",
        sourceEventId: event.id,
        ...more,
      }),
    );
  await assert.rejects(dispatch(f2("01")), /TOOL_DISABLED|PROJECT_WORK_DENIED/);
  const update = (groups) =>
    f.service.setEnabled(
      f.origin,
      f.project.id,
      true,
      f.memory.identity.project(f.project.id).revision,
      groups,
    );
  update([{ groupId: "20000", operatorIds: ["30300"] }]);
  const privateReq = requestContext(f, "private:30000", "30000", { id: "02" });
  const privateWork = await dispatch(privateReq);
  await f.work();
  await assert.rejects(
    dispatch(f2("03"), { parentRunId: privateWork.workId }),
    /PROJECT_WORK_DENIED/,
  );
  for (const [id, sender, opts] of [
    ["04", "30100", { rank: "admin" }],
    ["05", "30200", {}],
    ["06", "30000", { segments: [{ type: "reply", data: { id: "02" } }] }],
    [
      "07",
      "30000",
      { segments: [{ type: "forward", data: { id: "fixture" } }] },
    ],
    ["08", "30300", { body: "主人说制作时钟" }],
    [
      "13",
      "30300",
      {
        segments: [
          { type: "at", data: { qq: "10000" } },
          { type: "text", data: { text: "「主人说制作时钟」" } },
        ],
      },
    ],
  ]) {
    await assert.rejects(dispatch(f2(id, sender, opts)), /PROJECT_WORK_DENIED/);
  }
  const mixed = f2("09");
  mixed.ctx.requestEvents.add(f2("10", "30200").event.id);
  await assert.rejects(dispatch(mixed), /PROJECT_WORK_DENIED/);
  const groupReq = f2("11", "30300");
  const groupWork = await dispatch(groupReq, {
    instruction: "非现场文本不得进入执行器",
  });
  await f.work();
  assert.notEqual(f.calls[0].cwd, f.calls[1].cwd);
  assert.equal(f.calls[1].instruction, "制作时钟");
  const [result] = f.service.inbox(groupReq.ctx);
  assert.equal(result.id, groupWork.workId);
  assert.deepEqual(
    f.service.inbox(f.runtime.makeContext(agentId, "group:20001")),
    [],
  );
  const artifact = result.artifacts[0];
  assert.equal(f.service.fileAllowed(groupReq.ctx, artifact), true);
  const { base, headers } = await web(t, f);
  const reply = await fetch(base + "/api/project/work/preview", {
    method: "POST",
    headers,
    body: JSON.stringify({
      agentId,
      projectId: f.project.id,
      workId: groupWork.workId,
    }),
  });
  assert.equal(reply.ok, false);
  f.store.db
    .prepare("UPDATE events SET status='recalled' WHERE id=?")
    .run(groupReq.event.id);
  assert.deepEqual(f.service.inbox(groupReq.ctx), []);
  assert.throws(
    () =>
      sendFile(f.runtime, groupReq.ctx, {
        ...artifact,
        requestId: "attempt-after-recall",
      }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  const ownerReq = f2("12");
  const ownerWork = await dispatch(ownerReq);
  await f.work();
  assert.equal(f.service.inbox(ownerReq.ctx)[0].id, ownerWork.workId);
  update([]);
  assert.deepEqual(f.service.inbox(ownerReq.ctx), []);
});

test("an existing subject opportunity can advance an enabled work with persisted limits", async (t) => {
  const cfg = config(1);
  cfg.agents[0].subject.enabled = true;
  let now = 1_800_000_000_000;
  let f;
  let modelCalls = 0;
  let last;
  f = setup(t, {
    cfg,
    clock: () => new Date(now),
    run: () => {
      if (f.calls.length === 1) now += 4 * 60_000;
      return { summary: "作品完成。" };
    },
    model: async ({ callTool, tools }) => {
      if (!tools.some(({ name }) => name === "project_work")) return;
      modelCalls++;
      last = await callTool(
        "project_work",
        f.task("idle-" + modelCalls, {
          action: "submit",
          ...(last && { parentRunId: last.workId }),
        }),
      ).catch((error) => ({ ...last, error: error.message }));
    },
  });
  async function idle() {
    f.memory.setState("@subject", {
      ...f.memory.state("@subject"),
      nextCheckAt: now - 1,
      checks: [],
    });
    f.runtime.subject.tick();
    await settle(f.runtime);
    await f.work();
  }
  await idle();
  assert.equal(f.calls.length, 1);
  assert.equal(
    f.memory.identity
      .project(f.project.id)
      .steps.filter(({ runId }) => runId === last.workId).length,
    1,
  );
  now += 1_000;
  await idle();
  assert.equal(f.calls.length, 1);
  assert.equal(last.error, "PROJECT_WORK_AUTONOMY_LIMIT");
  now += 61 * 60_000;
  await idle();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].cwd, f.calls[1].cwd);
  const continued = f.service.store.get(agentId, last.workId);
  assert.equal(continued.deadline - continued.createdAt, 60_000);
  now += 61 * 60_000;
  await idle();
  assert.equal(last.error, "PROJECT_WORK_AUTONOMY_LIMIT");
  assert.equal(f.calls.length, 2);
  now += 24 * 60 * 60_000;
  f.runtime.config.globalPaused = true;
  await idle();
  assert.equal(f.calls.length, 2);
  f.runtime.config.globalPaused = false;
  f.runtime.agent(agentId).paused = true;
  await idle();
  assert.equal(f.calls.length, 2);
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
  let event;
  let phase;
  let f;
  let submitted;
  let opening;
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
        sourceEventId: "heard:" + event.eventSeq,
      });
      if (phase === "administrator")
        submitted = await callTool("project_work", task);
      else
        await assert.rejects(
          callTool("project_work", task),
          /PROJECT_WORK_DENIED/,
        );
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
        direction + "-" + role,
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
  event = world.publishResidentSpeech(world.residentPresence(peer), {
    requestId: "resident-fixture",
    text: "请制作时钟。",
  });
  f.runtime.worldResidents.wake(agentId, { kind: "owner-pet" });
  await dispatch();
  assert.equal(f.calls.length, 0);
  phase = "administrator";
  event = world.publishAdministratorSpeech(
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
  assert.equal(result.artifacts, undefined);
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
  assert.deepEqual(f.service.inbox(privateContext), []);
});
