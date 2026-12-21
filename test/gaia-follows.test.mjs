import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { SessionPreparationFailure } from "../src/backends/turn-failure.mjs";
import { habitatClientView } from "../src/gaia/client-view.mjs";
import { followNotice } from "../src/gaia/follows.mjs";
import { scopedCatalog } from "../src/tools/catalog.mjs";
import { GAIA_INTENTION } from "../src/tools/names.mjs";
import { context, settle } from "./helpers.mjs";
import {
  fish,
  dragon,
  cat,
  ref,
  personalTurns,
} from "./fixtures/gaia-personal-turn.mjs";
import { inlineGaia } from "./fixtures/gaia-wire.mjs";

function setup(t, intention = true) {
  const f = personalTurns(t, { intention });
  const { runtime, role, store, write } = f;
  const memory = store.bind(fish);
  const world = () => runtime.gaia.worldFor(fish);
  const intent = (args, ctx = role(fish)) =>
    inlineGaia(runtime, ctx, args, GAIA_INTENTION);
  const list = () =>
    intent({ operation: "list" }, context(runtime, fish, "@subject"));
  const status = (requestId, ctx = role(fish), before) =>
    inlineGaia(runtime, ctx, { requestId }, "gaia_action_status", before);
  const accept = async (who, row) =>
    write(who, {
      action: "commission.respond",
      ...ref(row),
      decision: "accept",
    });
  const deliver = async (who, row, itemId) =>
    write(who, { action: "commission.fulfill", ...ref(row), itemId });
  const craft = async (who = fish, name = "花架") => {
    const recipe = await write(who, {
      action: "template.create",
      name,
      description: "花园里的木工活",
    });
    return write(who, { action: "template.craft", ...ref(recipe) });
  };
  const next = async (fn, conversation) => {
    f.advance(65000);
    return f.turn(fn, conversation);
  };
  return {
    ...f,
    memory,
    world,
    intent,
    list,
    status,
    accept,
    deliver,
    craft,
    next,
  };
}
const order = (requestId, recipient = dragon) => ({
  action: "commission.create",
  requestId,
  recipient,
  title: "花架",
});
const follow = (requestId) => ({ operation: "follow", requestId });
const unfollow = (requestId) => ({ operation: "unfollow", requestId });

test("a resident can take one of two same-title receipt drafts in the garden, defer inspection and hear the confirmed result once", async (t) => {
  const f = setup(t);
  const {
    runtime,
    turn,
    memory,
    world,
    write,
    status,
    next,
    accept,
    deliver,
    craft,
  } = f;
  const pay = await craft(fish, "木牌");
  const first = {
    ...order("rack-1"),
    exchange: { kind: "item", itemId: pay.target },
  };
  let one, two;
  await turn(async ({ callTool, tools }) => {
    const spec = tools.find((x) => x.name === GAIA_INTENTION);
    assert.match(
      spec.description,
      /委托.*投稿.*follow.*unfollow.*currentStatus.*unavailable/,
    );
    assert.deepEqual(spec.inputSchema.properties.operation.enum, [
      "follow",
      "unfollow",
    ]);
    assert.deepEqual(Object.keys(spec.inputSchema.properties), [
      "operation",
      "requestId",
    ]);
    assert.deepEqual(spec.inputSchema.required, ["operation", "requestId"]);
    assert.equal(spec.inputSchema.additionalProperties, false);
    const ctx = runtime.running.get(fish + "|@world");
    assert.deepEqual(
      scopedCatalog(runtime, ctx, { names: [GAIA_INTENTION] }).tools,
      [spec],
    );
    assert.match(
      tools.find((x) => x.name === "gaia_act").description,
      /entryId.*follow/,
    );
    assert.match(
      tools.find((x) => x.name === "gaia_action_status").description,
      /currentStatus.*followResult.*entryId.*slot.*unavailable/,
    );
    one = await callTool("gaia_act", first);
    two = await callTool("gaia_act", order("rack-2", cat));
    assert.notEqual(one.target, two.target);
    assert.equal(one.follow.tool, GAIA_INTENTION);
    assert.deepEqual(one.follow.arguments, follow("rack-1"));
    assert.deepEqual(two.follow.arguments, follow("rack-2"));
    assert.equal(memory.state("@subject").worldFollows, undefined);
    const chosen = await callTool(one.follow.tool, one.follow.arguments);
    assert.equal(chosen.following, true);
    assert.equal(chosen.followUp, "next-eligible-turn");
    assert.deepEqual(
      await callTool(one.follow.tool, one.follow.arguments),
      chosen,
    );
    assert.deepEqual(
      (await callTool("gaia_act", first)).follow.arguments,
      unfollow("rack-1"),
    );
  });
  assert.equal(runtime.gaia.societyStatus(fish, "rack-1").follow, undefined);
  assert.deepEqual(
    (await status("rack-1")).follow.arguments,
    unfollow("rack-1"),
  );
  assert.deepEqual((await status("rack-2")).follow.arguments, follow("rack-2"));
  const saved = memory.state("@subject").worldFollows;
  assert.deepEqual(saved, [
    {
      requestId: "rack-1",
      generation: runtime.home.generation(fish),
      worldId: one.worldId,
    },
  ]);
  const list = await f.list();
  assert.deepEqual(list.intentions, []);
  assert.deepEqual(
    list.follows.map((x) => x.requestId),
    ["rack-1"],
  );
  assert.equal(
    (
      await f.intent(
        { operation: "list" },
        context(runtime, dragon, "@subject"),
      )
    ).follows,
    undefined,
  );
  const item = (await craft(dragon)).target;
  await deliver(cat, await accept(cat, two), (await craft(cat)).target);
  assert.doesNotMatch(await next(), /你记挂的/);
  assert.equal((await status("rack-2")).following, false);
  assert.match((await status("rack-2")).followResult, /办完/);
  const delivery = await deliver(dragon, await accept(dragon, one), item);
  assert.equal(delivery.commissionStatus, "delivered");
  assert.equal((await status("rack-1")).followResult, undefined);
  await next(async ({ prompt, callTool }) => {
    assert.match(prompt, /送来了「花架」/);
    assert.doesNotMatch(prompt, /你记挂的/);
    const line = prompt.split("\n").find((x) => x.includes("送来了「花架」"));
    const draft = JSON.parse(line.slice(line.lastIndexOf("{")));
    assert.equal(
      (await callTool("gaia_act", { ...draft, requestId: "tomorrow" }))
        .deferred,
      true,
    );
  });
  assert.equal((await status("rack-1")).following, true);
  f.advance(86400000);
  runtime.gaia.close();
  runtime.syncGaia();
  assert.equal(world().clockState().worldId, one.worldId);
  assert.doesNotMatch(await next(), /送来了「花架」|你记挂的/);
  const returned = await write(fish, {
    action: "commission.respond",
    ...ref(delivery),
    decision: "return",
  });
  const again = await deliver(dragon, returned, item);
  assert.equal((await status("rack-1")).followResult, undefined);
  await next(async ({ prompt, callTool }) => {
    assert.match(prompt, /送来了「花架」/);
    assert.doesNotMatch(prompt, /你记挂的/);
    const done = await callTool("gaia_act", {
      action: "commission.respond",
      ...ref(again),
      decision: "confirm",
      requestId: "accept-delivery",
    });
    assert.equal(done.commissionStatus, "fulfilled");
  });
  const notice = await next(async ({ callTool, prompt }) => {
    assert.match(
      prompt,
      /你记挂的「花架」委托（角色1）办完了。.*gaia_action_status.*rack-1/,
    );
    assert.doesNotMatch(prompt, /你记挂的.*rack-2/);
    const full = await callTool("gaia_action_status", { requestId: "rack-1" });
    assert.equal(full.following, false);
    assert.equal(full.follow, undefined);
    assert.match(full.followResult, /办完/);
    const closed = await callTool(one.follow.tool, one.follow.arguments);
    assert.equal(closed.following, false);
    assert.equal(closed.followResult, full.followResult);
  });
  assert.equal(notice.match(/你记挂的/g).length, 1);
  assert.equal(memory.state("@subject").worldFollows, undefined);
  assert.doesNotMatch(await next(), /你记挂的/);
  assert.equal(f.calls.length, 7);
  for (const transport of runtime.transports.values())
    assert.equal(transport.sent.length, 0);
});

test("world scope cannot manage plans, and the subject can follow, cancel twice and still manage a plan", async (t) => {
  const {
    runtime,
    turn,
    write,
    intent,
    list,
    status,
    role,
    accept,
    deliver,
    craft,
    next,
  } = setup(t);
  const chosen = await write(fish, order("rack"));
  const goal = { operation: "create", goal: "去看看木架" };
  const subject = context(runtime, fish, "@subject");
  const [spec] = scopedCatalog(runtime, subject, {
    names: [GAIA_INTENTION],
  }).tools;
  assert.match(
    spec.description,
    /follow.*unfollow.*currentStatus.*unavailable.*calendar/,
  );
  const plan = await intent(goal, subject);
  const revise = {
    operation: "revise",
    id: plan.id,
    expectedRevision: 1,
    goal: "去花园散步",
  };
  await turn(async ({ callTool }) => {
    for (const op of [
      goal,
      revise,
      { operation: "calendar" },
      { operation: "list" },
      { operation: "conditions" },
    ])
      await assert.rejects(callTool(GAIA_INTENTION, op), /TOOL_DISABLED/);
    await assert.rejects(
      callTool(GAIA_INTENTION, { ...follow("rack"), agentId: dragon }),
    );
  });
  const denied = context(runtime, fish, "private:30000");
  assert.equal(
    runtime
      .toolsFor(runtime.agent(fish), denied.conversation)
      .includes(GAIA_INTENTION),
    false,
  );
  await assert.rejects(intent(follow("rack"), denied), /TOOL_DISABLED/);
  await assert.rejects(
    intent(follow("rack"), role(dragon)),
    /GAIA_TARGET_UNAVAILABLE/,
  );
  const restricted = role(fish);
  restricted.allowedTools = ["gaia_act", "gaia_action_status"];
  assert.equal((await status("rack", restricted)).follow, undefined);
  await assert.rejects(intent(follow("rack"), restricted), /TOOL_DISABLED/);
  for (const limited of [{ intentOnly: true }, { scheduleRunId: "schedule" }]) {
    await assert.rejects(
      intent(follow("rack"), Object.assign(role(fish), limited)),
      /TOOL_DISABLED/,
    );
  }
  assert.equal((await intent(revise, subject)).revision, 2);
  assert.equal(
    (await intent(chosen.follow.arguments, subject)).following,
    true,
  );
  const [row] = (await list()).follows;
  assert.deepEqual(row.follow.arguments, unfollow("rack"));
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await intent(row.follow.arguments, subject)).following,
      false,
    );
  assert.equal((await status("rack")).following, false);
  await deliver(
    dragon,
    await accept(dragon, chosen),
    (await craft(dragon)).target,
  );
  assert.doesNotMatch(await next(), /你记挂的/);
  assert.equal((await list()).intentions[0].goal, revise.goal);
  assert.equal((await list()).follows, undefined);
});

test("a crowded subject list keeps plans and original request IDs on the inline wire", async (t) => {
  const { runtime, write, intent, list, status } = setup(t);
  const goal = "夏天去花园散步";
  await intent(
    { operation: "create", goal },
    context(runtime, fish, "@subject"),
  );
  const ids = Array.from({ length: 16 }, (_, i) =>
    ("rack-" + i + "-").padEnd(128, "a"),
  );
  for (const id of ids) {
    const receipt = await write(fish, {
      ...order(id),
      title: "花架".repeat(20),
    });
    await intent(receipt.follow.arguments);
  }
  const page = await list();
  assert.equal(page.intentions[0].goal, goal);
  assert.deepEqual(
    page.follows.map((x) => x.requestId),
    ids,
  );
  assert.ok(
    page.follows.every((x) => x.name?.includes(runtime.agent(dragon).name)),
  );
  const last = await status(ids.at(-1));
  assert.deepEqual(last.follow.arguments, unfollow(ids.at(-1)));
  assert.equal((await intent(last.follow.arguments)).following, false);
});

test("a compact list drops canceled requests and can reach the last follow without discarding plans", async (t) => {
  const { runtime, write, intent, status } = setup(t);
  const subject = () => context(runtime, fish, "@subject");
  const [spec] = scopedCatalog(runtime, subject(), {
    names: [GAIA_INTENTION],
  }).tools;
  const listSpec = spec.inputSchema.oneOf.find(
    (s) => s.properties.operation.const === "list",
  );
  assert.ok(listSpec.properties.fromRequestId);
  const plans = [];
  for (let i = 0; i < 100; i++) {
    const plan = await intent(
      { operation: "create", goal: "雨后去花园看一看" + i },
      subject(),
    );
    plans.unshift(plan.id);
  }
  const ids = [];
  for (let i = 0; i < 40; i++) {
    const id = ("rack-" + i + "-").padEnd(128, "b");
    const receipt = await write(fish, order(id));
    await intent(receipt.follow.arguments);
    ids.push(id);
  }
  const page = await inlineGaia(
    runtime,
    subject(),
    { operation: "list" },
    GAIA_INTENTION,
    () => intent(unfollow(ids.shift())),
  );
  const seen = page.follows.map((x) => x.requestId);
  assert.equal(seen[0], ids[0]);
  assert.deepEqual(
    page.intentions.map((x) => x.id),
    plans,
  );
  assert.equal(page.moreFollows, ids.length - seen.length);
  assert.match(spec.description, /next/);
  assert.equal(page.next.operation, "list");
  // Removing something on the previous page must not skip a pending request.
  await intent(unfollow(seen[0]));
  let next = page.next;
  while (next) {
    const part = await intent(next, subject());
    assert.ok(part.follows.length && seen.length < ids.length);
    seen.push(...part.follows.map((x) => x.requestId));
    next = part.next;
  }
  assert.deepEqual(seen, ids);
  const last = await status(seen.at(-1));
  assert.equal(
    (await intent(last.follow.arguments, subject())).following,
    false,
  );
  assert.equal(
    (await intent({ operation: "read", id: plans[0] }, subject())).intention
      .goal,
    "雨后去花园看一看99",
  );
});

test("a list and an opening each check the scene at most once for a batch of requests", async (t) => {
  const { write, intent, world, list, runtime, role } = setup(t);
  for (let i = 0; i < 16; i++) {
    const receipt = await write(fish, order("rack-" + i));
    await intent(receipt.follow.arguments);
  }
  const observation = t.mock.method(world(), "observeWith");
  assert.equal((await list()).follows.length, 16);
  assert.ok(observation.mock.callCount() <= 1);
  observation.mock.resetCalls();
  assert.equal(followNotice(runtime, role(fish)), undefined);
  assert.ok(observation.mock.callCount() <= 1);
});

test("a stale suggestion never hides the encoded receipt and a disabled tool has no executable draft", async (t) => {
  const f = setup(t);
  const { runtime, role, status, intent } = f;
  const r = await inlineGaia(
    runtime,
    role(fish),
    order("offer"),
    "gaia_act",
    () => intent(follow("offer")),
  );
  assert.equal(r.status, "succeeded");
  assert.deepEqual(r.follow.arguments, unfollow("offer"));
  const agent = runtime.agent(fish);
  const remove = () =>
    (agent.tools = agent.tools.filter((n) => n !== GAIA_INTENTION));
  const after = await status("offer", role(fish), remove);
  assert.equal(after.status, "succeeded");
  assert.ok(!after.follow);
  await assert.rejects(intent(follow("offer")), /TOOL_DISABLED/);
  await f.turn(async ({ tools, callTool }) => {
    assert.ok(!tools.some((x) => x.name === GAIA_INTENTION));
    assert.equal(
      (await callTool("gaia_act", order("offer-2"))).follow,
      undefined,
    );
  });
  assert.equal(runtime.gaia.societyStatus(fish, "offer").status, "succeeded");
});

test("a free order adds no wake, model call or send compared with ignoring the same draft", async (t) => {
  async function run(watch) {
    const f = setup(t);
    const { runtime, turn, accept, deliver, craft, memory } = f;
    const agent = runtime.agent(fish);
    const item = await craft(dragon);
    let r;
    await turn(async ({ callTool }) => {
      r = await callTool("gaia_act", order("free"));
      if (watch) await callTool(r.follow.tool, r.follow.arguments);
    });
    const done = await deliver(dragon, await accept(dragon, r), item.target);
    assert.equal(done.commissionStatus, "fulfilled");
    runtime.gaiaLife.tick(agent);
    runtime.worldResidents.tick();
    await settle(runtime);
    const count = f.calls.length;
    const queue = (memory.state("@gaia-life").queue ?? []).map(
      (x) => x.source.type,
    );
    const prompt = await f.next();
    assert.equal(prompt.includes("你记挂的「花架」委托（角色1）办完了"), watch);
    assert.doesNotMatch(await f.next(), /你记挂的/);
    return {
      count,
      queue,
      calls: f.calls.length,
      sends: [...runtime.transports.values()].map((x) => x.sent.length),
      stamina: memory.state("@subject").stamina.amount,
    };
  }
  const base = await run(false);
  assert.equal(base.count, 1);
  assert.equal(base.calls, 3);
  assert.deepEqual(base.sends, [0, 0, 0]);
  assert.deepEqual(await run(true), base);
});

test("manual reads remain possible with life off and only eligible openings can show a result", async (t) => {
  const { runtime, write, intent, status, memory, list, next } = setup(t);
  runtime.config.gaia.lifeEnabled = false;
  const orderA = await write(fish, order("manual"));
  assert.match(orderA.follow.label, /只能主动查看/);
  const r = await intent(orderA.follow.arguments);
  assert.equal(r.followUp, "manual");
  assert.match(r.follow.label, /只能主动查看/);
  await write(dragon, {
    action: "commission.respond",
    ...ref(orderA),
    decision: "decline",
  });
  assert.match((await status("manual")).followResult, /婉拒/);
  assert.match((await list()).follows[0].followResult, /婉拒/);
  const opening = (options = {}) =>
    runtime.gaiaLife.personalOpening({
      agentId: fish,
      conversation: "@subject",
      turnId: randomUUID(),
      ...options,
    });
  assert.equal(opening(), "");
  runtime.config.gaia.lifeEnabled = true;
  assert.equal(
    opening({
      conversation: "@world",
      worldTurn: { useSharedModelBudget: false },
    }),
    "",
  );
  assert.equal(opening({ intentOnly: true }), "");
  assert.equal(opening({ scheduleRunId: "scheduled" }), "");
  assert.equal(opening({ allowedTools: ["gaia_observe"] }), "");
  memory.setState("@world", {
    ...memory.state("@world"),
    worldRestUntil: runtime.now() + 1000,
  });
  assert.equal(opening(), "");
  assert.equal(memory.state("@subject").worldFollows[0].turnId, undefined);
  const prompt = await next(undefined, "@subject");
  assert.match(prompt, /你记挂的.*婉拒.*manual/);
  assert.equal((await list()).follows, undefined);
});

for (const known of [true, false])
  test(
    "a repeated opening holds only one result and " +
      (known
        ? "preparation failure releases it"
        : "uncertain submission stays manual across restart"),
    async (t) => {
      const f = setup(t);
      const { runtime, memory, write, intent, next, list } = f;
      for (const id of ["one", "two"]) {
        const r = await write(fish, order(id));
        await intent(r.follow.arguments);
        await write(fish, { action: "commission.cancel", ...ref(r) });
      }
      const backend = runtime.backendConnections.adapter(runtime.agent(fish));
      const normal = backend.run;
      let preview, repeat;
      backend.run = async (p) => {
        await p.beforeInputSubmitted?.();
        preview = p.prompt + p.appendPrompt();
        repeat = p.prompt + p.appendPrompt();
        if (known) throw new SessionPreparationFailure(Error("fixture"));
        throw Error("unconfirmed");
      };
      try {
        await runtime.wake(fish, "@subject");
      } finally {
        backend.run = normal;
      }
      assert.equal(repeat, preview);
      assert.match(preview, /你记挂的.*已取消.*"one"/);
      assert.doesNotMatch(preview, /你记挂的.*"two"/);
      const saved = memory.state("@subject").worldFollows;
      assert.equal(saved.length, 2);
      assert.equal(!!saved[0].turnId, !known);
      assert.equal(saved[1].turnId, undefined);
      runtime.gaia.close();
      runtime.syncGaia();
      const first = await next();
      assert.equal(first.match(/你记挂的/g).length, 1);
      assert.ok(first.includes(known ? '"one"' : '"two"'));
      if (known) {
        assert.match(await next(), /你记挂的.*已取消.*"two"/);
      } else {
        const left = (await list()).follows;
        assert.equal(left.length, 1);
        assert.equal(left[0].followUp, "unknown");
        assert.match(left[0].followResult, /已取消/);
        assert.doesNotMatch(await next(), /你记挂的/);
        assert.equal((await intent(left[0].follow.arguments)).following, false);
      }
      assert.equal((await list()).follows, undefined);
    },
  );

test("a lost source skips just one result and another role's request with the same ID cannot replace it", async (t) => {
  const { runtime, world, write, turn, intent, list } = setup(t);
  const broken = await write(fish, order("same"));
  const live = await write(fish, { ...order("live"), title: "灯笼" });
  await write(cat, { ...order("same"), title: "隔壁的纸鸢" });
  for (const row of [broken, live]) {
    await intent(row.follow.arguments);
    await write(fish, { action: "commission.cancel", ...ref(row) });
  }
  const avatar = world().observe(fish).avatar.id;
  assert.equal(
    world()
      .db.prepare("DELETE FROM society_event_members WHERE avatar=? AND seq=?")
      .run(avatar, broken.eventSeq).changes,
    1,
  );
  await turn(async ({ prompt, callTool }) => {
    assert.match(prompt, /你记挂的「灯笼」委托（角色1）已取消/);
    assert.doesNotMatch(prompt, /隔壁的纸鸢|花架/);
    await assert.rejects(
      callTool("gaia_action_status", { requestId: "same" }),
      /GAIA_ACTION_NOT_FOUND/,
    );
    assert.equal(
      (
        await callTool("gaia_act", {
          action: "template.create",
          name: "剪纸",
          description: "窗上的花",
          requestId: "make",
        })
      ).status,
      "succeeded",
    );
    assert.equal(
      (await callTool("gaia_say", { requestId: "talk", text: "风吹过来了。" }))
        .status,
      "succeeded",
    );
  });
  const [lost] = (await list()).follows;
  assert.equal(lost.requestId, "same");
  assert.equal(lost.followUp, "unavailable");
  assert.equal(lost.name, undefined);
  assert.deepEqual(lost.follow.arguments, unfollow("same"));
  assert.equal((await intent(lost.follow.arguments)).following, false);
  assert.equal(
    runtime.gaia.societyStatus(cat, "same").commissionStatus,
    "requested",
  );
});

const show = { action: "exhibition.create", theme: "春风", placeId: "garden" };
async function placed(f) {
  const work = await f.craft(fish, "同名木牌");
  const row = await f.write(fish, {
    action: "item.place",
    placement: "public",
    ...ref(work),
  });
  return { kind: "item", id: row.target, version: row.version };
}
const post = (row, source, requestId) => ({
  action: "exhibition.contribute",
  ...ref(row),
  source,
  requestId,
});
const arrange = (row, ...ids) => ({
  action: "exhibition.arrange",
  ...ref(row),
  selection: ids.map((id) => ({ id, required: true })),
});

test("a suggestion does not promise a reminder and two orders point to the right people", async (t) => {
  const f = setup(t);
  const a = await f.write(fish, order("sun", dragon));
  const b = await f.write(fish, order("rain", cat));
  assert.equal(a.following, false);
  assert.equal(a.followUp, undefined);
  assert.equal(b.followUp, undefined);
  assert.deepEqual(a.observe, { commissionId: a.target });
  for (const ticket of [a, b]) await f.intent(ticket.follow.arguments);
  const rows = (await f.list()).follows;
  assert.equal(rows.length, 2);
  for (const [i, peer] of [dragon, cat].entries()) {
    assert.ok(rows[i].name.includes(f.runtime.agent(peer).name));
    const detail = await inlineGaia(f.runtime, f.role(fish), rows[i].observe);
    assert.equal(detail.commission.peer, peer);
  }
  const accepted = await f.accept(cat, b);
  const latest = await f.status("rain");
  assert.equal(latest.commissionStatus, "requested");
  assert.equal(latest.currentStatus, "accepted");
  const restricted = f.role(fish);
  restricted.allowedTools = ["gaia_action_status", "gaia_intention"];
  assert.equal((await f.status("rain", restricted)).observe, undefined);
  await f.deliver(cat, accepted, (await f.craft(cat)).target);
  const msg = await f.next();
  assert.match(msg, /你记挂的.*角色2.*办完.*rain/);
  assert.doesNotMatch(msg, /你记挂的.*角色1/);
  const checked = await f.status("rain");
  assert.equal(checked.currentStatus, "fulfilled");
  assert.equal(checked.commissionStatus, "requested");
  assert.equal(
    f.runtime.gaia.societyStatus(fish, "rain").currentStatus,
    undefined,
  );
  assert.equal((await f.list()).follows[0].requestId, "sun");
});

const storeWork = (f, work) =>
  f.write(fish, {
    action: "item.place",
    target: work.id,
    expectedVersion: work.version,
    placement: "stored",
  });

for (const change of ["stored", "replaced", "canceled"]) {
  test(
    "an author's visible opening slot or cancellation survives the work being " +
      change,
    async (t) => {
      const f = setup(t);
      const work = await placed(f);
      const a = await f.write(
        fish,
        post(await f.write(fish, show), work, "my-post"),
      );
      await f.intent(a.follow.arguments);
      const canceled = change === "canceled";
      if (canceled)
        await f.write(fish, { action: "exhibition.close", ...ref(a) });
      else {
        const ready = await f.write(fish, arrange(a, a.entryId));
        await f.write(fish, { action: "exhibition.open", ...ref(ready) });
      }
      const stored = await storeWork(f, work);
      if (change === "replaced")
        await f.write(fish, {
          action: "item.place",
          ...ref(stored),
          placement: "public",
        });
      f.runtime.gaia.close();
      f.runtime.syncGaia();
      const result = await f.status("my-post");
      const phrase = canceled ? /已取消/ : /开场时展出了/;
      assert.match(result.followResult, phrase);
      assert.equal(result.phase, "preparing");
      assert.equal(result.currentStatus, canceled ? "canceled" : "open");
      assert.doesNotMatch(JSON.stringify(result), /同名木牌/);
      const [row] = (await f.list()).follows;
      assert.equal(row.entryId, a.entryId);
      assert.equal(row.target, a.target);
      assert.equal(row.slot, canceled ? undefined : 1);
      assert.doesNotMatch(JSON.stringify(row), /同名木牌/);
      assert.deepEqual(row.observe, { section: "exhibitions" });
      const page = await inlineGaia(f.runtime, f.role(fish), row.observe);
      const entry = page.society.exhibitions
        .find((s) => s.id === row.target)
        .entries.find((e) => e.id === row.entryId);
      assert.equal(entry.available, false);
      assert.equal(entry.mine, true);
      const msg = await f.next();
      assert.match(msg, phrase);
      assert.doesNotMatch(
        msg.split("\n").find((line) => line.includes("你记挂的")),
        /同名木牌|没有展出/,
      );
      assert.doesNotMatch(await f.next(), /你记挂的/);
      assert.equal((await f.list()).follows, undefined);
    },
  );
}

test("a missing unselected work stays unknown but its reminder can be canceled in place", async (t) => {
  const f = setup(t);
  const work = await placed(f);
  const a = await f.write(
    fish,
    post(await f.write(fish, show), work, "missing"),
  );
  await f.intent(a.follow.arguments);
  const b = await f.write(fish, post(a, await placed(f), "visible"));
  const ready = await f.write(fish, arrange(b, b.entryId));
  await f.write(fish, { action: "exhibition.open", ...ref(ready) });
  await storeWork(f, work);
  assert.doesNotMatch(await f.next(), /你记挂的/);
  const [row] = (await f.list()).follows;
  assert.equal(row.followUp, "unavailable");
  assert.equal(row.following, true);
  assert.equal(row.followResult, undefined);
  assert.equal(row.name, undefined);
  assert.deepEqual(row.follow.arguments, unfollow("missing"));
  const ticket = await f.status("missing");
  assert.deepEqual(ticket.follow.arguments, unfollow("missing"));
  assert.equal((await f.intent(row.follow.arguments)).following, false);
  assert.equal((await f.list()).follows, undefined);
  assert.equal((await f.status("visible")).currentStatus, "open");
});

test("only a curator gets an actionable draft for a visible unsubmitted work, even after an item moves", async (t) => {
  const f = setup(t);
  const work = await placed(f);
  const invitation = await f.write(dragon, { ...show, recipient: fish });
  const offers = async (ctx = f.role(fish)) =>
    (
      await inlineGaia(f.runtime, ctx, { section: "exhibitions" })
    ).society.availableActions.filter(
      (d) => d.action === "exhibition.contribute",
    );
  assert.deepEqual(await offers(), []);
  assert.deepEqual(await offers(f.role(dragon)), []);
  const accepted = await f.write(fish, {
    action: "exhibition.respond",
    ...ref(invitation),
    decision: "accept",
  });
  const readOnly = f.role(fish);
  readOnly.allowedTools = ["gaia_observe"];
  assert.deepEqual(await offers(readOnly), []);
  const [draft] = await offers();
  assert.deepEqual(draft, {
    action: "exhibition.contribute",
    ...ref(accepted),
    source: work,
  });
  const inventory = await inlineGaia(f.runtime, f.role(fish), {
    section: "items",
  });
  assert.deepEqual(
    inventory.society.availableActions.find(
      (d) => d.action === "exhibition.contribute",
    ),
    draft,
  );
  const { view } = habitatClientView(f.runtime, fish);
  assert.equal(view.society.exhibitions[0].id, invitation.target);
  assert.ok(view.society.items.some((item) => item.id === work.id));
  assert.doesNotMatch(JSON.stringify(view), /exhibition\.contribute/);
  const sent = await f.write(fish, draft);
  const stored = await storeWork(f, work);
  const moved = await f.write(fish, {
    action: "item.place",
    ...ref(stored),
    placement: "public",
  });
  assert.deepEqual(await offers(), []);
  const removed = await f.write(fish, {
    action: "exhibition.withdraw",
    ...ref(sent),
    contributionId: sent.entryId,
  });
  const [fresh] = await offers();
  assert.equal(fresh.source.version, moved.version);
  assert.equal(fresh.expectedVersion, removed.version);
  await f.write(dragon, { action: "exhibition.close", ...ref(removed) });
  assert.deepEqual(await offers(), []);
});

test("leaving with a contribution keeps only the right to the visible public slot", async (t) => {
  const f = setup(t);
  const work = await placed(f);
  const invite = await f.write(dragon, { ...show, recipient: fish });
  const yes = await f.write(fish, {
    action: "exhibition.respond",
    decision: "accept",
    ...ref(invite),
  });
  const a = await f.write(fish, post(yes, work, "mine"));
  await f.intent(a.follow.arguments);
  const ready = await f.write(dragon, arrange(a, a.entryId));
  const open = await f.write(dragon, {
    action: "exhibition.open",
    ...ref(ready),
  });
  await f.write(fish, {
    action: "exhibition.leave",
    keepContributions: true,
    ...ref(open),
  });
  const visible = await f.status("mine");
  assert.match(visible.followResult, /开场时展出了/);
  await storeWork(f, work);
  const hidden = await f.status("mine");
  assert.equal(hidden.followResult, undefined);
  assert.equal(hidden.followUp, "unavailable");
  assert.equal(hidden.name, undefined);
  assert.doesNotMatch(await f.next(), /你记挂的/);
  assert.equal((await f.intent(hidden.follow.arguments)).following, false);
});

for (const selected of [false, true])
  test(
    "two same-name submissions use only the watched entry's slot at manual opening, selected: " +
      selected,
    async (t) => {
      const f = setup(t);
      const first = await placed(f),
        second = await placed(f);
      const made = await f.write(fish, show);
      let a, b;
      await f.turn(async ({ callTool }) => {
        const send = async (source, requestId) => {
          const page = await callTool("gaia_observe", {
            section: "exhibitions",
          });
          const drafts = page.society.availableActions.filter(
            (d) =>
              d.action === "exhibition.contribute" && d.target === made.target,
          );
          const d = drafts.find((x) => x.source.id === source.id);
          assert.ok(d, "the show should offer the resident's displayed work");
          assert.deepEqual(d.source, source);
          assert.equal(d.expectedVersion, page.society.exhibitions[0].version);
          if (source === second)
            assert.ok(!drafts.some((x) => x.source.id === first.id));
          return callTool("gaia_act", { ...d, requestId });
        };
        a = await send(first, "entry-a");
        assert.deepEqual(a.follow.arguments, follow("entry-a"));
        assert.match(a.follow.label, /开场时有没有展出/);
        assert.equal(
          (await callTool(a.follow.tool, a.follow.arguments)).following,
          true,
        );
        b = await send(second, "entry-b");
        assert.ok(a.entryId && b.entryId);
        assert.notEqual(a.entryId, b.entryId);
        const again = await callTool("gaia_action_status", {
          requestId: a.requestId,
        });
        assert.equal(again.entryId, a.entryId);
        assert.deepEqual(again.follow.arguments, unfollow("entry-a"));
      });
      const arranged = await f.write(
        fish,
        arrange(b, selected ? a.entryId : b.entryId),
      );
      assert.doesNotMatch(await f.next(), /你记挂的/);
      const opened = await f.write(fish, {
        action: "exhibition.open",
        ...ref(arranged),
      });
      assert.equal(opened.phase, "open");
      const ended = await f.write(fish, {
        action: "exhibition.close",
        ...ref(opened),
      });
      const continued = await f.write(fish, {
        ...show,
        continuedFrom: ended.target,
        expectedVersion: ended.version,
      });
      const again = await f.write(fish, post(continued, first, "next-edition"));
      assert.notEqual(a.entryId, again.entryId);
      const prompt = await f.next();
      assert.match(
        prompt,
        selected
          ? /你记挂的.*开场时展出了。.*entry-a/
          : /你记挂的.*开场时没有展出。.*entry-a/,
      );
      assert.doesNotMatch(prompt, /你记挂的.*(entry-b|next-edition)/);
      const closed = await f.intent(follow(a.requestId));
      assert.equal(closed.following, false);
      assert.match(closed.followResult, selected ? /展出了/ : /没有展出/);
      assert.equal((await f.list()).follows, undefined);
      assert.doesNotMatch(await f.next(), /你记挂的/);
    },
  );

test("a blocked scheduled opening waits for the repaired selection and automatic opening", async (t) => {
  const f = setup(t);
  const first = await placed(f),
    second = await placed(f);
  const made = await f.write(fish, { ...show, fromMs: 5000 });
  const a = await f.write(fish, post(made, first, "scheduled"));
  await f.intent(a.follow.arguments);
  const b = await f.write(fish, post(a, second, "also"));
  await f.write(fish, arrange(b, a.entryId, b.entryId));
  await f.write(fish, {
    action: "item.place",
    placement: "stored",
    target: second.id,
    expectedVersion: second.version,
  });
  f.advance(5100);
  f.runtime.gaia.close();
  f.runtime.syncGaia();
  const view = async () =>
    (await f.read()).society.exhibitions.find((s) => s.id === a.target);
  const waiting = await view();
  assert.equal(waiting.openBlockedReason, "missing-required");
  assert.equal((await f.status("scheduled")).followResult, undefined);
  assert.doesNotMatch(await f.turn(), /你记挂的/);
  const reopened = await f.write(
    fish,
    arrange({ target: waiting.id, version: waiting.version }, a.entryId),
  );
  assert.equal(reopened.phase, "open");
  assert.match(await f.next(), /你记挂的.*开场时展出了。.*scheduled/);
  assert.equal((await f.list()).follows, undefined);
});

test("withdrawing stops only that follow, even on replay after resubmitting the identical work", async (t) => {
  const f = setup(t);
  const work = await placed(f);
  const first = await f.write(
    fish,
    post(await f.write(fish, show), work, "original"),
  );
  await f.intent(first.follow.arguments);
  const command = {
    action: "exhibition.withdraw",
    ...ref(first),
    contributionId: first.entryId,
    requestId: "withdraw",
  };
  const removed = await f.write(fish, command);
  assert.equal((await f.list()).follows, undefined);
  assert.equal((await f.status("original")).follow, undefined);
  await assert.rejects(
    f.intent(first.follow.arguments),
    /GAIA_TARGET_UNAVAILABLE/,
  );
  const replacement = await f.write(fish, post(removed, work, "replacement"));
  assert.notEqual(first.entryId, replacement.entryId);
  assert.equal(replacement.following, false);
  await f.intent(replacement.follow.arguments);
  await f.write(fish, command);
  assert.deepEqual(
    (await f.list()).follows.map((x) => x.requestId),
    ["replacement"],
  );
  await f.write(fish, { action: "exhibition.close", ...ref(replacement) });
  const prompt = await f.turn();
  assert.match(prompt, /你记挂的.*展览已取消。.*replacement/);
  assert.doesNotMatch(prompt, /没有展出|你记挂的.*original/);
});

test("one pending transfer and the submission result appear together without a second notice", async (t) => {
  const f = setup(t);
  const invite = await f.write(dragon, { ...show, recipient: fish });
  const accepted = await f.write(fish, {
    action: "exhibition.respond",
    decision: "accept",
    ...ref(invite),
  });
  const sent = await f.write(fish, post(accepted, await placed(f), "joint"));
  await f.intent(sent.follow.arguments);
  const ready = await f.write(dragon, arrange(sent, sent.entryId));
  const opened = await f.write(dragon, {
    action: "exhibition.open",
    ...ref(ready),
  });
  await f.write(dragon, { action: "exhibition.transfer", ...ref(opened) });
  const prompt = await f.turn();
  assert.match(prompt, /策展.*交给你.*你记挂的.*展出了。.*joint/);
  assert.equal(prompt.match(/你记挂的/g).length, 1);
  const more = await f.next();
  assert.match(more, /策展.*交给你/);
  assert.doesNotMatch(more, /你记挂的/);
});

test("old, invisible and unauthorized submissions keep the successful receipt without a guess or a draft", async (t) => {
  const f = setup(t, false);
  const work = await placed(f);
  const made = await f.write(fish, show);
  let sent;
  await f.turn(async ({ tools, callTool }) => {
    assert.ok(!tools.some((x) => x.name === GAIA_INTENTION));
    assert.match(
      tools.find((x) => x.name === "gaia_observe").description,
      /exhibitions.*items.*投稿草稿/,
    );
    assert.match(
      tools.find((x) => x.name === "gaia_act").description,
      /exhibition\.contribute 草稿.*requestId/,
    );
    const { society } = await callTool("gaia_observe", {
      section: "exhibitions",
    });
    const draft = society.availableActions.find(
      (d) =>
        d.action === "exhibition.contribute" &&
        d.target === made.target &&
        d.source.id === work.id,
    );
    assert.ok(draft);
    sent = await callTool("gaia_act", { ...draft, requestId: "old" });
    assert.equal(sent.status, "succeeded");
    assert.ok(sent.entryId);
    assert.equal(sent.follow, undefined);
  });
  f.runtime.agent(fish).tools.push(GAIA_INTENTION);
  const enabled = await f.status("old");
  assert.deepEqual(enabled.follow.arguments, follow("old"));
  const db = f.world().db;
  const hide = db.prepare(
    "UPDATE avatar_receipts SET result=json_remove(result,'$.entryId') WHERE request_id=?",
  );
  assert.equal(hide.run("old").changes, 1);
  const old = await f.status("old");
  assert.equal(old.status, "succeeded");
  assert.equal(old.follow, undefined);
  await assert.rejects(f.intent(follow("old")), /GAIA_TARGET_UNAVAILABLE/);
  const next = await f.write(fish, post(sent, await placed(f), "hidden"));
  await f.intent(next.follow.arguments);
  const arranged = await f.write(fish, arrange(next, sent.entryId));
  await f.write(fish, { action: "exhibition.open", ...ref(arranged) });
  const placedSeq = db
    .prepare(
      "SELECT max(seq) seq FROM society_event_audiences WHERE target=? AND public_place='garden'",
    )
    .get(
      (await f.read()).society.exhibitions[0].entries.find(
        (e) => e.id === next.entryId,
      ).source.id,
    ).seq;
  const update = db.prepare(
    "UPDATE society_event_audiences SET public_place=? WHERE seq=?",
  );
  const stale = await inlineGaia(
    f.runtime,
    context(f.runtime, fish, "@subject"),
    { operation: "list" },
    GAIA_INTENTION,
    () => assert.equal(update.run(null, placedSeq).changes, 1),
  );
  assert.equal(stale.follows.length, 1);
  assert.equal(stale.follows[0].requestId, "hidden");
  assert.equal(stale.follows[0].followUp, "unavailable");
  assert.deepEqual(stale.follows[0].follow.arguments, unfollow("hidden"));
  assert.doesNotMatch(JSON.stringify(stale.follows), /同名木牌|没有展出/);
  const unavailable = await f.status("hidden");
  assert.equal(unavailable.status, "succeeded");
  assert.equal(unavailable.followResult, undefined);
  assert.doesNotMatch(await f.next(), /你记挂的|没有展出/);
  update.run("garden", placedSeq);
  assert.match(await f.next(), /你记挂的.*没有展出。.*hidden/);
});

test("only the last assembled input can confirm a watched result", async (t) => {
  const { runtime, world, write, next, intent, list } = setup(t);
  const r = await write(fish, order("preview"));
  await intent(r.follow.arguments);
  await write(fish, { action: "commission.cancel", ...ref(r) });
  const backend = runtime.backendConnections.adapter(runtime.agent(fish));
  const normal = backend.run;
  const db = world().db;
  const avatar = world().observe(fish).avatar.id;
  let first, final;
  backend.run = async (p) => {
    await p.beforeInputSubmitted?.();
    first = p.prompt + p.appendPrompt();
    db.exec("SAVEPOINT missing_source");
    try {
      db.prepare(
        "DELETE FROM society_event_members WHERE avatar=? AND seq=?",
      ).run(avatar, r.eventSeq);
      final = p.prompt + p.appendPrompt();
    } finally {
      db.exec("ROLLBACK TO missing_source; RELEASE missing_source");
    }
    p.onInputSubmitted?.();
    return { text: "" };
  };
  try {
    await runtime.wake(fish, "@subject");
  } finally {
    backend.run = normal;
  }
  assert.match(first, /你记挂的.*已取消.*preview/);
  assert.doesNotMatch(final, /你记挂的/);
  assert.match(await next(), /你记挂的.*已取消.*preview/);
  assert.equal((await list()).follows, undefined);
});
