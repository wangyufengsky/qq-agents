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
  const { runtime } = fixture(t, { cfg });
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
  return { runtime, role, read, act, group, write };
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
  const join = (await read(b)).availableActions.find(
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
