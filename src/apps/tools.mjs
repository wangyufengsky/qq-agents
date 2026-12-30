// @ts-check
import { inputReviewSchema } from "../tools/input-review.mjs";
import { z } from "zod";
import { APP_NAMES } from "./urls.mjs";
import { proposeShare, sendShare, fetchImage } from "./sharing.mjs";
import { AppBrowsing } from "./service.mjs";
const requestEventId = z
  .string()
  .min(1)
  .max(100)
  .describe(
    "Optional. Autonomous network permission allows ordinary browsing/search without this field. Otherwise use a fully read current human message containing the exact URL/action/query; model claims or old/peer messages confer no permission.",
  )
  .optional();
const platform = z.enum(APP_NAMES),
  limit = z.number().int().min(1).max(20).default(5),
  recordId = z.string().min(1).max(100),
  cursor = z.string().uuid().optional();
export const appDefinitions = {
  app_record: [
    "本地继续阅读自己已保存的 App 正文；根据 nextTextOffset 续读，不重新调用平台。textTruncated/sourceMayBeTruncated 为真时不能声称已读全文。",
    z
      .object({
        recordId,
        offset: z.number().int().min(0).max(64000).default(0),
        maxChars: z.number().int().min(500).max(16000).default(6000),
      })
      .strict(),
  ],
  app_share_propose: [
    "将自己实际浏览记录交给主体意图模块：指定一个已授权目标和具体相关理由。目标聊天仍需 intent_decide 选择发送/暂缓/取消；提出不代表发送。",
    z
      .object({
        recordId,
        target: z.string().regex(/^(group|private):[0-9]+$/),
        reason: z.string().min(1).max(2000),
        background: z.string().max(1000).optional(),
      })
      .strict(),
  ],
  app_share_send: [
    "在当前聊天分享自己浏览的记录：自然短评加真实来源链接。主体交接意图先 intent_decide(send)，再调用此工具；超时未知不可换来源重试。仅摘要/视频简介时不得声称看完正文/视频。",
    z
      .object({
        recordId,
        comment: z.string().min(1).max(1500),
        inputReview: inputReviewSchema,
        mediaId: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
      })
      .strict(),
  ],
  app_image: [
    "保存浏览记录的图片到自己的资料库，返回 mediaId/fileId；index 从0开始，默认首图/封面，图片链接以记录的 images 为准。返回登记引用不代表已理解图片。",
    z
      .object({ recordId, index: z.number().int().min(0).max(49).default(0) })
      .strict(),
  ],
  app_boards: [
    "发现小黑盒实际板块 ID 和名称，供 app_browse(board) 使用；贴吧可直接使用准确吧名。",
    z.object({ platform: z.literal("heybox"), requestEventId }).strict(),
  ],
  app_capabilities: [
    "发现五个平台实际入口、分页限制、权限和最近探测结果；配置不等于已经登录。未绑定 QQ 时 sharing 为 false，仍可按权限浏览。contextGate 是一般操作限制，fixedPublicReads 单独说明受保护回忆后仍可用的固定公开读取路径。B 站 reader 表示选用的读取器，accountLists 表示允许查看登录账号的历史、收藏和稍后再看；额外 videoActions 仍需视频权限。App 正文与评论工具返回视频的标题/简介/评论；真正读取画面需使用已授权的 video_read。",
    z.object({}).strict(),
  ],
  app_browse: [
    "自主浏览已启用平台的推荐/关注/热门/板块。先查 app_capabilities 选真实入口；用 nextCursor 继续，返回记录可供正文读取和分享。推荐与热榜不同。按 app_capabilities 列出的 B 站入口，user 的 board 填 uploaderId；账号授权后 history 读最近观看，toview 读稍后再看，fav 不带 board 先列 folders，再以其 board 读收藏夹。账号列表属于本机登录用户，勿当作自己的经历或公开用户偏好。",
    z
      .object({
        platform,
        requestEventId,
        entry: z.enum([
          "recommend",
          "following",
          "hot",
          "ranking",
          "board",
          "user",
          "history",
          "toview",
          "fav",
        ]),
        board: z.string().min(1).max(80).optional(),
        cursor,
        limit,
      })
      .strict(),
  ],
  app_search: [
    "在已启用平台搜索；按 nextCursor 继续，未提供游标表示后端仅支持该页或已结束。B 站 agy-bili 可用 sort 按相关度、最新、播放、弹幕或收藏排序。只返回实际结果，不能把摘要当全文。",
    z
      .object({
        platform,
        requestEventId,
        sort: z
          .enum(["relevance", "latest", "views", "danmaku", "favorites"])
          .optional(),
        query: z
          .string()
          .min(1)
          .max(200)
          .regex(/^[^-]/, "Query cannot begin with a hyphen"),
        cursor,
        limit,
      })
      .strict(),
  ],
  app_read: [
    "读取自己浏览记录/QQ 分享卡片目标的正文或视频元数据。只接受记录引用，不接受任意本机/网络地址。通过 readingScope 区分正文、摘要和视频简介。",
    z.object({ recordId, cursor, limit, requestEventId }).strict(),
  ],
  app_comments: [
    "读取自己记录对应内容的评论，评论观点不代表作者。分页能力以 nextCursor 为准。B 站 agy-bili 可按 hot 或 latest 取样并附楼中楼。",
    z
      .object({
        recordId,
        platform: platform.optional(),
        sort: z.enum(["hot", "latest"]).optional(),
        cursor,
        limit,
        requestEventId,
      })
      .strict(),
  ],
  app_history: [
    "分页查看自己的浏览来源与范围；不是其他主体浏览记录或全站历史。",
    z
      .object({ offset: z.number().int().min(0).max(100000).default(0) })
      .strict(),
  ],
  qq_read_share_card: [
    "读取自己已收到的 QQ 分享卡片：JSON/XML/小程序。保留消息来源和发送者，仅卡片摘要不代表正文；回执含 videoOverviews 时，要看画面可在本回合将对应参数交给 video_read。sourceId 是原来信的经历 ID。网页读取只提供网页内容。",
    z.object({ eventId: z.string().min(1).max(100) }).strict(),
  ],
};
/** @param {any} runtime */
export function appService(runtime) {
  return (runtime.apps ??= new AppBrowsing(runtime));
}
/** @param {any} runtime @param {any} ctx @param {string} name @param {any} args */
export async function appTool(runtime, ctx, name, args) {
  const service = appService(runtime);
  if (name === "app_record") return service.readStored(ctx, args);
  if (name === "app_share_propose") return proposeShare(service, ctx, args);
  if (name === "app_share_send") return sendShare(service, ctx, args);
  if (name === "app_image") return fetchImage(service, ctx, args);
  if (name === "app_boards") return service.boards(ctx, args);
  if (name === "app_capabilities")
    return service.capabilities(ctx.agentId, ctx);
  if (name === "app_history") {
    const page = service.history(ctx.agentId, args.offset);
    // Apply the same source-disclosure rules as a full local read before
    // returning even a title/summary. Admin history remains context-free.
    for (const item of page.items) service.get(ctx, item.recordId);
    return page;
  }
  if (name === "qq_read_share_card") return service.cards(ctx, args);
  if (name === "app_browse") return service.perform(ctx, "browse", args);
  if (name === "app_search") return service.perform(ctx, "search", args);
  if (name === "app_read" || name === "app_comments") {
    const record = service.get(ctx, args.recordId);
    return service.perform(ctx, name === "app_read" ? "read" : "comments", {
      ...args,
      platform: record.platform,
    });
  }
  throw Error("UNKNOWN_TOOL");
}
