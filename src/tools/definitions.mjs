// @ts-check
import {
  functionalResultInstructions,
  functionalResultSchema,
} from "./functional-result.mjs";
import { dreamDefinitions } from "./dream.mjs";
import { inputReviewSchema } from "./input-review.mjs";
import { draftDefinitions } from "./qq-drafts.mjs";
import { reactionDefinitions } from "./reactions.mjs";
import { groupReadDefinitions } from "./group-read.mjs";
import { profileDefinitions } from "./profile.mjs";
import { qzoneDefinitions } from "./qzone.mjs";
import { gameDefinitions } from "../games/framework/tools.mjs";
import { appDefinitions } from "../apps/tools.mjs";
import { githubDefinitions } from "../github/tools.mjs";
import { mindDefinitions } from "./mind.mjs";
import { fileDefinitions } from "./file-tools.mjs";
import { workspaceDefinitions } from "./workspace.mjs";
import { projectWorkDefinitions } from "./project-work.mjs";
import { savedMediaDefinitions } from "./saved-media.mjs";
import { screenshotDefinitions } from "./screenshots.mjs";
import { z } from "zod";
import { imagePreviewLimits, mediaLimits } from "../multimodal/limits.mjs";
import { videoDefinitions } from "../multimodal/video-tools.mjs";
import {
  DESKTOP_ACTIVITY_DECISION,
  DESKTOP_DECISION,
  DESKTOP_HISTORY,
  DESKTOP_ROLE_MAIL,
  DESKTOP_SCREEN_VIEW,
  DESKTOP_NATIVE_CONTROL,
  DESKTOP_BROWSER_CONTROL,
  DESKTOP_BODY_CONTROL,
  FUNCTIONAL_AGENT_RESULT,
} from "./names.mjs";
import { browserActionSchema } from "../home/desktop-browser.mjs";
import { interactiveBodyActionSchema } from "../home/desktop-body-protocol.mjs";
import { nativeActionSchema } from "../home/desktop-native.mjs";
import {
  desktopActivityDecisionDefinition,
  desktopDecisionDefinition,
} from "../home/desktop-decision.mjs";
import { qqSegmentsSchema } from "./qq-message.mjs";
import { legacyDefinitions } from "./legacy.mjs";
import { gaiaIntentionDefinitions } from "./gaia-intention.mjs";
import { gaiaDefinitions } from "./gaia-definitions.mjs";
import { gardenDefinitions } from "./garden.mjs";
import { homeDefinitions } from "./home.mjs";
import { boardDefinitions } from "./board.mjs";
import { chatReadingDefinitions } from "./chat-reading.mjs";
import { storyDefinitions } from "./story-circle.mjs";
const str = z.string(),
  limit = z.number().int().min(1).max(50).optional(),
  budget = z
    .number()
    .int()
    .min(512)
    .max(16000)
    .describe(
      "Maximum 16000 characters; omit to use default. Continue with pagination rather than increasing beyond the limit.",
    )
    .optional();
const fields = {
  title: str.max(300),
  body: str.max(32000),
  people: z.array(str).optional(),
  tags: z.array(str).optional(),
  evidence: z.array(str).optional(),
};
const animation = z
  .object({
    mode: z
      .enum(["overview", "frames"])
      .optional()
      .describe(
        "overview按时间抽样；frames按原始帧序号连续分页。默认overview。",
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(imagePreviewLimits.frames)
      .optional()
      .describe("每次最多12帧，默认10帧。"),
    offset: z
      .number()
      .int()
      .min(0)
      .max(mediaLimits.animationFrames)
      .optional()
      .describe("仅frames模式使用，从0开始；继续时使用nextFrameOffset。"),
    startMs: z
      .number()
      .int()
      .min(0)
      .max(mediaLimits.animationDurationMs)
      .optional(),
    endMs: z
      .number()
      .int()
      .min(1)
      .max(mediaLimits.animationDurationMs)
      .optional(),
  })
  .strict()
  .optional();
export const desktopRoleMailSourceId = z.union([
  z.uuid(),
  z.string().regex(/^heard:[1-9][0-9]{0,15}$/),
  z.literal("none"),
]);
export const definitions = {
  [DESKTOP_ACTIVITY_DECISION]: desktopActivityDecisionDefinition,
  [DESKTOP_DECISION]: desktopDecisionDefinition,
  [DESKTOP_HISTORY]: [
    "在桌面房间里按页回看公开对话。用 nextBeforeSeq 继续向前。回看不表示当时在场，也不作为本轮新消息。",
    z.object({ beforeSeq: z.number().int().positive().optional() }).strict(),
  ],
  [DESKTOP_ROLE_MAIL]: [
    "给同一身份的主人格或桌宠留一条私人嘱托。统一世界的普通回合用 action=prepare 和 requestId 预约拟写，不填正文。可用 sourceId 指定本轮已呈现、允许转述的现场发言、主人格日志、同场景备忘或同代递话。来源也可以是本轮刚收到的工具回执。私下撰写时可读选中原话或便笺的完整正文，以及所选日志的摘要和下一步。多条可用来源时，按回执的 choices 选择；用 sourceId=none 表示独立撰写，不引用原话。随后在独立私密回合用 action=send、原 requestId 和 text 发送；也可以选择沉默。action=status 可查回执。主人格的嘱托送给本代 @world，不要求它在桌面。独立桌面仍可直接传 requestId 和 text，回到桌面才收信。prepared 表示待撰写，reviewed 表示已呈现拟写请求，queued 表示正文入队，received 表示正文已提交给接收方模型，unknown 表示提交未确认。archived 表示旧信箱记录未重新投递；identityUnverified 或 contentUnverified 表示旧记录的角色代次或正文凭证无法核对。来信不得对外转述。",
    z
      .object({
        action: z.enum(["prepare", "status", "send"]).optional(),
        requestId: z.string().min(1).max(120),
        sourceId: desktopRoleMailSourceId.optional(),
        text: z.string().trim().min(1).max(1000).optional(),
      })
      .strict()
      .refine(
        ({ action, text, sourceId }) =>
          (action === "prepare" || sourceId === undefined) &&
          (action === "prepare" || action === "status"
            ? text === undefined
            : text !== undefined),
      ),
  ],
  [DESKTOP_SCREEN_VIEW]: [
    "按需查看管理员为你选定的一个本机窗口或显示器。画面属于当前桌面回合，只用来回应当前桌面对话。每回合最多取得一次截图。",
    z.object({}).strict(),
  ],
  [DESKTOP_NATIVE_CONTROL]: [
    "在管理员本机授权的窗口中操作。先 observe 获取本轮元素引用，再 click、set-value 替换字段或 scroll。每次操作后重新观察。投递未确认时不要自动重试。",
    nativeActionSchema,
  ],
  [DESKTOP_BODY_CONTROL]: [
    "按本轮权限控制自己的桌宠，移动仅限同屏。state 读取位置和空间快照，move 可用 door、seat 或快照中的角落、在场角色附近及受限坐标。结构化目标要附快照的 layoutVersion。pose 调整朝向或站立、坐下、张望。stop 停止，status 用原 requestId 查询本轮结果。等待 completed 才能确认完成。手动接管、取消或结果未知时，不换 ID 重试。",
    interactiveBodyActionSchema,
  ],
  [DESKTOP_BROWSER_CONTROL]: [
    "在管理员授权的独立网页会话内操作。先 navigate 到指定网址或 observe 获取本轮元素引用，再 click 或 fill。联网遵循角色独立联网策略：已登记的精确公开网址（network.publicUrls）或当轮已认证主人/管理员消息明确包含该精确公开网址时（navigate 传该消息的 requestEventId）仅授权只读 navigate/observe，重定向仍逐跳检查，fill 或触发 POST 的 click 等写入需开启自主联网或当轮精确批准；普通聊天与个人日记不阻断联网，受保护来源仍受限；只处理授权站点的静态公开网页，fill 只填写当前页面。close 关闭本地会话。",
    browserActionSchema,
  ],
  [FUNCTIONAL_AGENT_RESULT]: [
    functionalResultInstructions,
    functionalResultSchema,
  ],
  qq_recall: [
    "撤回自己在当前聊天刚确认发出的消息。Milky 从原消息发送时间计算时限，延迟核对不会延长。messageRef 用记录 ID 或本会话消息号；默认限 110 秒、每小时 3 次。超时或未知结果不可换 requestId 重试，撤回不恢复回复额度，原始经历保留。",
    z
      .object({
        requestId: str.min(1).max(200),
        messageRef: str.min(1).max(200),
      })
      .strict(),
  ],
  protected_work_submit: [
    "提交本受保护任务的待审阅结果。只有控制台批准的精确文字才会交回指定聊天；此调用不发送 QQ。",
    z.object({ text: z.string().trim().min(1).max(12000) }).strict(),
  ],
  ...githubDefinitions,
  ...mindDefinitions,
  ...legacyDefinitions,
  ...draftDefinitions,
  ...dreamDefinitions,
  ...fileDefinitions,
  ...workspaceDefinitions,
  ...projectWorkDefinitions,
  ...savedMediaDefinitions,
  ...videoDefinitions,
  ...screenshotDefinitions,
  ...appDefinitions,
  ...gameDefinitions,
  ...reactionDefinitions,
  ...groupReadDefinitions,
  ...profileDefinitions,
  ...qzoneDefinitions,
  ...boardDefinitions,
  ...homeDefinitions,
  ...gaiaDefinitions,
  ...gaiaIntentionDefinitions,
  ...gardenDefinitions,
  ...storyDefinitions,
  ...chatReadingDefinitions,
  memory_search: [
    "聊天屏蔽词显示为 ****。检索自己的跨会话经历/日记，私聊也能回忆自己的普通群聊记录。conversationType=group/private筛选聊天类型；conversation仅接受具体来源键。省略来源筛选会跨会话搜索。@world 的听闻按本人实际收到时的地点和在场轮次归档，需属于当前身份代次；加入统一世界后的旧桌面档案仍从原入口查阅。hasMore时用continueWith续查，不能将第一页当成全部记忆。相邻发言不等于同一话题，按ID展开原文并判断适合表达的回忆。",
    z
      .object({
        query: str.max(200).optional(),
        contextBefore: z.number().int().min(0).max(5).optional(),
        contextAfter: z.number().int().min(0).max(5).optional(),
        contextSeconds: z.number().int().min(1).max(3600).optional(),
        person: str.optional(),
        connectionId: str.optional(),
        conversationType: z.enum(["group", "private"]).optional(),
        conversation: str.optional(),
        type: z.enum(["all", "event", "diary"]).optional(),
        kind: str.optional(),
        from: str.optional(),
        to: str.optional(),
        offset: z.number().int().min(0).optional(),
        diaryOffset: z.number().int().min(0).optional(),
        cursor: z
          .object({
            eventCeiling: z.number().int().min(0).optional(),
            beforeSeq: z.number().int().min(1).optional(),
            diaryCeiling: str.optional(),
            diaryBefore: z.object({ time: str, id: str }).strict().optional(),
            eventOffset: z.number().int().min(0),
            diaryOffset: z.number().int().min(0),
            eventsDone: z.boolean(),
            diariesDone: z.boolean(),
          })
          .strict()
          .describe(
            "Copy continueWith.arguments.cursor as an object, never a JSON string.",
          )
          .optional(),
        limit,
        maxChars: budget,
      })
      .strict(),
  ],
  memory_recall: [
    "主动委托记忆 Agent 查证本轮来信涉及的旧事及相关梦境。幻想梦始终标记为虚构。群聊开场查证晚到时，框架会通过原会话的消息队列送达，角色可以保持沉默或补充。新委托至少填 query 或 cue 一项。query 写要核对的问题，cue 可填来信中的短原文。只填 cue 时须匹配原文；同时给 query 时可按问题查。no-cue 表示委托未启动，empty 表示已查证但没有可补充的信息。每轮可主动发起一次。单独传 opening:true 会领取当前群聊开场的迟到线索，等待原委托剩余时间，沿用原查证预算。no-pending 表示没有延后的开场委托，already-presented 表示线索已交付。",
    z
      .object({
        opening: z.literal(true).optional(),
        cue: z.string().trim().min(2).max(120).optional(),
        query: z.string().trim().min(2).max(240).optional(),
      })
      .strict()
      .refine(({ cue, query, opening }) =>
        opening ? !cue && !query : cue || query,
      )
      .meta({
        oneOf: [
          {
            required: ["opening"],
            not: { anyOf: [{ required: ["cue"] }, { required: ["query"] }] },
          },
          {
            not: { required: ["opening"] },
            anyOf: [{ required: ["cue"] }, { required: ["query"] }],
          },
        ],
      }),
  ],
  memory_related: [
    "聊天屏蔽词显示为 ****。读取同一来源里明确引用/撤回关系，可跨越很长时间。更正与同意仍需读原文判断；无关系不代表没有后续。按 nextAfterSeq 继续。",
    z
      .object({
        id: str,
        afterSeq: z.number().int().min(0).optional(),
        limit,
        maxChars: budget,
      })
      .strict(),
  ],
  memory_read: [
    "聊天屏蔽词显示为 ****。按ID分页展开本人有权读取的记录，可读日记历史版本。可按别处近况或 recent 中的 continuation.id 回看。@world 的听闻保留原发言时间、地点与发言者，自己的发言保留发表时的听众，不能据此认定对方已听到。@gaia 的 coActors 是实际一起出力的同伴，有 workId 时可用 gaia_observe 的 groupWorkId 看尚可读的同一份共稿。counterpart.role 标明对方是赠送人 giver、收件人 recipient、委托人 requester 或承办人 maker。",
    z
      .object({
        id: str,
        offset: z.number().int().min(0).optional(),
        maxChars: budget,
        revision: z.number().int().min(1).optional(),
      })
      .strict(),
  ],
  conversation_read: [
    "聊天屏蔽词显示为 ****。按具体conversation来源键读取账本；省略时仅读当前聊天。读取 @world 只呈现本代实际收到的听闻，按原地点标记。查找其他群聊/私聊先用memory_search，不能填写group/private代替具体来源键。aroundId按可靠消息时间展开（同时间按UUID），不能用时间邻文更新已读水位。用nextAroundBefore/After作为aroundCursor继续，保持aroundId和contextSeconds；观察/未知时间只返回锚点，明确引用用memory_related。顺序分页用 nextAfterSeq；当前聊天的 readThroughSeq 是本轮可提交的连续水位，readGap 指出补读入口。",
    z
      .object({
        conversation: str.optional(),
        aroundId: str.optional(),
        aroundCursor: z
          .object({
            anchorId: str,
            anchorTime: z.number().int(),
            connectionId: z.string(),
            seconds: z.number().int(),
            ceiling: z.number().int().nonnegative(),
            direction: z.enum(["before", "after"]),
            time_ms: z.number().int(),
            seq: z.number().int().nonnegative(),
          })
          .strict()
          .optional(),
        contextSeconds: z.number().int().min(1).max(3600).optional(),
        connectionId: str.optional(),
        afterSeq: z.number().int().min(0).optional(),
        beforeSeq: z.number().int().min(1).optional(),
        limit,
        maxChars: budget,
      })
      .strict(),
  ],
  diary_write: [
    "自由写个人日记。标题和正文必填，不强制频率，不自动重写人格。",
    z.object(fields).strict(),
  ],
  diary_revise: [
    "修订个人日记，必须传当前版本，旧版本保留。",
    z
      .object({ id: str, expectedRevision: z.number().int().min(1), ...fields })
      .strict(),
  ],
  qq_send: [
    "向服务端绑定的当前会话发送文字、标准 QQ 表情或已登记图片。text 与 segments 只能选一个；segments 按顺序混排文字和表情，最多32段、累计文字8000字符，纯表情也可发送。例如 [{type:'text',text:'好呀'},{type:'face',id:'20'}]；20=偷笑、5=流泪、14=微笑、28=憨笑、76=赞。只用已登记编号，不猜名称；[QQ表情：名称] 是接收说明，写进 text 只会发送文字。mediaId 仍可追加图片。普通回复可选 readThroughSeq 提交本回合实际处理的连续已读水位，要求 qq_mark_read 仍启用且未选择主动意图，只在本次投递确认成功且回合仍有效时生效；省略时保持原行为。同一 requestId 的重复调用只能补写首次已确认回执绑定的水位，不能借重复调用处理后到消息。存在水位时返回 readCheckpoint={throughSeq,applied}；applied=false 仍表示消息已发送；有精确冻结证据时可用原创建参数补写同一水位。requestId 是本会话的创建幂等键，实际投递编号从回执或 draft.items.requestId 获取。开场输入完整时可一次发送。若返回草稿，按 preparation 补读，检查其中可选的 memoryRecall 历史线索，再决定是否用 qq_draft 继续。超时未知绝不换编号重发。Milky 私聊只支持已确认的好友。组合消息有序号仍可能缺段，按原投递编号核对。",
    z
      .object({
        requestId: str.min(1).max(200),
        text: str.max(8000).optional(),
        segments: qqSegmentsSchema.optional(),
        replyTo: str.optional(),
        atUserId: str.optional(),
        mediaId: str.optional(),
        inputReview: inputReviewSchema,
        readThroughSeq: z
          .number()
          .int()
          .min(0)
          .max(Number.MAX_SAFE_INTEGER)
          .optional(),
      })
      .strict(),
  ],
  generated_image_list: [
    "恢复并列出本角色当前聊天的原生生图记录。生图后先调用，取得 mediaId，再用 qq_send 发送；原生界面显示图片不等于 QQ 已投递。按 nextOffset 翻图片，nextSessionOffset 翻待恢复会话。不会重新生图或自动发送。",
    z
      .object({
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(20).default(10),
        sessionOffset: z.number().int().min(0).default(0),
      })
      .strict(),
  ],
  qq_delivery_status: [
    "查询本角色当前聊天的投递账本，默认只列 pending/unknown，并尝试向网关核对同群的未知投递。latest 为最近更新的回执。可用 verifyRequestId 指定实际投递编号。Milky 指定 verifyRequestId 时按已知序号核对本会话的组合消息。MILKY_CONTENT_PARTIAL 表示已发出但缺段，missing 列出缺段类型。MILKY_CONTENT_UNVERIFIED 表示内容待核对。两者都禁止重发或据此推进已读。只有可验证的回执会补记成功。创建编号用于查询原稿件。未知请求仍受防重发保护。",
    z
      .object({
        offset: z.number().int().min(0).optional(),
        limit,
        unresolvedOnly: z.boolean().optional(),
        verifyRequestId: str.optional(),
      })
      .strict(),
  ],
  qq_mark_read: [
    "仅提交当前会话已看到的安全消息水位；不能使用跨会话结果的readThroughSeq。conversation_read 的 markReadEligible 必须为 true，不能超过已展示水位。默认只提交已处理；明确决定无需回复的消息可在 noReply 传入当前回合完整展示所返回的 id 和 version，每批最多 50 项。该决定只影响以后独立回合的审阅。",
    z
      .object({
        throughSeq: z.number().int().min(0),
        noReply: z
          .array(z.object({ id: str, version: str }).strict())
          .max(50)
          .optional(),
      })
      .strict(),
  ],
  qq_set_silence: [
    "让当前会话潜水指定分钟；不解除管理员暂停。",
    z.object({ minutes: z.number().int().min(0).max(10080) }).strict(),
  ],
  qq_image_read: [
    "读取某条经历的图片或图片文件附件。id须是包含附件的经历ID；默认优先image，无image时读file，也可用source指定，index从0开始按该类型计数。file需要file_download工具和文件接收权限。GIF、APNG和动态WebP返回按时间抽取的多帧及时间信息；animation可指定时间段或连续逐帧分页。Antigravity ACP预览需按回执顺序对每个授权路径调用原生read_file，detail=original可获得同源原件路径，动图另附带时间信息的抽帧；只有拿到像素后才能描述，complete=false表示没有展示全部帧。",
    z
      .object({
        id: str,
        index: z.number().int().min(0).optional(),
        source: z.enum(["image", "file"]).optional(),
        detail: z.literal("original").optional(),
        animation,
      })
      .strict(),
  ],
  sticker_list: [
    "按标题或标签搜索自己的本地表情收藏，包括自己已命名的 QQ 官方表情。",
    z.object({ query: str.max(100).optional() }).strict(),
  ],
  sticker_collect: [
    "在本地收藏已读取或生成的图片，传 mediaId 和必填的标题 title，标签 tags 可省略。也能给已读取的 Milky 官方表情改本地备注，改名时省略 tags 保留原标签，传 [] 清空。不会上传或改 QQ 云端备注。",
    z
      .object({
        mediaId: str,
        title: str.max(300),
        tags: z.array(str.max(80)).optional(),
      })
      .strict(),
  ],
  sticker_read: [
    "查看自己已读取或收藏的图片；动图默认时间抽样，animation.mode=frames按next分页，也可指定时间段。复用原始mediaId，无需重新下载。Antigravity ACP预览需按回执顺序调用原生read_file，detail=original可获得同源原件路径，动图另附带时间信息的抽帧。",
    z
      .object({
        mediaId: str,
        animation,
        detail: z.literal("original").optional(),
      })
      .strict(),
  ],
  social_search: [
    "按 platform 和 query 搜索。source 可选 auto、native 或 index，依返回的来源区分平台读取和公开索引摘要。",
    z
      .object({
        platform: z.enum([
          "zhihu",
          "xiaohongshu",
          "bilibili",
          "weibo",
          "twitter",
          "threads",
        ]),
        query: str.max(200),
        source: z.enum(["auto", "native", "index"]).optional(),
        limit: z.number().int().min(1).max(20).optional(),
      })
      .strict(),
  ],
  social_read: [
    "只读平台内容。source=native 可验证已登录的原生读取；公开索引摘要不能当正文。",
    z
      .object({
        platform: z.enum([
          "zhihu",
          "xiaohongshu",
          "bilibili",
          "weibo",
          "twitter",
          "threads",
        ]),
        url: str,
        source: z.enum(["auto", "native", "index"]).optional(),
      })
      .strict(),
  ],
  social_comments: [
    "读取知乎、小红书、哔哩哔哩、微博或 Twitter 的评论。platform 与内容 url 使用同一平台，limit 为 1–20。Threads 仅在搜索和正文入口支持。",
    z
      .object({
        platform: z.enum([
          "zhihu",
          "xiaohongshu",
          "bilibili",
          "weibo",
          "twitter",
        ]),
        url: str,
        limit: z.number().int().min(1).max(20).optional(),
      })
      .strict(),
  ],
  web_fetch: [
    "读取公开网页，阻止内网地址与危险重定向。默认 mode text 返回去掉导航、脚本等后的网页正文（优先 article/main），非 HTML 原样返回；mode raw 返回源码。按 nextOffset 续读同一页面，nextOffset 为 null 才算读到下载内容的末尾；downloadTruncated 为 true 时页面超过下载上限，totalChars 为 null，读到末尾也不能说读过全文。读过普通聊天、个人日记或好友 QQ 空间归档后仍可按角色联网策略（自主联网、已登记精确公开网址或当前人类 requestEventId）读取公开网页；未开启自主联网时返回 AUTONOMOUS_NETWORK_REQUIRED，仅受保护工作、运维、私有仓库与私密社交来源触发来源拦截。授权只看 url，offset、maxChars 和 mode 不影响授权。",
    z
      .object({
        url: str,
        requestEventId: str.optional(),
        offset: z.number().int().min(0).default(0),
        maxChars: z.number().int().min(100).max(16000).default(12000),
        mode: z.enum(["text", "raw"]).default("text"),
      })
      .strict(),
  ],
  voice_synthesize: [
    "在 macOS 上使用管理员启用的本机 TTS 生成语音并登记audioId；这不是ASR识别，不会自动发送。",
    z.object({ text: str.min(1).max(2000) }).strict(),
  ],
  external_tools: [
    "列出管理端白名单中真实可用的外部MCP工具及参数schema；调用前发现名称和参数，不得猜测。未配置服务会明确为空。",
    z
      .object({
        serverId: str.optional(),
        offset: z.number().int().min(0).optional(),
      })
      .strict(),
  ],
  social_status: [
    "查看平台读取后端与最近探测状态；配置存在不等于已登录。",
    z.object({}).strict(),
  ],
  external_tool: [
    "调用管理端明确允许的MCP工具，服务端不接受任意服务器或工具名。图片结果登记为自己的媒体。",
    z
      .object({
        serverId: str,
        tool: str,
        requestEventId: str.optional(),
        arguments: z.record(str, z.unknown()).default({}),
        audioInput: z
          .object({
            audioId: str,
            dataArgument: str.regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/),
            mimeArgument: str.regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/).optional(),
          })
          .strict()
          .optional(),
      })
      .strict(),
  ],
};
