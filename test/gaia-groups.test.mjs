import { inlineGaia } from "./fixtures/gaia-wire.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { scopedCatalog } from "../src/tools/catalog.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, context, fixture } from "./helpers.mjs";

const [a, b, c] = ["agent-0", "agent-1", "agent-2"];
function setup(t) {
  const cfg = config(3);
  cfg.gaia = { avatarRoles: [a, b, c], lifeEnabled: true };
  for (const agent of cfg.agents) {
    agent.tools.push(...GAIA_TOOLS);
    agent.subject.enabled = true;
    agent.subject.offlineReview = true;
  }
  const { runtime, store } = fixture(t, { cfg });
  runtime.clock = () => new Date(100);
  runtime.initializeRuntime();
  const role = (id) => context(runtime, id, id === b ? "@world" : "@subject");
  const read = async (id) => {
    const value = await runtime.callModelTool(role(id), "gaia_observe", {
      detail: "l1",
      focus: "society",
    });
    assert.ok(value.society, JSON.stringify(value).slice(0, 300));
    return value.society;
  };
  const act = (id, action, args = {}) =>
    runtime.callModelTool(role(id), "gaia_act", {
      action,
      requestId: randomUUID(),
      ...args,
    });
  const group = async (id) => (await read(id)).groups?.[0];
  async function write(id, action, extra = {}) {
    const row = await group(id);
    const result = await act(id, "group." + action, {
      target: row.id,
      expectedVersion: row.version,
      ...extra,
    });
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    return result;
  }
  return { runtime, store, role, read, act, group, write };
}

test("three residents can join, write and leave a standing group on equal terms", async (t) => {
  const { runtime, role, read, act, group, write } = setup(t);
  const catalog = scopedCatalog(runtime, role(a), {
    names: ["gaia_observe", "gaia_act"],
  }).tools;
  const spec = catalog.find((s) => s.name === "gaia_act");
  assert.match(
    catalog.find((s) => s.name === "gaia_observe").description,
    /my\.groupInvites.*society\.groups/,
  );
  for (const action of [
    "group.create",
    "group.invite",
    "group.respond",
    "group.write",
    "group.link",
    "group.unlink",
    "group.leave",
  ]) {
    assert.ok(spec.description.includes(action), action);
    assert.ok(JSON.stringify(spec.inputSchema).includes(action), action);
  }
  const { target } = await act(a, "group.create", {
    name: "花园社",
    manual: "花开时来坐坐。",
    recipient: b,
  });
  assert.equal(await group(c), undefined);
  const brief = async (id) =>
    (await runtime.callModelTool(role(id), "gaia_observe", { detail: "l0" }))
      .my;
  assert.deepEqual((await brief(b)).groupInvites, ["花园社"]);
  assert.equal((await brief(c)).groupInvites, undefined);
  const awaiting = role(b);
  const pendingInvite = await runtime.callTool(
    awaiting,
    "gaia_observe",
    { detail: "l0" },
    { deferInput: true },
  );
  const invite = await group(b);
  assert.equal(invite.invited, true);
  assert.equal(invite.manual, undefined);
  assert.equal(
    (
      await act(b, "group.write", {
        target,
        expectedVersion: 1,
        manual: "还没加入",
      })
    ).status,
    "rejected",
  );
  const [offer] = (await brief(b)).groupDecisions;
  assert.equal(offer.kind, "join");
  assert.equal(offer.id, target);
  assert.equal(offer.version, invite.version);
  assert.deepEqual(
    offer.availableActions,
    (await read(b)).availableActions.filter((d) => d.target === target),
  );
  assert.deepEqual(
    offer.availableActions
      .filter((d) => d.action === "group.respond")
      .map((d) => d.decision),
    ["accept", "decline"],
  );
  assert.deepEqual(offer.availableActions[2], {
    action: "decision.defer",
    kind: "group",
    target,
    expectedVersion: invite.version,
  });
  const join = offer.availableActions.find(
    (d) => d.action === "group.respond" && d.decision === "accept",
  );
  assert.equal(join.target, target);
  const accepted = await act(b, join.action, {
    ...join,
    requestId: "join-once",
  });
  assert.equal(accepted.status, "succeeded");
  assert.equal((await brief(b)).groupInvites, undefined);
  assert.deepEqual(await runtime.directToolOutput(awaiting, pendingInvite), {
    status: "withheld",
  });
  assert.deepEqual(
    await act(b, join.action, { ...join, requestId: "join-once" }),
    accepted,
  );
  await write(b, "invite", { recipient: c });
  await write(c, "respond", { decision: "decline" });
  assert.equal((await brief(c)).groupInvites, undefined);
  assert.equal(await group(c), undefined);
  assert.deepEqual((await group(a)).members, [a, b]);
  await write(a, "write", { manual: "先挑一株花。" });
  await write(b, "write", { manual: "先挑一株花，再画下来。" });
  await write(a, "invite", { recipient: c });
  await write(c, "respond", { decision: "accept" });
  await write(c, "write", { manual: "给图鉴起个名字吧。" });
  runtime.gaia.close();
  const revised = await group(a);
  assert.equal(revised.manual, "给图鉴起个名字吧。");
  assert.deepEqual(revised.members, [a, b, c]);
  assert.equal(revised.contact, a);
  assert.equal(
    (
      await act(a, "group.write", {
        target,
        expectedVersion: 1,
        manual: "旧稿",
      })
    ).reason,
    "GAIA_VERSION_CONFLICT",
  );
  const reader = role(a);
  const pending = await runtime.callTool(
    reader,
    "gaia_observe",
    { detail: "l1", focus: "society" },
    { deferInput: true },
  );
  const left = await write(a, "leave");
  assert.deepEqual(await runtime.directToolOutput(reader, pending), {
    status: "withheld",
  });
  assert.equal(await group(a), undefined);
  assert.equal(
    (
      await act(a, "group.write", {
        target,
        expectedVersion: left.version,
        manual: "离开后",
      })
    ).status,
    "rejected",
  );
  assert.equal(
    (await act(a, "exhibition.create", { theme: "我的花", placeId: "garden" }))
      .status,
    "succeeded",
  );
  await write(b, "write", { manual: "两个人也能继续。" });
  await write(c, "invite", { recipient: a });
  await write(c, "leave");
  const last = await write(b, "leave");
  assert.equal(last.archived, true);
  assert.equal(await group(a), undefined);
  assert.equal(
    (
      await act(a, "group.respond", {
        target,
        expectedVersion: last.version,
        decision: "accept",
      })
    ).status,
    "rejected",
  );
});

async function placeWork(act, who, name) {
  const template = await act(who, "template.create", {
    name,
    description: "花园里的纪念物",
  });
  const made = await act(who, "template.craft", {
    target: template.target,
    expectedVersion: template.version,
  });
  const placed = await act(who, "item.place", {
    target: made.target,
    expectedVersion: made.version,
    placement: "public",
  });
  assert.equal(placed.status, "succeeded");
  return { kind: "item", id: made.target, version: placed.version };
}

test("group links keep each placement independent and never grant another person's inventory", async (t) => {
  const { act, group, write, read } = setup(t);
  const { target } = await act(a, "group.create", {
    name: "小小花房",
    recipient: b,
  });
  await write(b, "respond", { decision: "accept" });
  const first = await placeWork(act, a, "薄荷"),
    second = await placeWork(act, b, "玫瑰");
  assert.equal(
    (await act(b, "group.link", { target, expectedVersion: 2, source: first }))
      .status,
    "rejected",
  );
  await write(a, "link", { source: first });
  await write(b, "link", { source: second });
  const before = await group(a);
  assert.deepEqual(
    before.links.map((l) => l.title),
    ["薄荷", "玫瑰"],
  );
  await write(a, "leave");
  assert.ok((await read(a)).items.some((i) => i.id === second.id));
  const withdrawn = await act(a, "item.place", {
    target: first.id,
    expectedVersion: first.version,
    placement: "stored",
  });
  assert.equal(withdrawn.status, "succeeded");
  const after = await group(b);
  assert.equal(after.links[0].available, false);
  assert.equal(after.links[0].title, undefined);
  assert.equal(after.links[1].title, "玫瑰");
  await write(b, "unlink", { linkId: after.links[0].id });
  assert.equal((await group(b)).links.length, 1);
  await write(b, "leave");
  assert.ok((await read(a)).items.some((i) => i.id === second.id));
});

test("the contact accepts a handoff while two partners keep editing an independent field guide", async (t) => {
  const { runtime, role, act, group, write, read } = setup(t);
  const tools = scopedCatalog(runtime, role(a), {
    names: ["gaia_observe", "gaia_act"],
  }).tools;
  const observe = tools.find((t) => t.name === "gaia_observe");
  const action = tools.find((t) => t.name === "gaia_act");
  for (const name of ["group.share", "group.edit", "group.handoff"]) {
    assert.ok(action.description.includes(name));
    assert.ok(JSON.stringify(action.inputSchema).includes(name));
  }
  assert.ok(observe.description.includes("groupWorkId"));
  assert.ok(JSON.stringify(observe.inputSchema).includes("groupWorkId"));
  const guide = await placeWork(act, a, "花园图鉴");
  const second = await placeWork(act, a, "荷塘图鉴");
  await act(a, "group.create", { name: "笔记社", recipient: b });
  await write(b, "respond", { decision: "accept" });
  await write(b, "invite", { recipient: c });
  await write(c, "respond", { decision: "accept" });
  await write(a, "link", { source: guide });
  await write(a, "link", { source: second });
  const row = await group(a);
  const source = { kind: "link", linkId: row.links[0].id };
  assert.equal(
    (
      await act(b, "group.share", {
        target: row.id,
        expectedVersion: row.version,
        source,
      })
    ).status,
    "rejected",
  );
  const { workId } = await write(a, "share", { source });
  const work = async (id) =>
    (
      await runtime.callModelTool(role(id), "gaia_observe", {
        groupWorkId: workId,
      })
    ).groupWork;
  const { groupWork: initial, availableActions } = await runtime.callModelTool(
    role(c),
    "gaia_observe",
    { groupWorkId: workId },
  );
  assert.deepEqual(availableActions, [
    { action: "group.edit", target: workId, expectedVersion: 1 },
  ]);
  assert.equal(initial.content.body, "花园里的纪念物");
  assert.equal(initial.authorName, runtime.agent(a).name);
  assert.equal((await group(b)).works[0].observe.groupWorkId, workId);
  const edit = (id, version, body, extra = {}) =>
    act(id, "group.edit", {
      target: workId,
      expectedVersion: version,
      content: { ...initial.content, body },
      ...extra,
    });
  await write(a, "handoff", { recipient: b });
  const invited = async () =>
    (await runtime.callModelTool(role(b), "gaia_observe", { detail: "l0" })).my
      .groupInvites;
  assert.deepEqual(await invited(), ["笔记社"]);
  const compact = async (ctx) =>
    (await runtime.callModelTool(ctx, "gaia_observe", { detail: "l0" })).my
      .groupDecisions[0];
  const handoff = await compact(role(b));
  assert.equal(handoff.kind, "handoff");
  assert.equal(handoff.id, (await group(a)).id);
  const viewer = role(b);
  viewer.allowedTools = ["gaia_observe"];
  assert.deepEqual((await compact(viewer)).availableActions, []);
  assert.equal((await group(a)).contact, a);
  assert.equal(
    (
      await act(
        b,
        "group.respond",
        handoff.availableActions.find((d) => d.decision === "decline"),
      )
    ).status,
    "succeeded",
  );
  assert.equal(await invited(), undefined);
  assert.equal((await group(a)).contact, a);
  await write(a, "handoff", { recipient: b });
  const accept = (await read(b)).availableActions.find(
    (d) => d.action === "group.respond" && d.decision === "accept",
  );
  assert.equal((await act(b, accept.action, accept)).status, "succeeded");
  assert.equal((await group(c)).contact, b);
  const saved = await edit(b, 1, "第一朵月季");
  assert.equal(saved.version, 2);
  const conflict = await edit(c, 1, "背面的花苞", { requestId: "keep-this" });
  assert.equal(conflict.reason, "GAIA_VERSION_CONFLICT");
  assert.equal(conflict.status, "rejected");
  assert.equal(conflict.draft.body, "背面的花苞");
  assert.equal(conflict.latest.content.body, "第一朵月季");
  assert.doesNotMatch(JSON.stringify(await group(a)), /背面的花苞/);
  const personal = (await read(a)).items.find((i) => i.id === guide.id);
  assert.equal(personal.work.description, "花园里的纪念物");
  assert.equal(
    (
      await act(a, "item.place", {
        target: guide.id,
        expectedVersion: guide.version,
        placement: "stored",
      })
    ).status,
    "succeeded",
  );
  await write(a, "leave");
  runtime.gaia.close();
  // Startup binds all residents before projecting exhibition sources.
  runtime.syncGaia();
  const later = await group(c);
  assert.equal(later.links[0].available, false);
  assert.equal(later.links[1].available, true);
  assert.equal(later.links[1].title, "荷塘图鉴");
  const recalled = await runtime.callModelTool(role(c), "gaia_action_status", {
    requestId: "keep-this",
  });
  assert.deepEqual(recalled.draft, conflict.draft);
  assert.equal(
    (
      await edit(
        c,
        recalled.latest.version,
        recalled.latest.content.body + "，" + recalled.draft.body,
      )
    ).status,
    "succeeded",
  );
  assert.equal((await edit(a, 3, "退出后")).status, "rejected");
  const final = await work(b);
  assert.equal(final.content.body, "第一朵月季，背面的花苞");
  assert.deepEqual(
    final.contributors,
    [a, b, c].map((id) => runtime.agent(id).name),
  );
  const reader = role(c);
  const pending = await runtime.callTool(
    reader,
    "gaia_observe",
    { groupWorkId: workId },
    { deferInput: true },
  );
  const sourceReader = role(c);
  const pendingReceipt = await runtime.callTool(
    sourceReader,
    "gaia_action_status",
    { requestId: "keep-this" },
    { deferInput: true },
  );
  await write(c, "leave");
  assert.deepEqual(await runtime.directToolOutput(reader, pending), {
    status: "withheld",
  });
  assert.deepEqual(
    await runtime.directToolOutput(sourceReader, pendingReceipt),
    { status: "withheld" },
  );
  await assert.rejects(work(c), { message: "GAIA_TARGET_UNAVAILABLE" });
  const own = await runtime.callModelTool(role(c), "gaia_action_status", {
    requestId: "keep-this",
  });
  assert.equal(own.draft.body, "背面的花苞");
  assert.equal(own.latest, undefined);
});

test("a group recipe is a usable copy of the chosen public version", async (t) => {
  const { runtime, store, role, act, group, write, read } = setup(t);
  const details = {
    name: "石花",
    description: "一块石头",
    interaction: {
      label: "转一转",
      effect: "像一朵花",
      pages: ["河边", "山中"],
    },
  };
  const ctx = role(a);
  const note = store
    .bind(a)
    .diaryWrite({ title: "想法", body: "溪边的石头也能开花。" }, "ai-diary", {
      conversation: "@subject",
    });
  assert.match(
    (await runtime.callModelTool(ctx, "memory_read", { id: note.id })).chunk,
    /石头也能开花/,
  );
  const original = await runtime.callModelTool(ctx, "gaia_act", {
    action: "template.create",
    requestId: "petal",
    ...details,
  });
  assert.equal(original.status, "succeeded");
  await act(a, "group.create", { name: "园艺", recipient: b });
  await write(b, "respond", { decision: "accept" });
  const row = await group(a);
  const source = { kind: "template", id: original.target, version: 1 };
  assert.equal(
    (
      await act(a, "group.share", {
        target: row.id,
        expectedVersion: row.version,
        source,
      })
    ).status,
    "rejected",
  );
  const shared = await act(a, "template.update", {
    target: source.id,
    expectedVersion: 1,
    visibility: "public",
  });
  source.version = shared.version;
  ctx.privateRead.add("operations-result:fixture");
  const share = (source) =>
    runtime.callModelTool(ctx, "gaia_act", {
      action: "group.share",
      requestId: randomUUID(),
      target: row.id,
      expectedVersion: row.version,
      source,
    });
  await assert.rejects(
    share({ kind: "text", name: "附件", body: "受限材料" }),
    { message: "HOME_SOURCE_DENIED" },
  );
  const { workId, status } = await share(source);
  assert.equal(status, "succeeded");
  const work = async (id) =>
    (
      await runtime.callModelTool(role(id), "gaia_observe", {
        groupWorkId: workId,
      })
    ).groupWork;
  const copy = await work(b);
  assert.equal(copy.content.kind, "template");
  assert.equal(copy.authorName, runtime.agent(a).name);
  assert.deepEqual(copy.content.interaction.pages, ["河边", "山中"]);
  assert.equal(copy.content.sharedWith, undefined);
  const revision = await act(b, "group.edit", {
    target: workId,
    expectedVersion: copy.version,
    content: {
      ...copy.content,
      name: "水中花",
      interaction: { ...copy.content.interaction, pages: ["河边", "水中"] },
    },
  });
  assert.equal(revision.status, "succeeded");
  assert.equal(
    (await read(a)).templates.find((t) => t.id === source.id).name,
    "石花",
  );
  await act(a, "template.delete", {
    target: source.id,
    expectedVersion: source.version,
  });
  const viewer = role(b);
  viewer.allowedTools = ["gaia_observe"];
  assert.equal(
    (
      await runtime.callModelTool(viewer, "gaia_observe", {
        groupWorkId: workId,
      })
    ).hint,
    undefined,
  );
  const page = await runtime.callModelTool(role(b), "gaia_observe", {
    groupWorkId: workId,
  });
  assert.match(page.hint, /content.kind.*template.create/);
  const { kind, ...recipe } = page.groupWork.content;
  assert.equal(kind, "template");
  const mine = await act(b, "template.create", recipe);
  assert.equal(mine.status, "succeeded");
  assert.equal((await work(b)).authorName, runtime.agent(a).name);
  const made = await act(b, "template.craft", {
    target: mine.target,
    expectedVersion: mine.version,
  });
  const placed = await act(b, "item.place", {
    target: made.target,
    expectedVersion: made.version,
    placement: "public",
  });
  const next = await act(a, "item.use", {
    target: made.target,
    expectedVersion: placed.version,
  });
  assert.equal(next.page, 2);
  assert.match(next.feedback, /水中/);
  assert.equal(
    (await read(b)).templates.find((t) => t.id === mine.target).name,
    "水中花",
  );
});

test("a group can leave the contact vacant and recover a stale manual without losing a new story", async (t) => {
  const { runtime, role, act, group, write } = setup(t);
  await act(a, "group.create", { name: "散步的人", recipient: b });
  await write(b, "respond", { decision: "accept" });
  const old = await group(b);
  assert.equal(
    (
      await act(b, "group.handoff", {
        target: old.id,
        expectedVersion: old.version,
        recipient: b,
      })
    ).status,
    "rejected",
  );
  await write(a, "write", { manual: "大家想走时就走。" });
  const stale = await act(b, "group.write", {
    target: old.id,
    expectedVersion: old.version,
    manual: "顺路捎上我。",
  });
  assert.equal(stale.draft.manual, "顺路捎上我。");
  assert.equal(stale.latest.manual, "大家想走时就走。");
  await write(a, "handoff", { recipient: b });
  await write(a, "leave");
  assert.equal((await group(b)).contact, undefined);
  assert.equal((await group(b)).handoff, undefined);
  assert.equal((await group(b)).canHandoff, undefined);
  const source = { kind: "text", name: "巷口", body: "长椅边有一封信。" };
  const { workId } = await write(b, "share", { source });
  const read = async (id) =>
    (
      await runtime.callModelTool(role(id), "gaia_observe", {
        groupWorkId: workId,
      })
    ).groupWork;
  await write(b, "invite", { recipient: c });
  await assert.rejects(read(c), { message: "GAIA_TARGET_UNAVAILABLE" });
  await write(c, "respond", { decision: "accept" });
  await write(c, "handoff", { recipient: b });
  await write(b, "respond", { decision: "accept" });
  assert.equal((await group(c)).contact, b);
  assert.deepEqual((await read(c)).content, source);
});

test("an oversized conflict keeps the editor's draft without retaining access to the shared revision", async (t) => {
  const { runtime, role, act, write } = setup(t);
  assert.equal(
    (await act(a, "group.create", { name: "潮汐", recipient: b })).status,
    "succeeded",
  );
  await write(b, "respond", { decision: "accept" });
  const content = {
    name: "春日",
    description: "花儿多好看",
    interaction: {
      label: "翻一页",
      effect: "看下一页",
      pages: Array.from({ length: 12 }, () => "春".repeat(110)),
    },
  };
  const template = await act(a, "template.create", {
    ...content,
    visibility: "public",
  });
  const work = await write(a, "share", {
    source: {
      kind: "template",
      id: template.target,
      version: template.version,
    },
  });
  const target = work.workId;
  const edit = {
    target,
    expectedVersion: 1,
    content: { kind: "template", ...content },
  };
  const updated = await act(a, "group.edit", edit);
  assert.equal(updated.status, "succeeded");
  const requestId = "keep-pages";
  const mine = { ...edit.content, name: "春光" };
  const cmd = { ...edit, action: "group.edit", requestId, content: mine };
  const ctx = role(b);
  const submit = () => inlineGaia(runtime, ctx, cmd, "gaia_act");
  const status = () =>
    inlineGaia(runtime, ctx, { requestId }, "gaia_action_status");
  const reply = await submit();
  assert.equal(reply.status, "rejected");
  assert.equal(reply.reason, "GAIA_VERSION_CONFLICT");
  assert.equal(reply.target, target);
  assert.equal(reply.requestId, requestId);
  assert.deepEqual(reply.draft, mine);
  assert.equal(reply.latest.version, 2);
  assert.deepEqual(reply.observe, { groupWorkId: target });
  assert.deepEqual(await status(), reply);
  assert.deepEqual(await submit(), reply);
  const latest = await inlineGaia(runtime, ctx, reply.observe);
  assert.equal(latest.groupWork.version, 2);
  assert.equal(latest.groupWork.content.name, "春日");
  const withheld = await inlineGaia(
    runtime,
    ctx,
    { requestId },
    "gaia_action_status",
    () => write(b, "leave"),
  );
  assert.deepEqual(withheld, { status: "withheld" });
  const personal = await status();
  assert.equal(personal.status, "rejected");
  assert.deepEqual(personal.draft, mine);
  assert.equal(personal.latest, undefined);
  assert.equal(personal.observe, undefined);
  await assert.rejects(
    inlineGaia(runtime, ctx, reply.observe),
    /GAIA_TARGET_UNAVAILABLE/,
  );
});
