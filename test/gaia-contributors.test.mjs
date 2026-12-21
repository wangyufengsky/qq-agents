import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { WORLD } from "../src/core/world-scope.mjs";
import { context } from "./helpers.mjs";
import { inlineGaia } from "./fixtures/gaia-wire.mjs";
import {
  chat,
  continuity,
  dragon,
  fish,
  message,
  other as cat,
  personId,
  recent,
  rejectOpening,
  scene,
} from "./fixtures/gaia-continuity.mjs";

const ref = ({ target, version }) => ({ target, expectedVersion: version });
const qq = { [fish]: "10000", [dragon]: personId, [cat]: "10002" };
function setup(t, life = false) {
  const f = continuity(t, (cfg) => {
    if (life) {
      cfg.gaia.lifeEnabled = true;
      cfg.gaia.lifeRoles = Object.fromEntries(
        cfg.gaia.avatarRoles.map((id) => [id, "world"]),
      );
    }
    for (const role of cfg.agents) {
      if (life) {
        role.subject.enabled = true;
        role.tools.push("gaia_intention");
      }
      role.tools.push("gaia_observe", "gaia_action_status");
      role.allow.users.push(qq[fish], qq[cat]);
      role.behavior.elsewhere = {
        ...role.behavior.elsewhere,
        enabled: true,
        windowMs: 6 * 3600000,
      };
    }
  });
  const { runtime, store, world } = f;
  const role = (id) => context(runtime, id, WORLD);
  const act = (who, action, args) =>
    inlineGaia(
      runtime,
      role(who),
      { action, requestId: randomUUID(), ...args },
      "gaia_act",
    );
  const write = async (who, action, args) => {
    const value = await act(who, action, args);
    assert.equal(
      value.status,
      "succeeded",
      action + " " + JSON.stringify(value),
    );
    return value;
  };
  function record(who, eventSeq) {
    const rows = store
      .bind(who)
      .db.prepare(
        `SELECT id,observed_at AS at,payload FROM events
     WHERE agent_id=? AND kind='gaia.experience' AND coalesce(json_extract(payload,'$.societyFact.seq'),json_extract(payload,'$.propertyGift.eventSeq'))=?`,
      )
      .all(who, eventSeq);
    assert.ok(rows.length <= 1);
    if (rows.length)
      return { ...rows[0], payload: JSON.parse(rows[0].payload) };
  }
  const history = async (who, seq) => {
    const page = await inlineGaia(runtime, role(who), {
      history: { beforeSeq: seq + 1 },
    });
    assert.ok(page.events.some((e) => e.seq === seq));
    return record(who, seq);
  };
  const clues = async (who, peer) =>
    recent((await f.turn("private:" + qq[peer], undefined, who)).prompt).filter(
      (item) => item.where === "@gaia",
    );
  const person = (agentId) => ({
    agentId,
    generation: world.residentPresence(agentId).generation,
  });
  async function craft(who, name = "花架") {
    const recipe = await write(who, "template.create", {
      name,
      description: "花园的角落",
    });
    return write(who, "template.craft", ref(recipe));
  }
  return { ...f, role, act, write, record, history, clues, person, craft };
}

async function group(f) {
  let row = await f.write(fish, "group.create", {
    name: "草木社",
    recipient: dragon,
  });
  row = await f.write(dragon, "group.respond", {
    ...ref(row),
    decision: "accept",
  });
  row = await f.write(fish, "group.invite", { ...ref(row), recipient: cat });
  return f.write(cat, "group.respond", { ...ref(row), decision: "accept" });
}

// Don't fetch history on behalf of a resident. Each route must stand on what
// the model actually received before returning to the existing QQ conversation.
for (const [who, peer] of [
  [fish, dragon],
  [dragon, cat],
  [cat, fish],
]) {
  test(
    "a free order is remembered directly from the ordinary world opening by " +
      who,
    async (t) => {
      const f = setup(t, true);
      const item = await f.craft(peer);
      const chat = "private:" + qq[peer];
      await f.turn(chat, undefined, who);
      let order;
      await f.turn(
        WORLD,
        async ({ tools, callTool }) => {
          const view = await callTool("gaia_observe", { focus: "society" });
          const start = view.society.starters.find(
            (x) => x.action === "commission.create",
          );
          order = await callTool("gaia_act", {
            ...start.draft,
            recipient: peer,
            title: "花架",
            requestId: "rack",
          });
          const { tool, arguments: args } = order.follow;
          assert.ok(tools.some((s) => s.name === tool));
          assert.equal((await callTool(tool, args)).following, true);
        },
        who,
      );
      const accepted = await f.write(peer, "commission.respond", {
        ...ref(order),
        decision: "accept",
      });
      const done = await f.write(peer, "commission.fulfill", {
        ...ref(accepted),
        itemId: item.target,
      });
      assert.equal(f.record(who, done.eventSeq), undefined);
      f.advance(65000);
      const notice = await f.turn(WORLD, undefined, who, true);
      assert.match(notice.prompt, /你记挂的.*花架.*办完/);
      const [clue] = await f.clues(who, peer);
      assert.match(clue?.note ?? "", /你托.*办.*完成/);
      const entry = f.record(who, done.eventSeq);
      assert.equal(entry.id, clue.continuation.id);
      assert.equal(entry.payload.counterpart.role, "maker");
      const status = await inlineGaia(
        f.runtime,
        f.role(who),
        { requestId: order.requestId },
        "gaia_action_status",
      );
      assert.match(status.followResult, /办完/);
      assert.equal(f.record(who, done.eventSeq).id, entry.id);
      assert.deepEqual(await f.clues(who, peer), []);
      assert.deepEqual(f.store.bind(who).identity.personItems(qq[peer]), []);
    },
  );
}

for (const route of ["status", "detail", "list", "follow", "subject"]) {
  test(
    "only a delivered " + route + " conveys the finished order",
    async (t) => {
      const f = setup(t, true);
      const r = await f.write(fish, "commission.create", {
        title: "木牌",
        recipient: dragon,
      });
      const read = (args, tool) =>
        inlineGaia(f.runtime, f.role(fish), args, tool);
      if (route === "list" || route === "subject")
        await read(r.follow.arguments, r.follow.tool);
      const yes = await f.write(dragon, "commission.respond", {
        ...ref(r),
        decision: "accept",
      });
      const end = await f.write(dragon, "commission.fulfill", {
        ...ref(yes),
        itemId: (await f.craft(dragon)).target,
      });
      const ctx = f.role(fish);
      const query = { requestId: r.requestId };
      const raw = await f.runtime.callModelTool(
        ctx,
        "gaia_action_status",
        query,
        {
          deferInput: true,
        },
      );
      assert.equal(f.record(fish, end.eventSeq), undefined);
      if (route === "status") {
        // A narrow transport can deliver just the original successful action.
        const { wire, receipt } = await f.runtime.finalizeToolOutput(ctx, raw, {
          maxBytes: Buffer.byteLength(JSON.stringify(raw)),
          encode: (v) => ({ text: JSON.stringify(v), wire: JSON.stringify(v) }),
        });
        assert.equal(JSON.parse(wire).followResult, undefined);
        assert.ok(f.runtime.commitToolOutput(ctx, receipt, wire));
        assert.equal(f.record(fish, end.eventSeq), undefined);
      }
      if (route === "subject") {
        assert.match(await rejectOpening(f, "@subject"), /你记挂的.*办完/);
        assert.equal(f.record(fish, end.eventSeq), undefined);
        f.advance(65000);
      }
      if (route === "status")
        assert.match(
          (await read(query, "gaia_action_status")).followResult,
          /办完/,
        );
      if (route === "detail") {
        const fragment = await read({ commissionId: r.target, part: 1 });
        assert.ok(fragment.fragment);
        assert.equal(f.record(fish, end.eventSeq), undefined);
        assert.equal(
          (await read({ commissionId: r.target })).commission.status,
          "fulfilled",
        );
      }
      if (route === "list")
        assert.match(
          (
            await inlineGaia(
              f.runtime,
              context(f.runtime, fish, "@subject"),
              { operation: "list" },
              "gaia_intention",
            )
          ).follows[0].followResult,
          /办完/,
        );
      if (route === "follow")
        assert.match(
          (await read(r.follow.arguments, r.follow.tool)).followResult,
          /办完/,
        );
      if (route === "subject")
        assert.match((await f.turn("@subject")).prompt, /你记挂的.*办完/);
      assert.match((await f.clues(fish, dragon))[0]?.note ?? "", /你托.*完成/);
    },
  );
}

for (const route of ["selected", "missed", "detail"])
  test("a partner learns of the opening by " + route, async (t) => {
    const f = setup(t, true);
    const inv = await f.write(dragon, "exhibition.create", {
      theme: "春风",
      placeId: "garden",
      recipient: fish,
    });
    const accepted = await f.write(fish, "exhibition.respond", {
      ...ref(inv),
      decision: "accept",
    });
    const a = await f.write(fish, "exhibition.contribute", {
      ...ref(accepted),
      source: await exhibit(f, fish),
    });
    if (route !== "detail")
      await inlineGaia(
        f.runtime,
        f.role(fish),
        a.follow.arguments,
        a.follow.tool,
      );
    const b = await f.write(dragon, "exhibition.contribute", {
      ...ref(a),
      source: await exhibit(f, dragon),
    });
    const selection = (route === "missed" ? [b] : [a, b]).map((r) => ({
      id: r.entryId,
      required: true,
    }));
    const ready = await f.write(dragon, "exhibition.arrange", {
      ...ref(b),
      selection,
    });
    f.move(fish, "hall");
    const open = await f.write(dragon, "exhibition.open", ref(ready));
    assert.equal(f.record(fish, open.eventSeq), undefined);
    if (route === "detail") {
      const page = await inlineGaia(f.runtime, f.role(fish), {
        section: "exhibitions",
      });
      assert.equal(page.society.exhibitions[0].phase, "open");
    } else {
      const input = await f.turn("@subject");
      assert.match(
        input.prompt,
        route === "missed" ? /开场时没有展出/ : /开场时展出了/,
      );
    }
    const [clue] = await f.clues(fish, dragon);
    assert.match(clue?.note ?? "", /一起办的展览/);
    assert.equal(clue.note.includes("各自的投稿"), route !== "missed");
    assert.deepEqual(await f.clues(fish, cat), []);
  });

test("following the group work pointer conveys only the delivered revision", async (t) => {
  const f = setup(t);
  const base = await group(f);
  const source = { kind: "text", name: "图鉴", body: "初稿" };
  const original = await f.write(fish, "group.share", { ...ref(base), source });
  const changed = await f.write(dragon, "group.edit", {
    target: original.workId,
    expectedVersion: 1,
    content: { ...source, body: "二稿" },
  });
  await f.write(cat, "group.write", {
    target: base.target,
    expectedVersion: original.version + 1,
    manual: "新手册",
  });
  const list = await inlineGaia(f.runtime, f.role(fish), { section: "groups" });
  const pointer = list.society.groups[0].works[0].observe;
  assert.equal(f.record(fish, changed.eventSeq), undefined);
  const second = await inlineGaia(f.runtime, f.role(fish), pointer);
  assert.equal(second.groupWork.content.body, "二稿");
  assert.match((await f.clues(fish, dragon))[0]?.note ?? "", /一起改/);
  assert.deepEqual(await f.clues(fish, cat), []);
});

test("only successful editors of this manuscript count, even with identical names and request IDs", async (t) => {
  const f = setup(t);
  const { act, write, history, record, clues, person } = f;
  const base = await group(f);
  const requestId = "same-request";
  const source = { kind: "text", name: "图鉴", body: "留给组内的第一稿" };
  const first = await write(fish, "group.share", {
    ...ref(base),
    requestId,
    source,
  });
  const args = {
    target: first.workId,
    expectedVersion: 1,
    requestId,
    content: { ...source, body: "小组内部改稿" },
  };
  const edited = await write(dragon, "group.edit", args);
  const failed = await act(cat, "group.edit", {
    ...args,
    content: { ...source, body: "未采纳草稿" },
  });
  assert.equal(failed.reason, "GAIA_VERSION_CONFLICT");
  const manual = await write(cat, "group.write", {
    target: base.target,
    expectedVersion: first.version + 1,
    manual: "私人的小组手册",
  });
  assert.deepEqual(await clues(fish, dragon), []);
  assert.equal(record(fish, first.eventSeq).payload.coActors, undefined);
  assert.deepEqual(record(dragon, edited.eventSeq).payload.coActors, [
    person(fish),
  ]);
  assert.equal(
    (await history(cat, edited.eventSeq)).payload.coActors,
    undefined,
  );
  assert.deepEqual(await clues(cat, fish), []);
  await history(fish, manual.eventSeq);
  const mine = record(fish, edited.eventSeq);
  assert.equal(mine.payload.workId, first.workId);
  assert.deepEqual(mine.payload.coActors, [person(dragon)]);
  assert.equal(record(fish, manual.eventSeq).payload.coActors, undefined);
  assert.deepEqual(await clues(fish, cat), []);
  const offered = recent(await rejectOpening(f, chat));
  assert.equal(offered[0].continuation.id, mine.id);
  let shared;
  await f.turn(chat, async ({ prompt, tools, callTool }) => {
    assert.doesNotMatch(
      prompt,
      /留给组内|未采纳草稿|小组内部改稿|私人的小组手册|same-request/,
    );
    assert.match(
      tools.find((x) => x.name === "memory_read").description,
      /coActors.*workId.*counterpart/,
    );
    const [hint] = recent(prompt);
    assert.deepEqual(hint, offered[0]);
    assert.match(hint.note, /共稿/);
    const source = JSON.parse(
      (await callTool(hint.continuation.tool, { id: hint.continuation.id }))
        .chunk,
    );
    assert.deepEqual(source.payload.coActors, [person(dragon)]);
    assert.equal(source.payload.workId, first.workId);
    const draft = await callTool("gaia_observe", {
      groupWorkId: source.payload.workId,
    });
    assert.equal(draft.groupWork.content.body, args.content.body);
    shared = await callTool("person_item", {
      personId,
      kind: "shared",
      body: "一起改过第一本图鉴",
      evidence: [source.id],
    });
  });
  assert.deepEqual(await clues(fish, dragon), []);
  const second = await write(fish, "group.share", { ...ref(manual), source });
  const later = await write(dragon, "group.edit", {
    ...args,
    requestId: "second",
    target: second.workId,
  });
  const next = await history(fish, later.eventSeq);
  assert.notEqual(next.payload.workId, mine.payload.workId);
  f.runtime.contexts.retire(fish, chat, "fixture");
  const nextTurn = await f.turn(chat);
  assert.match(nextTurn.prompt, /一起改过第一本图鉴/);
  assert.equal(recent(nextTurn.prompt)[0].continuation.id, next.id);
  assert.equal((await history(fish, edited.eventSeq)).id, mine.id);
  assert.deepEqual(await clues(fish, dragon), []);
  f.advance(3 * 86400000);
  f.move(fish, "hall");
  f.move(fish, "garden");
  const people = scene((await f.turn(WORLD)).prompt).people;
  assert.equal(
    people.find((x) => x.personId === personId).items[0].id,
    shared.id,
  );
  assert.deepEqual(f.store.bind(dragon).identity.personItems(qq[fish]), []);
});

test("an unavailable edit does not recruit namesakes or erase another contributor's proof", async (t) => {
  const f = setup(t);
  const base = await group(f);
  const content = { kind: "text", name: "青山", body: "山边的草木" };
  const shared = await f.write(fish, "group.share", {
    ...ref(base),
    source: content,
  });
  const target = shared.workId;
  const first = await f.write(dragon, "group.edit", {
    target,
    expectedVersion: 1,
    content,
  });
  const second = await f.write(cat, "group.edit", {
    target,
    expectedVersion: 2,
    content,
  });
  assert.deepEqual((await f.history(fish, second.eventSeq)).payload.coActors, [
    f.person(dragon),
    f.person(cat),
  ]);
  assert.deepEqual(f.record(fish, first.eventSeq).payload.coActors, [
    f.person(dragon),
  ]);
  const signature = async () =>
    (await inlineGaia(f.runtime, f.role(fish), { groupWorkId: target }))
      .groupWork;
  const before = await signature();
  // The old receipt no longer identifies the manuscript. Its cached hint
  // cannot stand in for the absent proof, even with a matching byline.
  f.world.db
    .prepare(
      "UPDATE avatar_receipts SET result=json_remove(result,'$.workId') WHERE request_id=?",
    )
    .run(second.requestId);
  assert.deepEqual(await f.clues(fish, cat), []);
  assert.equal(
    (await f.clues(fish, dragon))[0].continuation.id,
    f.record(fish, first.eventSeq).id,
  );
  assert.deepEqual(await signature(), before);
  assert.equal(
    (await f.history(dragon, second.eventSeq)).payload.coActors,
    undefined,
  );
  assert.deepEqual(await f.clues(dragon, cat), []);
});

async function contribute(f, kind, guests) {
  let r = await f.write(fish, "activity.create", {
    kind,
    access: "public",
    capacity: 3,
    durationMs: 60000,
  });
  for (const id of [dragon, cat])
    r = await f.write(id, "activity.join", ref(r));
  r = await f.write(fish, "activity.start", ref(r));
  for (const id of [fish, ...guests])
    r = await f.write(id, "activity.contribute", {
      ...ref(r),
      contribution: "prepare",
    });
  return f.write(fish, "activity.contribute", {
    ...ref(r),
    contribution: "tend",
  });
}

test("three contributors each remember both partners only after their own receipt, including a delayed delivery", async (t) => {
  const f = setup(t);
  const r = await contribute(f, "care-circle", [dragon, cat]);
  const result = await f.write(fish, "activity.end", ref(r));
  const seq = result.eventSeq;
  const mine = f.record(fish, seq);
  assert.deepEqual(mine.payload.coActors, [f.person(dragon), f.person(cat)]);
  assert.deepEqual(await f.clues(dragon, fish), []);
  const group = "group:20000";
  message(f, "今天去浇水吗", group, {
    segments: [{ type: "at", data: { qq: qq[cat] } }],
  });
  const hints = recent((await f.turn(group)).prompt);
  assert.equal(hints.length, 1);
  assert.deepEqual(hints[0].personIds, [personId, qq[cat]]);
  assert.equal(hints[0].continuation.id, mine.id);
  assert.match(hints[0].note, /照料/);
  assert.deepEqual(recent((await f.turn(group)).prompt), []);
  const theirs = await f.history(dragon, seq);
  assert.deepEqual(theirs.payload.coActors, [f.person(fish), f.person(cat)]);
  assert.equal((await f.clues(dragon, cat))[0].continuation.id, theirs.id);
  assert.equal((await f.clues(dragon, fish))[0].continuation.id, theirs.id);
  const ctx = f.role(cat);
  await f.runtime.callModelTool(
    ctx,
    "gaia_observe",
    { history: {} },
    { deferInput: true },
  );
  assert.equal(f.record(cat, seq), undefined);
  assert.deepEqual(await f.clues(cat, dragon), []);
  f.advance(7 * 3600000);
  const late = await f.history(cat, seq);
  assert.deepEqual(late.payload.coActors, [f.person(fish), f.person(dragon)]);
  const [clue] = await f.clues(cat, dragon);
  assert.equal(clue.lastAt, late.at);
  assert.equal(clue.continuation.id, late.id);
  assert.equal((await f.clues(cat, fish))[0].continuation.id, late.id);
  assert.deepEqual(await f.clues(fish, dragon), []);
  assert.equal((await f.history(fish, seq)).id, mine.id);
  for (const t of f.runtime.transports.values()) assert.equal(t.sent.length, 0);
});

test("losing one binding preserves another contributor, while a missing result only removes its own clue", async (t) => {
  const f = setup(t);
  const r = await contribute(f, "gathering", [dragon, cat]);
  const result = await f.write(fish, "activity.end", ref(r));
  f.world.bindAvatar(cat, "replacement");
  assert.deepEqual(await f.clues(fish, cat), []);
  const [clue] = await f.clues(fish, dragon);
  assert.match(clue.note, /聚会/);
  f.world.db
    .prepare("UPDATE society_activities SET result_seq=NULL WHERE id=?")
    .run(result.target);
  f.runtime.contexts.retire(fish, chat, "fixture");
  assert.deepEqual(await f.clues(fish, dragon), []);
  await f.craft(fish);
  f.move(fish, "hall");
});

test("attendance and an expired activity cannot establish cooperation", async (t) => {
  const f = setup(t);
  const r = await contribute(f, "gathering", [dragon]);
  const end = await f.write(fish, "activity.end", ref(r));
  assert.deepEqual(f.record(fish, end.eventSeq).payload.coActors, [
    f.person(dragon),
  ]);
  assert.equal(
    (await f.history(cat, end.eventSeq)).payload.coActors,
    undefined,
  );
  assert.deepEqual(await f.clues(cat, fish), []);
  const expired = await contribute(f, "care-circle", [cat]);
  f.advance(61000);
  f.world.advance();
  const row = f.world.db
    .prepare(
      "SELECT result_seq AS seq,status FROM society_activities WHERE id=?",
    )
    .get(expired.target);
  assert.equal(row.status, "expired");
  assert.equal((await f.history(fish, row.seq)).payload.coActors, undefined);
  assert.deepEqual(await f.clues(fish, cat), []);
});

test("giving and passing on the same item keep two directions and one personal record per transfer", async (t) => {
  const f = setup(t);
  const work = await f.craft(fish, "私人留念牌");
  const gift = await f.write(fish, "item.offer", {
    ...ref(work),
    recipient: dragon,
  });
  assert.deepEqual(await f.clues(dragon, fish), []);
  const sender = f.record(fish, gift.eventSeq);
  assert.deepEqual(sender.payload.counterpart, {
    ...f.person(dragon),
    role: "recipient",
  });
  assert.equal(sender.payload.coActors, undefined);
  const receiver = await f.history(dragon, gift.eventSeq);
  assert.equal(receiver.payload.propertyGift.id, gift.target);
  assert.deepEqual(receiver.payload.counterpart, {
    ...f.person(fish),
    role: "giver",
  });
  const item = f.runtime.gaia
    .observeFor(dragon)
    .society.items.find((i) => i.id === work.target);
  const sent = await f.write(dragon, "item.give", {
    target: item.id,
    expectedVersion: item.version,
    recipient: cat,
  });
  const third = await f.history(cat, sent.eventSeq);
  assert.deepEqual(third.payload.counterpart, {
    ...f.person(dragon),
    role: "giver",
  });
  assert.equal((await f.history(dragon, gift.eventSeq)).id, receiver.id);
  assert.equal((await f.history(fish, gift.eventSeq)).id, sender.id);
  const [received] = await f.clues(dragon, fish);
  assert.equal(received.continuation.id, receiver.id);
  assert.match(received.note, /送过礼物给你/);
  assert.match((await f.clues(dragon, cat))[0].note, /你送过礼物/);
  assert.deepEqual(await f.clues(cat, fish), []);
  const model = await f.turn(chat);
  assert.doesNotMatch(model.prompt, /私人留念牌/);
  const [out] = recent(model.prompt);
  assert.match(out.note, /你送过礼物/);
  assert.equal(out.continuation.id, sender.id);
  assert.deepEqual(await f.clues(fish, dragon), []);
  f.world.db
    .prepare("UPDATE property_transfers SET delivery_live=0 WHERE id=?")
    .run(gift.target);
  f.runtime.contexts.retire(fish, chat, "fixture");
  assert.deepEqual(await f.clues(fish, dragon), []);
  assert.equal((await f.clues(cat, dragon))[0].continuation.id, third.id);
});

test("only confirmed settlement counts for both sides after a return, redelivery and receipt replay", async (t) => {
  const f = setup(t);
  const itemId = (await f.craft(dragon)).target;
  const payment = await f.craft(fish, "收纳箱");
  let r = await f.write(fish, "commission.create", {
    recipient: dragon,
    title: "同名花架",
    note: "不应自动带入聊天的交代",
    exchange: { kind: "item", itemId: payment.target },
  });
  r = await f.write(dragon, "commission.respond", {
    ...ref(r),
    decision: "accept",
  });
  for (const decision of ["return", "confirm"]) {
    const sent = await f.write(dragon, "commission.fulfill", {
      ...ref(r),
      itemId,
    });
    assert.equal(sent.commissionStatus, "delivered");
    assert.equal(
      (await f.history(fish, sent.eventSeq)).payload.counterpart,
      undefined,
    );
    assert.deepEqual(await f.clues(fish, dragon), []);
    assert.deepEqual(await f.clues(dragon, fish), []);
    r = await f.write(fish, "commission.respond", { ...ref(sent), decision });
  }
  assert.equal(r.commissionStatus, "fulfilled");
  const mine = f.record(fish, r.eventSeq);
  assert.deepEqual(mine.payload.counterpart, {
    ...f.person(dragon),
    role: "maker",
  });
  assert.equal(mine.payload.coActors, undefined);
  assert.deepEqual(await f.clues(dragon, fish), []);
  const theirs = await f.history(dragon, r.eventSeq);
  assert.deepEqual(theirs.payload.counterpart, {
    ...f.person(fish),
    role: "requester",
  });
  const prompt = (await f.turn(chat)).prompt;
  assert.doesNotMatch(prompt, /不应自动带入聊天的交代|同名花架/);
  assert.match(recent(prompt)[0].note, /你托.*已完成/);
  assert.match((await f.clues(dragon, fish))[0].note, /你帮.*办完/);
  assert.deepEqual(
    await inlineGaia(
      f.runtime,
      f.role(fish),
      { requestId: r.requestId },
      "gaia_action_status",
    ),
    r,
  );
  assert.equal((await f.history(fish, r.eventSeq)).id, mine.id);
  assert.deepEqual(await f.clues(fish, dragon), []);
});

async function exhibit(f, who) {
  const made = await f.craft(who);
  const placed = await f.write(who, "item.place", {
    ...ref(made),
    placement: "public",
  });
  return { kind: "item", id: made.target, version: placed.version };
}

for (const both of [true, false])
  test(
    "opening organizers are distinct from exhibitors and later successors, both selected: " +
      both,
    async (t) => {
      const f = setup(t);
      const read = async () =>
        (
          await f.runtime.callModelTool(f.role(fish), "gaia_observe", {
            focus: "society",
          })
        ).society.exhibitions[0];
      let r = await f.write(fish, "exhibition.create", {
        theme: "天光",
        placeId: "garden",
        recipient: dragon,
      });
      r = await f.write(dragon, "exhibition.respond", {
        ...ref(r),
        decision: "accept",
      });
      for (const who of [fish, dragon])
        r = await f.write(who, "exhibition.contribute", {
          ...ref(r),
          source: await exhibit(f, who),
        });
      const entries = (await read()).entries;
      assert.equal(entries.length, 2);
      const selection = entries
        .slice(0, both ? 2 : 1)
        .map((e) => ({ id: e.id, required: true }));
      r = await f.write(fish, "exhibition.arrange", { ...ref(r), selection });
      assert.deepEqual(await f.clues(fish, dragon), []);
      const opened = await f.write(fish, "exhibition.open", ref(r));
      const row = f.record(fish, opened.eventSeq);
      assert.deepEqual(row.payload.coActors, [f.person(dragon)]);
      const [hint] = await f.clues(fish, dragon);
      assert.equal(hint.kind, "society.exhibition.opened");
      assert.equal(hint.note.includes("各自的投稿"), both);
      // The public opening and private action have different event IDs.
      await f.history(fish, row.payload.openingSeq);
      assert.deepEqual(await f.clues(fish, dragon), []);
      const handoff = await f.write(fish, "exhibition.transfer", ref(opened));
      const taken = await f.write(dragon, "exhibition.respond", {
        ...ref(handoff),
        transfer: true,
        decision: "accept",
      });
      const removed = await f.write(fish, "exhibition.withdraw", {
        ...ref(taken),
        contributionId: entries[0].id,
      });
      assert.equal(
        f.record(dragon, taken.eventSeq).payload.coActors,
        undefined,
      );
      assert.equal(
        f.record(fish, removed.eventSeq).payload.coActors,
        undefined,
      );
      await f.history(dragon, removed.eventSeq);
      const [late] = await f.clues(dragon, fish);
      assert.equal(late.note, hint.note);
      await f.history(cat, row.payload.openingSeq);
      assert.deepEqual(await f.clues(cat, fish), []);
    },
  );
