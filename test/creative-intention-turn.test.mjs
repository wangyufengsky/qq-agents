import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { FileStore } from "../src/tools/files.mjs";
import { validateConfig } from "../src/core/config.mjs";
import { scopedCatalog } from "../src/tools/catalog.mjs";
import { config, fixture } from "./helpers.mjs";

const role = "agent-0";
const subject = "@subject";
const tool = "creative_intention";
const title = "咖啡馆时钟的故事";
const inspiration = { dreamId: "fixture-story", index: 1 };

function insertStory(db, now) {
  db.prepare(
    `INSERT INTO imaginative_dreams
    (dream_id,agent_id,run_id,title,narrative,reflection,themes_json,inspirations_json,created_at)
    VALUES(?,?,?,?,?,'','[]',?,?)`,
  ).run(
    inspiration.dreamId,
    role,
    inspiration.dreamId,
    "咖啡馆之梦",
    "打烊后钟还在走。",
    JSON.stringify([
      { kind: "garden", content: "想浇花。" },
      { kind: "project", content: "写咖啡馆时钟。" },
    ]),
    new Date(now).toISOString(),
  );
}

test("normal free-time turns save, adopt, pause and resume a dream project by choice", async (t) => {
  const cfg = config(1);
  cfg.agents[0].subject.enabled = true;
  cfg.agents[0].dream.enabled = true;
  cfg.agents[0].dream.imaginative.enabled = true;
  cfg.agents[0].contextPolicy.capacityTokens = 1000000;
  cfg.agents[0].files.enabled = true;
  cfg.agents[0].tools.push("file_create", "file_list");
  let phase = "save";
  let idea, adopted, firstDraft, revisedDraft;
  let turns = 0;
  const { runtime, store, root } = fixture(t, {
    cfg,
    run: async ({ prompt, tools, callTool }) => {
      turns++;
      const spec = tools.find(({ name }) => name === tool);
      assert.match(spec?.description, /想做就做/);
      if (phase === "save") {
        assert.match(
          prompt,
          /咖啡馆时钟.*"inspiration":\{"dreamId":"fixture-story","index":1\}/,
        );
        const before = await callTool("projects", {});
        idea = await callTool(tool, {
          action: "save",
          title,
          why: "想写在打烊之后。",
          inspiration,
        });
        assert.equal(idea.status, "idea");
        assert.ok(!idea.projectId);
        assert.equal((await callTool("projects", {})).total, before.total);
        return;
      }
      if (phase === "adopt") {
        assert.match(prompt, new RegExp(title));
        adopted = await callTool(tool, {
          action: "adopt",
          id: idea.id,
          expectedRevision: idea.revision,
        });
        assert.equal(adopted.status, "active");
        const project = await callTool("projects", { id: adopted.projectId });
        assert.equal(project.title, title);
        firstDraft = await callTool("file_create", {
          name: "咖啡馆.md",
          text: "打烊后钟还在走。",
        });
        const reference = await callTool("file_create", {
          name: "背景笔记.md",
          text: "店里有八张桌子。",
        });
        await callTool("project", {
          id: project.id,
          expectedRevision: project.revision,
          progress: "写下了第一段。",
          next: "写出店主的反应。",
          draftFileId: firstDraft.fileId,
          files: [reference.fileId],
        });
        const repeat = await callTool(tool, {
          action: "save",
          title,
          why: "重复想起同一个梦。",
          inspiration,
        });
        assert.equal(repeat.projectId, project.id);
        assert.equal((await callTool("projects", {})).total, 2);
        return;
      }
      if (phase === "pause") {
        assert.match(prompt, /咖啡馆时钟的故事.*写下了第一段.*写出店主的反应/);
        adopted = await callTool(tool, {
          action: "set_state",
          id: adopted.id,
          expectedRevision: adopted.revision,
          status: "paused",
        });
        return;
      }
      if (phase === "resume") {
        assert.doesNotMatch(prompt, new RegExp(title));
        assert.match(prompt, /普通暂停项目/);
        const paused = await callTool(tool, {
          action: "list",
          status: "paused",
        });
        assert.equal(paused.items[0].id, adopted.id);
        adopted = await callTool(tool, {
          action: "set_state",
          id: adopted.id,
          expectedRevision: adopted.revision,
          status: "active",
        });
        const project = await callTool("projects", { id: adopted.projectId });
        assert.equal(project.currentDraft.fileId, firstDraft.fileId);
        const old = await callTool("file_read", {
          fileId: project.currentDraft.fileId,
        });
        assert.equal(old.text, "打烊后钟还在走。");
        revisedDraft = await callTool("file_revise", {
          baseFileId: firstDraft.fileId,
          text: old.text + "店主拉开了门。",
        });
        await callTool("project", {
          id: project.id,
          expectedRevision: project.revision,
          draftFileId: revisedDraft.fileId,
        });
        return;
      }
      if (phase === "abandon") {
        assert.match(prompt, /咖啡馆时钟的故事.*写下了第一段/);
        assert.ok(
          prompt.includes('"currentDraft":{"fileId":"' + revisedDraft.fileId),
        );
        adopted = await callTool(tool, {
          action: "set_state",
          id: adopted.id,
          expectedRevision: adopted.revision,
          status: "abandoned",
        });
        return;
      }
      assert.doesNotMatch(prompt, new RegExp(title));
      const project = await callTool("projects", { id: adopted.projectId });
      assert.equal(project.status, "dropped");
      assert.equal(project.steps[0].did, "写下了第一段。");
      assert.equal(project.currentDraft.fileId, revisedDraft.fileId);
      assert.equal(
        (await callTool("file_read", { fileId: project.currentDraft.fileId }))
          .text,
        "打烊后钟还在走。店主拉开了门。",
      );
    },
  });
  runtime.files = new FileStore(path.join(root, "files"));
  const identity = store.bind(role).identity;
  const now = runtime.now();
  const normal = identity.saveProject(
    { title: "普通暂停项目", why: "作为对照。" },
    { writtenIn: subject, now },
  );
  identity.saveProject(
    { id: normal.id, expectedRevision: normal.revision, status: "paused" },
    { writtenIn: subject, now },
  );
  insertStory(store.db, now);
  const ctx = runtime.makeContext(role, subject);
  const [spec] = scopedCatalog(runtime, ctx, { names: [tool] }).tools;
  assert.match(spec.description, /adopt.*projectId/);
  const chat = runtime.makeContext(role, "group:20000");
  assert.throws(
    () => scopedCatalog(runtime, chat, { names: [tool] }),
    /TOOL_DISABLED/,
  );
  await assert.rejects(
    runtime.callTool(chat, tool, { action: "list" }),
    /TOOL_DISABLED/,
  );
  for (const action of [
    "save",
    "adopt",
    "pause",
    "resume",
    "abandon",
    "read",
  ]) {
    phase = action;
    const result = await runtime.wake(role, subject);
    assert.equal(result.status, "completed-no-send", JSON.stringify(result));
  }
  assert.equal(turns, 6);
});

test("roles with the existing free-time switches off do not discover the intention tool", async (t) => {
  const cfg = config(1);
  cfg.agents[0].dream.enabled = true;
  const { runtime } = fixture(t, {
    cfg,
    run: () => assert.fail("unexpected wake"),
  });
  assert.equal(
    runtime.toolsFor(runtime.agent(role), subject).includes(tool),
    false,
  );
  const ctx = runtime.makeContext(role, subject);
  assert.throws(
    () => scopedCatalog(runtime, ctx, { names: [tool] }),
    /AGENT_PAUSED_OR_EXPIRED/,
  );
  await assert.rejects(
    runtime.callTool(ctx, tool, { action: "list" }),
    /AGENT_PAUSED_OR_EXPIRED/,
  );
});

test("an idea can pause before adoption and remains available by choice after its source dream is deleted", async (t) => {
  const cfg = config(1);
  cfg.agents[0].subject.enabled = true;
  cfg.agents[0].dream.enabled = true;
  cfg.agents[0].dream.imaginative.enabled = true;
  let openings = 0;
  const { runtime, store } = fixture(t, {
    cfg,
    run: ({ prompt }) => {
      assert.doesNotMatch(prompt, /咖啡馆时钟的故事/);
      if (openings) assert.doesNotMatch(prompt, /咖啡馆之梦|fixture-story/);
      openings++;
    },
  });
  insertStory(store.db, runtime.now());
  const ctx = runtime.makeContext(role, subject);
  const call = (args) => runtime.callTool(ctx, tool, args);
  const initial = await call({
    action: "save",
    title,
    why: "值得写成故事。",
    inspiration,
  });
  const paused = await call({
    action: "set_state",
    id: initial.id,
    expectedRevision: initial.revision,
    status: "paused",
  });
  assert.equal(paused.status, "paused");
  assert.equal(paused.projectId, undefined);
  await assert.rejects(
    call({ action: "adopt", id: paused.id, expectedRevision: paused.revision }),
    /PROJECT_CLOSED/,
  );
  assert.equal((await runtime.wake(role, subject)).status, "completed-no-send");
  const restored = await call({
    action: "set_state",
    id: paused.id,
    expectedRevision: paused.revision,
    status: "active",
  });
  assert.equal(restored.status, "idea");
  assert.equal(restored.projectId, undefined);
  assert.equal((await runtime.callTool(ctx, "projects", {})).total, 0);
  store.db
    .prepare("DELETE FROM imaginative_dreams WHERE agent_id=? AND dream_id=?")
    .run(role, inspiration.dreamId);
  assert.equal((await runtime.wake(role, subject)).status, "completed-no-send");
  assert.equal(openings, 2);
  const [remembered] = (await call({ action: "list", status: "idea" })).items;
  assert.equal(remembered.id, initial.id);
  assert.equal(remembered.inspirationAvailable, false);
  assert.equal(remembered.inspiration, undefined);
  const adopted = await call({
    action: "adopt",
    id: remembered.id,
    expectedRevision: remembered.revision,
  });
  assert.equal(adopted.status, "active");
  assert.equal(adopted.inspiration, undefined);
  assert.equal(
    (await runtime.callTool(ctx, "projects", { id: adopted.projectId })).title,
    title,
  );
});

test("an existing explicit subject catalogue inherits the tool only with project read and write", async (t) => {
  for (const configured of [
    ["project", "projects"],
    ["project"],
    ["projects"],
  ]) {
    await t.test(configured.join("+"), async (t) => {
      const cfg = config(1);
      cfg.agents[0].subject.enabled = true;
      cfg.agents[0].functionalAgents = {
        subject: { kind: "subject", tools: configured },
      };
      assert.equal(cfg.agents[0].tools.includes(tool), false);
      const { runtime } = fixture(t, { cfg: validateConfig(cfg) });
      const ctx = runtime.makeContext(role, subject);
      if (configured.length === 2) {
        const [spec] = scopedCatalog(runtime, ctx, { names: [tool] }).tools;
        assert.match(spec.description, /若返回 idea.*另用 adopt/);
        assert.deepEqual(
          await runtime.callTool(ctx, tool, { action: "list" }),
          { items: [], nextOffset: null },
        );
      } else {
        assert.throws(
          () => scopedCatalog(runtime, ctx, { names: [tool] }),
          /TOOL_DISABLED/,
        );
        await assert.rejects(
          runtime.callTool(ctx, tool, { action: "list" }),
          /TOOL_DISABLED/,
        );
      }
    });
  }
});
