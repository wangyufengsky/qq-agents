import { join } from "node:path";
import { createGaiaCheckpoint } from "../src/gaia/checkpoint.mjs";
import { SessionPreparationFailure } from "../src/backends/turn-failure.mjs";
import { context, sendReviewed } from "./helpers.mjs";
import { subjectMaterials } from "../src/core/subject-materials.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { WORLD } from "../src/core/world-scope.mjs";
import {
  listSessionTranscripts,
  sessionTranscript,
} from "../src/core/session-transcripts.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { freezeEvidence } from "../src/memory/evidence.mjs";
import { restoreExport } from "../src/memory/migrate.mjs";
import { scopedCatalog } from "../src/tools/catalog.mjs";
import {
  chat,
  continuity,
  dragon,
  fish,
  other,
  personId,
  scene,
} from "./fixtures/gaia-continuity.mjs";

async function promiseInChat(f, body = "替她把图纸放好", who = personId) {
  const evidence = [f.incoming("请帮我", who).id];
  let promise;
  await f.turn("private:" + who, async ({ callTool }) => {
    promise = await callTool("person_item", {
      personId: who,
      kind: "promise",
      body,
      evidence,
    });
  });
  return promise;
}

function close(item, evidence, status = "done", outcome = "已当面交代") {
  return {
    personId: item.personId,
    id: item.id,
    expectedRevision: item.revision,
    status,
    outcome,
    evidence: [evidence],
  };
}

function event(memory, id) {
  const row = memory.db
    .prepare(
      "SELECT kind,direction,origin,conversation,body,payload FROM events WHERE agent_id=? AND id=?",
    )
    .get(memory.agentId, id);
  return { ...row, payload: JSON.parse(row.payload) };
}

test("one plain sentence closes just the chosen promise with both garden listeners still pending", async (t) => {
  const f = continuity(t, (cfg) => cfg.agents[0].allow.users.push("10002"));
  const { world, memory, runtime, turn } = f;
  const promised = await promiseInChat(f);
  const untouched = await promiseInChat(f, "给他留张纸", "10002");
  const speech = { requestId: "drawings", text: "图纸放好啦。" };
  const signals = (seq) =>
    world.db
      .prepare(
        "SELECT listener_agent,state FROM resident_signals WHERE event_seq=? ORDER BY listener_agent",
      )
      .all(seq)
      .map((r) => [r.listener_agent, r.state]);
  let receipt;
  await turn(WORLD, async ({ callTool, tools }) => {
    receipt = await callTool("gaia_say", speech);
    assert.equal(receipt.status, "succeeded");
    assert.deepEqual(signals(receipt.eventSeq), [
      [dragon, "pending"],
      [other, "pending"],
    ]);
    assert.ok(receipt.recordId);
    const done = await callTool(
      "person_item",
      close(promised, receipt.recordId),
    );
    assert.equal(done.status, "done");
    assert.deepEqual(done.evidence, [receipt.recordId]);
    assert.equal(done.revision, 2);
    assert.deepEqual(signals(receipt.eventSeq), [
      [dragon, "pending"],
      [other, "pending"],
    ]);
    assert.deepEqual(memory.identity.personItem(untouched.id), untouched);
    assert.deepEqual(await callTool("gaia_say", speech), receipt);
    assert.match(
      (await callTool("memory_read", { id: receipt.recordId })).chunk,
      /图纸放好啦。/,
    );
    const names = ["gaia_say", "person_note", "person_item"];
    const discovered = scopedCatalog(
      runtime,
      runtime.running.get(fish + "|" + WORLD),
      { names },
    ).tools;
    for (const { name, description, inputSchema } of discovered) {
      assert.equal(tools.find((s) => s.name === name).description, description);
      assert.match(description, /recordId/);
      if (name !== "gaia_say") {
        assert.match(description, /heard:/);
        assert.ok(inputSchema.properties.evidence);
      } else {
        assert.match(description, /每个世界回合最多发表一条新发言/);
        assert.deepEqual(inputSchema.required.sort(), ["requestId", "text"]);
      }
      if (name !== "person_note") assert.match(description, /听众/);
      assert.equal(inputSchema.additionalProperties, false);
    }
  });
  const { recordId, eventSeq } = receipt;
  const stored = event(memory, recordId);
  assert.deepEqual(
    [
      stored.conversation,
      stored.kind,
      stored.direction,
      stored.origin,
      stored.body,
    ],
    [WORLD, "gaia.spoke", "out", "gaia", speech.text],
  );
  assert.equal(stored.payload.eventSeq, eventSeq);
  assert.equal(stored.payload.worldId, receipt.worldId);
  assert.equal(stored.payload.placeId, "garden");
  assert.deepEqual(
    stored.payload.listeners,
    [dragon, other].map((agentId) => ({
      agentId,
      generation: world.residentPresence(agentId).generation,
    })),
  );
  assert.equal(
    freezeEvidence(memory, [recordId], runtime.now()).references[0].excerpt,
    speech.text,
  );
  assert.equal(memory.state(WORLD).personItemsShown[promised.id], undefined);
  const first = await turn(
    WORLD,
    async ({ callTool }) => {
      await assert.rejects(callTool("memory_read", { id: recordId }));
    },
    dragon,
  );
  assert.equal(scene(first.prompt).heard.at(-1).text, speech.text);
  assert.deepEqual(signals(eventSeq), [
    [dragon, "presented"],
    [other, "pending"],
  ]);
  await turn(WORLD, async ({ callTool }) => {
    assert.deepEqual(await callTool("gaia_say", speech), receipt);
  });
  assert.equal(
    memory.db
      .prepare(
        "SELECT COUNT(*) n FROM events WHERE agent_id=? AND kind='gaia.spoke'",
      )
      .get(fish).n,
    1,
  );
  const { key } = listSessionTranscripts(memory.db, fish).sessions.find(
    (s) => s.scope === "world",
  );
  const transcript = await sessionTranscript({
    db: memory.db,
    dataRoot: f.root,
    agentId: fish,
    key,
    now: runtime.now(),
  });
  assert.deepEqual(
    transcript.turns.flatMap((x) => x.delivered.map((y) => y.text)),
    [speech.text],
  );
  await turn(chat, async ({ callTool, prompt }) => {
    assert.match(prompt, /已当面交代/);
    assert.doesNotMatch(prompt, /gaia\.spoke/);
    const hits = await callTool("memory_search", {
      conversation: WORLD,
      type: "event",
      query: speech.text,
    });
    assert.deepEqual(
      hits.items.map((x) => x.id),
      [recordId],
    );
    assert.match(
      (await callTool("memory_read", { id: recordId })).chunk,
      /图纸放好啦。/,
    );
  });
  assert.equal(memory.state(chat).elsewhereShown[personId], recordId);
  assert.doesNotMatch((await turn(chat)).prompt, /已当面交代|gaia\.spoke/);
  const target = new MemoryStore(":memory:");
  t.after(() => target.close());
  const restored = target.bind(fish);
  restoreExport(restored, memory.export());
  assert.deepEqual(event(restored, recordId), stored);
  assert.equal(restored.identity.personItem(promised.id).status, "done");
  assert.equal(restored.identity.personItem(untouched.id).status, "open");
  assert.equal(
    freezeEvidence(restored, [recordId], runtime.now()).references[0].excerpt,
    speech.text,
  );
});

test("rescheduling in the garden uses this input's heard marker and an actual later reply", async (t) => {
  const f = continuity(t);
  const { world, turn, memory, runtime, move } = f;
  const item = await promiseInChat(f, "约好傍晚散步");
  const chatSession = memory.state(chat).session.id;
  const first = await turn(WORLD);
  assert.equal(scene(first.prompt).people[0].items[0].id, item.id);
  const say = (requestId, text, who = dragon) =>
    world.publishResidentSpeech(world.residentPresence(who), {
      requestId,
      text,
    });
  const marker = "heard:" + say("new-plan", "改成明天下午吧").eventSeq;
  let revised;
  await turn(WORLD, async ({ prompt, callTool }) => {
    assert.equal(scene(prompt).heard.at(-1).sourceId, marker);
    const update = {
      id: item.id,
      personId,
      body: "约好明天下午散步",
      expectedRevision: 1,
      evidence: [marker],
    };
    await assert.rejects(
      callTool("person_item", { ...update, evidence: ["heard:999999"] }),
      /EVIDENCE_NOT_OWNED_OR_MISSING/,
    );
    revised = await callTool("person_item", update);
    assert.equal(revised.status, "open");
    assert.equal(revised.revision, 2);
    assert.equal(revised.id, item.id);
    assert.equal(revised.history[0].body, item.body);
    assert.equal(event(memory, revised.evidence[0]).kind, "gaia.heard");
    const card = await callTool("person_note", {
      personId,
      call: "小蓝",
      body: "经常一起散步",
      evidence: [marker],
    });
    assert.deepEqual(card.evidence, revised.evidence);
    await assert.rejects(callTool("person_item", update), /REVISION_CONFLICT/);
    await assert.rejects(
      callTool("person_item", close(revised, marker)),
      /PERSON_ITEM_CLOSE_NEEDS_MESSAGE/,
    );
  });
  f.incoming("那就这么说好");
  const back = await turn(chat, async ({ callTool }) => {
    await assert.rejects(
      callTool("person_item", close(revised, marker)),
      /EVIDENCE_NOT_OWNED_OR_MISSING/,
    );
    await assert.rejects(
      callTool("person_item", close(revised, revised.evidence[0])),
      /PERSON_ITEM_CLOSE_NEEDS_MESSAGE/,
    );
    const read = await callTool("memory_read", { id: revised.evidence[0] });
    assert.match(read.chunk, /改成明天下午/);
  });
  assert.equal(back.session.id, chatSession);
  assert.match(back.prompt, /约好明天下午散步/);
  assert.doesNotMatch(back.prompt, /约好傍晚散步/);
  move(dragon, "hall");
  move(dragon, "garden");
  say("other", "散完步了", other);
  await turn(WORLD, async ({ prompt, callTool }) => {
    const input = scene(prompt);
    const peer = input.people.find((p) => p.agentId === dragon);
    assert.equal(peer.items[0].revision, 2);
    assert.equal(peer.items[0].fromPrivate, true);
    assert.equal(peer.card, undefined);
    const id = input.heard.at(-1).sourceId;
    await assert.rejects(
      callTool("person_item", close(revised, id)),
      /PERSON_ITEM_CLOSE_NEEDS_MESSAGE/,
    );
    await assert.rejects(
      callTool("person_item", close(revised, marker)),
      /EVIDENCE_NOT_OWNED_OR_MISSING/,
    );
  });
  const thanks = say("thanks", "谢谢你陪我走了一圈");
  move(dragon, "hall");
  await turn(WORLD, async ({ prompt, callTool }) => {
    const input = scene(prompt);
    assert.equal(input.people[0].present, false);
    const id = input.heard.find((h) => h.eventSeq === thanks.eventSeq).sourceId;
    const done = await callTool(
      "person_item",
      close(revised, id, "done", "已经一起散步"),
    );
    assert.equal(done.revision, 3);
    assert.equal(done.status, "done");
    assert.equal(
      event(memory, done.evidence[0]).payload.speaker.agentId,
      dragon,
    );
  });
  assert.deepEqual(memory.identity.openPersonItems("promise"), []);
  assert.equal(
    subjectMaterials(runtime, context(runtime, fish, "@subject")).owed,
    undefined,
  );
  f.incoming("回来了");
  const update = await turn(chat);
  assert.equal(update.session.id, chatSession);
  assert.match(update.prompt, /已经一起散步/);
  assert.doesNotMatch(update.prompt, /约好明天下午散步/);
  const state = memory.state(chat);
  assert.equal(state.personItemsShown[item.id], undefined);
  assert.deepEqual(
    memory.identity.get("model_turns", state.lastTurnId).personItems,
    [{ id: item.id, revision: 3 }],
  );
  assert.doesNotMatch((await turn(chat)).prompt, /已经一起散步/);
  runtime.contexts.retire(fish, chat, "fixture");
  assert.doesNotMatch((await turn(chat)).prompt, /已经一起散步/);
});

for (const status of ["done", "dropped"])
  test(
    "a promise made in the world settles over QQ once on reunion: " + status,
    async (t) => {
      const f = continuity(t);
      const { turn, move, memory, runtime } = f;
      let item;
      await turn(WORLD, async ({ callTool }) => {
        const said = await callTool("gaia_say", {
          requestId: "name",
          text: "我替你想个店名",
        });
        item = await callTool("person_item", {
          personId,
          kind: "promise",
          body: "给店铺起名",
          evidence: [said.recordId],
        });
        await assert.rejects(
          callTool("person_item", close(item, said.recordId)),
          /PERSON_ITEM_CLOSE_NEEDS_MESSAGE/,
        );
      });
      const worldSession = memory.state(WORLD).session.id;
      move(dragon, "hall");
      const outcome = status === "done" ? "已经把名字告诉她" : "她自己取好了";
      const reply = f.incoming(status === "done" ? "名字呢" : "不用再想了");
      await turn(chat, async ({ prompt, callTool, tools }) => {
        assert.match(prompt, /给店铺起名/);
        assert.match(
          tools.find((t) => t.name === "person_item").description,
          /gaia_say/,
        );
        let id = reply.id;
        if (status === "done") {
          const sent = await sendReviewed((args) => callTool("qq_send", args), {
            requestId: "new-name",
            text: "就叫青芽铺吧",
          });
          assert.equal(sent.status, "sent");
          id = sent.recordId;
          assert.equal(event(memory, id).kind, "message.sent");
        }
        const closed = await callTool(
          "person_item",
          close(item, id, status, outcome),
        );
        assert.equal(closed.status, status);
        const details = await callTool("person_items", {
          personIds: [personId],
        });
        assert.equal(details.people[0].recentlyClosed[0].id, item.id);
      });
      assert.equal(memory.state(chat).personItemsShown[item.id], undefined);
      assert.doesNotMatch((await turn(chat)).prompt, new RegExp(outcome));
      move(other, "hall");
      move(other, "garden");
      const bystander = await turn(WORLD);
      assert.doesNotMatch(bystander.prompt, new RegExp(outcome));
      assert.equal(memory.state(WORLD).personItemsShown[item.id], 1);
      move(dragon, "garden");
      const meeting = await turn(WORLD);
      assert.equal(meeting.session.id, worldSession);
      const [result] = scene(meeting.prompt).people.find(
        (p) => p.agentId === dragon,
      ).items;
      assert.deepEqual(
        [
          result.id,
          result.revision,
          result.status,
          result.outcome,
          result.fromPrivate,
        ],
        [item.id, 2, status, outcome, true],
      );
      assert.equal(result.body, undefined);
      assert.equal(memory.state(WORLD).personItemsShown[item.id], undefined);
      move(dragon, "hall");
      move(dragon, "garden");
      assert.doesNotMatch((await turn(WORLD)).prompt, new RegExp(outcome));
      assert.equal(
        subjectMaterials(runtime, context(runtime, fish, "@subject")).owed,
        undefined,
      );
    },
  );

for (const wasThere of [true, false])
  test(
    "the audience is fixed even if the peer " +
      (wasThere ? "leaves" : "arrives") +
      " afterward",
    async (t) => {
      const f = continuity(t);
      const { turn, memory, move, runtime } = f;
      const item = await promiseInChat(f);
      if (wasThere) move(other, "hall");
      else move(dragon, "hall");
      let receipt;
      await turn(WORLD, async ({ callTool }) => {
        receipt = await callTool("gaia_say", {
          requestId: "shelf",
          text: "都整理好了",
        });
      });
      const published = event(memory, receipt.recordId);
      assert.deepEqual(
        published.payload.listeners.map((x) => x.agentId),
        [wasThere ? dragon : other],
      );
      move(dragon, wasThere ? "hall" : "garden");
      await turn(WORLD, async ({ callTool }) => {
        const finish = () =>
          callTool("person_item", close(item, receipt.recordId));
        if (wasThere) assert.equal((await finish()).status, "done");
        else await assert.rejects(finish(), /PERSON_ITEM_CLOSE_NEEDS_MESSAGE/);
      });
      const checkpoint = (dir) =>
        createGaiaCheckpoint({
          world: join(f.root, "gaia", "gaia.sqlite"),
          memory: join(f.root, "memory.sqlite"),
          destination: join(f.root, dir),
        });
      await checkpoint("valid");
      const spoofed = { ...published.payload, listeners: [] };
      memory.db
        .prepare("UPDATE events SET payload=? WHERE agent_id=? AND id=?")
        .run(JSON.stringify(spoofed), fish, receipt.recordId);
      const ctx = context(runtime, fish, chat);
      await assert.rejects(
        runtime.callTool(ctx, "memory_read", { id: receipt.recordId }),
        /RECALL_SOURCE_NOT_ALLOWED/,
      );
      await assert.rejects(checkpoint("changed"), /BACKUP_INTEGRITY_FAILED/);
    },
  );

test("a late personal archive cannot turn a past publication or old heard sentence into a new answer", async (t) => {
  const f = continuity(t);
  const { turn, memory, world } = f;
  const speech = { requestId: "before-agreement", text: "昨天就放好了" };
  let original;
  memory.db.exec(`CREATE TEMP TRIGGER fail_archive BEFORE INSERT ON events
 WHEN NEW.kind='gaia.spoke' BEGIN SELECT RAISE(ABORT,'fixture archive failure'); END`);
  try {
    await turn(WORLD, async ({ callTool }) => {
      original = await callTool("gaia_say", speech);
      assert.equal(original.status, "succeeded");
      assert.equal(original.recordId, undefined);
    });
  } finally {
    memory.db.exec("DROP TRIGGER fail_archive");
  }
  world.publishResidentSpeech(world.residentPresence(dragon), {
    requestId: "before",
    text: "昨天的不要了",
  });
  f.advance(86400000);
  const item = await promiseInChat(f, "收好今天的图纸");
  await turn(WORLD, async ({ prompt, callTool }) => {
    const replay = await callTool("gaia_say", speech);
    assert.equal(replay.eventSeq, original.eventSeq);
    assert.ok(replay.recordId);
    await assert.rejects(
      callTool("person_item", close(item, replay.recordId)),
      /PERSON_ITEM_CLOSE_NEEDS_MESSAGE/,
    );
    const id = scene(prompt).heard.at(-1).sourceId;
    await assert.rejects(
      callTool("person_item", close(item, id)),
      /PERSON_ITEM_CLOSE_NEEDS_MESSAGE/,
    );
    const shared = await callTool("person_item", {
      personId,
      kind: "shared",
      body: "昨天一起画的图",
      evidence: [id],
    });
    assert.equal(event(memory, shared.evidence[0]).kind, "gaia.heard");
  });
  assert.equal(memory.identity.personItem(item.id).status, "open");
  assert.doesNotMatch((await turn(chat)).prompt, /gaia\.spoke/);
  assert.equal(
    world
      .placeChat("garden", { limit: 10 })
      .messages.filter((m) => m.text === speech.text).length,
    1,
  );
});

test("only the actual speaker in my submitted input can count as their reply", async (t) => {
  const f = continuity(t);
  const { turn, memory, world, runtime } = f;
  const item = await promiseInChat(f);
  const peer = world.residentPresence(dragon);
  const witness = world.residentPresence(fish);
  const receipt = world.publishResidentSpeech(world.residentPresence(other), {
    requestId: "namesake",
    text: "不用了",
  });
  const forged = (dedupe, kind, payload) =>
    memory.append({
      dedupe,
      kind,
      payload,
      conversation: WORLD,
      origin: "gaia",
      direction: kind === "gaia.heard" ? "in" : "out",
      body: "不用了",
    }).id;
  const source = {
    worldId: receipt.worldId,
    placeId: "garden",
    generation: witness.generation,
    visitEpoch: witness.visitEpoch,
    wallMs: runtime.now(),
    eventSeq: receipt.eventSeq,
    speaker: { agentId: dragon, generation: peer.generation },
  };
  const heard = forged("fake-heard", "gaia.heard", source);
  const spoke = forged("fake-spoke", "gaia.spoke", {
    ...source,
    listeners: [source.speaker],
  });
  const ctx = context(runtime, fish, chat);
  for (const id of [heard, spoke])
    await assert.rejects(
      runtime.callTool(ctx, "memory_read", { id }),
      /RECALL_SOURCE_NOT_ALLOWED/,
    );
  await turn(WORLD, async ({ callTool }) => {
    for (const id of [heard, spoke]) {
      await assert.rejects(
        callTool("memory_read", { id }),
        /RECALL_SOURCE_NOT_ALLOWED/,
      );
      await assert.rejects(
        callTool("person_item", close(item, id)),
        /RECALL_SOURCE_NOT_ALLOWED/,
      );
    }
    const sent = await callTool("gaia_say", {
      requestId: "still-allowed",
      text: "换一张吧",
    });
    assert.ok(sent.recordId);
  });
  assert.equal(memory.identity.personItem(item.id).status, "open");
});

test("a rejected QQ opening does not consume the pending result or log a shown revision", async (t) => {
  const f = continuity(t);
  const { runtime, memory, turn } = f;
  const item = await promiseInChat(f);
  await turn(WORLD, async ({ callTool }) => {
    const said = await callTool("gaia_say", {
      requestId: "finish",
      text: "图纸收好啦",
    });
    await callTool("person_item", close(item, said.recordId));
  });
  const agent = runtime.agent(fish),
    adapter = runtime.backendConnections.adapter(agent);
  const original = adapter.run;
  let preview;
  adapter.run = async (p) => {
    preview = p.prompt;
    throw new SessionPreparationFailure(Error("fixture-rejected"));
  };
  try {
    await runtime.wake(fish, chat);
  } finally {
    adapter.run = original;
  }
  assert.match(preview, /已当面交代/);
  const state = memory.state(chat);
  assert.equal(state.personItemsShown[item.id], 1);
  assert.equal(
    memory.identity.get("model_turns", state.lastTurnId).personItems,
    undefined,
  );
  assert.match((await turn(chat)).prompt, /已当面交代/);
  assert.doesNotMatch((await turn(chat)).prompt, /已当面交代/);
});

test("a QQ voice transcript can still settle the promise after a garden revision", async (t) => {
  const f = continuity(t);
  const { memory, turn } = f;
  const promise = await promiseInChat(f);
  const early = f.incoming("之前那张不要了");
  let revised;
  await turn(WORLD, async ({ callTool }) => {
    const said = await callTool("gaia_say", {
      requestId: "change",
      text: "那我改收今天这张",
    });
    revised = await callTool("person_item", {
      personId,
      id: promise.id,
      expectedRevision: 1,
      body: "收今天这张",
      evidence: [said.recordId],
    });
    await assert.rejects(
      callTool("person_item", close(revised, early.id)),
      /PERSON_ITEM_CLOSE_NEEDS_MESSAGE/,
    );
  });
  const parent = f.incoming("[语音]");
  const voice = memory.append({
    dedupe: "transcript",
    kind: "voice.transcript",
    conversation: chat,
    connectionId: "qq-0",
    direction: "in",
    senderId: personId,
    body: "我已经收好了",
    payload: { sourceEventId: parent.id },
  });
  await turn(chat, async ({ callTool }) => {
    const finished = await callTool(
      "person_item",
      close(revised, voice.id, "dropped", "她已经收好了"),
    );
    assert.equal(finished.status, "dropped");
  });
});

test("an expired reference hides its own revision without disabling other reads and writes", async (t) => {
  const f = continuity(t);
  const { memory, turn, runtime } = f;
  const old = memory.append({
    kind: "gaia.heard",
    conversation: WORLD,
    origin: "gaia",
    dedupe: "old-heard",
    body: "旧资料",
    payload: { worldId: "old" },
  });
  const where = { writtenIn: WORLD, now: runtime.now() };
  memory.identity.savePersonCard(
    { personId, call: "旧称", body: "旧印象", evidence: [old.id] },
    where,
  );
  const oldItem = memory.identity.savePersonItem(
    { kind: "shared", personId, body: "旧经历", evidence: [old.id] },
    where,
  );
  const evidence = [f.incoming("画册").id];
  await turn(chat, async ({ callTool }) => {
    const names = { personIds: [personId] };
    assert.deepEqual((await callTool("person_notes", names)).missing, [
      personId,
    ]);
    assert.deepEqual(
      (await callTool("person_items", names)).people[0].open,
      [],
    );
    const card = await callTool("person_note", {
      personId,
      call: "新称",
      body: "新印象",
      evidence,
      expectedRevision: 1,
    });
    const updated = await callTool("person_item", {
      personId,
      id: oldItem.id,
      body: "新经历",
      evidence,
      expectedRevision: 1,
    });
    for (const record of [
      card,
      updated,
      (await callTool("person_notes", names)).items[0],
      (await callTool("person_items", names)).people[0].open[0],
    ]) {
      assert.equal(record.revision, 2);
      assert.deepEqual(record.history, []);
    }
  });
  assert.equal(memory.identity.personItem(oldItem.id).history.length, 1);
  assert.match((await turn(WORLD)).prompt, /新经历/);
});
