import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { scopedCatalog } from "../src/tools/catalog.mjs";
import { toolSpecs } from "../src/tools/specs.mjs";
import { stableInstructions } from "../src/core/prompts.mjs";
import { setChatBlockedWords } from "../src/memory/chat-word-mask.mjs";
import { config, context, fixture } from "./helpers.mjs";

const names = ["world_dialogue_read", "story_read"];
const [a, b, c] = ["agent-0", "agent-1", "agent-2"];
function setup(t) {
  const cfg = config(3);
  cfg.gaia.avatarRoles = [a, b, c];
  for (const agent of cfg.agents.slice(0, 2)) agent.tools.push(...names);
  cfg.agents[2].subject.enabled = true;
  cfg.agents[2].tools.push("story_circle");
  const f = fixture(t, { cfg });
  f.runtime.initializeRuntime();
  return f;
}

test("only authorized QQ chats discover reading tools and instructions, including compact groups", async (t) => {
  const { runtime } = setup(t);
  for (const scope of ["group:20000", "private:30000"]) {
    const ctx = context(runtime, a, scope);
    const catalog = scopedCatalog(runtime, ctx, { names });
    assert.deepEqual(catalog.tools, toolSpecs(names));
    assert.match(catalog.tools[0].description, /@gaia/);
    assert.deepEqual(
      catalog.tools[1].inputSchema.oneOf.map(
        (schema) => schema.properties.kind.const,
      ),
      ["list", "read"],
    );
    for (const compactChat of [true, false]) {
      const instructions = stableInstructions(
        runtime.agent(a),
        { version: 1, body: "" },
        false,
        {},
        {
          compactChat,
          toolNames: runtime.toolsFor(runtime.agent(a), scope),
        },
      );
      assert.match(
        instructions,
        /world_dialogue_read.*memory_search.*@gaia.*story_read/,
      );
    }
  }
  for (const scope of [
    "@subject",
    "@world",
    "@desktop",
    "private:30001",
    "group:20002",
  ]) {
    assert.ok(
      !runtime
        .toolsFor(runtime.agent(a), scope)
        .some((name) => names.includes(name)),
    );
  }
  for (const name of names)
    await assert.rejects(
      runtime.callTool(context(runtime, c), name, {}),
      /TOOL_DISABLED/,
    );
  const ctx = context(runtime);
  ctx.allowedTools = names;
  runtime.agent(a).tools = [];
  for (const name of names)
    await assert.rejects(runtime.callTool(ctx, name, {}), /TOOL_DISABLED/);
});

test("world dialogue joins own publications with presented speech only, in event order across visits", async (t) => {
  const { runtime, store } = setup(t);
  const world = runtime.gaia.worldFor(a);
  const say = (id, text) =>
    world.publishResidentSpeech(world.residentPresence(id), {
      requestId: randomUUID(),
      text,
    });
  const ctx = context(runtime, a, "private:30000");
  const read = (args = {}) =>
    runtime.callTool(ctx, "world_dialogue_read", args);
  const first = say(b, "灯亮了");
  const second = say(a, "我在花园");
  const pending = say(b, "未呈现");
  const uncertain = say(b, "交付不明");
  const { generation } = world.residentPresence(a);
  world.markResidentSignals(
    a,
    generation,
    [first.eventSeq, uncertain.eventSeq],
    "submitting",
  );
  world.markResidentSignals(a, generation, [uncertain.eventSeq], "unknown");
  assert.deepEqual(
    (await read()).items.map((x) => x.eventSeq),
    [second.eventSeq],
  );
  world.markResidentSignals(a, generation, [first.eventSeq], "presented");
  const move = world
    .observe(a)
    .availableActions.find(
      (item) => item.action === "move" && item.target === "hall",
    );
  assert.equal(
    world.act(a, { ...move, requestId: randomUUID() }).status,
    "succeeded",
  );
  say(b, "离场后的话");
  say(a, "到门廊了");
  setChatBlockedWords(store.db, ["花园"]);
  const page = await read({ limit: 2 });
  assert.deepEqual(
    page.items.map((x) => [x.mine, x.text, x.placeId]),
    [
      [true, "我在****", "garden"],
      [true, "到门廊了", "hall"],
    ],
  );
  const earlier = await read({ beforeSeq: page.nextBeforeSeq });
  assert.equal(earlier.nextBeforeSeq, null);
  assert.deepEqual(
    earlier.items.map((x) => [x.speaker.agentId, x.text]),
    [[b, "灯亮了"]],
  );
  assert.deepEqual(
    (await read({ placeId: "garden" })).items.map((x) => x.eventSeq),
    [first.eventSeq, second.eventSeq],
  );
  assert.ok(
    world
      .pendingResidentSignals(a, generation)
      .heard.some((x) => x.eventSeq === pending.eventSeq),
  );
  assert.equal(ctx.sendCount, 0);
  assert.equal(ctx.shownSeq, 0);
  await assert.rejects(read({ agentId: b }), /agentId/);
  assert.ok(
    (
      await runtime.callTool(ctx, "diary_write", {
        title: "路上",
        body: "去了门廊。",
      })
    ).id,
  );
  world.bindAvatar(a, "new-generation");
  assert.deepEqual((await read()).items, []);
});

test("QQ readers can finish a long manuscript and its published ending without accessing drafts of endings or mutating the book", async (t) => {
  const { runtime } = setup(t);
  const author = context(runtime, c, "@subject");
  const write = (kind, args) =>
    runtime.callTool(author, "story_circle", {
      kind,
      requestId: randomUUID(),
      ...args,
    });
  const title = "叶子船";
  const { bookId } = await write("open", { title, text: "船要开了。" });
  for (let revision = 1; revision < 6; revision++)
    await write("append", { bookId, revision, text: "风".repeat(600) });
  const ending = await write("ending", { bookId, revision: 6, text: "到了。" });
  const ctx = context(runtime);
  const read = (args) => runtime.callTool(ctx, "story_read", args);
  const shelf = await read({ kind: "list", shelf: "writing", query: title });
  assert.equal(shelf.items[0].id, bookId);
  const all = async () => {
    const text = [];
    let offset = 0;
    do {
      const page = await read({ kind: "read", bookId, offset });
      assert.ok(!("endings" in page));
      assert.ok(
        page.paragraphs.every(
          (p) => Object.keys(p).join(",") === "author,text",
        ),
      );
      text.push(...page.paragraphs.map((p) => p.text));
      assert.ok(page.nextOffset === null || page.nextOffset > offset);
      if (!offset) assert.ok(page.nextOffset);
      offset = page.nextOffset;
    } while (offset !== null);
    return text;
  };
  const expected = ["船要开了。", ...Array(5).fill("风".repeat(600))];
  assert.deepEqual(await all(), expected);
  for (const kind of [
    "append",
    "publish",
    "notes",
    "annotate",
    "open",
    "ending",
  ])
    await assert.rejects(read({ kind, bookId }));
  await assert.rejects(read({ kind: "read", bookId, requestId: randomUUID() }));
  await assert.rejects(
    runtime.callTool(ctx, "story_circle", { kind: "read", bookId }),
    /TOOL_DISABLED/,
  );
  await write("publish", {
    bookId,
    title,
    revision: 6,
    endingId: ending.id,
    synopsis: "一趟航行。",
  });
  assert.equal(
    (await read({ kind: "list", shelf: "library" })).items[0].id,
    bookId,
  );
  assert.deepEqual(await all(), [...expected, "到了。"]);
  assert.ok(
    (
      await runtime.callTool(ctx, "diary_write", {
        title: "今天",
        body: "读完了。",
      })
    ).id,
  );
});
