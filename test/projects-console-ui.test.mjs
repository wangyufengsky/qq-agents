import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

function workspace() {
  const pending = [],
    queries = [],
    nodes = new Map();
  const node = (selector) => {
    queries.push(selector);
    if (!nodes.has(selector))
      nodes.set(selector, {
        innerHTML: "",
        isConnected: true,
        querySelector: node,
      });
    return nodes.get(selector);
  };
  const root = {
    innerHTML: "",
    isConnected: true,
    querySelector: node,
    querySelectorAll: () => [],
  };
  const sandbox = vm.createContext({
    root,
    tab: "projects",
    $: () => root,
    URLSearchParams,
    api: (url) =>
      new Promise((resolve, reject) => pending.push({ url, resolve, reject })),
    action: (fn) => fn(),
    bindProjectParticipation: () => {},
    esc: (value) => String(value ?? ""),
    select: () => "",
    tag: () => "",
    conversationLabel: (value) => value,
  });
  vm.runInContext(
    fs.readFileSync(
      new URL("../public/projects-ui.js", import.meta.url),
      "utf8",
    ),
    sandbox,
  );
  return { sandbox, root, pending, queries, node };
}
test("a late project list cannot replace the newly selected role", async () => {
  const f = workspace();
  const a = vm.runInContext(
    "projectAgentId='agent-a'; renderProjects()",
    f.sandbox,
  );
  const b = vm.runInContext(
    "projectAgentId='agent-b'; renderProjects()",
    f.sandbox,
  );
  const list = (title) => ({
    counts: { personal: 1, shared: 0 },
    total: 1,
    nextOffset: null,
    items: [
      {
        id: title,
        title,
        why: "目标",
        status: "active",
        updatedAt: 1,
        fileCount: 0,
      },
    ],
  });
  f.pending[2].resolve(list("B 项目"));
  f.pending[3].resolve({
    items: [
      { id: "b-intent", title: "B 创作意愿", why: "目标", status: "idea" },
    ],
    total: 1,
    nextOffset: null,
  });
  await b;
  const current = f.root.innerHTML;
  f.pending[0].resolve(list("A 项目"));
  f.pending[1].resolve({
    items: [
      { id: "a-intent", title: "A 创作意愿", why: "其他角色", status: "idea" },
    ],
    total: 1,
    nextOffset: null,
  });
  await a;
  assert.equal(f.root.innerHTML, current);
  assert.match(f.root.innerHTML, /B 项目/);
  assert.match(f.root.innerHTML, /B 创作意愿/);
  assert.doesNotMatch(f.root.innerHTML, /A 创作意愿/);
});
test("a failed old preview cannot bind its comparison controls to the new page", async () => {
  const f = workspace();
  f.sandbox.isActive = true;
  const promise = vm.runInContext(
    `showProjectDetail(root,'agent-a',{project:{id:'a',title:'A 项目',status:'active',updatedAt:1,steps:[]},files:[{fileId:'a',name:'a.md',readable:true},{fileId:'b',name:'b.md',readable:true}]},()=>isActive)`,
    f.sandbox,
  );
  f.sandbox.isActive = false;
  f.root.innerHTML = "B 项目";
  f.pending[0].reject(Error("FILE_NOT_FOUND"));
  await promise;
  assert.equal(f.root.innerHTML, "B 项目");
  assert.ok(!f.queries.includes("#project-compare"));
});
test("rapid historical draft selection ignores a late response for the older selection", async () => {
  const f = workspace();
  const a = vm.runInContext(
    "loadProjectDraft(root,'agent-a',{id:'a',revision:2},()=>true,1)",
    f.sandbox,
  );
  const b = vm.runInContext(
    "loadProjectDraft(root,'agent-a',{id:'a',revision:2},()=>true,2)",
    f.sandbox,
  );
  const draft = (revision, text) => ({
    version: { revision },
    draft: {
      title: "原稿",
      author: "agent",
      revision,
      text,
      offset: 0,
      totalChars: text.length,
      nextOffset: null,
    },
    history: [{ revision, progress: "保存" }],
    historyTotal: 1,
    nextHistoryOffset: null,
  });
  f.pending[1].resolve(draft(2, "新选择"));
  await b;
  const current = f.root.innerHTML;
  f.pending[0].resolve(draft(1, "旧选择"));
  await a;
  assert.equal(f.root.innerHTML, current);
  assert.ok(f.root.innerHTML.includes("新选择"));
});

test("creative intentions show drafts and progress via their exact linked personal project", async () => {
  const f = workspace();
  const open = { dataset: { projectOpen: "draft-room" } };
  const openShared = { dataset: { projectOpen: "shared-room" } };
  f.root.querySelectorAll = (selector) =>
    selector === "[data-project-open]" ? [open, openShared] : [];
  const opened = [];
  f.sandbox.onOpen = (agentId, id) => opened.push({ agentId, id });
  vm.runInContext("openProject = (agent, id) => onOpen(agent, id)", f.sandbox);
  const initial = vm.runInContext(
    "projectAgentId='agent-a'; renderProjects(20)",
    f.sandbox,
  );
  const projects = {
    counts: { personal: 0, shared: 0 },
    items: [],
    total: 0,
    nextOffset: null,
  };
  f.pending[0].resolve(projects);
  f.pending[1].resolve({
    total: 9,
    nextOffset: 8,
    items: [
      { id: "idea", title: "一张旧船票", why: "以后续写", status: "idea" },
      {
        id: "shared",
        title: "夜行动物",
        why: "写一篇新故事",
        status: "paused",
        projectId: "shared-room",
        sharedActivity: true,
      },
      {
        id: "archived",
        title: "梦里的咖啡馆",
        why: "想写成短篇",
        status: "abandoned",
        project: {
          id: "draft-room",
          title: "深夜咖啡馆",
          latest: "写完开头",
          next: "记下门口的风铃",
          fileCount: 1,
        },
      },
    ],
  });
  await initial;
  assert.match(f.root.innerHTML, /尚未关联个人项目/);
  assert.match(f.root.innerHTML, /梦里的咖啡馆/);
  assert.match(f.root.innerHTML, /最近进展：写完开头/);
  assert.match(f.root.innerHTML, /下一步：记下门口的风铃/);
  assert.match(
    f.root.innerHTML,
    /data-project-open="draft-room">打开项目与作品/,
  );
  assert.match(
    f.root.innerHTML,
    /已转为共同活动<\/p><button type="button" data-project-open="shared-room">打开共同活动/,
  );
  open.onclick();
  openShared.onclick();
  assert.deepEqual(opened, [
    { agentId: "agent-a", id: "draft-room" },
    { agentId: "agent-a", id: "shared-room" },
  ]);

  const next = f.node("[data-intention-next]").onclick();
  assert.match(f.pending[2].url, /offset=20$/);
  assert.match(f.pending[3].url, /creative-intentions.*offset=8$/);
  f.pending[2].resolve(projects);
  f.pending[3].resolve({ items: [], total: 0, nextOffset: null });
  await next;
  assert.match(f.root.innerHTML, /还没有记录创作意愿/);
  assert.equal(typeof f.node("[data-intention-prev]").onclick, "function");
});

test("a newer reference file does not replace the explicit current draft", async () => {
  const f = workspace();
  const opened = [];
  f.sandbox.openDocument = (agentId, id) => opened.push({ agentId, id });
  const loading = vm.runInContext(
    `showProjectDetail(root, "agent-a", {
      project: { id: "draft-room", title: "深夜咖啡馆", status: "dropped", updatedAt: 1, steps: [] },
      files: [{fileId: "reference", name: "背景资料.md", readable: true }, { fileId: "draft", name: "原稿.md", readable: true }],
      currentDraft: { fileId: "draft", name: "原稿.md", version: 2 },
    }, () => true)`,
    f.sandbox,
  );
  assert.match(f.pending[0].url, /fileId=draft$/);
  f.pending[0].resolve({
    format: "text",
    text: "咖啡馆亮着灯",
    nextOffset: null,
  });
  await loading;
  const preview = f.node("#project-current-work").innerHTML;
  assert.match(preview, /当前原稿：原稿.md · 修订 2/);
  assert.match(preview, /咖啡馆亮着灯/);
  assert.doesNotMatch(preview, /背景资料/);
  await f.node("[data-project-current-draft]").onclick();
  assert.deepEqual(opened, [{ agentId: "agent-a", id: "draft" }]);
});

test("an unreadable marked draft does not fall back to other works", async () => {
  const f = workspace();
  const detail = (draftFileId) => {
    f.sandbox.draftFileId = draftFileId;
    return vm.runInContext(
      `showProjectDetail(root, "agent-a", {
        project: { id: "draft-room", title: "深夜咖啡馆", status: "active", updatedAt: 1, steps: [], draftFileId },
        files: [{ fileId: "reference", name: "背景资料.md", readable: true }],
        currentDraft: null,
      }, () => true)`,
      f.sandbox,
    );
  };
  await detail("missing");
  assert.equal(f.pending.length, 0);
  assert.match(f.node("#project-current-work").textContent, /当前原稿暂不可读/);
  const legacy = detail(undefined);
  assert.match(f.pending[0].url, /fileId=reference$/);
  f.pending[0].resolve({ format: "text", text: "参考内容", nextOffset: null });
  await legacy;
  assert.match(
    f.node("#project-current-work").innerHTML,
    /最近关联：背景资料.md/,
  );
});

test("stopped project work can be continued immediately", async () => {
  const f = workspace();
  const promise = vm.runInContext(
    "loadProjectWork(root,'agent-a','project-a',()=>true)",
    f.sandbox,
  );
  f.pending[0].resolve({
    canSubmit: true,
    supported: true,
    latest: { state: "stopped", canStop: false },
    dailyQuota: { day: "2027-01-15", used: 3, limit: 3, remaining: 0 },
  });
  await promise;
  assert.match(f.root.innerHTML, /已停止/);
  assert.match(f.root.innerHTML, /<button >继续<\/button>/);
  assert.match(
    f.root.innerHTML,
    /class="hint">该角色今日额度：已用 3 \/ 3 次（管理员不占额度、不受限制）/,
  );
  assert.doesNotMatch(f.root.innerHTML, /从新工作区开始/);
  const zero = vm.runInContext(
    "loadProjectWork(root,'agent-a','project-a',()=>true)",
    f.sandbox,
  );
  f.pending[1].resolve({
    canSubmit: true,
    supported: true,
    dailyQuota: { day: "2027-01-15", used: 3, limit: 0, remaining: 0 },
  });
  await zero;
  assert.match(
    f.root.innerHTML,
    /该角色今日额度：0 次（仅管理员可触发，不占额度）/,
  );
  assert.match(f.root.innerHTML, /<button >开始<\/button>/);
});
