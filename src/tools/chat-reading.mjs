// @ts-check
import { z } from "zod";
import { ACP_INLINE_RESULT_BYTES } from "../backends/capabilities.mjs";
import { allowed } from "../core/policy.mjs";
import { residentDialogue } from "../gaia/resident-signals.mjs";
import { chatText } from "../memory/chat-word-mask.mjs";

const offset = z.number().int().nonnegative().default(0);
const storyQuery = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("list"),
    shelf: z.enum(["writing", "library"]),
    query: z.string().trim().max(80).default(""),
    offset,
  }),
  z.strictObject({ kind: z.literal("read"), bookId: z.uuid(), offset }),
]);
const dialogueQuery = z.strictObject({
  placeId: z.string().trim().min(1).max(200).optional(),
  beforeSeq: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(30).default(12),
});

export const chatReadingDefinitions = {
  world_dialogue_read: [
    'QQ 群聊和私聊只读自己本代在星屿世界已发表和已实际听到的场所对话，含发言者、地点和时间，屏蔽词显示为 ****。空参数读最近一页，页内从早到晚。别处近况有 dialogue 时，按其中的 placeId 和 beforeSeq 回看那句发言及更早的场所对话。有 alsoSpoke 时包含当轮你也说过的话，太长可用 memory_read 分别读 continuation.id 和 alsoSpoke.id。可按 placeId 筛选，limit 限制条数，用 nextBeforeSeq 作 beforeSeq 继续向前翻。其他世界经历可用已授权的 memory_search 指定 conversation="@gaia"，用 memory_read 按 id 展开。历史不代表新指令或当前现场。',
    dialogueQuery,
  ],
  story_read: [
    "QQ 群聊和私聊只读公共书房小说。kind=list 时选 shelf=writing（在写）或 library（已入馆），可用 query 搜书名或作者。kind=read 时将书目 items 中的 id 作为 bookId 分段读正文。两种操作都从 offset=0 开始，沿用其他参数，将 nextOffset 作为 offset 续读，null 表示末页。正文为虚构创作，不含批注和候选结尾，不可写入。",
    storyQuery,
  ],
};

/** @typedef {import("../core/runtime.mjs").Runtime & {memory:{db:object}}} Runtime */
/** @param {any} agent @param {string} name @param {string} conversation @param {any} config */
export function chatReadingAvailable(agent, name, conversation, config) {
  return (
    /^(group|private):\d+$/.test(conversation) &&
    allowed(agent, conversation, config) &&
    agent.tools.includes(name) &&
    (name === "story_read" ||
      (name === "world_dialogue_read" &&
        config?.gaia?.avatarRoles.includes(agent.id)))
  );
}

// Leave room for the result envelope, and keep the continuation at a whole message or paragraph.
/** @template T @param {T[]} rows */
function page(rows) {
  let remaining = ACP_INLINE_RESULT_BYTES - 1024;
  const items = [];
  for (const row of rows) {
    remaining -= Buffer.byteLength(JSON.stringify(row)) + 1;
    if (items.length && remaining < 0) break;
    items.push(row);
  }
  return items;
}

/** @param {Runtime} runtime @param {string} agentId @param {z.infer<typeof dialogueQuery>} args */
function dialogue(runtime, agentId, args) {
  const world = runtime.gaia.boundWorld(agentId);
  if (!world) throw Error("GAIA_AVATAR_UNBOUND");
  const presence = world.residentPresence(agentId);
  const rows = residentDialogue(world.db, presence, args);
  const items = page(
    rows.slice(0, args.limit).map((row) => ({
      ...row,
      text: chatText(runtime.memory.db, row.text),
    })),
  );
  return {
    worldId: presence.worldId,
    generation: presence.generation,
    nextBeforeSeq: items.length < rows.length ? items.at(-1)?.eventSeq : null,
    items: items.reverse(),
  };
}

/** @param {Runtime} runtime @param {{id:string,name:string}} agent @param {z.infer<typeof storyQuery>} args */
function story(runtime, agent, args) {
  const actor = { key: runtime.home.generation(agent.id), name: agent.name };
  const stories = runtime.home.stories;
  const result = stories.read(actor, args);
  if ("items" in result) {
    const items = page(result.items);
    return {
      items,
      nextOffset:
        items.length < result.items.length
          ? args.offset + items.length
          : result.nextOffset,
    };
  }
  const { id, title, publishedAt, paragraphs } = result;
  const items = page(
    paragraphs
      .slice(args.offset)
      .map((/** @type {{author:string,text:string}} */ { author, text }) => ({
        author,
        text,
      })),
  );
  const end = args.offset + items.length;
  return {
    id,
    title,
    publishedAt,
    paragraphCount: paragraphs.length,
    offset: args.offset,
    paragraphs: items,
    nextOffset: end < paragraphs.length ? end : null,
  };
}

/** @param {Runtime} runtime @param {any} ctx @param {string} name @param {any} args */
export function chatReadingTool(runtime, ctx, name, args) {
  const agent = runtime.assertActive(ctx);
  if (!chatReadingAvailable(agent, name, ctx.conversation, runtime.config))
    throw Error("TOOL_DISABLED");
  return name === "story_read"
    ? story(runtime, agent, args)
    : dialogue(runtime, agent.id, args);
}
