import { qqAccountId } from "../core/config.mjs";
import { CREATIVE_INTENTION, DESKTOP_ROLE_MAIL } from "./names.mjs";
import {
  adoptCreativeIntention,
  listCreativeIntentions,
  saveCreativeIntention,
  setCreativeIntentionState,
} from "../memory/creative-intentions.mjs";
import { subjectLogDraftText } from "../core/subject-materials.mjs";
import { assertPersonalDraft } from "../core/project-files.mjs";
import { homeDefinitions } from "./home.mjs";
import { homeGeneration, homeRevision } from "../home/policy.mjs";
import { projectSnapshotProof } from "../home/project-snapshots.mjs";
import { withInteraction } from "../core/closeness.mjs";
import {
  activityFields,
  projectReadSchema,
  writeActivity,
  readProjects,
} from "./activities.mjs";
import { correctionDefinitions, correctionTool } from "./corrections.mjs";
import { frameworkDefinitions, frameworkTool } from "./framework.mjs";
import { SUBJECT_APP_TOOLS } from "../apps/policy.mjs";
import { identityAnchors } from "../core/prompts.mjs";
import { worldProposalSchema } from "../core/world-proposal.mjs";
import { isDesktopToolContext } from "./desktop-policy.mjs";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { recallBoundary } from "../core/recall-boundary.mjs";
import { heardArchive } from "../core/world-scope.mjs";
import { worldPeers } from "../core/world-people.mjs";
import { worldSpeechWith } from "../core/elsewhere-sources.mjs";
import {
  contextProtection,
  restrictedSources,
  trackMindRecords,
} from "../core/protected-mind.mjs";
import {
  markPersonCardShown,
  markPersonItemShown,
} from "../core/person-cards.mjs";
import { PERSON_ITEM_KINDS } from "../memory/identity.mjs";
import { markMoodShown } from "../core/mood.mjs";
const text = z.string().min(1),
  ids = z.array(text).max(30),
  version = z.number().int().min(1);
const timestamp = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const restFields = {
  durationMs: z.number().int().min(60000).max(86400000),
  earlyWake: z.enum(["none", "owner", "direct"]).default("owner"),
};
const selfEditMode = z.enum(["append", "replace"]);
const reviewFields = { id: text.max(180), expectedRevision: version };
const reviewReason = z.string().trim().min(1).max(240).optional();
export const mindDefinitions = {
  ...frameworkDefinitions,
  ...correctionDefinitions,
  self_read: [
    "读取当前正式 self、身份锚点与本回合固定版本；数据库最新版不改变当前回合。",
    z.object({}).strict(),
  ],
  self_history: [
    "分页查看 self 版本历史、理由与证据。初始化模板只作历史；恢复旧版由管理端生成新版本。",
    z.object({ offset: z.number().int().min(0).default(0) }).strict(),
  ],
  self_candidates: [
    "分页读取 Self 候选的 mode、正文和回顾状态。旧候选可能没有 mode。",
    z.object({ offset: z.number().int().min(0).default(0) }).strict(),
  ],
  self_propose: [
    "提出 Self 候选，必须选 mode。增加一条习惯选 append（新增），body 只写新段落，采纳后保留原文并空一行追加。整体改写选 replace（覆盖），先 self_read，再把想保留的内容写进 body 的完整新全文，采纳后整篇替换。提供原始经历、反例、理由与当前版本，版本冲突时重读。成功返回待回顾候选。",
    z
      .object({
        body: text.max(16000),
        reason: text.max(2000),
        evidence: ids,
        counterEvidence: ids.default([]),
        mode: selfEditMode,
        scope: z.enum(["interest", "habit", "relationship"]),
        expectedVersion: version,
      })
      .strict(),
  ],
  self_review: [
    "仅主体可延后回顾 Self 候选。accept 采用候选正文，revise 用本次 body 修订并采纳，均沿用候选 mode：append（新增）只追加新段落，replace（覆盖）用完整新全文替换原文。旧候选缺 mode 时须在采纳或修订时明确选；成功返回 acceptedVersion。observe 继续观察，reject 拒绝。重复引用、同场争论不算独立证据，固定账号和权限不能改。",
    z
      .object({
        id: text,
        expectedRevision: version,
        expectedVersion: version,
        action: z.enum(["accept", "revise", "observe", "reject"]),
        mode: selfEditMode
          .optional()
          .describe("旧候选采纳或修订时补选；已有模式须与候选一致。"),
        reason: text.max(2000),
        body: text.max(16000).optional(),
      })
      .strict(),
  ],
  self_withdraw: [
    "撤回自己会话提出的候选。",
    z.object({ id: text, expectedRevision: version }).strict(),
  ],
  work_note: [
    "保存或更新有来源的未完成话题/约定；不是日记或客观事实。答应某个人的事、和某人的共同经历或相处边界改用 person_item，它跟着这个人走，到别的聊天也看得到。允许保存受保护内容，自动继承且保留上下文及来源的保护标记；保存不授予对外披露权限。返回笔记 ID 和正文。完成/更正后更新状态，事件时间从原始来源读取。",
    z
      .object({
        id: text.optional(),
        body: text.max(2000),
        evidence: ids,
        uncertainty: text.max(1000),
        status: z.enum(["open", "completed", "corrected"]).default("open"),
      })
      .strict(),
  ],
  work_notes: [
    "分页读当前会话未完成工作笔记及来源可用性。",
    z.object({ offset: z.number().int().min(0).default(0) }).strict(),
  ],
  person_note: [
    "写下或更新你对某个人的人物卡：call 是你怎么称呼对方，body 是你们的关系和你对他的印象（对这个人的情绪，比如还在生他的气，也写在这里），用你自己的视角写，是看法不是事实。evidence 至少一条本人记录 ID，可用 gaia_say 返回的 recordId 或本轮 heard 中的 heard:<eventSeq>，短标记会存为本人已听到的记录 ID，依据对方明确说过的话或你亲眼见到的事；对方自称、开玩笑的叫法或反问“你叫我什么”不等于希望你这么叫。卡片在群、私聊和世界会话共用，不要写只适合某个场合说的私事。已有卡片时 expectedRevision 填当前版本号，新卡省略。在聊天或世界遇到对方时可以想起这张卡。",
    z
      .object({
        personId: text.regex(/^\d{5,12}$/),
        call: z.string().max(40).default(""),
        body: text.max(600),
        evidence: ids.min(1),
        expectedRevision: version.optional(),
      })
      .strict(),
  ],
  person_notes: [
    "读取来源仍可用的人物卡和修订。给 personIds 读指定的人（含证据与旧版本，以及 people 里写了这个人的最近三篇日记的标题）；省略时按最近更新分页列出全部。",
    z
      .object({
        personIds: z
          .array(text.regex(/^\d{5,12}$/))
          .min(1)
          .max(20)
          .optional(),
        offset: z.number().int().min(0).default(0),
      })
      .strict(),
  ],
  person_item: [
    "记下或更新你和某个人之间的一件事。personId 用对方绑定的 QQ 号，群、私聊和世界会话共用。kind 为 promise（真打算兑现的约定）、shared（一起经历过的事）或 boundary（对方表达的相处分寸）。想长久记下共同经历时，shared 可引用别处近况的 continuation.id，只记录你自己的看法。body 用自己的话写，最多 300 字。evidence 至少一条本人记录 ID，可用 qq_send 或 gaia_say 回执的 recordId，也可用本轮 heard 里的 heard:<eventSeq>，保存时转为真实记录 ID。新记录省略 id，改期用原 id、当前 expectedRevision、新 body 和依据，保持 open。交代清楚后用原 id 和当前版本记 done，取消或不再适用记 dropped。写 outcome 和约定或改期之后的对话依据，可用对方说的话或自己向对方交代的话。世界里听到的看发言人，主人须有对应身份并亲自说过，在线不算。自己说的只要同伴在发表时的听众中即可，多人同样适用，无需点名、callResident 或等对方回应。你判断有没有讲清楚、了结哪一条。想过或见面本身不算交代。记得私聊出处，结合场合决定如何表达。",
    z
      .object({
        id: text.optional(),
        personId: text.regex(/^\d{5,12}$/),
        kind: z.enum(PERSON_ITEM_KINDS).optional(),
        body: text.max(300).optional(),
        evidence: ids.min(1),
        status: z.enum(["open", "done", "dropped"]).default("open"),
        outcome: z.string().max(300).default(""),
        expectedRevision: version.optional(),
      })
      .strict(),
  ],
  person_items: [
    "读取你和某些人之间记下的事（答应的事、共同经历、相处边界）：给 personIds 读这些人来源仍可用的记录和修订，没了结的在前，附最近关掉的五条；省略时按最久未了结的在前分页列出所有人的 open 记录，可用 kind 只看一类。",
    z
      .object({
        personIds: z
          .array(text.regex(/^\d{5,12}$/))
          .min(1)
          .max(20)
          .optional(),
        kind: z.enum(PERSON_ITEM_KINDS).optional(),
        offset: z.number().int().min(0).default(0),
      })
      .strict(),
  ],
  project: [
    "项目新建给 title/why（最多5个进行中），更新给 id/expectedRevision、真实 progress、来源 evidence/files、后续 next/blocker；done/dropped 须 outcome。个人项目用 draftFileId 指定一份文本为原稿，自动关联该文件，后来添加参考资料仍可用 projects(id) 的 currentDraft 找到最新修订。shared.participants 填明确同意者，创建附本轮 participantEventId；turn 指轮次、pending 留选项、draft 存整稿，不代选。QQ活动仅原聊天继续，管理员明确加入的 mode=console 可在空闲主体继续。先 projects(id) 按返回指引读全旧稿与贡献；administratorRead 只确认阅读和摘要，不混入修改或授予QQ发送权限。",
    z
      .object({
        ...activityFields,
        draftFileId: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        id: text.optional(),
        title: z.string().max(60).optional(),
        why: z.string().max(300).optional(),
        progress: z.string().max(300).default(""),
        evidence: ids.default([]),
        files: z
          .array(z.string().regex(/^[a-f0-9]{64}$/))
          .max(10)
          .default([]),
        next: z.string().max(200).optional(),
        blocker: z.string().max(200).optional(),
        status: z.enum(["active", "paused", "done", "dropped"]).optional(),
        outcome: z.string().max(300).default(""),
        expectedRevision: version.optional(),
      })
      .strict(),
  ],
  projects: [
    "读取项目：个人项目用 id 读状态，currentDraft 是已标记原稿的最新可读版本，可用 file_read 读正文。共同活动用 id 读当前状态、原稿、贡献与历史；revision 读旧版，offset/maxChars 续读正文，historyOffset 翻历史。省略 id 列当前场合可见的项目。",
    projectReadSchema,
  ],
  [CREATIVE_INTENTION]: [
    "空闲主人格可选用的个人创作意愿。save 只记想法，用 title/why，若采用梦中项目灵感则复制 inspiration 中的 dreamId/index，同一灵感重复保存返回原记录。adopt 给 id/expectedRevision 开始创作，可用 projectId 关联已有个人项目；返回 projectId 后用 projects 查进度和 currentDraft。首次存稿用 project 的 draftFileId 标明原稿；续写先 file_read 读当前稿，用 file_revise 保存新稿，再用 project 更新 draftFileId 和真实进度。list 可按状态查看，省略状态也能找回暂停或已放弃的记录，用 nextOffset 续查。set_state 给 id/expectedRevision/status，paused 可搁置未采纳的想法或已开始的项目，并暂停提示。active 恢复到之前的阶段；若返回 idea，须另用 adopt 才立项。abandoned 放弃但保留作品。源梦不可用时，列表仍保留你此前记下的想法，可以自主采纳；不再引用原梦。若返回 sharedActivity=true，暂停、恢复或放弃只作用于个人意愿，共同活动照常进行；通过 projects 按原有权限查阅共同活动正文。想做就做，不需要每轮记或继续。",
    z.discriminatedUnion("action", [
      z.strictObject({
        action: z.literal("list"),
        status: z
          .enum(["idea", "active", "paused", "abandoned", "completed"])
          .optional(),
        offset: z.number().int().min(0).default(0),
      }),
      z.strictObject({
        action: z.literal("save"),
        title: text.trim().min(1).max(60),
        why: text.trim().min(1).max(300),
        inspiration: z
          .strictObject({
            dreamId: text.max(120),
            index: z.number().int().min(0).max(2),
          })
          .optional(),
      }),
      z.strictObject({
        action: z.literal("adopt"),
        id: text.max(120),
        expectedRevision: version,
        projectId: text.max(120).optional(),
      }),
      z.strictObject({
        action: z.literal("set_state"),
        id: text.max(120),
        expectedRevision: version,
        status: z.enum(["active", "paused", "abandoned"]),
      }),
    ]),
  ],
  mood_set: [
    "记下你此刻的心情和原因。不是必须的：心情真的变了再写，不用每轮都写，也不用为了写而写。mood 用几个字说心情，intensity 是有多强烈（1 很轻，5 非常强烈）；reason 说为什么变好或变坏、是因为什么事，可在 evidence 附上引起变化的记录 ID。hours 是这份心情大约持续多久（0.5–24，默认 4），到期后就不再提示；之后心情又变了就再写一次。clear=true 表示心情已经过去、回到平常，这时只需要 reason。强度 4 以上、仍在有效期内的心情，要改变或清除它，evidence 里必须有一条在它之后发生的记录：可以是对方后来的解释、别人的话，也可以是你自己的 subject_log，比如回头想清了那场误会，或者去做了别的事、缓过来了；没有新的原因就让它保持，到期会自然结束。平复不需要等谁来哄。心情影响你怎么说、想不想参与某个话题，但不要拿它向人讨安慰或要别人哄你。冲着某个人的情绪（比如生某人的气）写进那个人的人物卡（person_note），这里只写你整体的状态，也别把对一个人的不满带到不相干的群和人身上。心情在你所有群聊和私聊之间共享，只给你自己看，但原因要写成在别的聊天里想起来也无妨的说法。想配个表情，可以用 sticker_list 按心情搜你自己收藏的表情。",
    z
      .object({
        mood: z.string().max(40).optional(),
        intensity: z.number().int().min(1).max(5).optional(),
        reason: text.max(300),
        hours: z.number().min(0.5).max(24).default(4),
        evidence: ids.max(10).default([]),
        clear: z.boolean().default(false),
      })
      .strict(),
  ],
  mood_read: [
    "读取你当前仍有效的心情和最近十次心情变化（含原因）。",
    z.object({}).strict(),
  ],
  intent_create: [
    "创建普通聊天意图（不是正式提醒），允许带保护标记保存。主体不能直接发送；目标聊天可暂缓/放弃，受保护资料不向未经授权的目标自动交接或发送。主题跨群去重；expiresAt/eligibleAt 为 Unix 毫秒。",
    z
      .object({
        topic: text.max(300),
        target: text.regex(/^(group|private):\d+$/),
        reason: text.max(2000),
        background: z.string().max(3000).default(""),
        evidence: ids.default([]),
        eligibleAt: z.number().int().optional(),
        expiresAt: z.number().int(),
        expectsResponse: z.boolean().default(false),
      })
      .strict(),
  ],
  intent_list: [
    "读取主体意图状态和发送结果；可按目标和有效状态分页。已交接不能重复交接。",
    z
      .object({
        offset: z.number().int().min(0).default(0),
        target: text.regex(/^(group|private):\d+$/).optional(),
        activeOnly: z.boolean().default(false),
      })
      .strict(),
  ],
  intent_update: [
    "取消或暂缓有效意图；需要 revision，不能修改已发送内容。",
    z
      .object({
        id: text,
        expectedRevision: version,
        action: z.enum(["cancel", "defer"]),
        reason: text.max(2000),
        eligibleAt: z.number().int().optional(),
      })
      .strict(),
  ],
  subject_log: [
    "空闲时间结束前记一笔：做了什么、发现了什么、下次想接着做什么。下次空闲时间会先看到最近几条，管理员也能看到。选择休息也要记录原因。found 可附上浏览/读取工具返回的 sourceRecordId。返回日志 ID、摘要及已填写的下一步。",
    z
      .object({
        did: z.enum([
          "browsed",
          "searched",
          "read",
          "wrote",
          "reviewed",
          "reached-out",
          "rested",
        ]),
        summary: text.max(200),
        found: z
          .array(
            z
              .object({
                title: text.max(120),
                sourceRecordId: text.max(80).optional(),
              })
              .strict(),
          )
          .max(3)
          .default([]),
        next: z.string().max(100).default(""),
        restReason: z
          .enum(["recent", "no-interest", "budget", "quiet"])
          .optional(),
      })
      .strict(),
  ],
  subject_mail: [
    "给同一角色的另一会话递一句话，可以回应也可以沉默。send 填本次 requestId 和 text。群、私聊、在场桌面和 @world 默认寄给主人格；主人格发送时用 target 指定自己的已知、获准会话，回复时可用对方传来并且已收取的 id 作为 replyTo，自动找回来源。list 分页或按 id 查本会话往来元数据和交付状态，正文随接收方获准的开场出现。queued 是已入队，received 是接收方模型已收到；原 requestId 与原参数可重试。递话无需审批，只在框架内交付，不发送 QQ、不发布桌边消息、不执行世界动作。首封与首个回话可及时安排，后续主动续聊通常等 30 秒，仍按原有暂停、休息和唤醒额度调度。没有新 send 就停。",
    z.discriminatedUnion("action", [
      z.strictObject({
        action: z.literal("send"),
        requestId: text.regex(/^[A-Za-z0-9_-]{1,100}$/),
        text: z.string().trim().min(1).max(800),
        target: z
          .string()
          .regex(
            /^(?:@subject|@desktop|@world|(?:group|private):[1-9]\d{0,19})$/,
          )
          .optional(),
        replyTo: z.uuid().optional(),
      }),
      z.strictObject({
        action: z.literal("list"),
        id: z.uuid().optional(),
        offset: z.number().int().nonnegative().default(0),
      }),
    ]),
  ],
  subject_inbox_submit: [
    "把一项提议交给同一角色的主人格。获准的 QQ 群聊、私聊、桌面和 @world 可递交 world-action：proposal 填 kind、tool（gaia_act、garden_act 或 room_scene_patch）、parameters 和可选 note。parameters 按当前可操作对象、版本和结构化字段填写。不传角色、会话或内部 requestId。从主人格递交的 world-action 交给你的 @world 现场决定；其他会话递交的提议交给主人格。只排队等待接收会话判断；不代表执行、投递或获得新授权。普通聊天也可提议休息、联系、工作接力、小窝布置或发布等。管理员明确托付 QQ 定时提醒时用 reminder，eventId 填本轮展示的原始来信 ID，minutes 从来信算起，note 写清事项。桌面也可提议联系和工作接力。usefulUntil 表示有用期限；同一来源重试请保留外层 requestId 与原参数。",
    z
      .object({
        requestId: text.regex(/^[A-Za-z0-9_-]{1,100}$/),
        usefulUntil: timestamp.optional(),
        identityGeneration: homeGeneration.optional(),
        proposal: z.discriminatedUnion("kind", [
          worldProposalSchema,
          ...homeDefinitions.room_intent_submit[1].shape.proposal.options,
          z
            .object({
              kind: z.literal("focus"),
              durationMs: restFields.durationMs.optional(),
              note: text.max(400),
            })
            .strict(),
          z
            .object({
              kind: z.literal("reflection"),
              evidence: ids.min(1).max(8),
              note: text.max(400).optional(),
            })
            .strict(),
          z
            .object({
              kind: z.literal("rest"),
              durationMs: restFields.durationMs.optional(),
            })
            .strict(),
          z
            .object({
              kind: z.literal("contact"),
              target: text.regex(/^(group|private):\d{1,20}$/),
              note: text.max(400).optional(),
            })
            .strict(),
          z
            .object({
              kind: z.literal("reminder"),
              eventId: text.max(100),
              minutes: z.number().int().min(10).max(1440),
              note: z.string().trim().min(1).max(200),
            })
            .strict(),
          z
            .object({
              kind: z.literal("handoff"),
              reference: z
                .object({
                  type: z.enum(["work-note", "project"]),
                  id: text.max(100),
                })
                .strict(),
              note: text.max(400).optional(),
            })
            .strict(),
        ]),
      })
      .strict(),
  ],
  subject_inbox_list: [
    "主人格和 @world 用 offset 分页查看各自收到的当前提议；按 id 也能查看自己提交的提议回执。来源聊天或桌面只看该会话自己的回执。查询某项 world-action 时用 id=world:<uuid>，可读到审批进度、主人格的理由、实际结果和当时的世界状态。长时照料先返回 running，结束后会用同一提议 ID 再反馈。主人格还可回查审批细节。",
    z
      .object({
        offset: z.number().int().min(0).default(0),
        id: z.templateLiteral(["world:", z.uuid()]).optional(),
      })
      .strict(),
  ],
  subject_inbox_decide: [
    "主人格和 @world 各自处理收到的提议。@world 只处理主人格递交的 world-action。world-action 用 accept 决定并执行一项世界动作，或用 dismiss 放下，两者都要带简短理由 reason（1 至 240 字）。执行状态为 executing 或待核对时，用原提议 id、当前版本和 accept 完成先前决定，不另开新动作。提交、采纳和真实执行结果分别判断。rest 选休息时长；focus 选专注时长；take 接下工作或相处回顾；accept 也可采纳 QQ 托付提醒、原有联系或小窝提议。批准提醒前用 memory_read 核对原始托付。旧小窝提议用 execute 并传当前版本。contact 另设联系有效期；defer 指定再看时间。",
    z.discriminatedUnion("action", [
      z
        .object({
          ...reviewFields,
          action: z.literal("accept"),
          reason: reviewReason,
        })
        .strict(),
      z
        .object({
          ...reviewFields,
          action: z.literal("execute"),
          expectedLayoutRevision: homeRevision.optional(),
          expectedItemRevision: homeRevision.optional(),
        })
        .strict(),
      z
        .object({
          ...reviewFields,
          action: z.literal("focus"),
          durationMs: restFields.durationMs,
        })
        .strict(),
      z
        .object({ ...reviewFields, action: z.literal("rest"), ...restFields })
        .strict(),
      z
        .object({
          ...reviewFields,
          action: z.literal("contact"),
          eligibleAt: timestamp.optional(),
          expiresAt: timestamp,
        })
        .strict(),
      z.object({ ...reviewFields, action: z.literal("take") }).strict(),
      z
        .object({
          ...reviewFields,
          action: z.literal("defer"),
          reviewAt: timestamp,
        })
        .strict(),
      z
        .object({
          ...reviewFields,
          action: z.literal("dismiss"),
          reason: reviewReason,
        })
        .strict(),
    ]),
  ],
  subject_next_wake: [
    "仅主人格可安排一次空闲唤醒。用 minutes 设置 10 至 1440 分钟后的时间，note 简记届时要做什么。新设定替换上次，到期备忘按常规行动所需体力判断，不足时会顺延，作息与暂停规则仍生效。",
    z
      .object({
        minutes: z.number().int().min(10).max(1440),
        note: z.string().trim().min(1).max(200),
      })
      .strict(),
  ],
  subject_rest: [
    "主人格自主决定休息 1 分钟至 24 小时。已有回合收尾后开始计时，休息期间加速恢复体力，无需开启收件箱。只决定休息不消耗体力，附带 subject_log 也免费；同轮其他行动照常结算。earlyWake 选 none（到期）、owner（主人私聊）或 direct（也允许符合唤醒策略的 @ 或引用）；原有暂停、权限和额度仍生效。",
    z.object(restFields).strict(),
  ],
  intent_decide: [
    "仅目标聊天结合现场决定 send/defer/cancel/complete。send 后使用启用 QQ 工具发一次；无关来信不能 complete，完成需提供相关新来信证据。",
    z
      .object({
        id: text,
        expectedRevision: version,
        action: z.enum(["send", "defer", "cancel", "complete"]),
        reason: text.max(2000),
        evidence: ids.optional(),
      })
      .strict(),
  ],
};
export const CHAT_MIND_TOOLS = Object.keys(mindDefinitions).filter(
  (n) =>
    ![
      "self_review",
      "subject_log",
      "subject_next_wake",
      CREATIVE_INTENTION,
    ].includes(n),
);
export const SUBJECT_TOOLS = [
  ...Object.keys(frameworkDefinitions),
  "memory_corrections",
  "memory_correction_review",
  "github_capabilities",
  "github_search",
  "github_read",
  ...SUBJECT_APP_TOOLS,
  "memory_search",
  "memory_related",
  "memory_read",
  "conversation_read",
  "diary_write",
  "diary_revise",
  "self_read",
  "self_history",
  "self_candidates",
  "self_review",
  "self_propose",
  "self_withdraw",
  "work_note",
  "work_notes",
  "person_note",
  "person_notes",
  "person_item",
  "person_items",
  "project",
  "projects",
  CREATIVE_INTENTION,
  "mood_set",
  "mood_read",
  "file_list",
  "file_read",
  "file_create",
  "file_revise",
  "file_delete",
  "intent_create",
  "intent_list",
  "intent_update",
  "story_circle",
  "subject_log",
  "subject_mail",
  "subject_inbox_list",
  "subject_inbox_decide",
  "subject_rest",
  "subject_next_wake",
  "qq_profile_read",
  "qq_profile_update",
  "qzone_read",
  "qzone_post",
];
// A short reference exists only for the input this particular turn accepted.
// Persist the personal record ID so subsequent turns need no presentation token.
function personEvidence(runtime, ctx, memory, args) {
  const turn = ctx.worldTurn;
  const evidence = args.evidence.map((id) => {
    if (!id.startsWith("heard:")) return id;
    const item =
      turn?.presented && turn.heard.find((x) => "heard:" + x.eventSeq === id);
    const row = item && heardArchive(memory, turn.presence, item.eventSeq);
    if (!row || row.body !== item.text)
      throw Error("EVIDENCE_NOT_OWNED_OR_MISSING");
    return row.id;
  });
  recallBoundary(runtime, ctx).assert({ evidence });
  return { ...args, evidence };
}

// A new revision can be usable even if a source cited by an older one expired.
function visibleHistory(record, allowed) {
  return record.history?.length
    ? { ...record, history: record.history.filter(allowed) }
    : record;
}

function executeMindTool(runtime, ctx, name, args) {
  const a = runtime.agent(ctx.agentId),
    m = runtime.memory.bind(a.id),
    identity = m.identity,
    now = runtime.now();
  // Shared self and person cards cannot carry restricted material. Scoped notes
  // and intentions instead retain protection on storage, reads, handoff and
  // actual delivery.
  const stateOnlyCorrection =
    name === "memory_correction_review" &&
    args.action === "updated" &&
    args.reason === undefined;
  if (
    !stateOnlyCorrection &&
    (name === CREATIVE_INTENTION
      ? args.action !== "list"
      : [
          "memory_correct",
          "memory_correction_review",
          "self_propose",
          "self_review",
          "person_note",
          "person_item",
          "project",
          "mood_set",
          "subject_next_wake",
        ].includes(name)) &&
    restrictedSources(runtime, ctx).restricted
  )
    throw Error("RESTRICTED_CONTEXT_MIND_WRITE_BLOCKED");
  if (name in correctionDefinitions)
    return correctionTool(runtime, ctx, name, args);
  if (name in frameworkDefinitions)
    return frameworkTool(runtime, ctx, name, args);
  if (name === "self_read")
    return {
      current: (() => {
        const current = identity.withEvidence(identity.current());
        recallBoundary(runtime, ctx).assert(current);
        return current;
      })(),
      turnSelfVersion: ctx.selfVersion,
      anchors: identity.anchors(a),
      identity: identityAnchors(runtime.config, a),
    };
  if (name === "self_history" || name === "self_candidates") {
    const rows =
      name === "self_history"
        ? identity.history()
        : identity.list("self_candidates");
    return {
      items: recallBoundary(runtime, ctx).rows(
        rows
          .slice(args.offset, args.offset + 10)
          .map((row) => identity.withEvidence(row)),
      ),
      nextOffset: args.offset + 10 < rows.length ? args.offset + 10 : null,
    };
  }
  if (name === "self_propose") {
    if (isDesktopToolContext(ctx))
      runtime.assertSafeOutput(ctx, JSON.stringify(args));
    return identity.propose(args, ctx, a.selfPolicy, now);
  }
  if (name === "self_review")
    return identity.review(args, ctx, a.selfPolicy, now);
  if (name === "self_withdraw")
    return identity.withdraw(args.id, args.expectedRevision, ctx, now);
  if (name === "work_note") {
    if (isDesktopToolContext(ctx))
      runtime.assertSafeOutput(ctx, JSON.stringify(args));
    return identity.saveNote(
      args,
      ctx.conversation,
      now,
      contextProtection(runtime, ctx),
    );
  }
  if (name === "work_notes") {
    const rows = recallBoundary(runtime, ctx).rows(
      identity.notes(ctx.conversation),
    );
    return {
      items: rows.slice(args.offset, args.offset + 8),
      nextOffset: args.offset + 8 < rows.length ? args.offset + 8 : null,
    };
  }
  if (name === "person_note") {
    const saved = identity.savePersonCard(
      personEvidence(runtime, ctx, m, args),
      {
        writtenIn: ctx.conversation,
        now,
      },
    );
    const card = withInteraction(
      m,
      identity.personCard(saved.personId),
      now,
      qqAccountId(runtime.config, a),
    );
    markPersonCardShown(m, ctx.conversation, card);
    return visibleHistory(card, recallBoundary(runtime, ctx).allowed);
  }
  if (name === "person_notes") {
    const boundary = recallBoundary(runtime, ctx);
    const viewCard = (card) => ({
      ...withInteraction(
        m,
        visibleHistory(card, boundary.allowed),
        now,
        qqAccountId(runtime.config, a),
      ),
      ...m.corrections.annotation("person", card.id, card.revision),
    });
    if (args.personIds) {
      const cards = args.personIds.map((id) => {
        const card = identity.personCard(id);
        return card && boundary.allowed(card) ? card : null;
      });
      return {
        items: cards.filter(Boolean).map((card) => {
          // Titles only, behind the same boundary as any diary read; the
          // diaries shown count as read (mindTool tracks them).
          const diaries = boundary
            .rows(m.diariesAbout(card.personId))
            .slice(0, 3)
            .map(({ id, title, updatedAt, corrections }) => ({
              id,
              title,
              updatedAt,
              ...(corrections ? { corrections } : {}),
            }));
          return { ...viewCard(card), diaries };
        }),
        missing: args.personIds.filter((_, i) => !cards[i]),
      };
    }
    const rows = identity.personCards().filter(boundary.allowed);
    return {
      items: rows.slice(args.offset, args.offset + 20).map(viewCard),
      total: rows.length,
      nextOffset: args.offset + 20 < rows.length ? args.offset + 20 : null,
    };
  }
  if (name === "person_item") {
    const item = identity.savePersonItem(
      personEvidence(runtime, ctx, m, args),
      {
        worldMessageWith: (kind, source, personId) =>
          worldSpeechWith(
            runtime,
            kind,
            source,
            worldPeers(runtime, ctx.agentId, [personId])[0] ?? { personId },
          ),
        writtenIn: ctx.conversation,
        now,
      },
    );
    markPersonItemShown(m, ctx.conversation, item);
    return visibleHistory(item, recallBoundary(runtime, ctx).allowed);
  }
  if (name === "person_items") {
    const { allowed } = recallBoundary(runtime, ctx);
    if (args.personIds)
      return {
        people: args.personIds.map((personId) => {
          const rows = identity
            .personItems(personId)
            .filter(allowed)
            .map((x) => ({
              ...visibleHistory(x, allowed),
              ...m.corrections.annotation("item", x.id, x.revision),
            }))
            .filter((x) => !args.kind || x.kind === args.kind);
          return {
            personId,
            open: rows.filter((x) => x.status === "open"),
            recentlyClosed: rows.filter((x) => x.status !== "open").slice(0, 5),
          };
        }),
      };
    const rows = identity
      .openPersonItems(args.kind)
      .filter(allowed)
      .map((x) => ({
        ...visibleHistory(x, allowed),
        ...m.corrections.annotation("item", x.id, x.revision),
      }));
    return {
      items: rows.slice(args.offset, args.offset + 20),
      total: rows.length,
      nextOffset: args.offset + 20 < rows.length ? args.offset + 20 : null,
    };
  }
  if (name === "project") {
    // Works are the agent's own files, and a shared project never points at
    // protected material.
    if (args.draftFileId) {
      assertPersonalDraft(runtime, ctx, args.draftFileId);
      args = {
        ...args,
        files: [...new Set([...args.files, args.draftFileId])],
      };
    }
    for (const fileId of args.files) {
      if (!runtime.files) throw Error("FILE_LIBRARY_UNAVAILABLE");
      recallBoundary(runtime, ctx).assert(runtime.files.metadata(a.id, fileId));
    }
    const old = args.id ? identity.project(args.id) : null;
    if (
      args.shared ||
      args.draft ||
      args.participantEventId ||
      args.administratorRead ||
      old?.activity
    ) {
      if (args.draftFileId) throw Error("INVALID_PROJECT");
      return writeActivity(runtime, ctx, args, old);
    }
    return identity.saveProject(
      {
        ...args,
        homeSnapshotProvenance: projectSnapshotProof(runtime, ctx, old, args),
      },
      { writtenIn: ctx.conversation, now },
    );
  }
  if (name === "projects") return readProjects(runtime, ctx, args);
  if (name === CREATIVE_INTENTION) {
    if (
      ctx.conversation !== "@subject" ||
      !(a.subject?.enabled || a.behavior?.proactive?.enabled)
    )
      throw Error("TOOL_DISABLED");
    const { action, ...input } = args;
    const meta = { writtenIn: ctx.conversation, now };
    if (action === "list") {
      const rows = listCreativeIntentions(m).filter(
        (item) => !input.status || item.status === input.status,
      );
      const end = input.offset + 10;
      return {
        items: rows.slice(input.offset, end),
        nextOffset: end < rows.length ? end : null,
      };
    }
    if (action === "save") {
      if (
        input.inspiration &&
        !(a.dream?.enabled && a.dream.imaginative?.enabled)
      )
        throw Error("TOOL_DISABLED");
      return saveCreativeIntention(m, input, meta);
    }
    if (action === "adopt") return adoptCreativeIntention(m, input, meta);
    return setCreativeIntentionState(m, input, meta);
  }
  if (name === "mood_set") {
    const mood = identity.setMood(args, {
      writtenIn: ctx.conversation,
      now,
    });
    markMoodShown(m, ctx.conversation, mood);
    return mood;
  }
  if (name === "mood_read")
    return {
      current: identity.currentMood(now),
      recent: identity.moodHistory(10),
    };
  if (name === "subject_log") {
    if (ctx.conversation !== "@subject") throw Error("TOOL_DISABLED");
    if (args.did === "rested" && !args.restReason)
      throw Error("SUBJECT_LOG_REQUIRES_REASON");
    const mood = identity.currentMood(now);
    const record = m.append({
      dedupe: "subject-log:" + ctx.turnId + ":" + randomUUID(),
      conversation: "@subject",
      kind: "subject.log",
      direction: "internal",
      status: "observed",
      body: [args.summary, args.next && "下次：" + args.next]
        .filter(Boolean)
        .join("\n"),
      payload: {
        ...args,
        turnId: ctx.turnId,
        // The mood in effect, by reference only.
        ...(mood ? { moodId: mood.id } : {}),
        // Inherit what this turn read, like work notes do.
        ...contextProtection(runtime, ctx),
      },
    });
    ctx.subjectLogged = true;
    return {
      id: record.id,
      recorded: true,
      summary: args.summary,
      ...(args.next && { next: args.next }),
    };
  }
  if (name === "subject_mail") return runtime.subjectMail.tool(ctx, args);
  if (name === "subject_inbox_submit")
    return runtime.subjectInbox.submit(ctx, args);
  if (name === "subject_inbox_list")
    return runtime.subjectInbox.list(ctx, args);
  if (name === "subject_inbox_decide")
    return runtime.subjectInbox.decide(ctx, args);
  if (name === "subject_rest") return runtime.subjectInbox.rest(ctx, args);
  if (name === "subject_next_wake")
    return runtime.subject.scheduleNextWake(ctx, args);
  if (name === "intent_create") return runtime.subject.create(ctx, args);
  if (name === "intent_list") {
    const rows = recallBoundary(runtime, ctx)
      .rows(identity.list("intentions"))
      .filter(
        (i) =>
          (!args.target || i.target === args.target) &&
          (!args.activeOnly ||
            ![
              "cancelled",
              "completed",
              "expired",
              "failed",
              "unknown",
            ].includes(i.status)),
      );
    return {
      items: rows.slice(args.offset, args.offset + 20),
      total: rows.length,
      nextOffset: args.offset + 20 < rows.length ? args.offset + 20 : null,
    };
  }
  if (name === "intent_update") return runtime.subject.update(ctx, args);
  if (name === "intent_decide") return runtime.subject.decide(ctx, args);
  throw Error("UNKNOWN_TOOL");
}

// Frozen excerpts retain the same disclosure boundary as ordinary memory reads,
// including when the live record has subsequently disappeared.
export function mindTool(runtime, ctx, name, args) {
  const result = executeMindTool(runtime, ctx, name, args);
  if (name === "projects" && isDesktopToolContext(ctx)) {
    const projects = result.items || [result.project || result];
    trackMindRecords(
      runtime,
      ctx,
      projects.flatMap((project) => [project, ...(project.steps || [])]),
      "project",
    );
  }
  if (name === "work_note" || name === "work_notes")
    trackMindRecords(
      runtime,
      ctx,
      name === "work_note" ? [result] : result.items,
    );
  if (name.startsWith("intent_"))
    trackMindRecords(
      runtime,
      ctx,
      name === "intent_list" ? result.items : [result],
      "intent",
    );
  if (name === "person_notes")
    for (const card of result.items)
      for (const diary of card.diaries || []) ctx.privateRead.add(diary.id);
  for (const row of [result, result?.current, ...(result?.items || [])]) {
    for (const proof of [row?.evidenceSnapshot, row?.counterEvidenceSnapshot]) {
      for (const ref of proof?.references || []) {
        if (
          ref.type === "diary" ||
          (ref.metadata?.conversation !== ctx.conversation &&
            !(
              ref.metadata?.kind === "app.observation" &&
              ref.metadata?.origin === "app-browser"
            ))
        )
          ctx.privateRead.add(ref.id);
      }
    }
  }
  if (
    ctx.conversation === "@subject" &&
    ["subject_log", "work_note", "work_notes"].includes(name) &&
    ctx.allowedTools?.includes(DESKTOP_ROLE_MAIL) &&
    runtime.desktopRoleMailbox.unified(ctx.agentId)
  ) {
    const sources =
      name === "subject_log"
        ? [
            {
              kind: "subject-log",
              sourceId: result.id,
              text: subjectLogDraftText(result),
            },
          ]
        : (name === "work_note" ? [result] : result.items)
            .filter(
              (row) => row.status === "open" && typeof row.body === "string",
            )
            .map(({ id, body }) => ({
              kind: "subject-note",
              sourceId: id,
              text: body,
            }));
    if (sources.length)
      runtime.stageToolOutput(ctx, result, [
        {
          value: result,
          expected: JSON.parse(JSON.stringify(result)),
          // The backend confirms this exact result before a later tool can select it.
          commit() {
            const replaced = new Set(sources.map(({ sourceId }) => sourceId));
            ctx.desktopRoleMailSources = [
              ...(ctx.desktopRoleMailSources ?? []).filter(
                ({ sourceId }) => !replaced.has(sourceId),
              ),
              ...sources,
            ];
          },
        },
      ]);
  }
  ctx.persistTaint?.();
  return result;
}
