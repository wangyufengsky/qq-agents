import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const project = fileURLToPath(new URL("../", import.meta.url));
const group = "group:20000";
const role = "agent-0",
  peer = "agent-1";
const add = (key, ids, extra = {}) => ({
  op: "ADD",
  category: "fact",
  scopeId: group,
  subjectKey: key,
  content: "展览拟在周六举行。",
  epistemicStatus: "inferred",
  importance: 0.4,
  confidence: 0.4,
  evidenceIds: ids,
  reason: "根据合成材料暂记。",
  ...extra,
});
const patch = (operations) => ({
  schemaVersion: 1,
  awakeningSummary: "",
  noChangesReason: null,
  operations,
});

/** Execute identical proposals through the selected checkout's Dream contract. */
export async function runCognitiveLab(root = project) {
  const { fixture, config, raw, sendReviewed } = await import(
    pathToFileURL(path.join(root, "test/helpers.mjs"))
  );
  const cfg = config(2);
  for (const a of cfg.agents) {
    a.maxConsecutiveSends = 5;
    a.dream.enabled = true;
    a.dream.imaginative.enabled = true;
    a.dream.budget.maxRunsPerDay = 100;
    a.wake.participation = 0;
  }
  const cleanup = [];
  let proposal, story;
  const { runtime, store } = fixture(
    { after: (fn) => cleanup.push(fn) },
    {
      cfg,
      run: async (p) => {
        if (story) return p.callTool("dream_story_submit", story);
        return p.callTool("dream_cognition_submit", patch(proposal));
      },
    },
  );
  // Both fake accounts participate in one group with a shared message ID sequence.
  runtime.transports.set(
    cfg.connections[1].id,
    runtime.transports.get(cfg.connections[0].id),
  );
  let seq = 0;
  const event = (body, agent = role, extra = {}) =>
    store.bind(agent).append({
      kind: "message.received",
      conversation: group,
      dedupe: "lab-" + ++seq,
      senderId: "30000",
      body,
      ...extra,
    });
  const diary = (body, evidence = [], agent = role) =>
    store
      .bind(agent)
      .diaryWrite({ title: "实验日记", body, evidence }, "ai-diary", {
        conversation: group,
      });
  const row = (key, agent = role) =>
    store.db
      .prepare("SELECT * FROM cognitions WHERE agent_id=? AND subject_key=?")
      .get(agent, key);
  const run = async (op, agent = role) => {
    proposal = [op];
    const receipt = await runtime.dreams.run(agent);
    assert.equal(receipt.status, "COMMITTED", receipt.errorCode);
  };
  const edit = async (key, ids, extra = {}, agent = role) => {
    const before = row(key, agent);
    await run(
      {
        op: "REINFORCE",
        targetId: before.id,
        expectedVersion: before.version,
        evidenceIds: ids,
        reason: "再次核对合成材料。",
        ...extra,
      },
      agent,
    );
    return row(key, agent);
  };
  const score = (r) => Number(r.confidence.toFixed(3));
  const report = {};
  try {
    const original = event("展览只暂定周六。");
    const repeat = "lab:repeat";
    await run(add(repeat, [original.id]));
    const trajectory = [];
    for (let i = 0; i < 20; i++) {
      const copy = diary("转述同一条展览消息。", [original.id]);
      trajectory.push(score(await edit(repeat, [copy.id])));
    }
    report.repeatedRoot = {
      rounds: trajectory.length,
      peak: Math.max(...trajectory),
      versions: row(repeat).version,
    };
    const same = diary("原话只是暂定。", [original.id]);
    const updated = await edit(repeat, [same.id], {
      op: "UPDATE",
      content: "仅暂定周六。",
      epistemicStatus: "inferred",
      confidence: 1,
    });
    report.reinterpretation = {
      confidence: score(updated),
      content: updated.content,
    };

    const unknown = "lab:uncertain";
    await run(add(unknown, [event("另一个暂定展期。").id]));
    for (let i = 0; i < 5; i++)
      await edit(unknown, [diary("印象里好像已确认。").id]);
    report.unknownRoots = {
      confidence: score(row(unknown)),
      versions: row(unknown).version,
    };

    const loop = "lab:my-guess";
    await run(add(loop, [event("不知道展期。").id]));
    const before = row(loop);
    const ctx = runtime.makeContext(role, group);
    const ref = `cognition:${before.id}:${before.version}`;
    await runtime.callTool(ctx, "dream_read", { id: ref });
    const sent = await sendReviewed(
      (args) => runtime.callTool(ctx, "qq_send", args),
      { text: "我猜周六办展。", requestId: "lab-self-guess" },
      (args) => runtime.callTool(ctx, "qq_draft", args),
    );
    assert.equal(sent.status, "sent");
    const copy = diary("我把自己的发言记了下来。", [sent.recordId]);
    report.selfLoop = score(await edit(loop, [copy.id]));

    const preference = "user:30000:drink";
    await run(
      add(preference, [event("我以前喜欢红茶。").id], {
        category: "preference",
        epistemicStatus: "reported",
        content: "用户以前喜欢红茶。",
      }),
    );
    const change = await edit(preference, [event("现在更喜欢咖啡。").id], {
      op: "UPDATE",
      epistemicStatus: "reported",
      content: "用户现在更喜欢咖啡。",
      confidence: 0.6,
    });
    report.changedPreference = {
      content: change.content,
      confidence: score(change),
      version: change.version,
    };

    const mutual = "lab:mutual";
    for (const id of [role, peer])
      await run(add(mutual, [event("对方没有确认。", id).id]), id);
    for (let round = 0; round < 3; round++)
      for (const [who, other] of [
        [role, peer],
        [peer, role],
      ]) {
        const sender = runtime.agent(other);
        const current = row(mutual, other);
        const speaking = runtime.makeContext(other, group);
        await runtime.callTool(speaking, "dream_read", {
          id: `cognition:${current.id}:${current.version}`,
        });
        const assertions = [
          "我猜就是周六。",
          "我也觉得是周六。",
          "回想起来，我仍觉得是周六。",
        ];
        const delivered = await sendReviewed(
          (args) => runtime.callTool(speaking, "qq_send", args),
          { text: assertions[round], requestId: `lab-peer-${round}-${other}` },
          (args) => runtime.callTool(speaking, "qq_draft", args),
        );
        assert.equal(delivered.status, "sent");
        const wire = runtime.transports.get(sender.connectionId).sent.at(-1);
        const receiver = runtime.agent(who).connectionId;
        await runtime.ingest(
          receiver,
          raw(Number(delivered.messageId), {
            self_id: Number(runtime.connection(receiver).accountId),
            user_id: Number(runtime.connection(sender.connectionId).accountId),
            message: wire.segments,
          }),
        );
        const echo = store.db
          .prepare(
            "SELECT id FROM events WHERE agent_id=? AND kind='message.received' AND message_id=?",
          )
          .get(who, delivered.messageId);
        assert.ok(echo);
        await edit(mutual, [echo.id], {}, who);
      }
    report.peerLoop = [score(row(mutual, role)), score(row(mutual, peer))];

    story = {
      schemaVersion: 1,
      title: "纸月展览",
      narrative: "我在月亮的纸展厅喝茶。",
      reflection: "虚构的场景令人好奇。",
      themes: ["茶"],
      inspirations: [],
    };
    assert.equal(
      (await runtime.dreams.run(role, { mode: "imaginative" })).status,
      "COMMITTED",
    );
    story = null;
    const fiction = store.db
      .prepare(
        "SELECT dream_id,fictional FROM imaginative_dreams WHERE agent_id=?",
      )
      .get(role);
    const storyRead = await runtime.callTool(ctx, "dream_read", {
      id: "story:" + fiction.dream_id,
    });
    proposal = [add("lab:fiction", [fiction.dream_id])];
    const rejected = await runtime.dreams.run(role);
    report.fiction = {
      labelled: storyRead.fictional,
      rejected: rejected.errorCode,
      storedAsFact: !!row("lab:fiction"),
    };

    const exp = "self:lab-reading";
    await run(
      add(exp, [diary("我阅读时感到愉快。").id], {
        category: "reflection",
        epistemicStatus: "subjective",
        content: "我喜欢阅读。",
      }),
    );
    report.personal = score(
      await edit(exp, [diary("今天阅读时又很开心。").id]),
    );

    const revoke = "lab:recall";
    const source = event("这条合成记录随后撤回。");
    await run(add(revoke, [source.id]));
    const belief = row(revoke),
      handle = `cognition:${belief.id}:1`;
    const recalled = await runtime.callTool(ctx, "dream_read", { id: handle });
    event("撤回记录。", role, {
      kind: "action.confirmed",
      status: "confirmed",
      payload: { actionKind: "recall", recalledEventId: source.id },
    });
    let denial;
    try {
      await runtime.callTool(ctx, "dream_read", { id: handle });
    } catch (e) {
      denial = e.message;
    }
    store.db
      .prepare("DELETE FROM events WHERE agent_id=? AND id=?")
      .run(role, source.id);
    const erased = store.db
      .prepare("SELECT status,content FROM cognitions WHERE id=?")
      .get(belief.id);
    report.withdrawal = {
      initiallyVisible: recalled.id === handle,
      denial,
      status: erased.status,
      remainingText: erased.content.length,
    };
    return report;
  } finally {
    for (const fn of cleanup.reverse()) await fn();
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const root = process.argv[2] ? path.resolve(process.argv[2]) : project;
  console.log(JSON.stringify(await runCognitiveLab(root), null, 2));
}
