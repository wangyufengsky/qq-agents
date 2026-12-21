import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { inlineGaia } from "./fixtures/gaia-wire.mjs";
import { config, context, fixture, settle } from "./helpers.mjs";

const [fish, dragon, cat] = ["agent-0", "agent-1", "agent-2"];
const society = { detail: "l1", focus: "society" };
const brief = { detail: "l0" };
const ref = ({ target, version }) => ({ target, expectedVersion: version });

function setup(t) {
  const cfg = config(3);
  cfg.gaia = {
    avatarRoles: [fish, dragon, cat],
    lifeEnabled: true,
    lifeRoles: { [fish]: "world" },
  };
  for (const a of cfg.agents) {
    a.tools.push(...GAIA_TOOLS);
    a.subject.enabled = true;
    a.subject.offlineReview = true;
  }
  let now = 100;
  const calls = [];
  let action, failure;
  const { runtime, store } = fixture(t, {
    cfg,
    clock: () => new Date(now),
    run: async (p) => {
      calls.push(p);
      try {
        await action?.(p);
      } catch (error) {
        failure = error;
        throw error;
      }
      return { text: "" };
    },
  });
  runtime.initializeRuntime();
  const role = (id) => context(runtime, id, "@world");
  const read = async (id = fish, args = society) =>
    runtime.callModelTool(role(id), "gaia_observe", args);
  const act = (id, args) =>
    runtime.callModelTool(role(id), "gaia_act", {
      requestId: randomUUID(),
      ...args,
    });
  const write = async (id, args) => {
    const r = await act(id, args);
    assert.equal(r.status, "succeeded", JSON.stringify(r));
    return r;
  };
  const advance = (ms) => {
    now += ms;
    runtime.gaia.worldFor(fish).advance();
  };
  const turn = async (fn) => {
    const before = calls.length;
    action = fn;
    const memory = store.bind(fish);
    const state = runtime.worldResidents.prepareIdentity(
      fish,
      runtime.gaia.worldFor(fish).residentPresence(fish),
    );
    memory.setState("@world", {
      ...state,
      worldNextWakeAt: now,
      worldAutonomyAt: now,
    });
    runtime.worldResidents.tick();
    await settle(runtime);
    if (failure) throw failure;
    assert.equal(calls.length, before + 1);
    assert.equal(calls.at(-1).conversation, "@world");
    return calls.at(-1).prompt;
  };
  return { runtime, calls, role, read, act, write, advance, turn };
}

function defer(page, target) {
  const actions = (page.society ?? page).availableActions;
  const draft = actions.find(
    (d) => d.target === target && d.action === "decision.defer",
  );
  assert.ok(draft, JSON.stringify(actions));
  return draft;
}

for (const legacy of [false, true]) {
  test(
    "each invitation survives two days, a restart and other members' changes" +
      (legacy ? " in an old group" : ""),
    async (t) => {
      const { runtime, calls, role, read, act, write, advance } = setup(t);
      const created = await write(cat, {
        action: "group.create",
        name: "写生社",
        recipient: fish,
      });
      const { target } = created;
      const db = runtime.gaia.worldFor(fish).db;
      if (legacy)
        db.prepare(
          "UPDATE events SET payload=json_remove(payload,'$.pendingVersions') WHERE seq=?",
        ).run(created.eventSeq);
      const count = () =>
        db
          .prepare(
            "SELECT count(*) AS n FROM events WHERE type='society.decision.deferred'",
          )
          .get().n;
      const firstDraft = defer(await read(), target);
      const both = await write(cat, {
        action: "group.invite",
        ...ref(created),
        recipient: dragon,
      });
      assert.equal(
        (await act(fish, firstDraft)).reason,
        "GAIA_VERSION_CONFLICT",
      );
      const offer = (await read(fish, brief)).my.groupDecisions[0];
      const draft = { ...defer(offer, target), requestId: "later" };
      assert.equal((await act(cat, draft)).status, "rejected");
      assert.equal(
        (await act(fish, { ...draft, requestId: "wrong", kind: "appointment" }))
          .status,
        "rejected",
      );
      assert.equal(count(), 0);
      const otherView = (await read(dragon, brief)).my;
      const receipt = await inlineGaia(runtime, role(fish), draft, "gaia_act");
      assert.equal(receipt.deferred, true);
      assert.equal(receipt.version, both.version);
      assert.deepEqual(await act(fish, draft), receipt);
      assert.deepEqual(
        await inlineGaia(
          runtime,
          role(fish),
          { requestId: draft.requestId },
          "gaia_action_status",
        ),
        receipt,
      );
      assert.equal(
        (await act(fish, { ...draft, requestId: "duplicate" })).status,
        "rejected",
      );
      assert.equal(count(), 1);
      assert.deepEqual((await read(dragon, brief)).my, otherView);
      const owner = (await read(cat)).society;
      assert.deepEqual(owner.groups[0].invites, [fish, dragon]);
      assert.equal(owner.groups[0].deferred, undefined);
      assert.equal(owner.groups[0].version, both.version);
      assert.ok(!owner.history.some((e) => e.seq === receipt.eventSeq));
      const privateFact = (await read()).society.history.find(
        (e) => e.seq === receipt.eventSeq,
      );
      assert.equal(privateFact.type, "society.decision.deferred");
      assert.equal(privateFact.rootSeq, receipt.eventSeq);
      const joined = await write(dragon, {
        action: "group.respond",
        ...ref(both),
        decision: "accept",
      });
      const manual = await write(cat, {
        action: "group.write",
        ...ref(joined),
        manual: "一起去画花。",
      });
      const shared = await write(dragon, {
        action: "group.share",
        ...ref(manual),
        source: { kind: "text", name: "花笺", body: "红花" },
      });
      await write(cat, {
        action: "group.edit",
        target: shared.workId,
        expectedVersion: 1,
        content: { kind: "text", name: "花笺", body: "粉花" },
      });
      advance(2 * 86400000);
      runtime.gaia.close();
      assert.equal((await read(fish, brief)).my.groupInvites, undefined);
      const page = await inlineGaia(runtime, role(fish), { section: "groups" });
      const row = page.society.groups[0];
      assert.equal(row.deferred, true);
      assert.equal(row.manual, undefined);
      assert.equal(row.invited, true);
      assert.equal(row.version, shared.version + 1);
      assert.deepEqual(
        page.society.availableActions.map((d) => d.decision),
        ["accept", "decline"],
      );
      const declined = await write(fish, page.society.availableActions[1]);
      const again = await write(cat, {
        action: "group.invite",
        ...ref(declined),
        recipient: fish,
      });
      const fresh = (await read(fish, brief)).my.groupDecisions[0];
      assert.equal(defer(fresh, target).expectedVersion, again.version);
      const accepted = await write(
        fish,
        fresh.availableActions.find((d) => d.decision === "accept"),
      );
      assert.ok((await read()).society.groups[0].members.includes(fish));
      const handoff = await write(cat, {
        action: "group.handoff",
        ...ref(accepted),
        recipient: fish,
      });
      await write(
        fish,
        defer((await read(fish, brief)).my.groupDecisions[0], target),
      );
      const revised = await write(dragon, {
        action: "group.write",
        ...ref(handoff),
        manual: "换个颜色。",
      });
      assert.equal((await read(fish, brief)).my.groupDecisions, undefined);
      const replacement = await write(cat, {
        action: "group.handoff",
        ...ref(revised),
        recipient: dragon,
      });
      await write(cat, {
        action: "group.handoff",
        ...ref(replacement),
        recipient: fish,
      });
      assert.equal(
        (await read(fish, brief)).my.groupDecisions[0].kind,
        "handoff",
      );
      assert.equal((await read(dragon, brief)).my.groupDecisions, undefined);
      assert.equal(calls.length, 0);
    },
  );
}

test("a long invitation list retains local actions and pages every decision under the inline limit", async (t) => {
  const { runtime, role, write, read } = setup(t);
  const targets = [];
  for (let i = 0; i < 24; i++) {
    const g = await write(cat, {
      action: "group.create",
      name: "画社" + i,
      recipient: fish,
    });
    targets.push(g.target);
  }
  const view = (await read()).society;
  assert.equal(view.availableActions.length, 64);
  assert.ok(view.availableActions.some((d) => d.action === "item.claim"));
  const drafts = [];
  for (let query = { section: "groups" }; query;) {
    const page = await inlineGaia(runtime, role(fish), query);
    drafts.push(...page.society.availableActions);
    query = page.next;
  }
  for (const target of targets)
    assert.deepEqual(
      drafts
        .filter((d) => d.target === target)
        .map((d) => d.decision ?? d.action),
      ["accept", "decline", "decision.defer"],
    );
  const ctx = role(fish);
  const pending = await Promise.all(
    ["groups", "availableActions"].map((section) =>
      runtime.callTool(ctx, "gaia_observe", { section }, { deferInput: true }),
    ),
  );
  for (const draft of drafts
    .filter((d) => d.action === "decision.defer")
    .slice(0, 6))
    await write(fish, draft);
  for (const raw of pending) {
    const refreshed = await runtime.directToolOutput(ctx, raw);
    assert.ok(refreshed.society);
    assert.ok(
      refreshed.society.availableActions.some(
        (d) => d.action === "group.respond",
      ),
    );
    assert.ok(
      !refreshed.society.availableActions.some(
        (d) => d.action === "decision.defer" && d.target === drafts[0].target,
      ),
    );
  }
  await write(fish, defer({ availableActions: drafts }, targets[0]));
});

test("late deferral updates the brief, section and wire without losing another invitation", async (t) => {
  const { runtime, role, read, write } = setup(t);
  const { target } = await write(cat, {
    action: "group.create",
    name: "画社",
    recipient: fish,
  });
  const second = await write(dragon, {
    action: "group.create",
    name: "花社",
    recipient: fish,
  });
  const draft = defer(await read(), target);
  const ctx = role(fish);
  const viewer = role(fish);
  viewer.allowedTools = ["gaia_observe"];
  assert.deepEqual(
    (await inlineGaia(runtime, viewer, { section: "groups" })).society
      .availableActions,
    [],
  );
  const pending = await Promise.all(
    [brief, { section: "groups" }, society, { detail: "full" }].map((query) =>
      runtime.callTool(ctx, "gaia_observe", query, { deferInput: true }),
    ),
  );
  let changed = false;
  const { wire, receipt } = await runtime.finalizeToolOutput(ctx, pending[0], {
    async encode(value) {
      const text = JSON.stringify(value);
      if (!changed) {
        changed = true;
        await write(fish, draft);
      }
      return { wire: text, text };
    },
  });
  assert.deepEqual(JSON.parse(wire).my.groupInvites, ["花社"]);
  assert.ok(runtime.commitToolOutput(ctx, receipt, wire));
  for (const raw of pending.slice(1)) {
    const result = await runtime.directToolOutput(ctx, raw);
    assert.ok(result.society, JSON.stringify(result));
    assert.equal(
      result.society.groups.find((g) => g.id === target).deferred,
      true,
    );
    assert.ok(
      result.society.availableActions.some(
        (d) => d.target === target && d.decision === "accept",
      ),
    );
    assert.ok(
      !result.society.availableActions.some(
        (d) => d.target === target && d.action === "decision.defer",
      ),
    );
    assert.equal(defer(result, second.target).kind, "group");
  }
  await write(fish, {
    action: "template.create",
    name: "秋叶",
    description: "一片黄叶",
  });
});

test("a reschedule can wait without changing the agreed time or anyone else's decision", async (t) => {
  const { read, write, act, advance } = setup(t);
  const slot = { placeId: "garden", fromMs: 40000, untilMs: 50000 };
  const proposed = await write(cat, {
    action: "appointment.propose",
    recipient: fish,
    ...slot,
  });
  const { target } = proposed;
  const deferFirst = defer(await read(), target);
  assert.equal(deferFirst.kind, "appointment");
  assert.equal((await act(dragon, deferFirst)).status, "rejected");
  assert.equal((await act(cat, deferFirst)).status, "rejected");
  await write(fish, deferFirst);
  const accepted = await write(fish, {
    action: "appointment.respond",
    ...ref(proposed),
    decision: "accept",
  });
  assert.equal(
    (await act(fish, { ...deferFirst, expectedVersion: accepted.version }))
      .status,
    "rejected",
  );
  const revised = await write(cat, {
    action: "appointment.reschedule",
    ...ref(accepted),
    placeId: "garden",
    fromMs: 12000,
    untilMs: 24000,
  });
  await write(fish, defer(await read(), target));
  const [mine] = (await read()).society.appointments;
  assert.equal(mine.deferred, true);
  assert.deepEqual(mine.confirmed, slot);
  const [theirs] = (await read(cat)).society.appointments;
  assert.equal(theirs.pending.untilMs, 24000);
  assert.equal(theirs.deferred, undefined);
  const revisedAgain = await write(cat, {
    action: "appointment.reschedule",
    ...ref(revised),
    placeId: "garden",
    fromMs: 16000,
    untilMs: 27000,
  });
  const draft = defer(await read(), target);
  assert.equal(draft.expectedVersion, revisedAgain.version);
  advance(28000);
  assert.equal((await act(fish, draft)).status, "rejected");
  const [later] = (await read()).society.appointments;
  assert.equal(later.pending, undefined);
  assert.deepEqual(later.confirmed, slot);
});

test("a deferred invitation follows its own ID, including when the gathering fills up or ends", async (t) => {
  const { read, write, act, advance } = setup(t);
  const invite = async () => {
    const event = await write(cat, {
      action: "activity.create",
      kind: "gathering",
      capacity: 2,
      access: "public",
      durationMs: 90000,
    });
    return write(cat, {
      action: "activity.invite",
      ...ref(event),
      recipient: fish,
    });
  };
  const { target, activityId, activityVersion } = await invite();
  const initial = await read();
  const draft = defer(initial, target);
  assert.equal(draft.kind, "invitation");
  assert.equal((await act(dragon, draft)).status, "rejected");
  await write(fish, draft);
  const joined = await write(dragon, {
    action: "activity.join",
    target: activityId,
    expectedVersion: activityVersion,
  });
  const full = await read();
  assert.deepEqual(full.society.invitations, [
    { ...initial.society.invitations[0], deferred: true },
  ]);
  await write(dragon, { action: "activity.leave", ...ref(joined) });
  const free = await read();
  assert.equal(free.society.invitations[0].deferred, true);
  assert.ok(
    free.society.availableActions.some(
      (d) => d.target === target && d.decision === "accept",
    ),
  );
  advance(90000);
  assert.equal((await act(fish, draft)).status, "rejected");
  const fresh = await invite();
  assert.notEqual(fresh.target, target);
  assert.equal(defer(await read(), fresh.target).expectedVersion, 1);
});

test("the final opening fills a vacated slot and keeps the original exhibition action", async (t) => {
  const { runtime, role, turn, calls, read, write, advance } = setup(t);
  const exhibition = await write(cat, {
    action: "exhibition.create",
    recipient: fish,
    placeId: "garden",
    theme: "四季图",
  });
  for (const title of ["小木船", "白花架", "纸灯笼"])
    await write(dragon, {
      action: "commission.create",
      title,
      recipient: fish,
    });
  let chosen;
  await turn(async ({ prompt, tools, callTool }) => {
    const spec = tools.find((x) => x.name === "gaia_act");
    assert.match(spec.description, /decision\.defer/);
    assert.match(JSON.stringify(spec.inputSchema), /decision\.defer/);
    const lines = prompt
      .split("\n")
      .filter((line) => line.includes("托你帮忙"));
    assert.equal(lines.length, 3);
    assert.doesNotMatch(prompt, /四季图/);
    const draft = JSON.parse(lines[0].slice(lines[0].lastIndexOf("{")));
    const detail = await callTool("gaia_observe", {
      commissionId: draft.target,
    });
    assert.deepEqual(draft, defer(detail, draft.target));
    chosen = detail.commission.title;
    const result = await callTool("gaia_act", {
      ...draft,
      requestId: "take-a-walk",
    });
    assert.equal(result.deferred, true);
    assert.equal(
      (
        await callTool("gaia_act", {
          action: "template.create",
          name: "窗花",
          description: "剪纸",
          requestId: "cut-paper",
        })
      ).status,
      "succeeded",
    );
  });
  advance(65000);
  const next = await turn();
  assert.ok(!next.includes("「" + chosen + "」"));
  assert.equal(next.match(/托你帮忙/g)?.length, 2);
  assert.match(next, /四季图/);
  assert.equal((await read(fish, brief)).my.commissionCount, 3);
  const show = (await read()).society.availableActions.find(
    (d) => d.action === "exhibition.defer",
  );
  assert.equal(show.target, exhibition.target);
  const command = { ...show, requestId: "later-show" };
  const result = await inlineGaia(
    runtime,
    role(fish),
    society,
    "gaia_observe",
    async () => {
      const receipt = await write(fish, command);
      assert.deepEqual(await write(fish, command), receipt);
    },
  );
  assert.ok(result.society);
  assert.ok(
    !result.society.availableActions.some(
      (d) => d.action === "exhibition.defer",
    ),
  );
  assert.equal((await read()).society.exhibitions[0].deferred, true);
  advance(65000);
  assert.doesNotMatch(await turn(), /四季图/);
  assert.equal(calls.length, 3);
});

test("commission stages can each wait, including inspection, return and redelivery", async (t) => {
  const { runtime, role, read, act, write } = setup(t);
  async function craft(id, name) {
    const recipe = await write(id, {
      action: "template.create",
      name,
      description: "木制",
    });
    return (await write(id, { action: "template.craft", ...ref(recipe) }))
      .target;
  }
  const itemId = await craft(fish, "花架");
  const exchange = { kind: "item", itemId: await craft(dragon, "木箱") };
  const { target } = await write(dragon, {
    action: "commission.create",
    recipient: fish,
    title: "花架",
    exchange,
  });
  const detail = (id) => read(id, { commissionId: target });
  const draft = defer(await detail(fish), target);
  assert.equal((await act(dragon, draft)).status, "rejected");
  const offered = await inlineGaia(
    runtime,
    role(fish),
    { commissionId: target },
    "gaia_observe",
    () => write(fish, draft),
  );
  assert.equal(offered.commission.deferred, true);
  assert.equal(offered.commission.pending, true);
  assert.equal((await detail(dragon)).commission.deferred, undefined);
  await write(
    fish,
    offered.availableActions.find((d) => d.decision === "accept"),
  );
  for (let i = 0; i < 2; i++) {
    const making = await detail(fish);
    await write(fish, defer(making, target));
    const deliver = (await detail(fish)).availableActions.find(
      (d) => d.action === "commission.fulfill",
    );
    const sent = await write(fish, { ...deliver, itemId });
    assert.equal(sent.commissionStatus, "delivered");
    const checking = await detail(dragon);
    assert.equal(checking.commission.delivery.itemId, itemId);
    await write(dragon, defer(checking, target));
    const inspection = await detail(dragon);
    const response = inspection.availableActions.find(
      (d) => d.decision === (i === 0 ? "return" : "confirm"),
    );
    assert.equal(
      (await write(dragon, response)).commissionStatus,
      i === 0 ? "accepted" : "fulfilled",
    );
  }
  assert.equal((await detail(fish)).commission.pending, false);
  assert.deepEqual((await detail(dragon)).availableActions, []);
  assert.equal((await act(fish, draft)).status, "rejected");
});
