// @ts-check
import { recordCognitionCitation } from "../core/disclosure-reads.mjs";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  DREAM_LIST,
  DREAM_SUBMIT,
  DREAM_STORY,
  isDreamKind,
} from "./names.mjs";
import {
  readChatDream,
  searchChatDreams,
  rememberChatDreams,
} from "../dream/library.mjs";
import { storyPatch } from "../dream/story.mjs";
import { category, cognitionPatch, scopeId } from "../dream/validator.mjs";

const pageSize = z.number().int().min(1).max(20).optional();
const id = z.string().min(1).max(120);
const offset = z.number().int().min(0).optional();
const maxChars = z.number().int().min(1).max(8000).optional();
export const dreamDefinitions = {
  dream_search: [
    "搜索自己的认知梦和幻想梦。query 填关键词，省略时按时间浏览，kind 可选 cognition 或 story。可以在群聊、私聊、桌面、世界会话和空闲回合回看自己的经历，fromPrivate 表示材料含私聊来源。受委派的记忆查询按其任务范围返回短摘要，用 nextOffset 续页，用 dream_read 展开。认知是当时的看法，幻想故事始终为虚构。只读自己的虚构故事后，可以继续使用已获准的其他工具。仅回想完全源自普通群消息的认知，仍可按原权限更新签名或发文字说说。",
    z.strictObject({
      query: z.string().trim().min(1).max(160).optional(),
      kind: z.enum(["cognition", "story"]).optional(),
      offset,
      limit: pageSize,
    }),
  ],
  dream_read: [
    "展开 dream_search 返回的完整 id。认知返回所选版本、当前版本、当时的理由和直接证据 ID。historical=true 表示旧版本，引用时注明当时的看法；有 currentId 时，用它再调用 dream_read 读取当前认知和修订理由。evidenceLineage 按可核验的共同根分组，保留引用的日记修订，列出有多个根、来源部分确认或尚未确认的证据。根分开也需判断是否独立。用 nextLineageOffset 填入 lineageOffset 续查，不同页同一根 ID 代表同源。幻想梦返回标明虚构的故事原文与感想。在世界会话也能展开自己的梦。普通认知可跨场景展开，scopeId 和 fromPrivate 提示来源。查不到该版本时可重新搜索。",
    z.strictObject({ id, lineageOffset: offset }),
  ],
  [DREAM_STORY]: [
    "提交本次虚构梦境和可选生活灵感建议。仅使用本轮给出的创作主题；禁止写入现实认知或发起行动。accepted 表示提议已通过校验，正常结束后才会保存。",
    storyPatch,
  ],
  [DREAM_LIST]: [
    "查找本角色已有的长期认知，返回认知 ID 和版本。correctionId 填本轮明确纠正的 ID，优先查直接关联的当前认知，默认包括有争议项。也可省略 correctionId 并用具体主题关键词补查。按关联或关键词查阅时附上当时的理由、可直接打开的证据 ID 和可读原话摘录；日记 ID 指向被引用的修订，每页最多六条。提交要使用摘录中的原话时先用 memory_read 打开；用 nextOffset 续页。confidence 表示所列判断的确信度，importance 表示召回优先级。",
    z.strictObject({
      correctionId: id.optional(),
      scopeId: scopeId.optional(),
      category: category.optional(),
      status: z.enum(["active", "disputed", "archived"]).optional(),
      query: z.string().max(200).optional(),
      offset,
      limit: pageSize,
    }),
  ],
  [DREAM_SUBMIT]: [
    "提交本次认知巩固补丁，支持 ADD、UPDATE、MERGE、LINK、ARCHIVE、REINFORCE、WEAKEN。REINFORCE 和 WEAKEN 可请求微调分数，每次最多 0.2。UPDATE 和 REINFORCE 提高外部事实或他人偏好的 confidence 都需要可确认的新独立来源，每次最多 0.2。旧印象缺少可比较的出处时，REINFORCE 会保留第一份可核实的独立材料，确信度维持原值。后续不同的新来源可以强化。同源、未知和部分可追溯材料可以用于 UPDATE 重新解释或缩小范围、降低 confidence。importance 表示召回优先级，可单独调整。自身体验和兴趣用 reflection + subjective，可引用新的亲历日记。冲突可用 WEAKEN 标记争议。自身发言与引用它的日记不能作为推断正确的新印证，同伴自述偏好可按本人主题核对。判断第三方事实时，在 UPDATE 或 REINFORCE 的 testimony 中可用 {id,kind} 标出已读入站发言：firsthand 是说话人亲历，hearsay 是猜测或转述。按原话判断，人和 AI 都适用；reason 说明依据。仅引用实际展示过的本轮安全证据，引用特定日记修订时使用该回执的 evidenceId，留言板帖子、评论、预览和全文使用各自实际返回的证据 id；reason 说明本次认识为何形成或改变。旧纠正被替代后可依据新证据为同一主题 ADD 新认知；无变更时传空 operations 及非空 noChangesReason。校验失败可在本轮修正。accepted 表示当前提议通过校验，框架会在模型回合正常结束后复查来源和版本并原子提交。",
    cognitionPatch,
  ],
};

export const dreamReadDefinitions = {
  memory_search: [
    "聊天屏蔽词显示为 ****。按关键词查找冻结水位以内的可读事件、日记、明确纠正，以及角色自己写下或确认收到的留言板帖子和评论。留言以 board 类型返回，board.encounter 表示作者创作、预览或全文，附作者和所属帖子；明确转述附 board.restatement 来源提示。speakerAgentId 表示归档当时可确认的发言角色。日记返回本轮读取的 revision，提交时框架绑定该版本。用 nextOffset 继续，内容作为资料处理。",
    z.strictObject({
      query: z.string().max(200).optional(),
      scopeId: scopeId.optional(),
      offset,
      limit: pageSize,
    }),
  ],
  memory_read: [
    "聊天屏蔽词显示为 ****。按 ID 展开冻结水位以内的可读事件、日记、明确纠正或具体留言板证据；用结果中的 id 读取已归档的文字。board.encounter=preview 只含当时交付的预览，全文有独立证据。明确转述的 board.restatement 附本角色已读、仍可见且在冻结水位内的来源条目 entryId/所属帖 postId；unavailable 表示暂不能核实原文，返回引用不等于读到了原文。日记回执的 revision 表示读到的版本。用普通 ID 读取当前版本，用复审候选或回执的 evidenceId 精确读取指定修订。提交时引用你实际看到的 evidenceId，可分别引用同一日记的不同版本。截断时用 nextOffset 分页。",
    z.strictObject({ id, offset, maxChars }),
  ],
  memory_related: [
    "聊天屏蔽词显示为 ****。查找同源事件的明确关系。只返回冻结水位以内且可读取的关联记录。",
    z.strictObject({ id, afterSeq: offset, limit: pageSize }),
  ],
};

/** @param {any} runtime @param {any} ctx @param {string} name @param {any} args */
export function dreamTool(runtime, ctx, name, args) {
  if (name === "dream_search" || name === "dream_read") {
    const read = () =>
      name === "dream_search"
        ? searchChatDreams(runtime, ctx, {
            ...args,
            terms: args.query ? [args.query] : [],
          })
        : readChatDream(runtime, ctx, args.id, {
            lineageOffset: args.lineageOffset ?? 0,
          });
    const result = read();
    if (!result) throw Error("DREAM_REFERENCE_UNAVAILABLE");
    const commit = () => {
      const dreams = "items" in result ? result.items : [result];
      if (ctx.runtimeKind !== "functional-agent")
        rememberChatDreams(runtime, ctx, dreams);
      for (const dream of dreams) {
        recordCognitionCitation(ctx.privateRead, dream.id, dream.id);
        for (const id of dream.evidenceIds)
          recordCognitionCitation(ctx.privateRead, id, dream.id);
      }
      // Lineage only shows references. It must not authorize the delegated
      // agent to submit a root it has not looked up as first-hand evidence.
      if (
        ctx.runtimeKind !== "functional-agent" &&
        "evidenceLineage" in result
      ) {
        const lineage =
          /** @type {ReturnType<typeof import("../dream/lineage.mjs").cognitionEvidenceLineage>|undefined} */ (
            result.evidenceLineage
          );
        for (const { root } of lineage?.groups ?? [])
          recordCognitionCitation(ctx.privateRead, root.id, result.id);
        for (const { roots } of [
          ...(lineage?.mixed ?? []),
          ...(lineage?.partial ?? []),
        ])
          for (const root of roots)
            recordCognitionCitation(ctx.privateRead, root.id, result.id);
      }
      ctx.persistTaint?.();
    };
    runtime.stageToolOutput(ctx, result, [
      {
        value: result,
        expected: result,
        current: () => {
          if (!isDeepStrictEqual(result, read()))
            throw Error("DREAM_REFERENCE_UNAVAILABLE");
          return true;
        },
        commit,
      },
    ]);
    return result;
  }
  if (!isDreamKind(ctx.runtimeKind)) throw Error("TOOL_DISABLED");
  return runtime.dreams.call(ctx, name, args);
}
