import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

test("a completed cognitive run refreshes the selected page and filters", async () => {
  const nodes = new Map();
  const button = { dataset: { dreamRun: "nap" } };
  const detail = {
      dataset: { dreamDetail: "0" },
      setAttribute() {},
      get nextElementSibling() {
        return get("detail-slot");
      },
    },
    source = { dataset: { dreamSource: "0" } };
  const reads = [],
    cards = [];
  const boardButton = { dataset: { dreamSource: "1" } };
  const correctionButton = { dataset: { dreamSource: "2" } };
  const roots = Array.from({ length: 5 }, (_, index) => ({
    dataset: { dreamCommonRoot: String(index) },
  }));
  const influenceList = {
    html: "",
    childElementCount: 0,
    replaceChildren() {
      this.html = "";
      this.childElementCount = 0;
    },
    insertAdjacentHTML(_, html) {
      this.html += html;
      this.childElementCount++;
    },
  };
  const influenceButton = {
    dataset: { dreamInfluences: "2" },
    previousElementSibling: influenceList,
  };
  const influenceCursors = [];
  let simulateExpired = true;
  const buttons = {
    "[data-dream-influences]": [influenceButton],
    "[data-dream-common-root]": roots,
    "[data-dream-run]": [button],
    "[data-dream-detail]": [detail],
    "[data-dream-source]": [source, boardButton, correctionButton],
  };
  const get = (id) => {
    if (!nodes.has(id))
      nodes.set(id, {
        contains: () => true,
        replaceChildren() {
          this.innerHTML = "";
        },
        scrollIntoView() {},
        insertAdjacentHTML() {},
        querySelectorAll: (selector) => buttons[selector] ?? [],
      });
    return nodes.get(id);
  };
  const requests = [];
  const rootRequests = [];
  let rootRecalled = false;
  let committed = false;
  let count = 6;
  let draft = "筛选";
  let deferList;
  const api = async (url) => {
    if (url.includes("/trigger")) {
      committed = true;
      return { runId: "run", status: "QUEUED" };
    }
    if (url.includes("/overview"))
      return {
        cognitive: { enabled: true, timeoutMs: 600000 },
        imaginative: { enabled: false, timeoutMs: 45000, limit: 1 },
        used: 1,
        limit: 6,
        lag: {},
      };
    if (url.includes("/influences?")) {
      const query = new URL(url, "http://localhost").searchParams;
      assert.equal(query.get("version"), "2");
      const cursor = query.get("cursor");
      influenceCursors.push(cursor);
      if (!cursor) return { pending: "busy" };
      if (cursor === "busy")
        return {
          items: [
            {
              id: "old-diary",
              revision: 1,
              type: "diary",
              relation: "context",
            },
          ],
          nextCursor: "next",
        };
      assert.equal(cursor, "next");
      if (simulateExpired) {
        simulateExpired = false;
        throw Object.assign(Error("INVALID_CURSOR（关联 ID：fixture）"), {
          code: "INVALID_CURSOR",
        });
      }
      return {
        items: [
          {
            id: "reply-record",
            type: "event",
            relation: "response",
            via: "sent-record",
          },
        ],
        nextCursor: null,
      };
    }
    if (url.includes("/evidence-root?")) {
      const params = new URL(url, "http://localhost").searchParams;
      rootRequests.push([...params]);
      if (rootRecalled) throw Error("RECORD_NOT_FOUND");
      return { text: "共同来源原文", time: "2026-01-01" };
    }
    if (url.includes("/correction?"))
      return {
        oldBelief: "平时不宜叫他",
        current: "平时可以叫我",
        scope: "昨天在赶稿",
      };
    if (url.includes("/board-entry?"))
      return {
        kind: "comment",
        title: "帖子标题",
        body: "具体评论原文",
        author: { kind: "admin" },
      };
    if (url.includes("/revisions?"))
      return {
        cognition: { content: "新认知", version: 2 },
        people: [{ id: "30000", hasCard: true, label: "示例人物" }],
        items: [
          {
            personId: "30000",
            reason: "参照了原文",
            version: 2,
            after_json: '{"content":"新认知","scope_id":"group:20000"}',
            evidenceLineage: {
              groups: [
                {
                  root: { id: "event", type: "event" },
                  evidence: [
                    { id: "diary", type: "diary", revision: 2 },
                    { id: "comment", type: "board" },
                  ],
                },
                {
                  root: { id: "single-original", type: "event" },
                  evidence: [
                    { id: "single-diary", type: "diary", revision: 1 },
                  ],
                },
                {
                  root: { id: "direct-event", type: "event" },
                  evidence: [{ id: "direct-event", type: "event" }],
                },
              ],
              unresolved: [{ id: "legacy", type: "diary", revision: 1 }],
              partial: [
                {
                  evidence: { id: "partial-diary", type: "diary", revision: 1 },
                  roots: [{ id: "partial-event", type: "event" }],
                },
              ],
              mixed: [
                {
                  evidence: { id: "mixed-diary", type: "diary", revision: 2 },
                  roots: [
                    { id: "mixed-event", type: "event" },
                    { id: "original-diary", type: "diary", revision: 3 },
                  ],
                },
              ],
            },
          },
          {
            reason: "从当天推断",
            version: 1,
            after_json: '{"content":"平时不宜叫他","scope_id":"global"}',
          },
        ],
        evidence: [
          {
            source_type: "diary",
            source_id: "diary",
            source_revision: 2,
            title: "当时的日记",
            mood: { mood: "高兴", intensity: 2, reason: "读到了回信" },
            cognition_version: 2,
          },
          {
            source_type: "board",
            source_id: "comment",
            kind: "comment",
            title: "帖子标题",
            cognition_version: 2,
          },
          {
            source_type: "correction",
            source_id: "clarification",
            scope_id: "group:20000",
            cognition_version: 2,
          },
        ],
      };
    if (url.includes("/cognitions")) {
      const params = new URL(url, "http://localhost").searchParams;
      requests.push(params);
      const offset = Number(params.get("offset"));
      const total = count;
      if (deferList)
        await new Promise((resolve) => {
          deferList(resolve);
          deferList = undefined;
        });
      return {
        items: Array.from(
          { length: Math.max(0, Math.min(5, total - offset)) },
          (_, i) => ({
            id: "cognition-" + (offset + i),
            content: committed ? "新认知" : "旧认知",
          }),
        ),
        total,
        nextOffset: offset + 5 < total ? offset + 5 : null,
      };
    }
    if (url.includes("/runs") && committed)
      return { items: [{ run_id: "run", mode: "nap", status: "COMMITTED" }] };
    return { items: [] };
  };
  const context = vm.createContext({
    roleId: "agent-0",
    find: () => ({ name: "示例角色" }),
    tab: "dreams",
    $: get,
    api,
    action: (fn) => fn(),
    esc: String,
    bindPersonCards: (target, agentId) => cards.push([target, agentId]),
    icon: () => "",
    foldOpen: () => false,
    fold: (id, title, body) =>
      `<details data-fold="${id}"><summary>${title}</summary>${body}</details>`,
    readMemory: (id, options) =>
      reads.push([id, options.agentId, options.revision]),
    setTimeout,
    URLSearchParams,
    FormData: class extends Map {
      constructor() {
        super([["query", draft]]);
      }
    },
  });
  vm.runInContext(
    fs.readFileSync(new URL("../public/dream-ui.js", import.meta.url), "utf8"),
    context,
  );
  await vm.runInContext("renderDreams()", context);
  const page = get("#content").innerHTML;
  assert.ok(page.indexOf("长期认知") < page.indexOf("最近运行"));
  assert.ok(page.indexOf("幻想梦境") < page.indexOf("梦境设置"));
  assert.match(
    get("#dream-cover-status").innerHTML,
    /认知梦已开启.*幻想梦未开启/,
  );
  assert.match(
    get("#dream-settings-summary").innerHTML,
    /认知梦 10 分钟.*幻想梦 45 秒/,
  );
  assert.match(get("#dream-pagination").innerHTML, /第 1 \/ 2 页/);
  assert.equal(get("#dream-count").textContent, "6 条");
  assert.equal(
    (get("#dream-list").innerHTML.match(/class="dream-entry"/g) || []).length,
    5,
  );
  assert.match(get("#dream-pagination").innerHTML, /id="dream-prev" disabled/);
  draft = "尚未提交";
  await get("#dream-next").onclick();
  assert.match(get("#dream-pagination").innerHTML, /第 2 \/ 2 页/);
  assert.match(get("#dream-pagination").innerHTML, /id="dream-next" disabled/);

  await button.onclick();
  assert.equal(requests.length, 3);
  assert.equal(requests.at(-1).get("offset"), "5");
  assert.equal(requests.at(-1).get("query"), "筛选");
  assert.match(get("#dream-list").innerHTML, /新认知/);
  assert.ok(requests.every((p) => p.get("limit") === "5"));
  await detail.onclick();
  const markup = get("detail-slot").innerHTML;
  for (const expected of [
    "新认知",
    "当前版本 v2",
    "历史版本 v1",
    "作用域：group:20000",
    "作用域：global",
    "平时不宜叫他",
    "明确纠正",
    "当前人物卡",
    "示例人物",
    "参照了原文",
    "当时的日记",
    "2 条证据引用了同一来源",
    "查看共同来源",
    "查看原始来源",
    "引用了多个来源",
    "部分来源未知",
    "查看来源 1",
    "查看来源 2",
    "来源未知",
    "高兴",
    "读到了回信",
    "留言评论",
    "帖子标题",
  ])
    assert.ok(markup.includes(expected), expected);
  assert.deepEqual(cards, [[get("detail-slot"), "agent-0"]]);
  assert.match(markup, /查看后续记录/);
  await influenceButton.onclick();
  assert.match(influenceList.html, /old-diary v1/);
  assert.equal(influenceButton.textContent, "查看更多后续记录");
  await assert.rejects(influenceButton.onclick(), /INVALID_CURSOR/);
  assert.equal(influenceList.html, "");
  assert.equal(influenceButton.textContent, "重新查看后续记录");
  await influenceButton.onclick();
  await influenceButton.onclick();
  assert.match(
    influenceList.html,
    /明确回复了上游消息.*reply-record.*sent-record/,
  );
  assert.match(influenceList.html, /已到末页/);
  assert.equal(influenceButton.hidden, true);
  assert.deepEqual(influenceCursors, [
    null,
    "busy",
    "next",
    null,
    "busy",
    "next",
  ]);
  await boardButton.onclick();
  assert.match(get("#dream-evidence").innerHTML, /具体评论原文/);
  await correctionButton.onclick();
  assert.match(
    get("#dream-evidence").innerHTML,
    /平时不宜叫他.*平时可以叫我.*昨天在赶稿/,
  );
  await source.onclick();
  assert.equal(
    (markup.match(/data-dream-common-root=/g) || []).length,
    roots.length,
  );
  for (const root of roots) await root.onclick();
  assert.deepEqual(reads, [["diary", "agent-0", 2]]);
  assert.deepEqual(
    rootRequests.map((entries) => Object.fromEntries(entries)),
    [
      { agentId: "agent-0", id: "event", version: "2" },
      { agentId: "agent-0", id: "single-original", version: "2" },
      { agentId: "agent-0", id: "mixed-event", version: "2" },
      { agentId: "agent-0", id: "original-diary", version: "2", revision: "3" },
      { agentId: "agent-0", id: "partial-event", version: "2" },
    ],
  );
  assert.match(get("#dream-evidence").innerHTML, /共同来源原文/);
  rootRecalled = true;
  await assert.rejects(roots[0].onclick(), /RECORD_NOT_FOUND/);
  assert.equal(get("#dream-evidence").innerHTML, "");
  await get("#dream-prev").onclick();
  assert.equal(requests.at(-1).get("offset"), "0");
  let release;
  deferList = (resolve) => {
    release = resolve;
  };
  const late = get("#dream-next").onclick();
  count = 1;
  await get("#dream-filters").onsubmit({ preventDefault() {} });
  await Promise.resolve();
  release();
  await late;
  assert.equal(get("#dream-count").textContent, "1 条");
  assert.equal(get("#dream-pagination").innerHTML, "");
  assert.equal(requests.at(-1).get("query"), "尚未提交");
  count = 6;
  await get("#dream-refresh").onclick();
  await get("#dream-next").onclick();
  count = 5;
  await get("#dream-refresh").onclick();
  assert.deepEqual(
    requests.slice(-2).map((p) => p.get("offset")),
    ["5", "0"],
  );
  assert.equal(get("#dream-count").textContent, "5 条");
  assert.equal(get("#dream-pagination").innerHTML, "");
});
