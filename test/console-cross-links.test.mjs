import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { randomBytes } from "node:crypto";
import { fixture } from "./helpers.mjs";
import { createServer } from "../src/server.mjs";
import { activityPage } from "../src/core/activity.mjs";

// The console's pages point at each other: a home card shows the role's
// mood, an activity entry opens what it sent, wrote and heard, and people
// named in memory results, activity and contacts open their person cards.
const group = "group:20000",
  dm = "private:30000";
const T0 = Date.parse("2026-10-29T08:00:00Z");
const at = (s) => new Date(T0 + s * 1000).toISOString();
let n = 0;
const append = (m, conversation, kind, s, extra) =>
  m.append({
    dedupe: "cross-" + ++n,
    conversation,
    kind,
    occurredAt: at(s),
    observedAt: at(s),
    ...extra,
  });
const heard = (m, conversation, senderId, s, body = "说话", name = "") =>
  append(m, conversation, "message.received", s, {
    senderId,
    body,
    payload: name ? { raw: { sender: { nickname: name } } } : {},
  });
const said = (m, conversation, s, body, kind = "message.sent") =>
  append(m, conversation, kind, s, {
    direction: "out",
    senderId: "10000",
    body,
  });
const turn = (m, id, conversation, start, extra = {}) =>
  m.identity.put("model_turns", {
    id,
    conversation,
    startedAt: T0 + start * 1000,
    endedAt: T0 + (start + 60) * 1000,
    status: "completed-no-send",
    reason: ["mention"],
    ...extra,
  });
const card = (m, personId, call, evidence) =>
  m.identity.savePersonCard(
    { personId, call, body: "老朋友", evidence: [evidence] },
    { writtenIn: group, now: T0 },
  );

async function consoleApi(t, f) {
  const token = randomBytes(32).toString("hex"),
    app = createServer({ runtime: f.runtime, token });
  const port = await app.listen();
  t.after(() => app.close());
  const request = (route) =>
    fetch(`http://127.0.0.1:${port}${route}`, {
      headers: { "x-admin-token": token },
    });
  const api = async (route) => {
    const r = await request(route);
    return { ok: r.ok, body: await r.json() };
  };
  return { api, request };
}

// Elements the markup rendered that carry `attr`, as stubs with their data-*
// attributes; a click is calling the onclick a script gave them.
function stubs(html, attr) {
  return [...html.matchAll(/<[a-z]+\b[^>]*>/g)]
    .map(([tag]) => tag)
    .filter((tag) => tag.includes(` ${attr}=`))
    .map((tag) => ({
      dataset: Object.fromEntries(
        [...tag.matchAll(/ data-([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [
          k.replace(/-(\w)/g, (_, c) => c.toUpperCase()),
          v,
        ]),
      ),
    }));
}
function stubNode() {
  const node = {
    innerHTML: "",
    found: {},
    addEventListener() {},
    insertAdjacentHTML() {},
    showModal() {
      this.open = true;
    },
    querySelectorAll(selector) {
      return (node.found[selector] = stubs(
        node.innerHTML,
        selector.slice(1, -1),
      ));
    },
  };
  return node;
}
// An event bus standing in for document, so open-person-card reaches the
// people script's listener.
function stubDocument(node, all = () => []) {
  const listeners = {};
  return {
    querySelector: node,
    querySelectorAll: all,
    body: { classList: { remove() {}, toggle() {} } },
    addEventListener: (type, fn) => (listeners[type] = fn),
    dispatchEvent: (e) => listeners[e.type]?.(e),
  };
}
const run = (sandbox, names) => {
  for (const name of names)
    vm.runInContext(
      fs.readFileSync(new URL(`../public/${name}`, import.meta.url), "utf8"),
      sandbox,
    );
  // Rendering a whole page needs a real DOM; record where it would go.
  vm.runInContext('render = () => rendered.push(tab + " " + roleId)', sandbox);
};
// The real console: app.js with the people script, against a real server.
function consoleScripts(f, request) {
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, stubNode());
    return nodes.get(id);
  };
  const sandbox = vm.createContext({
    document: stubDocument(node),
    sessionStorage: { getItem: () => "" },
    setInterval() {},
    setTimeout() {},
    clearTimeout() {},
    fetch: request,
    URLSearchParams,
    CustomEvent,
    initialConfig: f.runtime.config,
    rendered: [],
  });
  run(sandbox, ["app.js", "people-ui.js", "mind-ui.js"]);
  vm.runInContext("config = initialConfig", sandbox);
  return { sandbox, node };
}
const until = async (check) => {
  for (let i = 0; i < 200 && !check(); i++)
    await new Promise((r) => setTimeout(r, 10));
  assert.ok(check());
};

test("a home card shows the mood still in effect and opens the mood tab", async (t) => {
  const f = fixture(t);
  f.runtime.clock = () => new Date(T0);
  const happy = f.store
    .bind("agent-0")
    .identity.setMood(
      { mood: "开心<b>", intensity: 3, reason: "群里热闹", hours: 2 },
      { writtenIn: group, now: T0 - 600000 },
    );
  // agent-1's mood has run out; agent-2 wrote that its mood passed.
  f.store
    .bind("agent-1")
    .identity.setMood(
      { mood: "烦", intensity: 2, reason: "等太久", hours: 0.5 },
      { writtenIn: group, now: T0 - 3600000 },
    );
  const m2 = f.store.bind("agent-2");
  m2.identity.setMood(
    { mood: "累", intensity: 2, reason: "忙了一天" },
    { writtenIn: group, now: T0 - 60000 },
  );
  m2.identity.setMood(
    { clear: true, reason: "睡了一觉" },
    { writtenIn: group, now: T0 - 1000 },
  );
  const { api, request } = await consoleApi(t, f);
  const home = (await api("/api/home")).body;
  const of = (id) => home.agents.find((x) => x.agentId === id);
  assert.deepEqual(of("agent-0").mood, {
    mood: "开心<b>",
    intensity: 3,
    expiresAt: happy.expiresAt,
  });
  assert.equal(of("agent-1").mood, null);
  assert.equal(of("agent-2").mood, null);

  const { sandbox, node } = consoleScripts(f, request);
  const today = new Date(),
    tomorrow = new Date();
  today.setHours(22, 30, 0, 0);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(8, 5, 0, 0);
  sandbox.moods = {
    today: { mood: { mood: "开心<b>", intensity: 3, expiresAt: +today } },
    tomorrow: { mood: { mood: "困", intensity: 1, expiresAt: +tomorrow } },
    calm: { mood: null },
  };
  const line = (key) =>
    vm.runInContext(
      `homeMood(find("agents", "agent-0"), ${key ? `moods.${key}` : "undefined"})`,
      sandbox,
    );
  // One line: intensity as dots, the mood itself, and until when.
  const upToday = line("today");
  assert.match(
    upToday,
    /^<button type="button" class="home-mood" data-do="role-mood" data-id="agent-0"/,
  );
  assert.match(upToday, /aria-label="强度 3\/5"/);
  assert.equal(upToday.match(/<i class="on"><\/i>/g).length, 3);
  assert.match(
    upToday,
    /<span class="home-mood-text">开心&lt;b&gt;<\/span><span class="home-mood-until">到 22:30<\/span>/,
  );
  // A mood that lasts past midnight names the day it ends.
  assert.match(line("tomorrow"), /到 \d+\/\d+ 08:05/);
  assert.match(
    line("calm"),
    /class="home-mood is-calm" data-do="role-mood"[^>]*>.*<span class="home-mood-text">平常</,
  );
  // Before the summary arrives the line keeps its place, saying nothing.
  assert.match(
    line(),
    /^<span class="home-mood is-loading" aria-hidden="true"><\/span>$/,
  );

  // The summary fills the cards after the page drew them; the mood line
  // still opens the role's mood tab.
  vm.runInContext(
    'tab = "overview"; status = { agents: [], connections: [], backends: [] }',
    sandbox,
  );
  vm.runInContext("loadHome()", sandbox);
  const box = node("#home-roles");
  await until(() => box.innerHTML.includes("开心&lt;b&gt;"));
  assert.match(
    box.innerHTML,
    /class="home-mood is-calm" data-do="role-mood" data-id="agent-1"/,
  );
  const mood = box.found["[data-do]"].find(
    (b) => b.dataset.do === "role-mood" && b.dataset.id === "agent-0",
  );
  mood.onclick();
  await until(() => sandbox.rendered.length);
  assert.deepEqual(sandbox.rendered, ["mood agent-0"]);
});

test("activity entries carry the records they point at", (t) => {
  const f = fixture(t),
    m = f.store.bind("agent-0");
  const ming = heard(m, dm, "30000", 0, "以后叫我阿明");
  card(m, "30000", "阿<明>", ming.id);
  // Replied: read around its first sent message.
  heard(m, group, "30001", 90, "有人在吗");
  const reply = said(m, group, 105, "在的");
  said(m, group, 110, "第二句");
  turn(m, "replied", group, 100, { status: "sent" });
  const diary = m.diaryWrite({ title: "今天<聊天>", body: "很热闹" });
  m.db
    .prepare("UPDATE diaries SET created_at=?, updated_at=? WHERE id=?")
    .run(at(120), at(120), diary.id);
  // Stayed quiet: read around the last message it heard before it started.
  heard(m, group, "30001", 280, "早");
  const last = heard(m, group, "30002", 295, "早上好");
  heard(m, group, "30002", 305, "开始以后才到的");
  turn(m, "quiet", group, 300);
  // Only a poke: an action has no place on the message timeline.
  const before = heard(m, dm, "30000", 490, "戳我一下");
  said(m, dm, 505, "（戳一戳）", "action.confirmed");
  turn(m, "poked", dm, 500, { status: "sent" });
  // Nothing heard within the hour before, nothing sent: nowhere to read.
  turn(m, "alone", "private:30003", 9000);
  turn(m, "free", "@subject", 600, { reason: ["subject-opportunity"] });
  // Intents: a private target with a card, one without, and a group.
  const intent = (id, target, extra) =>
    m.identity.put("intentions", {
      id,
      topic: "想说的事 " + id,
      target,
      status: "waiting",
      createdIn: "@subject",
      createdAt: T0 + 610000,
      history: [],
      ...extra,
    });
  intent("to-ming", dm);
  intent("to-stranger", "private:30003");
  intent("to-group", group);
  intent("decided", dm, {
    createdAt: T0,
    history: [{ status: "completed", at: T0 + 510000 }],
  });

  const items = activityPage(f.store, "agent-0", {
    now: T0 + 9999000,
  }).items;
  const of = (id) => items.find((x) => x.turnId === id);
  const replied = of("replied");
  assert.deepEqual(
    replied.sent.map((s) => s.text),
    ["在的", "第二句"],
  );
  assert.equal(replied.sent[0].id, reply.id);
  assert.equal(replied.contextId, reply.id);
  assert.deepEqual(replied.diaries, [
    { id: diary.id, title: "今天<聊天>", revised: false },
  ]);
  assert.equal(of("quiet").contextId, last.id);
  assert.equal(of("poked").contextId, before.id);
  assert.equal(of("alone").contextId, null);
  assert.equal(of("free").contextId, null);
  const created = of("free").intents.created;
  const target = (id) => created.find((i) => i.topic === "想说的事 " + id);
  assert.deepEqual(target("to-ming").person, {
    personId: "30000",
    call: "阿<明>",
  });
  assert.equal("person" in target("to-stranger"), false);
  assert.equal("person" in target("to-group"), false);
  assert.deepEqual(of("poked").intents.decided, [
    {
      topic: "想说的事 decided",
      status: "completed",
      person: { personId: "30000", call: "阿<明>" },
    },
  ]);

  // The page renders each link escaped and wires it to this role.
  const list = stubNode(),
    calls = [];
  const sandbox = vm.createContext({
    $: (s) => (s === "#activity-list" ? list : null),
    esc: (x) =>
      String(x ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`),
    conversationLabel: (c) =>
      c.replace(/^group:/, "群 ").replace(/^private:/, "私聊 "),
    tag: () => "",
    action: (fn) => fn(),
    readMemory: (id, o) => calls.push(["read", id, o.agentId]),
    readConversation: (o) =>
      calls.push(["context", o.aroundId, o.agentId, o.contextSeconds]),
    CustomEvent,
    document: stubDocument(() => null),
    roleId: "agent-0",
    tab: "activity",
    rendered: [],
    items,
  });
  run(sandbox, ["activity-ui.js", "people-ui.js"]);
  vm.runInContext(
    'activityItems = items; activityAgentId = "agent-1"; activityList()',
    sandbox,
  );
  const html = list.innerHTML;
  assert.match(
    html,
    new RegExp(
      `<p>在的</p><button type="button" class="ghost act-open" data-act-read="${reply.id}">读原文</button>`,
    ),
  );
  assert.match(
    html,
    new RegExp(
      `写日记：<button type="button" class="act-link" data-act-read="${diary.id}"[^>]*>今天&#60;聊天&#62;</button>`,
    ),
  );
  assert.match(
    html,
    /想告诉 私聊 30000（叫「阿&#60;明&#62;」）：想说的事 to-ming（等待时机）<button type="button" class="ghost person-open" data-open-person="30000"/,
  );
  assert.match(
    html,
    /想告诉 私聊 30003：想说的事 to-stranger（等待时机）<\/p>/,
  );
  assert.match(html, /想告诉 群 20000：想说的事 to-group（等待时机）<\/p>/);
  assert.match(
    html,
    /处理主动意图「想说的事 decided」：完成 · 对方叫「阿&#60;明&#62;」<button[^>]*data-open-person="30000"/,
  );
  assert.equal(html.split("data-act-context=").length - 1, 3);
  assert.equal(html.split("data-open-person=").length - 1, 2);

  // Clicks open the records for the role whose activity is shown, which the
  // page's own picker set; the person card opens under that role too.
  // Newest first: the poke, then the quiet turn, then the reply.
  list.found["[data-act-read]"].forEach((b) => b.onclick());
  list.found["[data-act-context]"].forEach((b) => b.onclick());
  assert.deepEqual(calls, [
    ["read", of("poked").sent[0].id, "agent-1"],
    ["read", reply.id, "agent-1"],
    ["read", replied.sent[1].id, "agent-1"],
    ["read", diary.id, "agent-1"],
    ["context", before.id, "agent-1", 1800],
    ["context", last.id, "agent-1", 1800],
    ["context", reply.id, "agent-1", 1800],
  ]);
  list.found["[data-open-person]"][0].onclick();
  assert.equal(vm.runInContext("peopleOpen", sandbox), "30000");
  assert.deepEqual(sandbox.rendered, ["people agent-1"]);
});

test("memory results name speakers by their card and open it under the searched role", async (t) => {
  const f = fixture(t),
    m = f.store.bind("agent-1");
  const first = heard(m, group, "30000", 0, "以后叫我阿明", "老王");
  heard(m, group, "30001", 5, "我没有卡", "路人");
  heard(m, group, "30002", 10, "卡上没写称呼", "小李");
  card(m, "30000", "阿<明>", first.id);
  card(m, "30002", "", first.id);
  // A card for someone not on this page stays out of the map.
  card(m, "30005", "不相干", first.id);
  const match = heard(m, group, "30000", 15, "约好的蛋糕", "老王");

  const { api, request } = await consoleApi(t, f);
  const result = (
    await api(
      "/api/memory?" +
        new URLSearchParams({ agentId: "agent-1", query: "蛋糕" }),
    )
  ).body;
  assert.equal(result.items[0].id, match.id);
  assert.deepEqual(result.items[0].scene.participants.map((p) => p.id).sort(), [
    "30000",
    "30001",
    "30002",
  ]);
  assert.deepEqual(result.people, {
    30000: { call: "阿<明>" },
    30002: { call: "" },
  });
  // No speakers, no map entries; another role's cards are its own.
  assert.deepEqual(
    (
      await api(
        "/api/memory?" +
          new URLSearchParams({ agentId: "agent-0", query: "蛋糕" }),
      )
    ).body.people,
    {},
  );

  const { sandbox, node } = consoleScripts(f, request);
  for (const [id, value] of [
    ["#memory-agent", "agent-1"],
    ["#memory-query", "蛋糕"],
    ["#memory-type", "all"],
    ["#memory-person", ""],
    ["#memory-source", ""],
  ])
    node(id).value = value;
  vm.runInContext('roleId = "agent-0"; tab = "memory"', sandbox);
  await vm.runInContext("searchMemory()", sandbox);
  const results = node("#memory-results");
  const html = results.innerHTML;
  // The result row and each scene line name a carded speaker by their call.
  assert.match(
    html,
    /<small>group:20000 · <span title="QQ 30000">老王<\/span>（叫「阿&lt;明&gt;」）<button type="button" class="ghost person-open" data-open-person="30000"/,
  );
  assert.match(html, /路人（30001）/);
  assert.match(
    html,
    /<span title="QQ 30002">小李<\/span>（未记称呼）<button[^>]*data-open-person="30002"/,
  );
  assert.match(
    html,
    /片段内发言者：[^]*<span title="QQ 30000">老王<\/span>（叫「阿&lt;明&gt;」，1 条）<button[^>]*data-open-person="30000"/,
  );
  assert.match(html, /路人（30001，1 条）/);
  assert.doesNotMatch(html, /30005/);

  // The picker moves on; the card still opens under the role searched.
  node("#memory-agent").value = "agent-2";
  results.found["[data-open-person]"][0].onclick();
  assert.equal(vm.runInContext("peopleOpen", sandbox), "30000");
  assert.deepEqual(sandbox.rendered, ["people agent-1"]);
});

test("the contacts tab names private targets by their card; the mood tab opens cards under its role", (t) => {
  const cards = [{ personId: "30000", call: "阿<明>" }],
    clicks = [];
  const sandbox = vm.createContext({
    $: () => null,
    esc: (x) =>
      String(x ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`),
    input: () => "",
    conversationLabel: (c) =>
      c.replace(/^group:/, "群 ").replace(/^private:/, "私聊 "),
    CustomEvent,
    document: {
      ...stubDocument(() => null),
      querySelectorAll: (s) =>
        s === "[data-open-person]" || s === "[data-mood-person]" ? clicks : [],
    },
    roleId: "agent-0",
    tab: "intents",
    rendered: [],
  });
  run(sandbox, ["mood-ui.js", "people-ui.js", "mind-ui.js"]);
  const intent = (target) => ({
    id: "i-" + target,
    topic: "想说的事",
    target,
    status: "waiting",
    reason: "惦记着",
    evidence: [],
    history: [],
    revision: 1,
  });
  sandbox.data = {
    intents: [intent(dm), intent("private:30003"), intent(group)],
    personCards: cards,
  };
  const html = vm.runInContext("intentsMarkup(data)", sandbox);
  assert.match(
    html,
    /<p class="mind-clip[^"]*"[^>]*>私聊 30000（叫「阿&#60;明&#62;」）<button type="button" class="ghost person-open" data-open-person="30000"[^>]*>人物卡<\/button> · 惦记着<\/p>/,
  );
  // Others are named as chats, without a card button.
  assert.match(html, /<p class="mind-clip[^"]*"[^>]*>私聊 30003 · 惦记着<\/p>/);
  assert.match(html, /<p class="mind-clip[^"]*"[^>]*>群 20000 · 惦记着<\/p>/);
  assert.equal(html.split("data-open-person=").length - 1, 1);

  // The tab's own picker may show another role than the one selected.
  clicks.push({ dataset: { openPerson: "30000" } });
  vm.runInContext('bindIntents({ id: "agent-2" })', sandbox);
  clicks[0].onclick();
  assert.deepEqual(sandbox.rendered, ["people agent-2"]);

  // So may the mood tab's.
  clicks.length = 0;
  clicks.push({ dataset: { moodPerson: "30000" } });
  vm.runInContext("drawMoodChart = () => {}", sandbox);
  vm.runInContext(
    'bindMood({ current: null, history: [] }, Date.now(), "agent-1")',
    sandbox,
  );
  clicks[0].onclick();
  assert.equal(sandbox.rendered.at(-1), "people agent-1");
});

// The home card keeps one shape whatever it says, the top line says how
// things stand, and the page rises in only when the home opens.
function homeSandbox(f, request) {
  const { sandbox, node } = consoleScripts(f, request);
  run(sandbox, ["onboarding-ui.js"]);
  vm.runInContext(
    `tab = "overview"; status = { mode: "live", globalPaused: false, agents: [{ id: "agent-0", worldResident: "available", blockers: [] }, { id: "agent-1", worldResident: "resting", blockers: ["QQ_NOT_CONNECTED"] }, { id: "agent-2", blockers: [] }], connections: [{ id: "qq-0", connected: true }, { id: "qq-1", connected: false }], backends: [], disclosureRequests: [], recentErrors: [] }`,
    sandbox,
  );
  return { sandbox, node };
}

test("home shows the stamina recovery deadline and each operational state", async (t) => {
  const f = fixture(t, { clock: () => new Date(T0) });
  const a = f.runtime.config.agents[0];
  Object.assign(a.subject, {
    enabled: true,
    offlineReview: true,
    staminaTier: "balanced",
  });
  const memory = f.store.bind(a.id);
  const nextCheckAt = T0 - 3600000;
  const nextEligibleAt = T0 + 144 * 60000;
  memory.setState("@subject", {
    nextCheckAt,
    stamina: { amount: 0, lastRefillAt: T0 },
  });
  const { api, request } = await consoleApi(t, f);
  const home = (await api("/api/home")).body;
  const card = home.agents.find((agent) => agent.agentId === a.id);
  assert.equal(card.freeTimeCheck.state, "depleted");
  assert.equal(card.freeTimeCheck.nextEligibleAt, nextEligibleAt);
  assert.equal(memory.state("@subject").nextCheckAt, nextCheckAt);

  const { sandbox } = homeSandbox(f, request);
  sandbox.responseHome = home;
  const html = vm.runInContext(
    'homeData = responseHome; homeRoleCard(find("agents", "agent-0"))',
    sandbox,
  );
  assert.equal(card.freeTimeCheck.readyAt, T0 + 48 * 60000);
  assert.match(html, /暂停自主活动 · 预计 .+ 恢复到 8 点.*空闲检查需 24 点/);
  assert.doesNotMatch(html, /即将开始/);
  assert.match(html, /体力 0 \/ 100/);
  Object.assign(card.freeTimeCheck, {
    amount: 3.68,
    state: "waiting",
    changes: [{ kind: "rest-choice", at: T0, delta: 0 }],
  });
  const bar = vm.runInContext(
    "staminaBar(responseHome.agents[0].freeTimeCheck)",
    sandbox,
  );
  assert.match(bar, /体力 3.6 \/ 100/);
  assert.match(bar, /决定休息 · 消耗 0 点/);
  assert.match(bar, /10 点\/小时/);
  for (const [state, label] of Object.entries({
    running: "正在空闲思考",
    "world-running": "正在世界活动中",
    sleeping: "作息睡眠恢复中",
    resting: "自主休息恢复中",
    paused: "已暂停自主活动",
    disabled: "自主思考未开启",
    offline: "离线",
    silenced: "勿扰中",
    waiting: "下次空闲时间",
    recovering: "后端恢复中",
    due: "已到时间",
  })) {
    card.freeTimeCheck.state = state;
    const view = vm.runInContext(
      'homeRoleCard(find("agents","agent-0"))',
      sandbox,
    );
    assert.ok(view.includes(label));
    assert.doesNotMatch(
      view.slice(view.indexOf('class="stamina')),
      /最近 24 小时/,
    );
  }
});

test("a home card keeps one shape and distinguishes resident and QQ state", async (t) => {
  const f = fixture(t);
  const { request } = await consoleApi(t, f);
  const { sandbox } = homeSandbox(f, request);
  const hourly = Array.from({ length: 24 }, (_, i) => ({
    chat: i === 23 ? 4 : i % 3,
    free: 1,
  }));
  const long = "好".repeat(300) + "<b>";
  sandbox.homeData = {
    agents: [
      {
        agentId: "agent-0",
        mood: null,
        hourly,
        last24h: {
          sent: 7,
          freeTime: 3,
          freeTimeActive: 2,
          worldTurns: 15,
          reads: 1,
          diaries: 2,
        },
        latest: {
          kind: "chat",
          conversation: group,
          startedAt: T0,
          text: long,
        },
        nextFreeTimeAt: null,
      },
      {
        agentId: "agent-1",
        mood: null,
        hourly,
        last24h: {
          sent: 0,
          freeTime: 0,
          freeTimeActive: 0,
          worldTurns: 0,
          reads: 0,
          diaries: 0,
        },
        latest: {
          kind: "subject",
          conversation: "@subject",
          startedAt: T0,
          did: "rested",
          text: null,
        },
        nextFreeTimeAt: null,
      },
    ],
  };
  vm.runInContext("homeData = this.homeData", sandbox);
  const html = (id) =>
    vm.runInContext(`homeRoleCard(find("agents", "${id}"))`, sandbox);
  const ready = html("agent-0"),
    blocked = html("agent-1");
  // The whole text is there (and in the title); CSS cuts it to two lines.
  assert.match(
    ready,
    /class="home-latest-text" title="好+&lt;b&gt;">好+&lt;b&gt;</,
  );
  assert.match(ready, /世界会话<\/dt><dd[^>]*>星屿居民 · 可活动/);
  assert.match(
    ready,
    /QQ 渠道<\/dt><dd[^>]*>10000 · 已连接 · 白名单 2 个群 · 1 位私聊对象/,
  );
  assert.equal(ready.match(/<rect class="track"/g).length, 24);
  assert.match(
    ready,
    /<title>[^<]+ 起的一小时：聊天 4 次，空闲时间 1 次<\/title>/,
  );
  assert.match(ready, /<dd>7<\/dd>/);
  assert.match(ready, /<dt>空闲行动<\/dt><dd>2<\/dd>/);
  assert.match(ready, /<dt>世界活动<\/dt><dd>15<\/dd>/);
  assert.match(blocked, /世界会话<\/dt><dd[^>]*>星屿居民 · 休息中/);
  assert.match(blocked, /QQ 渠道<\/dt><dd[^>]*>10001 · 未连接 · 白名单/);
  assert.doesNotMatch(blocked.split("<dt>QQ 渠道</dt>")[0], /未连接|暂不发言/);
  assert.match(blocked, /最近 · \d\d:\d\d · 空闲时间 · 休息/);
  assert.match(
    blocked,
    /class="home-latest-text is-empty">这一回合没有留下文字/,
  );
  // Every card has the same parts, in the same order, before and after data.
  const parts = (s) =>
    [...s.matchAll(/class="(home-[a-z-]+)/g)]
      .map((m) => m[1])
      .filter(
        (c) =>
          ![
            "home-mood-dots",
            "home-mood-text",
            "home-mood-until",
            "home-mood-label",
            "home-pulse-axis",
          ].includes(c),
      );
  assert.deepEqual(parts(ready), parts(blocked));
  const before = vm.runInContext(
    'homeData = null; homeRoleCard(find("agents", "agent-0"))',
    sandbox,
  );
  assert.deepEqual(parts(before), parts(ready));
  assert.match(before, /<dd>–<\/dd>/);
  assert.match(before, /home-pulse is-loading/);
});

test("the home says how things stand and rises in only once", async (t) => {
  const f = fixture(t);
  const { request } = await consoleApi(t, f);
  const { sandbox } = homeSandbox(f, request);
  const say = () => vm.runInContext("homeHeadline()", sandbox);
  assert.equal(say(), "正在照看 3 个角色");
  vm.runInContext("status.agents[1].blockers = []", sandbox);
  assert.equal(say(), "正在照看 3 个角色");
  vm.runInContext("config.agents.pop(); status.agents.pop()", sandbox);
  assert.equal(say(), "正在照看 2 个角色");
  vm.runInContext("status.globalPaused = true", sandbox);
  assert.equal(say(), "全局暂停中，角色先不参与");
  vm.runInContext('status.mode = "isolated"', sandbox);
  assert.equal(say(), "隔离模式：不连接 QQ，也不运行模型");
  vm.runInContext('status.mode = "live"; status.globalPaused = false', sandbox);

  sandbox.homeData = {
    agents: [
      {
        agentId: "agent-0",
        last24h: {
          sent: 3,
          freeTimeActive: 2,
          worldTurns: 5,
          reads: 1,
          diaries: 0,
        },
      },
      {
        agentId: "agent-1",
        last24h: {
          sent: 4,
          freeTimeActive: 1,
          worldTurns: 2,
          reads: 0,
          diaries: 5,
        },
      },
    ],
  };
  vm.runInContext("homeData = this.homeData", sandbox);
  assert.equal(
    vm.runInContext("homeTotals()", sandbox),
    "最近 24 小时：回复 <b>7</b> 条 · 空闲行动 <b>3</b> 次 · 世界活动 <b>7</b> 次 · 读文章 <b>1</b> 篇 · 写日记 <b>5</b> 篇",
  );
  assert.match(vm.runInContext("homeHero(0)", sandbox), /没有待处理的事/);
  assert.match(
    vm.runInContext("homeHero(2)", sandbox),
    /<a class="pill accent" href="#home-todo">需要处理 2<\/a>/,
  );

  // The page rises in when the home opens; the 5 s refresh redraws it still,
  // until the home is left (render() clears homeShown on any other tab).
  const enter = () => vm.runInContext("homeEntrance()", sandbox);
  assert.equal(enter(), " home-enter");
  assert.equal(enter(), "");
  assert.equal(enter(), "");
  vm.runInContext("homeShown = false", sandbox);
  assert.equal(enter(), " home-enter");
});
