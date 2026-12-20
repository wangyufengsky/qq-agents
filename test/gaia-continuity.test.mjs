import assert from "node:assert/strict";
import test from "node:test";
import { SessionPreparationFailure } from "../src/backends/turn-failure.mjs";
import { WORLD } from "../src/core/world-scope.mjs";
import { settle } from "./helpers.mjs";
import {
  chat,
  continuity,
  dragon,
  fish,
  other,
  personId,
  scene,
} from "./fixtures/gaia-continuity.mjs";

async function agree(f) {
  const evidence = [f.incoming("散步前先看图").id];
  let promise;
  await f.turn(chat, async ({ callTool }) => {
    await callTool("person_note", {
      personId,
      call: "小蓝",
      body: "画画的伙伴",
      evidence,
    });
    await callTool("person_item", {
      personId,
      kind: "boundary",
      body: "别当众追问",
      evidence,
    });
    promise = await callTool("person_item", {
      personId,
      kind: "promise",
      body: "傍晚陪她散步",
      evidence,
    });
  });
  return { promise, evidence };
}

for (const last of [fish, dragon])
  test(
    "meeting a silent peer brings one's own QQ records once, last arrival " +
      last,
    async (t) => {
      const f = continuity(t);
      const { memory, store, turn, move, world } = f;
      const { promise, evidence } = await agree(f);
      assert.equal(store.bind(dragon).identity.personCards().length, 0);
      assert.equal(store.bind(dragon).identity.openPersonItems().length, 0);
      move(last, "hall");
      move(last, "garden");
      const first = await turn(WORLD);
      const { people, heard } = scene(first.prompt);
      assert.deepEqual(heard, []);
      assert.equal(people.length, 2);
      const [peer, bystander] = people;
      assert.equal(peer.agentId, dragon);
      assert.equal(peer.personId, personId);
      assert.equal(peer.present, true);
      assert.equal(peer.card.call, "小蓝");
      assert.equal(peer.card.revision, 1);
      assert.equal(peer.card.fromPrivate, true);
      assert.deepEqual(
        peer.items.map((x) => x.kind),
        ["boundary", "promise"],
      );
      assert.ok(peer.items.every((x) => x.fromPrivate));
      assert.equal(peer.items[1].id, promise.id);
      assert.equal(bystander.agentId, other);
      assert.equal(bystander.items, undefined);
      assert.equal(bystander.card, undefined);
      assert.doesNotMatch(first.prompt, /散步前先看图/);
      const firstState = memory.state(WORLD);
      const log = memory.identity.get("model_turns", firstState.lastTurnId);
      assert.equal(log.personCards[0].personId, personId);
      assert.deepEqual(
        log.personItems,
        peer.items.map(({ id, revision }) => ({ id, revision })),
      );
      for (let i = 0; i < 5; i++) {
        world.publishResidentSpeech(world.residentPresence(dragon), {
          requestId: "chat-" + i,
          text: "好呀",
        });
        const next = await turn(WORLD);
        assert.equal(next.session.id, firstState.session.id);
        assert.doesNotMatch(next.prompt, /小蓝|傍晚陪她散步|别当众追问/);
        const current = memory.identity.get(
          "model_turns",
          memory.state(WORLD).lastTurnId,
        );
        assert.equal(current.personItems, undefined);
        assert.equal(current.personCards, undefined);
      }
      world.publishResidentSpeech(world.residentPresence(dragon), {
        requestId: "late",
        text: "等会儿见",
      });
      move(dragon, "hall");
      const late = scene((await turn(WORLD)).prompt);
      assert.equal(late.heard.at(-1).text, "等会儿见");
      assert.equal(late.people[0].present, false);
      assert.equal(late.people[0].items, undefined);
      move(dragon, "garden");
      const met = await turn(WORLD, async ({ callTool }) => {
        await callTool("person_note", {
          personId,
          call: "蓝蓝",
          body: "更喜欢这个称呼",
          expectedRevision: 1,
          evidence,
        });
      });
      const [again] = scene(met.prompt).people;
      assert.equal(again.card, undefined);
      assert.deepEqual(
        again.items.map((x) => x.id),
        [promise.id],
      );
      const answer = f.incoming("已经走完了");
      const qq = await turn(chat, async ({ callTool }) => {
        await callTool("person_item", {
          id: promise.id,
          personId,
          expectedRevision: 1,
          status: "done",
          outcome: "一起走完了",
          evidence: [answer.id],
        });
      });
      assert.match(qq.prompt, /蓝蓝/);
      assert.equal(qq.session.id, memory.state(chat).session.id);
      const adapter = f.runtime.backendConnections.adapter(
        f.runtime.agent(fish),
      );
      const original = adapter.run;
      let retained;
      adapter.run = (p) => {
        retained = memory.state(WORLD).personItemsShown[promise.id];
        return original(p);
      };
      await turn(WORLD);
      adapter.run = original;
      assert.equal(retained, 1);
      assert.doesNotMatch(
        (await turn(WORLD, undefined, other)).prompt,
        /陪她散步|蓝蓝|画画的伙伴/,
      );
    },
  );

test("a preview cannot consume a meeting, and omitted items stay unseen during the visit", async (t) => {
  const f = continuity(t);
  const { runtime, memory, world, turn, move } = f;
  const { evidence } = await agree(f);
  const add = (body, kind = "shared") =>
    memory.identity.savePersonItem(
      { personId, body, kind, evidence },
      { writtenIn: chat, now: runtime.now() },
    );
  const old = add("上次的草图");
  f.advance(1);
  add("一起取名");
  add("另一道边界", "boundary");
  const adapter = runtime.backendConnections.adapter(runtime.agent(fish));
  const run = adapter.run;
  let preview;
  adapter.run = async (p) => {
    await p.beforeInputSubmitted();
    preview = p.appendPrompt();
    throw new SessionPreparationFailure(Error("fixture-preview"));
  };
  runtime.worldResidents.wake(fish, { kind: "fixture" });
  runtime.worldResidents.tick();
  await settle(runtime);
  adapter.run = run;
  assert.match(preview, /一起取名/);
  const state = memory.state(WORLD);
  assert.equal(state.personItemsShown, undefined);
  assert.equal(state.worldEncounters, undefined);
  assert.equal(
    memory.identity.get("model_turns", state.lastTurnId).personCards,
    undefined,
  );
  const [peer] = scene((await turn(WORLD)).prompt).people;
  assert.deepEqual(
    peer.items.map((x) => x.kind),
    ["boundary", "promise", "shared"],
  );
  assert.equal(peer.more, 2);
  assert.equal(memory.state(WORLD).personItemsShown[old.id], undefined);
  world.publishResidentSpeech(world.residentPresence(dragon), {
    requestId: "ask",
    text: "今天呢",
  });
  assert.doesNotMatch((await turn(WORLD)).prompt, /上次的草图/);
  f.advance(1);
  const fresh = add("一起上色");
  assert.deepEqual(
    scene((await turn(WORLD)).prompt).people[0].items.map((x) => x.id),
    [fresh.id],
  );
  move(fish, "hall");
  move(fish, "garden");
  assert.match((await turn(WORLD)).prompt, /上次的草图/);
  runtime.contexts.retire(fish, WORLD, "fixture");
  assert.match((await turn(WORLD)).prompt, /小蓝/);
});

test("one unavailable world source and a stale namesake do not block other memories or actions", async (t) => {
  const f = continuity(t);
  const { world, turn, memory, runtime } = f;
  const source = f.incoming("私人原文");
  const saved = { writtenIn: chat, now: runtime.now() };
  const promise = memory.identity.savePersonItem(
    {
      personId,
      kind: "promise",
      body: "留一张椅子",
      evidence: [source.id],
    },
    saved,
  );
  const missing = memory.append({
    kind: "gaia.heard",
    dedupe: "old-event",
    origin: "gaia",
    conversation: WORLD,
    body: "失效的旧话",
    payload: { worldId: "former", generation: "former", eventSeq: 1 },
  });
  memory.identity.savePersonItem(
    {
      personId,
      kind: "shared",
      body: "过期的世界引用",
      evidence: [missing.id],
    },
    saved,
  );
  world.bindAvatar(other, "replacement");
  const opening = await turn(WORLD, async ({ callTool }) => {
    assert.match(
      (await callTool("memory_read", { id: source.id })).chunk,
      /私人原文/,
    );
    assert.equal(
      (
        await callTool("gaia_say", {
          requestId: "after-recall",
          text: "来画画吧",
        })
      ).status,
      "succeeded",
    );
    const view = await callTool("gaia_observe", {});
    for (const action of ["activity.create", "move"]) {
      const options = (
        action === "move" ? await callTool("gaia_observe", {}) : view
      ).availableActions;
      const step = options.find(
        (x) =>
          x.action === action && (action !== "move" || x.target === "hall"),
      );
      assert.ok(step);
      assert.equal(
        (
          await callTool("gaia_act", {
            ...step,
            requestId: "after-reading-" + action,
          })
        ).status,
        "succeeded",
      );
    }
  });
  const { people } = scene(opening.prompt);
  assert.deepEqual(
    people.map((x) => x.agentId),
    [dragon],
  );
  assert.equal(people[0].card, undefined);
  assert.deepEqual(
    people[0].items.map((x) => x.id),
    [promise.id],
  );
  assert.doesNotMatch(opening.prompt, /过期的世界引用|私人原文/);
  assert.equal(world.residentPresence(fish).placeId, "hall");
  assert.doesNotMatch((await turn(chat)).prompt, /过期的世界引用/);
});

test("the world cap favors a speaker and an open promise without marking omitted history seen", async (t) => {
  const f = continuity(t, undefined, 4);
  const { memory, world, runtime, turn } = f;
  const evidence = [f.incoming("见面").id];
  const where = { writtenIn: chat, now: runtime.now() };
  const extra = "agent-3";
  for (const [i, kind] of ["shared", "promise", "boundary"].entries())
    memory.identity.savePersonItem(
      { personId: String(10001 + i), kind, body: "记录" + i, evidence },
      where,
    );
  memory.identity.savePersonCard(
    { personId, call: "旅人", body: "随身带着画册", evidence },
    where,
  );
  world.publishResidentSpeech(world.residentPresence(extra), {
    requestId: "first",
    text: "在这里",
  });
  const input = scene((await turn(WORLD)).prompt);
  assert.deepEqual(
    input.people.map((p) => p.agentId),
    [extra, other],
  );
  assert.equal(memory.state(WORLD).personCardsShown[personId], undefined);
  assert.equal(Object.keys(memory.state(WORLD).personItemsShown).length, 2);
  world.publishResidentSpeech(world.residentPresence(dragon), {
    requestId: "second",
    text: "我也在",
  });
  const second = await turn(WORLD);
  assert.doesNotMatch(second.prompt, /随身带着画册|记录0/);
  f.move(dragon, "hall");
  f.move(dragon, "garden");
  const third = await turn(WORLD);
  assert.match(third.prompt, /随身带着画册/);
  assert.match(third.prompt, /记录0/);
});
