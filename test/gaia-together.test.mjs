import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SessionPreparationFailure } from "../src/backends/turn-failure.mjs";
import { interactionEvents } from "../src/core/closeness.mjs";
import { elsewhereForTurn } from "../src/core/elsewhere.mjs";
import { WORLD } from "../src/core/world-scope.mjs";
import { installWorldPack } from "../src/gaia/world-packs.mjs";
import { scopedCatalog } from "../src/tools/catalog.mjs";
import { context, raw, settle } from "./helpers.mjs";
import {
  chat,
  continuity,
  dragon,
  fish,
  other,
  personId,
  scene,
} from "./fixtures/gaia-continuity.mjs";

const sixHours = 6 * 3600_000;

function setup(t) {
  return continuity(t, (cfg) => {
    for (const a of cfg.agents) {
      a.tools.push("world_dialogue_read", "gaia_observe", "gaia_action_status");
      a.allow.users.push("10000", "10002");
      a.behavior.elsewhere = {
        ...a.behavior.elsewhere,
        enabled: true,
        windowMs: sixHours,
      };
    }
  });
}

function message(f, body, conversation = chat, payload = {}) {
  const row = f.memory.append({
    dedupe: randomUUID(),
    connectionId: "qq-0",
    conversation,
    kind: "message.received",
    direction: "in",
    senderId: personId,
    body,
    occurredAt: new Date(f.runtime.now()).toISOString(),
    payload: { trustedInput: true, ...payload },
  });
  f.memory.setState(conversation, {
    ...f.memory.state(conversation),
    lastReceivedSeq: row.seq,
  });
  return row;
}

function recent(prompt) {
  const line = prompt.split("\n").find((x) => x.startsWith("别处近况（"));
  return line
    ? (JSON.parse(line.slice(line.indexOf("）：") + 2)).items ?? [])
    : [];
}

function opening(memory, conversation) {
  return memory.identity.get(
    "model_turns",
    memory.state(conversation).lastTurnId,
  );
}

function say(f, text, speaker = dragon) {
  return f.turn(
    WORLD,
    async ({ callTool }) => {
      assert.equal(
        (await callTool("gaia_say", { requestId: randomUUID(), text })).status,
        "succeeded",
      );
    },
    speaker,
  );
}

test("QQ resumes just the bound speaker's presented conversation once, with a readable clue and no implied addressee", async (t) => {
  const f = setup(t);
  const { memory, turn, runtime } = f;
  const words = "架子上的风铃响了";
  await say(f, words);
  assert.deepEqual(recent((await turn(chat)).prompt), []);
  const session = memory.state(chat).session.id;
  const { heard } = scene((await turn(WORLD)).prompt);
  assert.equal(heard.at(-1).text, words);
  assert.deepEqual(recent((await turn("private:10002")).prompt), []);
  const heardRecord = memory.db
    .prepare("SELECT id FROM events WHERE kind='gaia.heard' AND agent_id=?")
    .get(fish);
  const before = interactionEvents(memory, personId, runtime.now(), "10000");
  f.incoming("刚才那个呢");
  await turn(chat, async ({ prompt, callTool, tools }) => {
    const [clue] = recent(prompt);
    assert.equal(clue?.kind, "gaia.heard");
    assert.equal(clue.where, WORLD);
    assert.equal(clue.placeId, "garden");
    assert.equal(clue.personId, personId);
    assert.equal(clue.lastAt, new Date(heard.at(-1).wallMs).toISOString());
    assert.equal(clue.continuation.id, heardRecord.id);
    assert.equal(clue.lastFrom, undefined);
    assert.equal(clue.to, undefined);
    assert.ok(!prompt.includes(words));
    const names = ["world_dialogue_read", "memory_read", "person_item"];
    const catalog = scopedCatalog(
      runtime,
      runtime.running.get(fish + "|" + chat),
      { names },
    ).tools;
    for (const { name, description } of catalog) {
      assert.equal(description, tools.find((x) => x.name === name).description);
      assert.match(
        description,
        name === "world_dialogue_read"
          ? /dialogue.*beforeSeq/
          : /continuation\.id/,
      );
    }
    const { tool, ...query } = clue.dialogue;
    assert.equal(tool, "world_dialogue_read");
    const page = await callTool(tool, query);
    assert.equal(page.items.at(-1).text, words);
    assert.equal(
      JSON.parse(
        (await callTool(clue.continuation.tool, { id: clue.continuation.id }))
          .chunk,
      ).body,
      words,
    );
  });
  assert.deepEqual(before, []);
  assert.deepEqual(opening(memory, chat).elsewhere, [
    { personId, where: WORLD, id: heardRecord.id },
  ]);
  assert.deepEqual(recent((await turn(chat)).prompt), []);
  await say(f, "再听听看");
  await turn(WORLD);
  const [next] = recent((await turn(chat)).prompt);
  assert.equal(next.kind, "gaia.heard");
  assert.notEqual(next.continuation.id, heardRecord.id);
  assert.equal(memory.state(chat).session.id, session);
  assert.equal(
    interactionEvents(memory, personId, runtime.now(), "10000").length,
    1,
  );
});

test("only read QQ contact enters the actual meeting, without text, extra turns or advancing the chat", async (t) => {
  const f = setup(t);
  const { memory, turn, move, calls } = f;
  const msg = message(f, "只有私聊里出现的原话");
  const peer = (p) =>
    scene(p.prompt).people?.find((x) => x.personId === personId);
  assert.equal(peer(await turn(WORLD)).recent, undefined);
  await turn(chat, async ({ callTool }) =>
    callTool("qq_mark_read", { throughSeq: msg.seq }),
  );
  const cursor = memory.state(chat);
  assert.equal(cursor.readThroughSeq, msg.seq);
  f.incoming("更晚但还没看");
  move(dragon, "hall");
  move(dragon, "garden");
  const p = await turn(WORLD);
  const { recent: hint } = peer(p);
  assert.equal(hint?.where, "private");
  assert.equal(hint.fromPrivate, true);
  assert.equal(hint.continuation.id, msg.id);
  assert.doesNotMatch(p.prompt, /只有私聊里出现的原话|更晚但还没看/);
  assert.deepEqual(opening(memory, WORLD).elsewhere, [
    { personId, where: "private", id: msg.id },
  ]);
  assert.equal(memory.state(chat).readThroughSeq, cursor.readThroughSeq);
  assert.equal(memory.state(chat).feedThroughSeq, cursor.feedThroughSeq);
  assert.equal(memory.state(chat).session.id, cursor.session.id);
  move(fish, "hall");
  move(fish, "garden");
  assert.equal(peer(await turn(WORLD)).recent, undefined);
  assert.equal(calls.length, 4);
});

test("numbered gateway messages and recall notices leave the world opening usable", async (t) => {
  const f = setup(t);
  const { memory, runtime, turn } = f;
  const group = "group:20000";
  Object.assign(runtime.agent(fish).wake, {
    participation: 0,
    mentions: false,
    names: false,
  });
  const ingest = (id, extra = {}) =>
    runtime.ingest(
      "qq-0",
      raw(id, {
        time: runtime.now() / 1000,
        user_id: Number(personId),
        message: [
          { type: "at", data: { qq: "10000" } },
          { type: "text", data: { text: "聊过的地方" } },
        ],
        ...extra,
      }),
    );
  await ingest(41);
  await ingest(42);
  const [first, second] = memory.db
    .prepare(
      "SELECT id,seq FROM events WHERE agent_id=? AND kind='message.received' AND message_id IN ('41','42') ORDER BY seq",
    )
    .all(fish);
  await turn(group, async ({ callTool }) =>
    callTool("qq_mark_read", { throughSeq: second.seq }),
  );
  await ingest(42, { post_type: "notice", notice_type: "group_recall" });
  await turn(WORLD, async ({ prompt, callTool }) => {
    const peer = scene(prompt).people.find((p) => p.personId === personId);
    assert.equal(peer.recent.continuation.id, first.id);
    assert.doesNotMatch(prompt, /聊过的地方/);
    assert.equal(
      (
        await callTool("gaia_say", {
          requestId: "garden",
          text: "去看看新叶子",
        })
      ).status,
      "succeeded",
    );
  });
  assert.equal(runtime.transports.get("qq-0").sent.length, 0);
});

async function build(f) {
  const { runtime, world } = f;
  installWorldPack(
    world,
    JSON.parse(
      readFileSync(
        new URL("../src/gaia/packs/flower-stand.json", import.meta.url),
      ),
    ),
  );
  const roles = [fish, dragon, other].map((id) => context(runtime, id));
  async function act(i, data) {
    const r = await runtime.callTool(roles[i], "gaia_act", {
      requestId: randomUUID(),
      ...data,
    });
    assert.equal(r.status, "succeeded");
    return r;
  }
  for (const i of [0, 1])
    await act(i, {
      action: "materials.claim",
      packId: "flower-stand",
      version: 1,
    });
  const draft = await act(1, {
    action: "construct.design",
    name: "晚风展架",
    purpose: "挂大家的画",
    templateRevision: 3,
    at: [5, 4],
  });
  const offer = (target) => ({
    action: "construct.sponsor",
    wood: 1,
    durationMs: 30000,
    target,
  });
  const first = await act(0, offer(draft.target));
  const second = await act(1, offer(first.target));
  const vote = (p) => ({
    action: "construct.vote",
    target: p.target,
    expectedVersion: p.version,
    vote: "yes",
  });
  const approved = await act(2, vote(await act(1, vote(second))));
  assert.equal(approved.result, "adopted");
  const row = world.db
    .prepare("SELECT seq,payload FROM events WHERE type='creation.shelf.built'")
    .get();
  assert.ok(row);
  const records = (id) =>
    f.store
      .bind(id)
      .db.prepare(
        "SELECT id,observed_at,payload FROM events WHERE agent_id=? AND kind='gaia.experience' AND json_extract(payload,'$.societyFact.seq')=?",
      )
      .all(id, row.seq)
      .map(({ id, observed_at, payload }) => ({
        id,
        observed_at,
        ...JSON.parse(payload),
      }));
  const receive = async (id) => {
    await f.turn(
      WORLD,
      async ({ callTool }) => {
        const page = await callTool("gaia_observe", { history: {} });
        assert.ok(page.events.some((e) => e.seq === row.seq));
      },
      id,
    );
    assert.equal(records(id).length, 1);
    return records(id)[0];
  };
  return { row, receive, records };
}

test("only the two residents who paid wood remember contributing, after each receives the built fact", async (t) => {
  const f = setup(t);
  const { turn, world } = f;
  const { row, receive, records } = await build(f);
  const ref = (agentId) => ({
    agentId,
    generation: world.residentPresence(agentId).generation,
  });
  assert.deepEqual(records(fish), []);
  assert.deepEqual(recent((await turn(chat)).prompt), []);
  const mine = await receive(fish);
  assert.deepEqual(mine.coActors, [ref(dragon)]);
  assert.deepEqual(JSON.parse(row.payload).donors, [ref(fish), ref(dragon)]);
  assert.equal(world.events(row.seq - 1, 1)[0].payload.donors, undefined);
  assert.deepEqual(records(dragon), []);
  assert.deepEqual(await receive(fish), mine);
  const [hint] = recent((await turn(chat)).prompt);
  assert.equal(hint.kind, "creation.shelf.built");
  assert.equal(hint.where, "@gaia");
  assert.equal(hint.lastAt, mine.observed_at);
  assert.equal(hint.continuation.id, mine.id);
  assert.match(hint.note, /一起.*木料/);
  assert.doesNotMatch(hint.note, /开心|第一次/);
  assert.deepEqual(recent((await turn(chat)).prompt), []);
  assert.deepEqual(recent((await turn("private:10002")).prompt), []);
  assert.equal((await receive(other)).coActors, undefined);
  assert.deepEqual(
    recent((await turn("private:10000", undefined, other)).prompt),
    [],
  );
  const theirs = await receive(dragon);
  assert.deepEqual(theirs.coActors, [ref(fish)]);
  assert.notEqual(mine.id, theirs.id);
  assert.equal(mine.societyFact.rootSeq, theirs.societyFact.rootSeq);
  assert.equal(
    recent((await turn("private:10000", undefined, dragon)).prompt)[0]
      .continuation.id,
    theirs.id,
  );
});

async function rejectOpening(f, conversation) {
  const adapter = f.runtime.backendConnections.adapter(f.runtime.agent(fish));
  const run = adapter.run;
  let preview;
  adapter.run = async (p) => {
    await p.beforeInputSubmitted?.();
    preview = p.prompt + (p.appendPrompt?.() ?? "");
    throw new SessionPreparationFailure(Error("fixture-preview"));
  };
  try {
    if (conversation === WORLD) {
      f.runtime.worldResidents.wake(fish, { kind: "fixture" });
      f.runtime.worldResidents.tick();
      await settle(f.runtime);
    } else await f.runtime.wake(fish, conversation);
  } finally {
    adapter.run = run;
  }
  assert.equal(opening(f.memory, conversation).elsewhere, undefined);
  assert.ok(!f.memory.state(conversation).elsewhereShown?.[personId]);
  return preview;
}

test("a speaker can pick up a garden remark in QQ before anyone hears it, once per session", async (t) => {
  const f = setup(t);
  const { turn, memory, move, world, runtime } = f;
  const words = { requestId: "blue", text: "蓝色那张我留着了" };
  await turn(chat);
  const session = memory.state(chat).session.id;
  move(other, "hall");
  let receipt;
  await turn(WORLD, async ({ callTool }) => {
    receipt = await callTool("gaia_say", words);
  });
  const { recordId, eventSeq } = receipt;
  const published = runtime.now();
  move(other, "garden");
  move(dragon, "hall");
  assert.deepEqual(recent((await turn("private:10002")).prompt), []);
  const theirChat = "private:10000";
  assert.deepEqual(
    recent((await turn(theirChat, undefined, dragon)).prompt),
    [],
  );
  f.incoming("刚才哪一张？");
  const preview = recent(await rejectOpening(f, chat));
  assert.equal(preview.length, 1);
  await turn(chat, async ({ prompt, callTool, tools }) => {
    assert.deepEqual(recent(prompt), preview);
    assert.match(
      tools.find((x) => x.name === "memory_read").description,
      /发表时的听众/,
    );
    const [clue] = preview;
    assert.equal(clue.kind, "gaia.spoke");
    assert.equal(clue.personId, personId);
    assert.equal(clue.lastAt, new Date(published).toISOString());
    assert.equal(clue.continuation.id, recordId);
    assert.equal(clue.to, undefined);
    assert.match(prompt, /发表时的听众/);
    assert.ok(!prompt.includes(words.text));
    const { tool, ...args } = clue.dialogue;
    assert.deepEqual(args, { placeId: "garden", beforeSeq: eventSeq + 1 });
    const page = await callTool(tool, args);
    assert.equal(page.items.at(-1).mine, true);
    assert.equal(page.items.at(-1).text, words.text);
    assert.equal(
      JSON.parse(
        (await callTool(clue.continuation.tool, { id: recordId })).chunk,
      ).body,
      words.text,
    );
  });
  assert.deepEqual(opening(memory, chat).elsewhere, [
    { personId, where: WORLD, id: recordId },
  ]);
  assert.equal(
    world.db
      .prepare(
        "SELECT state FROM resident_signals WHERE event_seq=? AND listener_agent=?",
      )
      .get(eventSeq, dragon).state,
    "pending",
  );
  await turn(WORLD, undefined, dragon);
  const [heard] = recent((await turn(theirChat, undefined, dragon)).prompt);
  assert.equal(heard.kind, "gaia.heard");
  assert.notEqual(heard.continuation.id, recordId);
  await turn(WORLD, async ({ callTool }) =>
    assert.deepEqual(await callTool("gaia_say", words), receipt),
  );
  for (let i = 0; i < 5; i++)
    assert.deepEqual(recent((await turn(chat)).prompt), []);
  assert.equal(memory.state(chat).session.id, session);
  assert.equal(runtime.transports.get("qq-0").sent.length, 0);
});

test("one shared publication points only to people selected in this QQ opening", async (t) => {
  const f = setup(t);
  const group = "group:20000";
  await say(f, "薄荷长高了", fish);
  const mention = { segments: [{ type: "at", data: { qq: "10002" } }] };
  message(f, "看看花园", group, mention);
  const clues = recent((await f.turn(group)).prompt);
  assert.equal(clues.length, 1);
  assert.deepEqual(clues[0].personIds, [personId, "10002"]);
  const id = clues[0].continuation.id;
  assert.deepEqual(
    opening(f.memory, group).elsewhere,
    [personId, "10002"].map((personId) => ({ personId, where: WORLD, id })),
  );
  assert.deepEqual(recent((await f.turn(group)).prompt), []);
  assert.equal(recent((await f.turn(chat)).prompt)[0].personId, personId);
  assert.equal(f.memory.state(chat).elsewhereShown["10002"], undefined);
  f.world.bindAvatar(other, "replacement");
  assert.deepEqual(recent((await f.turn("private:10002")).prompt), []);
});

test("QQ contacts keep their own histories when the last post mentions both people", async (t) => {
  const f = setup(t);
  const group = "group:20001";
  const at = (qq) => ({ type: "at", data: { qq } });
  const first = message(f, "来看看", group, { segments: [at("10000")] });
  f.memory.setState(group, {
    ...f.memory.state(group),
    readThroughSeq: first.seq,
  });
  const requestId = "both";
  f.memory.reserveDelivery(requestId, group, { kind: "fixture" });
  f.memory.completeDelivery(requestId, "sent", "74");
  const last = f.memory.append({
    dedupe: requestId,
    conversation: group,
    kind: "message.sent",
    direction: "out",
    status: "confirmed",
    messageId: "74",
    occurredAt: new Date(f.runtime.now()).toISOString(),
    payload: { requestId, segments: [at(personId), at("10002")] },
  });
  message(f, "还记得吗", "group:20000", { segments: [at("10002")] });
  const clues = recent((await f.turn("group:20000")).prompt);
  assert.deepEqual(
    clues.map((x) => [x.personId, x.messages, x.startedBy, x.continuation.id]),
    [
      [personId, 2, "them", last.id],
      ["10002", 1, "you", last.id],
    ],
  );
});

test("a shared item covers only its own listener, and a changed archive cannot stand in for a publication", async (t) => {
  const f = setup(t);
  const group = "group:20000";
  let id;
  await f.turn(WORLD, async ({ callTool }) => {
    const speech = await callTool("gaia_say", {
      requestId: "seed",
      text: "留了一包种子",
    });
    id = speech.recordId;
    await callTool("person_item", {
      personId,
      kind: "shared",
      body: "一起留种",
      evidence: [id],
    });
  });
  const mention = {
    segments: [{ type: "at", data: { qq: "10002" } }],
  };
  message(f, "那包种子", group, mention);
  const first = await f.turn(group);
  assert.match(first.prompt, /一起留种/);
  assert.deepEqual(recent(first.prompt), []);
  assert.deepEqual(f.memory.state(group).elsewhereShown, { [personId]: id });
  message(f, "你也记得吗", group, mention);
  const [clue] = recent((await f.turn(group)).prompt);
  assert.equal(clue.personId, "10002");
  assert.equal(clue.continuation.id, id);
  f.memory.db
    .prepare("UPDATE events SET body='另一句话' WHERE agent_id=? AND id=?")
    .run(fish, id);
  assert.deepEqual(recent((await f.turn("private:10002")).prompt), []);
  await say(f, "接着去种花", fish);
});

test("a rejected opening consumes neither the QQ nor the garden clue", async (t) => {
  const f = setup(t);
  const msg = message(f, "别处的原话");
  await f.turn(chat, async ({ callTool }) =>
    callTool("qq_mark_read", { throughSeq: msg.seq }),
  );
  const hint = (p) => scene(p).people[0].recent.continuation.id;
  assert.equal(hint(await rejectOpening(f, WORLD)), msg.id);
  assert.equal(hint((await f.turn(WORLD)).prompt), msg.id);
  await say(f, "等一会儿");
  await f.turn(WORLD);
  const offered = recent(await rejectOpening(f, chat));
  assert.equal(offered.length, 1);
  assert.deepEqual(recent((await f.turn(chat)).prompt), offered);
  assert.deepEqual(recent((await f.turn(chat)).prompt), []);
});

test("an item occupying the same source suppresses the short clue across both long sessions", async (t) => {
  const f = setup(t);
  const msg = message(f, "给第一张画取个名字");
  await f.turn(chat, async ({ callTool }) => {
    await callTool("qq_mark_read", { throughSeq: msg.seq });
    await callTool("person_item", {
      kind: "promise",
      body: "帮她给画起名",
      personId,
      evidence: [msg.id],
    });
  });
  await say(f, "那串铃铛就叫晚风吧");
  await f.turn(WORLD, async ({ prompt, callTool }) => {
    const { people, heard } = scene(prompt);
    const peer = people.find((p) => p.personId === personId);
    assert.equal(peer.items[0].body, "帮她给画起名");
    assert.equal(peer.recent, undefined);
    await callTool("person_item", {
      kind: "shared",
      body: "我们把铃铛叫作晚风",
      personId,
      evidence: [heard.at(-1).sourceId],
    });
  });
  assert.equal(opening(f.memory, WORLD).elsewhere, undefined);
  const p = await f.turn(chat);
  assert.match(p.prompt, /我们把铃铛叫作晚风/);
  assert.deepEqual(recent(p.prompt), []);
  assert.equal(opening(f.memory, chat).elsewhere, undefined);
  assert.deepEqual(recent((await f.turn(chat)).prompt), []);
  f.move(fish, "hall");
  f.move(fish, "garden");
  assert.equal(scene((await f.turn(WORLD)).prompt).people[0].recent, undefined);
});

test("covering the newest speech keeps a different group encounter and advances to the speech only on submission", async (t) => {
  const f = setup(t);
  const group = "group:20000";
  const msg = message(f, "另一次直接来往", group, {
    segments: [{ type: "at", data: { qq: "10000" } }],
  });
  f.memory.setState(group, {
    ...f.memory.state(group),
    readThroughSeq: msg.seq,
  });
  await say(f, "我们一起挑了蓝色");
  let shared;
  await f.turn(WORLD, async ({ prompt, callTool }) => {
    shared = await callTool("person_item", {
      kind: "shared",
      personId,
      body: "一起选了蓝色",
      evidence: [scene(prompt).heard.at(-1).sourceId],
    });
  });
  const p = await f.turn(chat);
  assert.match(p.prompt, /一起选了蓝色/);
  assert.deepEqual(
    recent(p.prompt).map((x) => x.continuation.id),
    [msg.id],
  );
  assert.deepEqual(opening(f.memory, chat).elsewhere, [
    { personId, where: group, id: msg.id },
  ]);
  assert.equal(
    f.memory.state(chat).elsewhereShown[personId],
    shared.evidence[0],
  );
  assert.deepEqual(recent((await f.turn(chat)).prompt), []);
});

test("a later personal receipt for the same shelf root does not duplicate a shared memory", async (t) => {
  const f = setup(t);
  const { receive } = await build(f);
  const mine = await receive(fish);
  const related = f.memory.db
    .prepare(
      `SELECT id FROM events WHERE agent_id=? AND kind='gaia.experience'
 AND id<>? AND json_extract(payload,'$.societyFact.rootSeq')=?`,
    )
    .get(fish, mine.id, mine.societyFact.rootSeq);
  assert.ok(related);
  await f.turn(WORLD, async ({ callTool }) =>
    callTool("person_item", {
      kind: "shared",
      body: "一起筹划了一座展架",
      personId,
      evidence: [related.id],
    }),
  );
  const p = await f.turn(chat);
  assert.match(p.prompt, /一起筹划了一座展架/);
  assert.deepEqual(recent(p.prompt), []);
  assert.deepEqual(recent((await f.turn(chat)).prompt), []);
});

test("the shelf window begins when I learn about it, while my chosen shared version lasts for days", async (t) => {
  const f = setup(t);
  const { receive } = await build(f);
  f.advance(sixHours + 1);
  const mine = await receive(fish);
  const [hint] = recent((await f.turn(chat)).prompt);
  assert.equal(hint?.lastAt, mine.observed_at);
  f.runtime.contexts.retire(fish, chat, "fixture");
  f.advance(sixHours + 1);
  assert.deepEqual(recent((await f.turn(chat)).prompt), []);
  await f.turn(WORLD, async ({ callTool }) =>
    callTool("person_item", {
      kind: "shared",
      body: "我还想和她一起搭展架",
      personId,
      evidence: [mine.id],
    }),
  );
  f.runtime.agent(fish).behavior.elsewhere.enabled = false;
  f.advance(3 * 86400000);
  const p = await f.turn(chat);
  assert.match(p.prompt, /我还想和她一起搭展架/);
  assert.deepEqual(recent(p.prompt), []);
  assert.deepEqual(f.store.bind(dragon).identity.personItems("10000"), []);
});

test("an old shelf without donor data stays readable without inferring a contribution from membership", async (t) => {
  const f = setup(t);
  const { row, receive } = await build(f);
  f.world.db
    .prepare(
      "UPDATE events SET payload=json_remove(payload,'$.donors') WHERE seq=?",
    )
    .run(row.seq);
  const mine = await receive(fish);
  assert.equal(mine.coActors, undefined);
  await f.turn(chat, async ({ prompt, callTool }) => {
    assert.deepEqual(recent(prompt), []);
    assert.match(
      (await callTool("memory_read", { id: mine.id })).chunk,
      /creation.shelf.built/,
    );
  });
});

test("lost society evidence hides just that clue and its shared record, leaving ordinary action available", async (t) => {
  const f = setup(t);
  await say(f, "还有之前那段谈话");
  await f.turn(WORLD);
  const { row, receive } = await build(f);
  const mine = await receive(fish);
  await f.turn(WORLD, async ({ callTool }) =>
    callTool("person_item", {
      personId,
      kind: "shared",
      body: "只来自那条建成事件",
      evidence: [mine.id],
    }),
  );
  assert.equal(
    f.world.db
      .prepare("DELETE FROM society_event_members WHERE seq=? AND avatar=?")
      .run(row.seq, mine.observedAvatarId).changes,
    1,
  );
  await f.turn(chat, async ({ prompt, callTool }) => {
    assert.doesNotMatch(prompt, /只来自那条建成事件|一起出了木料/);
    assert.equal(recent(prompt)[0]?.kind, "gaia.heard");
    await assert.rejects(callTool("memory_read", { id: mine.id }));
    assert.equal(
      (await callTool("person_items", { personIds: [personId] })).people[0].open
        .length,
      0,
    );
  });
  await say(f, "要再走走吗", fish);
});

test("world clues share the existing cap, exclude group-only and desktop openings and never follow a replacement", async (t) => {
  const f = setup(t);
  const { runtime, memory, turn } = f;
  const group = "group:20000";
  for (const c of [group, "group:20001"]) {
    const msg = message(f, "之前的群聊", c, {
      segments: [{ type: "at", data: { qq: "10000" } }],
    });
    memory.setState(c, { ...memory.state(c), readThroughSeq: msg.seq });
  }
  await say(f, "花园里的话");
  await turn(WORLD);
  const options = {
    fresh: true,
    accountId: "10000",
    now: runtime.now(),
    personIds: [personId],
  };
  const read = (conversation, groupsOnly = false) =>
    elsewhereForTurn(runtime, { agentId: fish, conversation }, [], {
      ...options,
      groupsOnly,
    });
  const index = read(chat);
  assert.equal(index.items.length, 2);
  assert.equal(index.items[0].kind, "gaia.heard");
  assert.equal(index.items.filter((x) => x.kind).length, 1);
  assert.equal(index.more[personId], 1);
  assert.equal(index.items[0].dialogue, undefined);
  assert.deepEqual(
    read(group, true).items.map((x) => x.where),
    ["group:20001"],
  );
  assert.equal(
    read("@desktop").items.some((x) => x.kind === "gaia.heard"),
    false,
  );
  runtime.agent(fish).behavior.relationshipRecallGroups = ["20000"];
  message(f, "刚才那个呢", group);
  const pilot = await turn(group);
  assert.deepEqual(
    recent(pilot.prompt).map((x) => x.where),
    ["group:20001"],
  );
  assert.ok(!pilot.prompt.includes("花园里的话"));
  f.world.bindAvatar(dragon, "replacement");
  assert.equal(
    read(chat).items.some((x) => x.kind === "gaia.heard"),
    false,
  );
});

test("expired speech uses the original time even when presented late, and private contact obeys the same role window", async (t) => {
  const f = setup(t);
  const { runtime, turn } = f;
  runtime.agent(fish).behavior.elsewhere.windowMs = 600000;
  const msg = message(f, "我们晚点再聊");
  await turn(chat, async ({ callTool }) =>
    callTool("qq_mark_read", { throughSeq: msg.seq }),
  );
  await say(f, "过会儿见");
  f.advance(600001);
  const p = scene((await turn(WORLD)).prompt);
  assert.equal(p.heard.at(-1).text, "过会儿见");
  assert.equal(p.people[0].recent, undefined);
  assert.deepEqual(recent((await turn(chat)).prompt), []);
  runtime.agent(fish).behavior.elsewhere.windowMs = sixHours;
  assert.equal(recent((await turn(chat)).prompt)[0].kind, "gaia.heard");
  runtime.agent(fish).behavior.elsewhere.enabled = false;
  f.move(fish, "hall");
  f.move(fish, "garden");
  assert.equal(scene((await turn(WORLD)).prompt).people[0].recent, undefined);
  await say(f, "不显示新线索");
  await turn(WORLD);
  assert.deepEqual(recent((await turn(chat)).prompt), []);
});

test("a withdrawn or protected QQ source does not displace an authorized directed group contact", async (t) => {
  const f = setup(t);
  const group = "group:20000";
  const target = { segments: [{ type: "at", data: { qq: "10000" } }] };
  const valid = message(f, "有一次直接来往", group, target);
  message(f, "没有指向任何人", group);
  const protectedEvent = message(f, "受限内容", group, {
    ...target,
    protectedOperations: true,
  });
  f.memory.setState(group, {
    ...f.memory.state(group),
    readThroughSeq: protectedEvent.seq,
  });
  const gone = message(f, "这句话已撤回");
  f.memory.db
    .prepare("UPDATE events SET status='recalled' WHERE agent_id=? AND id=?")
    .run(fish, gone.id);
  f.memory.setState(chat, { readThroughSeq: gone.seq });
  await f.turn(WORLD, async ({ prompt, callTool }) => {
    const { recent: hint } = scene(prompt).people.find(
      (x) => x.personId === personId,
    );
    assert.equal(hint.where, group);
    assert.equal(hint.fromPrivate, undefined);
    assert.equal(hint.continuation.id, valid.id);
    assert.doesNotMatch(prompt, /受限内容|这句话已撤回|有一次直接来往/);
    const said = await callTool("gaia_say", {
      requestId: "normal",
      text: "我先去看看",
    });
    assert.equal(said.status, "succeeded");
  });
});

test("a fabricated co-actor cannot convert a voter into a wood donor", async (t) => {
  const f = setup(t);
  const { receive } = await build(f);
  const mine = await receive(fish);
  const forged = [
    { agentId: other, generation: f.world.residentPresence(other).generation },
  ];
  f.memory.db
    .prepare(
      "UPDATE events SET payload=json_set(payload,'$.coActors',json(?)) WHERE agent_id=? AND id=?",
    )
    .run(JSON.stringify(forged), fish, mine.id);
  assert.deepEqual(recent((await f.turn("private:10002")).prompt), []);
  assert.deepEqual(recent((await f.turn(chat)).prompt), []);
});

test("a donor can keep the QQ clue as their own shared memory and meet again in the garden days later", async (t) => {
  const f = setup(t);
  const { receive } = await build(f);
  const mine = await receive(fish);
  let shared;
  await f.turn(chat, async ({ callTool, prompt }) => {
    const [hint] = recent(prompt);
    const source = JSON.parse(
      (await callTool("memory_read", { id: hint.continuation.id })).chunk,
    );
    assert.deepEqual(source.payload.coActors, mine.coActors);
    shared = await callTool("person_item", {
      kind: "shared",
      personId,
      body: "和她一起给晚风展架出了木料",
      evidence: [hint.continuation.id],
    });
  });
  f.advance(3 * 86400000);
  f.move(fish, "hall");
  f.move(fish, "garden");
  const input = scene((await f.turn(WORLD)).prompt);
  const peer = input.people.find((x) => x.personId === personId);
  assert.equal(peer.items[0].id, shared.id);
  assert.equal(peer.items[0].fromPrivate, true);
  assert.equal(peer.recent, undefined);
  assert.deepEqual(f.store.bind(dragon).identity.personItems("10000"), []);
});
