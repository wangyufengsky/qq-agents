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
import { config, fixture, raw, settle } from "./helpers.mjs";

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

test("Markdown pages retain their exact work grant when another project shares the bytes", async (t) => {
  const content = "# 时钟说明\n\n" + "说明内容。\n".repeat(1600);
  const f = setup(t, {
    run: ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, "说明.md"), content);
      return { artifacts: ["说明.md"] };
    },
  });
  const { base, preview, scope, headers } = await web(t, f);
  const [{ fileId, textUrl }] = (await (await preview()).json()).files;
  const first = await (await fetch(base + textUrl)).json();
  assert(first.nextOffset > 0);
  const tail = await (
    await fetch(base + textUrl + "?offset=" + first.nextOffset)
  ).json();
  assert.equal(first.text + tail.text, content);
  assert.equal(tail.nextOffset, null);

  const other = f.memory.identity.saveProject(
    { title: "第二个项目", why: "相同的说明" },
    { now: f.runtime.now() },
  );
  f.service.setEnabled(f.origin, other.id, true, other.revision);
  const work = f.service.submit(
    f.origin,
    f.task("same-content", { projectId: other.id }),
  );
  await f.work();
  const otherScope = { ...scope, projectId: other.id, workId: work.workId };
  const [{ fileId: reused, textUrl: otherUrl }] = (
    await (await preview(otherScope)).json()
  ).files;
  assert.equal(reused, fileId);
  const latest = f.memory.identity.project(f.project.id);
  f.service.setEnabled(f.origin, f.project.id, false, latest.revision);
  assert.equal(
    (
      await fetch(
        base + `/api/files/read?agentId=${agentId}&fileId=${fileId}`,
        { headers },
      )
    ).ok,
    true,
  );
  assert.equal(
    (await fetch(base + textUrl + "?offset=" + first.nextOffset)).ok,
    false,
  );
  assert.equal((await fetch(base + otherUrl)).ok, true);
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
  const { base, preview, scope } = await web(t, f);
  const [markdown, html] = (await (await preview()).json()).files;
  assert.equal(markdown.fileId, html.fileId);
  const first = await fetch(base + markdown.textUrl);
  assert.equal(first.status, 200);
  const page = await first.json();
  assert.equal(page.name, "guide.md");
  assert.equal(page.format, "markdown");
  assert(page.nextOffset > 0);

  const next = f.service.submit(
    f.origin,
    f.task("same-bytes-next-round", { instruction: "交付另一份" }),
  );
  await f.work();
  const [later] = (
    await (await preview({ ...scope, workId: next.workId })).json()
  ).files;
  assert.equal(later.fileId, markdown.fileId);
  const tail = await (
    await fetch(base + markdown.textUrl + "?offset=" + page.nextOffset)
  ).json();
  assert.equal(tail.name, "guide.md");
  assert.equal(tail.nextOffset, null);
  assert.equal(page.text + tail.text, content);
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
  await page.getByText("群聊授权", { exact: true }).click();
  const grants = page.getByRole("textbox", { name: "开放的群与操作者" });
  await grants.fill("20000 30300");
  await page.waitForResponse((response) =>
    response.url().includes("/api/project/work?"),
  );
  assert.equal(await grants.inputValue(), "20000 30300");
  assert.equal(await grants.isVisible(), true);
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
  f.service.setEnabled(f.origin, old.id, true, old.revision);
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

test("group submit checks the sender of incomplete messages in the opening batch", async (t) => {
  for (const [label, sender, permitted] of [
    ["ordinary speaker", "30200", false],
    ["unverified speaker", null, false],
    ["authorized operator", "30300", true],
  ]) {
    await t.test(label, async (t) => {
      const f = setup(t);
      f.runtime.conversations.request = () => ({ queued: true });
      f.service.setEnabled(
        f.origin,
        f.project.id,
        true,
        f.memory.identity.project(f.project.id).revision,
        [{ groupId: "20000", operatorIds: ["30300"] }],
      );
      const group = "group:20000";
      const long = requestContext(f, group, sender, {
        id: "long",
        body: "一条需要继续翻页的群消息。".repeat(1500),
      }).event;
      const task = requestContext(f, group, "30300", { id: "task" }).event;
      const ctx = f.runtime.makeContext(agentId, group);
      f.runtime.contexts.prepare(ctx, {}, [], []);
      const partial = ctx.stagedOpening.items.find(({ id }) => id === long.id);
      assert.equal(partial?.summaryOmitted, true);
      f.runtime.contexts.commitOpening(ctx);
      assert(ctx.requestEvents.has(task.id));
      assert(!ctx.requestEvents.has(long.id));
      const status = await f.runtime.callTool(ctx, "project_work", {
        action: "status",
        projectId: f.project.id,
        sourceEventId: task.id,
      });
      assert.equal(status.enabled, true);
      const submit = f.runtime.callTool(
        ctx,
        "project_work",
        f.task(task.id, { action: "submit", sourceEventId: task.id }),
      );
      if (permitted) await submit;
      else await assert.rejects(submit, /PROJECT_WORK_DENIED/);
      await f.work();
      assert.deepEqual(
        f.calls.map(({ instruction }) => instruction),
        permitted ? ["制作时钟"] : [],
      );
    });
  }
});

test("group submit checks the complete transport batch beyond the opening page", async (t) => {
  for (const mixed of [true, false]) {
    await t.test(
      mixed ? "unapproved tail" : "all senders authorized",
      async (t) => {
        let now = Date.parse("2026-12-09T12:00:00Z");
        const cfg = config(1);
        cfg.agents[0].behavior.batchWindowMs = 5000;
        const f = setup(t, { cfg, clock: () => new Date(now) });
        f.runtime.random = () => 0;
        const group = "group:20000";
        const wakes = [];
        t.mock.method(
          f.runtime,
          "wake",
          async (_agent, conversation, options) => {
            wakes.push({ conversation, ...options });
          },
        );
        f.service.setEnabled(
          f.origin,
          f.project.id,
          true,
          f.memory.identity.project(f.project.id).revision,
          [{ groupId: "20000", operatorIds: ["30300"] }],
        );
        for (let i = 1; i <= 40; i++)
          await f.runtime.ingest(
            "qq-0",
            raw(i, { user_id: i === 39 && mixed ? 30200 : 30300 }),
          );
        await f.runtime.ingest(
          "qq-0",
          raw(41, { group_id: 20001, user_id: 30200 }),
        );
        assert.equal(wakes.length, 0);
        now += 60_000;
        assert.equal(
          f.runtime.conversations.flush(agentId, group).started,
          true,
        );
        await settle(f.runtime);
        assert.equal(wakes.length, 1);
        const [{ reasons }] = wakes;
        const rows = f.store.db
          .prepare(
            `SELECT id,seq FROM events
           WHERE agent_id=? AND conversation=? AND kind='message.received'
           ORDER BY seq`,
          )
          .all(agentId, group);
        assert.equal(rows.length, 40);
        assert.equal(reasons[0].firstSeq, rows[0].seq);
        assert.equal(reasons[0].seq, rows[39].seq);

        const ctx = f.runtime.makeContext(agentId, group);
        f.runtime.contexts.prepare(ctx, {}, reasons, []);
        f.runtime.contexts.commitOpening(ctx);
        const task = rows[0];
        assert(ctx.requestEvents.has(task.id));
        assert(!ctx.stagedOpening.items.some(({ id }) => id === rows[38].id));
        const input = { projectId: f.project.id, sourceEventId: task.id };
        const status = await f.runtime.callTool(ctx, "project_work", {
          ...input,
          action: "status",
        });
        assert.equal(status.enabled, true);
        const submit = f.runtime.callTool(ctx, "project_work", {
          ...input,
          action: "submit",
          requestId: "large-group-batch",
          instruction: "这段改写不能成为工作指令",
        });
        if (mixed) await assert.rejects(submit, /PROJECT_WORK_DENIED/);
        else await submit;
        await f.work();
        assert.deepEqual(
          f.calls.map(({ instruction }) => instruction),
          mixed ? [] : ["约定下周见"],
        );
      },
    );
  }
});

test("a coalesced group wake starts after messages processed in the previous turn", async (t) => {
  const f = setup(t);
  f.runtime.random = () => 0;
  const group = "group:20000";
  const runKey = `${agentId}|${group}`;
  const wakes = [];
  t.mock.method(f.runtime, "wake", async (_agent, _scope, { reasons }) => {
    wakes.push(reasons);
  });
  f.service.setEnabled(
    f.origin,
    f.project.id,
    true,
    f.memory.identity.project(f.project.id).revision,
    [{ groupId: "20000", operatorIds: ["30300"] }],
  );
  const previous = f.runtime.makeContext(agentId, group);
  f.runtime.running.set(runKey, previous);
  try {
    await f.runtime.ingest("qq-0", raw(1, { user_id: 30200 }));
    const page = await f.runtime.callTool(previous, "conversation_read", {});
    await f.runtime.callTool(previous, "qq_mark_read", {
      throughSeq: page.items[0].seq,
    });
    await f.runtime.ingest("qq-0", raw(2, { user_id: 30300 }));
  } finally {
    f.runtime.running.delete(runKey);
  }
  const { pendingWakes, readThroughSeq } = f.memory.state(group);
  assert.equal(wakes.length, 0);
  assert.equal(pendingWakes.length, 1);
  assert.equal(pendingWakes[0].firstSeq, readThroughSeq);
  assert(pendingWakes[0].seq > readThroughSeq);
  assert.equal(f.runtime.conversations.flush(agentId, group).started, true);
  await settle(f.runtime);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0][0].firstSeq, readThroughSeq + 1);

  const ctx = f.runtime.makeContext(agentId, group);
  // A restored wake may still carry the original batch start.
  f.runtime.contexts.prepare(ctx, {}, pendingWakes, []);
  f.runtime.contexts.commitOpening(ctx);
  assert.equal(ctx.groupWakeInputStartSeq, readThroughSeq + 1);
  assert.equal(ctx.stagedOpening.items.length, 1);
  const [task] = ctx.stagedOpening.items;
  assert.equal(task.senderId, "30300");
  const earlier = await f.runtime.callTool(ctx, "conversation_read", {
    beforeSeq: task.seq,
  });
  assert(earlier.items.some(({ seq }) => seq === readThroughSeq));
  assert(!ctx.groupInputEvents.has(earlier.items[0].id));
  await f.runtime.callTool(
    ctx,
    "project_work",
    f.task("next-group-turn", { action: "submit", sourceEventId: task.id }),
  );
  await f.work();
  assert.deepEqual(
    f.calls.map(({ instruction }) => instruction),
    ["约定下周见"],
  );
});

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
  const include = (primary, extra) => {
    primary.ctx.requestEvents.add(extra.event.id);
    primary.ctx.requestVersions.set(
      extra.event.id,
      extra.ctx.requestVersions.get(extra.event.id),
    );
  };
  const mixed = f2("09", "30300");
  include(mixed, f2("10", "30200"));
  await assert.rejects(dispatch(mixed), /PROJECT_WORK_DENIED/);
  const groupReq = f2("11", "30300");
  include(groupReq, f2("14", "30300", { body: "先发的另一条直接消息" }));
  include(groupReq, f2("15", "30000", { body: "另一位获准操作者" }));
  const groupWork = await dispatch(groupReq, {
    instruction: "非现场文本不得进入执行器",
  });
  await f.work();
  assert.notEqual(f.calls[0].cwd, f.calls[1].cwd);
  assert.equal(f.calls[1].instruction, "制作时钟");
  const mixedAction = (action, target = {}) =>
    f.runtime.callTool(mixed.ctx, "project_work", {
      action,
      projectId: f.project.id,
      sourceEventId: mixed.event.id,
      ...target,
    });
  assert.equal((await mixedAction("status")).latest.workId, groupWork.workId);
  assert.equal(
    (await mixedAction("stop", { workId: groupWork.workId })).state,
    "done",
  );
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

test("recovery wakes an unread authorized group result and group history cannot displace a console work", async (t) => {
  const f = setup(t, {
    run: ({ cwd, instruction }) => {
      if (instruction !== "制作时钟") return { summary: "例行检查完成。" };
      fs.writeFileSync(path.join(cwd, "clock.html"), "<h1>时钟</h1>");
      return { artifacts: ["clock.html"] };
    },
  });
  const wakes = [];
  f.runtime.conversations.request = (_role, conversation, reason) => {
    wakes.push([conversation, reason]);
    return { queued: true };
  };
  const first = f.service.submit(f.origin, f.task("original-console"));
  await f.work();
  f.service.setEnabled(
    f.origin,
    f.project.id,
    true,
    f.memory.identity.project(f.project.id).revision,
    [
      { groupId: "20000", operatorIds: [] },
      { groupId: "20001", operatorIds: [] },
    ],
  );
  const calls = [];
  for (let i = 0; i < 12; i++) {
    const group = i === 0 ? "group:20001" : "group:20000";
    const { ctx, event } = requestContext(f, group, "30000", {
      id: String(100 + i),
      body: "检查时钟",
    });
    const work = await f.runtime.callTool(
      ctx,
      "project_work",
      f.task(event.id, { action: "submit", sourceEventId: event.id }),
    );
    calls.push({ work, event, ctx });
    await f.work();
  }
  const view = f.service.view(f.origin, f.project.id);
  assert.equal(view.timeline.length, 12);
  assert(view.timeline.every(({ scope }) => scope === "group"));
  assert.equal(view.featured.workId, first.workId);

  f.store.db
    .prepare("UPDATE events SET status='recalled' WHERE id=?")
    .run(calls[0].event.id);
  wakes.length = 0;
  const reopened = (f.runtime.projectWork = new ProjectWork(f.runtime));
  await reopened.recover();
  await f.work();
  assert.deepEqual(wakes, [["group:20000", "project-work"]]);
  assert.deepEqual(reopened.inbox(calls[0].ctx), []);
  const { ctx } = calls.at(-1);
  reopened.acknowledge(
    ctx,
    reopened.inbox(ctx).map(({ id }) => id),
  );
  await reopened.recover();
  await f.work();
  assert.equal(wakes.length, 1);
});

test("a queued autonomous run recovered after downtime uses no execution time", async (t) => {
  const cfg = config(1);
  cfg.agents[0].subject.enabled = true;
  let now = 1_800_000_000_000;
  const f = setup(t, {
    cfg,
    clock: () => new Date(now),
    run: ({ cwd }) => {
      now += 60_000;
      fs.writeFileSync(path.join(cwd, "clock.html"), "<h1>时钟</h1>");
      return { artifacts: ["clock.html"] };
    },
  });
  const ctx = f.runtime.makeContext(agentId, "@subject");
  ctx.projectWorkOpportunity = true;
  f.runtime.running.set(agentId + "|@subject", ctx);
  const origin = f.service.subjectOrigin(ctx);
  const interrupted = t.mock.method(f.service, "execute", async () => {});
  const queued = f.service.submit(origin, f.task("queued-before-restart"));
  await f.work();
  assert.equal(f.service.store.get(agentId, queued.workId).state, "queued");
  now += 10 * 60_000;
  await f.service.recover();
  assert.equal(f.service.store.get(agentId, queued.workId).state, "stopped");
  assert.throws(
    () => f.service.submit(origin, f.task("cooling-after-restart")),
    /PROJECT_WORK_AUTONOMY_LIMIT/,
  );
  interrupted.mock.restore();
  now += 61 * 60_000;
  const release = Promise.withResolvers();
  const lock = f.runtime.files.acquire(agentId, () => release.promise);
  const next = f.service.submit(origin, f.task("after-restart"));
  try {
    await new Promise((resolve) => setImmediate(resolve));
    const waiting = f.service.store.get(agentId, next.workId);
    assert.equal(waiting.state, "running");
    assert.equal(
      waiting.executionFinishedAt - waiting.executionStartedAt,
      60_000,
    );
    now += 10 * 60_000;
    f.service.recheck();
  } finally {
    release.resolve();
    await lock;
  }
  await f.work();
  const finished = f.service.store.get(agentId, next.workId);
  assert.equal(finished.deadline - finished.createdAt, 5 * 60_000);
  assert.equal(finished.state, "done");
  assert.equal(
    finished.executionFinishedAt - finished.executionStartedAt,
    60_000,
  );
  assert.equal(f.calls.length, 1);
  f.runtime.running.delete(agentId + "|@subject");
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
        sourceEventId: "heard:" + event.eventSeq,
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
  event = world.publishResidentSpeech(world.residentPresence(peer), {
    requestId: "resident-fixture",
    text: "请制作时钟。",
  });
  f.runtime.worldResidents.wake(agentId, { kind: "owner-pet" });
  await dispatch();
  assert.equal(f.calls.length, 0);
  phase = "prior-visit";
  event = world.publishAdministratorSpeech(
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
