import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { WORLD } from "../src/core/world-scope.mjs";
import {
  createGaiaCheckpoint,
  restoreGaiaCheckpoint,
} from "../src/gaia/checkpoint.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import {
  ADMIN_ROOM,
  PORCH,
  administratorSpeechQq,
} from "../src/gaia/resident-signals.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import {
  continuity,
  dragon,
  fish,
  message,
  other,
  recent,
  rejectOpening,
  scene,
} from "./fixtures/gaia-continuity.mjs";

const owner = "30000";
const chat = "private:" + owner;
const question = "画完了吗？";
const answer = "画好啦，取名叫《风声》。";

function setup(t) {
  const f = continuity(t, (cfg) => {
    cfg.desktopHome.enabled = true;
    cfg.desktopHome.administratorQq = owner;
    for (const a of cfg.agents) {
      a.ownerIds = [owner];
      a.tools.push("world_dialogue_read", "gaia_observe");
      a.allow.users.push("10002", "30001");
      a.behavior.elsewhere.enabled = true;
    }
  });
  const host = f.runtime.desktopVisits;
  const ask = (text = question, requestId = randomUUID()) =>
    host.publishAstralMessage({
      placeId: "garden",
      requestId,
      text,
      mentions: [fish, dragon],
    }).worldReceipt;
  return { ...f, host, ask };
}

function desktop(f, ...ids) {
  const client = randomUUID();
  const command = (action, data, options) =>
    f.host.command({ client, action, data }, options);
  const sync = () => command("sync", true, { worldDoorProtocol: 1 }).worldDoor;
  const { connectionId, version } = sync();
  command("door-mode", { connectionId, version, mode: "always" });
  // Each simulated turn advances the clock. Keep the native client online.
  const turn = f.turn;
  f.turn = (...args) => {
    sync();
    return turn(...args);
  };
  for (const id of ids) {
    f.move(id, PORCH);
    const requestId = randomUUID();
    f.host.worldDoor.request(id, { requestId, kind: "enter" });
    const admitted = command("world-door-confirm", {
      requestId,
      connectionId,
      version: sync().version,
    });
    assert.equal(admitted.worldReceipt.status, "admitted");
  }
  return (text = question, requestId = randomUUID()) =>
    f.host.sendWorldMessage({ requestId, text, connectionId });
}

const person = (prompt) => scene(prompt).people?.find((p) => p.administrator);
const worldClues = (prompt) => recent(prompt).filter((x) => x.where === WORLD);
const say = (callTool, text = answer) =>
  callTool("gaia_say", { requestId: randomUUID(), text });

function noPublicLink(f, receipt) {
  const { placeId, requestId, eventSeq } = receipt;
  const status = f.world.administratorSpeechStatus(requestId);
  assert.deepEqual(status, receipt);
  const messages = f.world.placeChat(placeId, { limit: 20 }).messages;
  const events = f.world.events(eventSeq - 1, 1);
  assert.equal(
    messages.some((x) => x.eventSeq === eventSeq),
    true,
  );
  assert.doesNotMatch(
    JSON.stringify([receipt, status, messages, events]),
    /administratorQq|"30000"/,
  );
}

test("the person speaking now keeps their QQ continuation when two silent residents have notes", async (t) => {
  const f = setup(t);
  for (const peer of ["10001", "10002"]) {
    const note = f.incoming("画好后一起看看", peer);
    await f.turn("private:" + peer, ({ callTool }) =>
      callTool("person_item", {
        kind: "shared",
        body: "一起看画",
        personId: peer,
        evidence: [note.id],
      }),
    );
  }
  const chatNote = message(f, "那张画呢？", chat, {}, owner);
  await f.turn(chat, ({ callTool }) =>
    callTool("qq_mark_read", { throughSeq: chatNote.seq }),
  );
  f.ask();
  const { prompt } = await f.turn(WORLD);
  const { heard, people } = scene(prompt);
  assert.ok(heard.some((x) => x.speaker.administrator));
  assert.equal(people.length, 2);
  assert.equal(person(prompt)?.recent?.continuation.id, chatNote.id);
  assert.ok(
    people.some((p) => p.items?.some((item) => item.kind === "shared")),
  );
});

for (const placeId of ["garden", ADMIN_ROOM]) {
  test(
    placeId +
      " carries my own submitted question and same-turn speech back to QQ once",
    async (t) => {
      const f = setup(t);
      const ask = placeId === ADMIN_ROOM ? desktop(f, fish, dragon) : f.ask;
      if (placeId === "garden") f.move(other, PORCH);
      const chatNote = message(f, "想看那幅画", chat, {}, owner);
      await f.turn(chat, ({ callTool }) =>
        callTool("qq_mark_read", { throughSeq: chatNote.seq }),
      );
      const questionReceipt = ask();
      noPublicLink(f, questionReceipt);
      assert.equal(questionReceipt.placeId, placeId);
      assert.deepEqual(worldClues((await f.turn(chat)).prompt), []);
      const answers = new Map();
      for (const id of [fish, dragon]) {
        await f.turn(
          WORLD,
          async ({ prompt, callTool }) => {
            const { heard, people } = scene(prompt);
            assert.ok(people.length <= 2);
            assert.ok(
              heard.some((x) => x.text === question && x.speaker.administrator),
            );
            const human = person(prompt);
            assert.equal(human.personId, owner);
            assert.equal(human.agentId, undefined);
            assert.equal(human.present, undefined);
            assert.equal(
              human.recent?.continuation.id,
              id === fish ? chatNote.id : undefined,
            );
            assert.deepEqual(f.host.native.unified.list(id), []);
            await assert.rejects(
              callTool("desktop_native_control", {
                type: "observe",
                grantId: randomUUID(),
              }),
              /DESKTOP_VISIT_UNAVAILABLE|GAIA_WORLD_PRIVATE_UNAVAILABLE|TOOL_NOT_ALLOWED/,
            );
            answers.set(
              id,
              await say(callTool, id === fish ? answer : "像是春风。"),
            );
          },
          id,
        );
        assert.equal(
          f.store.bind(id).state(WORLD).worldEncounters?.[owner],
          undefined,
        );
      }
      const absent = await f.turn(WORLD, undefined, other);
      assert.equal(person(absent.prompt), undefined);
      assert.equal(
        scene(absent.prompt).heard.some((x) => x.text === question),
        false,
      );
      assert.deepEqual(
        worldClues((await f.turn(chat, undefined, other)).prompt),
        [],
      );
      message(f, "刚才为什么叫这个名字？", chat, {}, owner);
      const questions = [];
      for (const id of [fish, dragon]) {
        const spoken = answers.get(id);
        await f.turn(
          chat,
          async ({ prompt, tools, callTool }) => {
            const [clue] = worldClues(prompt);
            assert.equal(clue.personId, owner);
            assert.equal(clue.kind, "gaia.heard");
            assert.equal(clue.alsoSpoke.id, spoken.recordId);
            assert.equal(clue.dialogue.beforeSeq, spoken.eventSeq + 1);
            assert.match(prompt, /当轮你也说过/);
            assert.ok(!prompt.includes(answer));
            const { tool, ...query } = clue.dialogue;
            const discovered = tools.find((x) => x.name === tool);
            assert.match(discovered.description, /alsoSpoke/);
            assert.ok(discovered.inputSchema.properties.beforeSeq);
            const page = await callTool(tool, query);
            const own = id === fish ? answer : "像是春风。";
            assert.deepEqual(
              page.items.map((x) => x.text),
              id === fish ? [question, answer] : [question, answer, own],
            );
            questions.push(clue.continuation.id);
            for (const [ref, text] of [
              [clue.continuation, question],
              [clue.alsoSpoke, own],
            ]) {
              const read = await callTool(ref.tool, { id: ref.id });
              assert.equal(JSON.parse(read.chunk).body, text);
            }
            assert.equal(clue.to, undefined);
            if (id === fish) assert.match(prompt, /刚才为什么叫这个名字/);
          },
          id,
        );
        assert.deepEqual(
          worldClues((await f.turn(chat, undefined, id)).prompt),
          [],
        );
      }
      assert.notEqual(questions[0], questions[1]);
      assert.equal(f.calls.length, 10);
      assert.deepEqual(
        ask(question, questionReceipt.requestId),
        questionReceipt,
      );
      if (placeId === "garden")
        await checkRestoredPair(f, questionReceipt, answers.get(fish));
    },
  );
}

async function checkRestoredPair(f, questionReceipt, spoken) {
  const source = join(f.root, "cut"),
    destination = join(f.root, "restored");
  await createGaiaCheckpoint({
    world: join(f.root, "gaia", "gaia.sqlite"),
    memory: join(f.root, "memory.sqlite"),
    destination: source,
  });
  await restoreGaiaCheckpoint({ source, destination });
  const world = new WorldKernel(join(destination, "gaia.sqlite"));
  const store = new MemoryStore(join(destination, "memory.sqlite"));
  try {
    assert.equal(
      administratorSpeechQq(world.db, questionReceipt.eventSeq),
      owner,
    );
    assert.deepEqual(
      world.administratorSpeechStatus(questionReceipt.requestId),
      questionReceipt,
    );
    const { turnId } = store.db
      .prepare(
        "SELECT json_extract(payload,'$.turnId') AS turnId FROM events WHERE agent_id=? AND kind='gaia.heard' AND sender_id='@administrator'",
      )
      .get(fish);
    assert.equal(
      store.bind(fish).identity.get("model_turns", turnId).worldSpeech.eventSeq,
      spoken.eventSeq,
    );
  } finally {
    store.close();
    world.close();
  }
}

test("being online never counts as listening, a later submitted owner's reply can settle the chosen promise", async (t) => {
  const f = setup(t);
  const ask = desktop(f, fish);
  const origin = message(f, "起个名字", chat, {}, owner);
  let item;
  await f.turn(chat, async ({ callTool }) => {
    item = await callTool("person_item", {
      personId: owner,
      kind: "promise",
      body: "想好名字告诉你",
      evidence: [origin.id],
    });
  });
  const done = (source) => ({
    personId: owner,
    id: item.id,
    expectedRevision: 1,
    status: "done",
    outcome: "说好了",
    evidence: [source],
  });
  await f.turn(WORLD, async ({ callTool, tools, prompt }) => {
    assert.equal(person(prompt), undefined);
    assert.match(
      tools.find((x) => x.name === "person_item").description,
      /在线不算/,
    );
    const spoken = await say(callTool);
    await assert.rejects(
      callTool("person_item", done(spoken.recordId)),
      /PERSON_ITEM_CLOSE_NEEDS_MESSAGE/,
    );
  });
  assert.deepEqual(worldClues((await f.turn(chat)).prompt), []);
  const heard = ask("我听见啦，就叫风声。");
  await f.turn(WORLD, async ({ callTool, prompt }) => {
    const ref = scene(prompt).heard.find(
      (x) => x.eventSeq === heard.eventSeq,
    ).sourceId;
    const closed = await callTool("person_item", done(ref));
    assert.equal(closed.status, "done");
    assert.ok(!closed.evidence.includes(ref));
    assert.ok((await say(callTool, "我去题字。")).recordId);
  });
});

test("silence and a later turn never borrow a reply, including after a receipt replay", async (t) => {
  const f = setup(t);
  const asked = f.ask();
  await f.turn(WORLD);
  await f.turn(WORLD, async ({ callTool }) => say(callTool, "另一件事。"));
  assert.deepEqual(f.ask(question, asked.requestId), asked);
  await f.turn(chat, async ({ prompt, callTool }) => {
    const [clue] = worldClues(prompt);
    assert.equal(clue.alsoSpoke, undefined);
    assert.equal(clue.dialogue.beforeSeq, asked.eventSeq + 1);
    const { tool, ...query } = clue.dialogue;
    assert.deepEqual(
      (await callTool(tool, query)).items.map((x) => x.text),
      [question],
    );
  });
});

test("old, unbound and rebound receipts never pick up a new identity from a replay or ownerIds", async (t) => {
  const f = setup(t);
  const home = f.runtime.config.desktopHome;
  delete home.administratorQq;
  const unbound = f.host.publishAstralMessage({
    requestId: "old",
    placeId: "garden",
    text: question,
    administratorQq: owner,
    mentions: [fish],
  }).worldReceipt;
  assert.equal(administratorSpeechQq(f.world.db, unbound.eventSeq), null);
  home.administratorQq = owner;
  const first = f.ask("新问题");
  home.administratorQq = "30001";
  assert.deepEqual(f.ask("新问题", first.requestId), first);
  assert.equal(administratorSpeechQq(f.world.db, first.eventSeq), owner);
  noPublicLink(f, first);
  assert.deepEqual(
    f.host.publishAstralMessage({
      requestId: "old",
      placeId: "garden",
      text: question,
      mentions: [fish],
    }).worldReceipt,
    unbound,
  );
  assert.equal(administratorSpeechQq(f.world.db, unbound.eventSeq), null);
  await f.turn(WORLD, async ({ prompt, callTool }) => {
    assert.equal(person(prompt), undefined);
    assert.deepEqual(
      scene(prompt).heard.map((x) => x.text),
      [question, "新问题"],
    );
    assert.ok((await say(callTool)).recordId);
  });
  for (const convo of [chat, "private:30001"])
    assert.deepEqual(worldClues((await f.turn(convo)).prompt), []);
});

test("unsubmitted input is retried, recovered older speech does not acquire the new turn", async (t) => {
  const f = setup(t);
  const past = f.ask("上次的风景呢？");
  const { generation } = f.world.residentPresence(fish);
  for (const state of ["submitting", "presented"])
    assert.equal(
      f.world.markResidentSignals(fish, generation, [past.eventSeq], state),
      1,
    );
  const current = f.ask();
  const preview = await rejectOpening(f, WORLD, owner);
  assert.equal(person(preview).personId, owner);
  const heardTurns = () =>
    f.memory.db
      .prepare(
        "SELECT json_extract(payload,'$.eventSeq') AS seq, json_extract(payload,'$.turnId') AS turnId FROM events WHERE agent_id=? AND kind='gaia.heard' ORDER BY seq",
      )
      .all(fish)
      .map(({ seq, turnId }) => [seq, turnId]);
  assert.deepEqual(heardTurns(), [[past.eventSeq, null]]);
  await f.turn(WORLD, async ({ callTool, prompt }) => {
    assert.equal(person(prompt).personId, owner);
    await say(callTool);
  });
  assert.deepEqual(heardTurns(), [
    [past.eventSeq, null],
    [current.eventSeq, f.memory.state(WORLD).lastTurnId],
  ]);
  const expected = worldClues(await rejectOpening(f, chat, owner));
  assert.ok(expected[0].alsoSpoke);
  assert.deepEqual(worldClues((await f.turn(chat)).prompt), expected);
});

test("a different publication in the transcript leaves just the original question", async (t) => {
  const f = setup(t);
  const asked = f.ask();
  await f.turn(WORLD, ({ callTool }) => say(callTool));
  const original = f.memory.identity.get(
    "model_turns",
    f.memory.state(WORLD).lastTurnId,
  );
  await f.turn(WORLD, ({ callTool }) => say(callTool, "隔了一阵才说的"));
  const later = f.memory.identity.get(
    "model_turns",
    f.memory.state(WORLD).lastTurnId,
  );
  f.memory.identity.put("model_turns", {
    ...original,
    worldSpeech: later.worldSpeech,
  });
  await f.turn(chat, async ({ prompt, callTool }) => {
    const [clue] = worldClues(prompt);
    assert.equal(clue.dialogue.beforeSeq, asked.eventSeq + 1);
    assert.equal(clue.alsoSpoke, undefined);
    assert.equal(
      JSON.parse(
        (await callTool("memory_read", { id: clue.continuation.id })).chunk,
      ).body,
      question,
    );
  });
});
