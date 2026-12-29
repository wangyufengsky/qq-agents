import {
  groupMember,
  poke,
  voiceRecord,
  stickerList,
  collectSticker,
  remarkSticker,
} from "../transport/operations.mjs";
import { mediaUrl, resourceTransport } from "../core/qq-resources.mjs";
import { trackSocial } from "../core/social-protection.mjs";
import { allowed } from "../core/config.mjs";
import { recallBoundary } from "../core/recall-boundary.mjs";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { chatText } from "../memory/chat-word-mask.mjs";
import { ownedEvent, readForward, forwardPayload } from "./forward.mjs";
import { resolveImage } from "../multimodal/image.mjs";
import { mediaLimits } from "../multimodal/limits.mjs";
import { readEventImage, assertImageSource, viewImage } from "./image-read.mjs";
import { modelScheduleSchema } from "./schedule-schema.mjs";
import { draftReceiptHelp, inputReviewSchema } from "./input-review.mjs";
import { sendDraftTool } from "./qq-drafts.mjs";
import { transcriptKey } from "../memory/store.mjs";
import { qqSegmentsSchema } from "./qq-message.mjs";

const str = z.string(),
  id = str.min(1).max(200),
  object = (s) => z.object(s).strict();
const taskFields = {
  name: str.min(1).max(100),
  kind: z.enum(["text", "ai"]),
  text: str.max(2000).optional(),
  instruction: str.max(1000).optional(),
  targets: z
    .array(str.regex(/^(group|private):\d+$/))
    .min(1)
    .max(10)
    .optional(),
  schedule: modelScheduleSchema,
  timezone: str.optional(),
  maxRuns: z.number().int().min(1).max(100000).nullable().optional(),
  jitterMin: z.number().int().min(0).max(30).optional(),
  missedPolicy: z.enum(["skip", "grace"]).optional(),
  enabled: z.boolean().optional(),
};
export const legacyDefinitions = {
  qq_wait_for_messages: [
    "等待当前会话的新消息并观察安静窗口，暂停会立即中断。reason=memory 时 memoryRecall 是内部异步回忆，可以自行决定要不要补充，QQ 来信和已读进度另计。通常省略 afterSeq，从本轮已展示页尾继续等新消息。显式 afterSeq 只接受当前安全连续水位及之前的位置，不能直接填分页游标 nextAfterSeq。",
    object({
      timeoutMs: z.number().int().min(1).max(600000).optional(),
      quietMs: z.number().int().min(0).max(60000).optional(),
      afterSeq: z.number().int().min(0).optional(),
    }),
  ],
  qq_set_wake_config: [
    "完成睡前观察后设置本会话睡眠及条件唤醒；不解除暂停或静默。",
    object({
      sleepMs: z.number().int().min(1000).max(31536000000).optional(),
      infinite: z.boolean().optional(),
      mode: z.enum(["active", "diving"]).optional(),
      triggers: object({
        mentions: z.boolean().optional(),
        names: z.boolean().optional(),
        private: z.boolean().optional(),
        questions: z.boolean().optional(),
        poke: z.boolean().optional(),
        participation: z.number().min(0).max(1).optional(),
        keywords: z.array(str.min(1).max(80)).max(50).optional(),
        speakerIds: z.array(str.regex(/^\d+$/)).max(50).optional(),
      }).optional(),
    }),
  ],
  qq_send_burst: [
    "自然分条补充时使用：messages 中每个元素是一条独立 QQ 消息，可以是文字字符串或 {segments:[{type:'text',text:'好呀'},{type:'face',id:'20'}]}；每条最多32段、累计文字2000字符，表情只用已登记编号，20=偷笑。正文换行不会分条，接收说明 [QQ表情：名称] 写进文字不会转换成表情。按 self 与场景决定长短和条数，不强制连发或机械切碎长文。requestId 最多 198 字符，条数还受角色 burstMax 限制。省略 gapMs 使用配置的自然间隔；每条独立回执，未知结果停止，不自动重发。" +
      draftReceiptHelp,
    object({
      requestId: id.meta({ maxLength: 198 }),
      inputReview: inputReviewSchema,
      messages: z
        .array(
          z.union([
            str.min(1).max(2000),
            object({ segments: qqSegmentsSchema }),
          ]),
        )
        .min(1)
        .max(10),
      gapMs: z.number().int().min(0).max(30000).optional(),
    }),
  ],
  qq_list_voices: [
    "查看自己的语音库，可按名称检索和分页。",
    object({
      query: str.max(100).optional(),
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(50).optional(),
    }),
  ],
  qq_voice_read: [
    "语音库用 audioId，聊天附件用 eventId，两者必须选一个。附件可用 index 指定同条消息中的第几段语音，从 0 开始。Milky 的 SILK 附件在本机解码为 WAV，再按大小及时长检查。转录以实际返回为准，转录文本按聊天屏蔽词显示。",
    object({
      audioId: id.optional(),
      eventId: id.optional(),
      index: z.number().int().min(0).max(20).optional(),
    })
      .refine((x) => !!x.audioId !== !!x.eventId, "EXACTLY_ONE_SOURCE")
      .meta({ oneOf: [{ required: ["audioId"] }, { required: ["eventId"] }] }),
  ],
  qq_send_voice: [
    "向绑定会话发送自己的语音，可调音量或响度；只能用库内 audioId。" +
      draftReceiptHelp,
    object({
      requestId: id,
      inputReview: inputReviewSchema,
      audioId: id,
      volume: z.number().min(0.1).max(4).optional(),
      normalize: z.boolean().optional(),
      loudness: z
        .union([
          z.enum(["quiet", "normal", "loud"]),
          z.number().min(-40).max(-5),
        ])
        .optional(),
    }),
  ],
  qq_forward_read: [
    "展开已观察转发或 qq_forward_send 返回的 eventId，按预算分页；source 标明网关、内嵌内容或已确认发送来源，warnings 保留网关回查失败。节点作者名和正文按聊天屏蔽词显示；节点 ID 可继续读正文或附件。",
    object({
      eventId: id,
      resourceId: str.min(1).max(256).optional(),
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      maxChars: z
        .number()
        .int()
        .min(512)
        .max(16000)
        .describe(
          "Maximum 16000 characters; omit for default and use pagination for more content.",
        )
        .optional(),
      maxDepth: z.number().int().min(0).max(5).optional(),
    }),
  ],
  qq_forward_send: [
    "将自己的已观察记录作为合并转发发送；返回 eventId 可继续展开。保留来源署名，跨会话内容由你结合场景判断是否适合发送。Milky 支持文字、表情、图片和当前会话内的提及与引用。遇到无法完整转换的节点会停止，不会用旧网关序号代替来源。",
    object({
      requestId: id,
      eventIds: z.array(id).min(1).max(50),
      inputReview: inputReviewSchema,
    }),
  ],
  qq_send_poke: [
    "拍一拍当前私聊对象或当前群的成员；成功是动作回执，不伪造消息 ID。",
    object({
      requestId: id,
      userId: str.regex(/^[1-9]\d*$/).optional(),
      inputReview: inputReviewSchema,
    }),
  ],
  qq_schedule_create: [
    "仅管理员私聊登记结构化定时任务。其他目标须在允许范围且开启跨目标登记；是否需控制台确认由管理员配置决定。以返回的 enabled、pendingConfirm 和 scheduledAt 判断是否生效，待确认或禁用时不可承诺会执行。",
    object(taskFields),
  ],
  qq_schedule_list: ["仅管理员私聊列出该私聊创建的任务。", object({})],
  qq_schedule_update: [
    "仅管理员私聊修改自己创建的任务；跨目标修改按管理员配置决定是否重新等待控制台确认。以返回的 enabled、pendingConfirm 和 scheduledAt 判断是否生效。",
    object({
      id: z.number().int().min(1),
      patch: z.object(taskFields).partial().strict(),
    }),
  ],
  qq_schedule_delete: [
    "仅管理员私聊删除自己创建的任务。",
    object({ id: z.number().int().min(1) }),
  ],
  qq_cross_group_query: [
    "查询管理员明确授权的有向群链接，仅返回成员关系或消息统计，不返回原文。",
    object({
      groupId: str.regex(/^\d+$/),
      capability: z.enum(["presence", "activity"]),
      userId: str.regex(/^\d+$/).optional(),
    }),
  ],
  qq_official_stickers: [
    "读取本账号官方收藏表情。Milky 返回临时列表编号，断线后需重新列出。网关不支持时明确失败。",
    object({
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(50).optional(),
    }),
  ],
  qq_official_sticker_read: [
    "查看先前列出的官方收藏表情，登记到自己的媒体库并返回 id。Milky 下可用这个 id 作 mediaId，通过 sticker_collect 命名、sticker_list 检索。已有本地备注且允许检索时会返回 localRemark 和 tags。动图返回按时间抽样的画面；后续可用 sticker_read 按原媒体 ID 分页。",
    object({ id }),
  ],
  qq_official_sticker_collect: [
    "用 mediaId 将自己有权使用的图片收藏到本账号的 QQ 官方表情库。Milky 需要本机 Satori。使用固定 requestId，结果未知时不要换编号重试。本地取名请用 sticker_collect。",
    object({ requestId: id, mediaId: id }),
  ],
  qq_official_sticker_remark: [
    "修改先前列出表情的官方备注；工具需管理员单独启用。",
    object({ requestId: id, id, remark: str.max(50) }),
  ],
  ops_request_level: [
    "管理员私聊用 L1/L2/L3 申请运维等级，awaiting-owner-confirmation 表示等待主人确认。L0 立即撤销该角色的运维等级并清除其待审批请求。",
    object({ level: z.enum(["L0", "L1", "L2", "L3"]) }),
  ],
  ops_read: [
    "L1 起读取管理员设置的工作区普通文件；敏感路径拒绝，内容受披露限制。",
    object({
      file: str.min(1).max(300),
      offset: z.number().int().min(0).optional(),
      maxChars: z.number().int().min(100).max(16000).optional(),
    }),
  ],
  ops_propose: [
    "提议写文件或运行允许的命令，均需管理员逐项确认；调用本身不执行。",
    z.discriminatedUnion("type", [
      object({
        type: z.literal("write"),
        file: str.min(1).max(300),
        text: str.max(100000),
      }),
      object({
        type: z.literal("run"),
        command: str.min(1).max(300),
        args: z.array(str.max(4000)).max(50).default([]),
      }),
    ]),
  ],
  ops_result: [
    "原管理员私聊用申请回执里的 requestId 作为 id 查询结果。RESULT_NOT_FOUND 表示当前没有可读取的结果。",
    object({ id }),
  ],
};
export function taintMedia(ctx, meta) {
  trackSocial(ctx, meta);
  for (const repo of meta?.protectedRepositories || [])
    ctx.privateRead.add("github-private:" + repo);
  if (meta?.protectedOperations)
    ctx.privateRead.add("operations:media:" + meta.id);
  const sources = meta?.sources || [meta].filter(Boolean);
  for (const source of sources)
    if (source.conversation && source.conversation !== ctx.conversation)
      ctx.privateRead.add(source.eventId || source.sourceEventId || meta.id);
  ctx.persistTaint?.();
}
function disclose(runtime, ctx) {
  runtime.assertDisclosure(ctx);
}
export function sendVoice(runtime, ctx, args, options) {
  const a = runtime.assertActive(ctx);
  const m = runtime.voices.metadata(a.id, args.audioId);
  recallBoundary(runtime, ctx).assert(m);
  taintMedia(ctx, m);
  disclose(runtime, ctx);
  const { inputReview, ...voiceArgs } = args;
  return runtime.deliver(ctx, {
    requestId: args.requestId,
    inputReview,
    intent: { kind: "voice", ...voiceArgs },
    body: `[语音:${m.title}]`,
    metadata: { audioId: m.id, duration: m.duration },
    ...options,
    prepare: () => runtime.voices.segment(a.id, m.id, a.voice, voiceArgs),
    send: (transport, segment) => transport.send(ctx.conversation, [segment]),
  });
}

export async function legacyTool(runtime, ctx, name, args) {
  const a = runtime.assertActive(ctx),
    mem = runtime.memory.bind(a.id);
  if (name === "qq_wait_for_messages")
    return runtime.conversations.wait(ctx, args);
  if (name === "qq_set_wake_config")
    return runtime.conversations.setWake(ctx, args);
  if (name === "qq_send_burst" || name === "qq_send_voice")
    return sendDraftTool(runtime, ctx, name, args);
  if (name === "qq_list_voices") {
    const r = runtime.voices.list(a.id, args);
    r.items = recallBoundary(runtime, ctx).rows(r.items);
    r.items.forEach((m) => taintMedia(ctx, m));
    return r;
  }
  if (name === "qq_voice_read") {
    const event = args.audioId
      ? null
      : ownedEvent(runtime, ctx, args.eventId, { transport: true });
    const m = args.audioId
      ? runtime.voices.metadata(a.id, args.audioId)
      : await runtime.voices.fromMessage(
          a.id,
          event,
          args.index || 0,
          a.voice,
          (params) =>
            voiceRecord(resourceTransport(runtime, a.id, event), params),
          {
            getUrl: (data) =>
              mediaUrl(runtime, a.id, event, data, ctx.controller.signal),
            signal: ctx.controller.signal,
          },
        );
    recallBoundary(runtime, ctx).assert(m);
    taintMedia(ctx, m);
    // A stored machine transcript of this voice message, if one was made.
    const transcript = args.eventId
      ? runtime.memory
          .bind(a.id)
          .db.prepare(
            "SELECT id,body FROM events WHERE agent_id=? AND dedupe=?",
          )
          .get(a.id, transcriptKey(args.eventId))
      : null;
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ...m,
            transcript: transcript
              ? {
                  id: transcript.id,
                  text: chatText(mem.db, transcript.body),
                  epistemic: "machine-transcription",
                }
              : null,
          }),
        },
        runtime.voices.read(a.id, m.id),
      ],
    };
  }
  if (name === "qq_forward_read") return readForward(runtime, ctx, args);
  if (name === "qq_forward_send") {
    const events = args.eventIds.map((id) =>
      ownedEvent(runtime, ctx, id, { transport: true }),
    );
    disclose(runtime, ctx);
    const memory = runtime.memory.bind(a.id),
      connection = runtime.connection(a.connectionId);
    for (const e of events)
      if (e.type === "message.received" && e.messageId) {
        if (e.connectionId !== a.connectionId)
          throw Error("FORWARD_CONNECTION_MISMATCH");
        const row = memory.db
          .prepare("SELECT * FROM events WHERE id=? AND agent_id=?")
          .get(e.id, a.id);
        e.gatewayMessageId = gatewayMessageId(
          memory.db,
          {
            agentId: a.id,
            connectionId: e.connectionId,
            conversation: e.conversation,
          },
          row,
          connection.messageIdNamespace || "onebot",
          connection.accountId,
        );
      }
    const { nodes, snapshot } = forwardPayload(
      events,
      a,
      runtime.connection(a.connectionId),
    );
    const milky = connection.gateway === "milky";
    const attachments = [];
    if (milky) {
      for (const [i, node] of nodes.entries()) {
        if (!Array.isArray(node.data.content))
          throw Error("MILKY_UNSUPPORTED_SEGMENT");
        for (const segment of node.data.content) {
          if (!["text", "face", "at", "reply", "image"].includes(segment.type))
            throw Error("MILKY_UNSUPPORTED_SEGMENT");
          // A quoted seq and a mention only make sense in their original conversation.
          if (
            ["at", "reply"].includes(segment.type) &&
            (events[i].conversation !== ctx.conversation ||
              events[i].payload?.messageNamespace !==
                connection.messageIdNamespace ||
              (segment.type === "at" &&
                (!ctx.conversation.startsWith("group:") ||
                  segment.data.qq === "all")))
          )
            throw Error("MILKY_UNSUPPORTED_SEGMENT");
        }
      }
    }
    const receipt = await runtime.deliver(ctx, {
      requestId: args.requestId,
      intent: { kind: "forward", eventIds: args.eventIds },
      reviewIntent: { kind: "forward", nodes },
      inputReview: args.inputReview,
      body: "[合并转发] " + events.length + " 条记录",
      metadata: { eventIds: args.eventIds, forwardSnapshot: snapshot },
      ...(milky && {
        // Resolve images under the same provenance checks as qq_image_read.
        // Only this transient copy contains bytes, never the review or snapshot.
        prepare: async () => {
          const wire = structuredClone(nodes);
          let bytes = 0;
          for (const [i, node] of wire.entries()) {
            let index = 0;
            for (const segment of node.data.content) {
              if (segment.type !== "image") continue;
              const event = events[i];
              resourceTransport(runtime, a.id, event);
              const saved = await readEventImage(runtime, ctx, event, {
                source: "image",
                index: index++,
              });
              const meta = runtime.media.metadata(a.id, saved.id);
              taintMedia(ctx, meta);
              disclose(runtime, ctx);
              attachments.push({ id: saved.id, event });
              const asset = runtime.media.asset(a.id, saved.id);
              bytes += asset.bytes.length;
              if (bytes > mediaLimits.animationBytes)
                throw Error("FORWARD_TOO_LARGE");
              segment.data = {
                sub_type: segment.data.sub_type,
                file: "base64://" + asset.bytes.toString("base64"),
              };
            }
          }
          return wire;
        },
        validate: () => {
          for (const { id, event } of attachments) {
            resourceTransport(runtime, a.id, event);
            const meta = runtime.media.metadata(a.id, id);
            assertImageSource(runtime, ctx, meta, event.id);
            taintMedia(ctx, meta);
          }
          disclose(runtime, ctx);
        },
      }),
      send: (t, wire) => t.sendForward(ctx.conversation, wire ?? nodes),
    });
    const saved = runtime.memory
      .bind(a.id)
      .db.prepare(
        "SELECT id FROM events WHERE agent_id=? AND dedupe=? AND kind='message.sent' AND status='confirmed'",
      )
      .get(a.id, "send:" + args.requestId + ":sent");
    return { ...receipt, eventId: saved?.id };
  }
  if (name === "qq_send_poke") {
    const group = ctx.conversation.startsWith("group:"),
      userId = group ? args.userId : ctx.conversation.split(":")[1];
    if (!userId) throw Error("POKE_TARGET_REQUIRED");
    if (!group && args.userId && args.userId !== userId)
      throw Error("POKE_WRONG_TARGET");
    return runtime.deliver(ctx, {
      requestId: args.requestId,
      intent: { kind: "poke", userId },
      body: `[拍一拍:${userId}]`,
      inputReview: args.inputReview,
      action: true,
      prepare: group
        ? async (t) => {
            const member = await groupMember(
              t,
              ctx.conversation.split(":")[1],
              userId,
            );
            if (String(member?.user_id) !== userId)
              throw Error("POKE_MEMBER_NOT_FOUND");
          }
        : undefined,
      send: (t) => poke(t, ctx.conversation, userId),
    });
  }
  if (name === "qq_schedule_create")
    return runtime.scheduler.create(a.id, args, ctx);
  if (name === "qq_schedule_list") return runtime.scheduler.list(a.id, ctx);
  if (name === "qq_schedule_update")
    return runtime.scheduler.update(a.id, args.id, args.patch, ctx);
  if (name === "qq_schedule_delete")
    return runtime.scheduler.remove(a.id, args.id, ctx);
  if (name === "qq_cross_group_query") {
    const from = ctx.conversation.split(":")[1],
      cfg = a.crossGroup;
    if (
      !ctx.conversation.startsWith("group:") ||
      !cfg.enabled ||
      !allowed(a, "group:" + args.groupId, runtime.config) ||
      !cfg.links.some(
        (l) =>
          l.from === from &&
          l.to === args.groupId &&
          l.allow.includes(args.capability),
      )
    )
      throw Error("CROSS_GROUP_NOT_ALLOWED");
    const source = "group:" + args.groupId;
    mem.append({
      dedupe: "cross-group:" + randomUUID(),
      conversation: ctx.conversation,
      kind: "cross-group.query",
      direction: "internal",
      body: "跨群汇总查询",
      payload: { target: source, capability: args.capability },
    });
    if (args.capability === "activity") {
      const cutoff = new Date(runtime.now() - 86400000).toISOString(),
        hour = new Date(runtime.now() - 3600000).toISOString();
      const r = mem.db
        .prepare(
          "SELECT COUNT(*) AS messagesLast24h, SUM(CASE WHEN occurred_at>=? THEN 1 ELSE 0 END) AS messagesLastHour,COUNT(DISTINCT CASE WHEN occurred_at>=? THEN sender_id END) AS activeSpeakersLastHour,MAX(occurred_at) AS last FROM events WHERE agent_id=? AND conversation=? AND kind='message.received' AND direction='in' AND occurred_at>=?",
        )
        .get(hour, hour, a.id, source, cutoff);
      return {
        ...r,
        last: undefined,
        minutesSinceLastMessage: r.last
          ? Math.round((runtime.now() - Date.parse(r.last)) / 60000)
          : null,
      };
    }
    if (
      !args.userId ||
      !mem.db
        .prepare("SELECT 1 FROM people WHERE agent_id=? AND qq=?")
        .get(a.id, args.userId)
    )
      return { known: false, member: "unknown" };
    const t = runtime.transports.get(a.connectionId);
    if (!t?.connected) throw Error("QQ_NOT_CONNECTED");
    try {
      const r = await groupMember(t, args.groupId, args.userId);
      return {
        known: true,
        member: String(r?.user_id) === args.userId ? "yes" : "unknown",
        observedAt: new Date().toISOString(),
      };
    } catch {
      return { known: true, member: "unknown" };
    }
  }
  if (name.startsWith("qq_official_sticker")) {
    const t = runtime.transports.get(a.connectionId);
    if (!t?.connected) throw Error("QQ_NOT_CONNECTED");
    if (name === "qq_official_stickers") {
      const result = await stickerList(t);
      runtime.assertActive(ctx);
      const entries = (
        Array.isArray(result) ? result : result?.faces || result?.list || []
      )
        .slice(0, 1000)
        .map((x) =>
          typeof x === "string"
            ? {
                id: "official-" + createHash("sha256").update(x).digest("hex"),
                url: x,
              }
            : {
                id: String(x.emoji_id || x.id),
                url: x.url || x.emoji_url || x.path,
                remark: x.desc || "",
              },
        );
      // Milky URLs are transient bearer links. Keep them in the live client
      // only and expose opaque handles for the active list to the model.
      const visible = t.stickers ? entries.map(({ id }) => ({ id })) : entries;
      if (t.stickers) t.stickerEntries = entries;
      else mem.setState("@official-stickers", { entries });
      const offset = args.offset || 0,
        limit = args.limit || 30;
      return {
        items: visible.slice(offset, offset + limit),
        total: entries.length,
        nextOffset: offset + limit < entries.length ? offset + limit : null,
      };
    }
    const entry = (
      t.stickers ? t.stickerEntries : mem.state("@official-stickers").entries
    )?.find((x) => x.id === args.id);
    if (name === "qq_official_sticker_read") {
      if (!entry?.url) throw Error("STICKER_NOT_LISTED");
      const asset = await resolveImage(
        { kind: "image", url: entry.url },
        {
          fetchBuffer: runtime.fetchOfficialStickerImage,
          signal: ctx.controller.signal,
        },
      );
      runtime.assertActive(ctx);
      const m = runtime.media.putAsset(a.id, asset, {
        ...(!t.stickers && { title: entry.remark }),
        officialId: entry.id,
        conversation: ctx.conversation,
      });
      const stored = runtime.media.metadata(a.id, m.id);
      recallBoundary(runtime, ctx).assert(stored);
      taintMedia(ctx, stored);
      const localSticker =
        t.stickers &&
        stored.sticker &&
        runtime.toolsFor(a, ctx.conversation).includes("sticker_list") &&
        (!ctx.allowedTools || ctx.allowedTools.includes("sticker_list"))
          ? { localRemark: stored.title, tags: stored.tags }
          : undefined;
      return {
        ...m,
        ...localSticker,
        ...(await viewImage(runtime, ctx, m.id, { asset, localSticker })),
      };
    }
    if (name === "qq_official_sticker_collect") {
      const meta = runtime.media.metadata(a.id, args.mediaId);
      if (!meta) throw Error("MEDIA_NOT_FOUND");
      if (t.stickers) assertImageSource(runtime, ctx, meta);
      taintMedia(ctx, meta);
      disclose(runtime, ctx);
      return runtime.deliver(ctx, {
        requestId: args.requestId,
        intent: { kind: "official-collect", mediaId: args.mediaId },
        body: "[收藏官方表情]",
        action: true,
        ...(t.stickers && {
          metadata: { mediaId: args.mediaId },
          validate: () =>
            assertImageSource(
              runtime,
              ctx,
              runtime.media.metadata(a.id, args.mediaId),
            ),
        }),
        send: (transport) =>
          collectSticker(
            transport,
            runtime.media.asset(a.id, args.mediaId),
            ctx.controller.signal,
          ),
      });
    }
    if (!entry) throw Error("STICKER_NOT_LISTED");
    if (entry.id.startsWith("official-"))
      throw Error("GATEWAY_DID_NOT_PROVIDE_EDITABLE_STICKER_ID");
    return runtime.deliver(ctx, {
      requestId: args.requestId,
      intent: { kind: "official-remark", ...args },
      body: "[修改表情备注] " + args.remark,
      action: true,
      send: (transport) => remarkSticker(transport, entry.id, args.remark),
    });
  }
  if (name === "ops_request_level")
    return runtime.operations.request(ctx, args);
  if (name === "ops_read") return runtime.operations.read(ctx, args);
  if (name === "ops_propose") return runtime.operations.propose(ctx, args);
  if (name === "ops_result") return runtime.operations.result(ctx, args.id);
  throw Error("UNKNOWN_LEGACY_TOOL");
}
import { gatewayMessageId } from "../memory/message-ids.mjs";
