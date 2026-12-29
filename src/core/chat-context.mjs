export {
  cognitionContext,
  commitCognitionContext,
} from "../dream/context-builder.mjs";
import { PEER_QZONE_NOTICE } from "./peer-qzone-protection.mjs";

// A model-facing projection. The full handoff and delivery ledger remain intact.
export function deliveryPage(
  memory,
  conversation,
  { offset = 0, limit = 20, unresolvedOnly = true } = {},
) {
  if (!/^(group|private):/.test(conversation))
    throw Error("CHAT_CONTEXT_REQUIRED");
  const where =
    "agent_id=? AND conversation=?" +
    (unresolvedOnly ? " AND status IN ('pending','unknown')" : "");
  const total = memory.db
    .prepare(`SELECT count(*) AS n FROM deliveries WHERE ${where}`)
    .get(memory.agentId, conversation).n;
  const items = memory.db
    .prepare(
      `SELECT request_id AS requestId,status,message_id AS messageId,created_at AS createdAt FROM deliveries WHERE ${where} ORDER BY created_at,request_id LIMIT ? OFFSET ?`,
    )
    .all(memory.agentId, conversation, limit, offset);
  const latest = memory.db
    .prepare(
      "SELECT request_id AS requestId,status,message_id AS messageId,created_at AS createdAt FROM deliveries WHERE agent_id=? AND conversation=? ORDER BY updated_at DESC,rowid DESC LIMIT 1",
    )
    .get(memory.agentId, conversation);
  for (const row of [...items, latest]) {
    if (row?.status === "unknown" && row.messageId != null)
      Object.assign(row, memory.deliveryContentStatus(row.requestId));
  }
  const nextOffset =
    offset + items.length < total ? offset + items.length : null;
  return {
    items,
    total,
    offset,
    nextOffset,
    ...(latest ? { latest } : {}),
    ...(nextOffset !== null
      ? {
          continuation: {
            tool: "qq_delivery_status",
            offset: nextOffset,
            limit,
            unresolvedOnly,
          },
        }
      : {}),
    notice:
      "查询工具可核对当前会话的未决投递。verifyRequestId 可指定实际投递编号。已有序号但结果未知时，内容可能只送达一部分，禁止重发。未知超过 60 秒后可回复之后的新来信，原草稿和相同内容仍受保护。",
  };
}

export function compactOpeningRecords(items) {
  const confirmed = new Set(
    items
      .filter(
        (row) => row.type === "message.sent" && row.status === "confirmed",
      )
      .map(({ id }) => id),
  );
  // Keep attempts whose outcome is unresolved or falls outside this page.
  return items.filter(
    (row) =>
      row.type !== "message.send-attempt" || !confirmed.has(row.outcome?.id),
  );
}

export function chatHistory(history, correctionAllowed) {
  return {
    ...history,
    source: undefined,
    items: history.items.map((row) => {
      const keys = [
        "id",
        "seq",
        "type",
        "senderId",
        "senderName",
        "messageId",
        "occurredAt",
        "direction",
        "status",
        "epistemic",
        "body",
        "bodyTruncated",
        "summaryOmitted",
        "mentions",
        "replyToMessageIds",
        "voiceTranscript",
        "qqFaces",
        "corrections",
        "sourceEventId",
        "outcome",
        "notice",
        "recalled",
        "recallNotice",
      ];
      const item = Object.fromEntries(
        keys
          .filter(
            (key) =>
              row[key] !== undefined &&
              row[key] !== null &&
              (!Array.isArray(row[key]) || row[key].length),
          )
          .map((key) => [key, row[key]]),
      );
      if (correctionAllowed && item.corrections)
        item.corrections = item.corrections.filter(correctionAllowed);
      if (row.bodyTruncated || row.summaryOmitted)
        item.continuation = { tool: "memory_read", id: row.id, offset: 0 };
      return item;
    }),
  };
}

// Keep revision tracking in personCardsForTurn and the turn log, not the opening.
export function chatPersonCards(cards) {
  return cards.map(
    ({ revision: _revision, updatedAt: _updatedAt, ...card }) => card,
  );
}

function chatNote(note, correctionAllowed) {
  const unavailable = (note.sources || []).filter(
    (source) => !source.available,
  ).length;
  return {
    body: note.body,
    writtenAt: new Date(note.writtenAt).toISOString(),
    uncertainty: note.uncertainty,
    corrections: correctionAllowed
      ? note.corrections?.filter(correctionAllowed)
      : note.corrections,
    ...(unavailable
      ? {
          sourceWarning: `${unavailable} 条原始来源已不可用，不能补猜内容；用 work_notes 核对。`,
        }
      : {}),
    id: note.id,
  };
}

export function chatHandoff(
  handoff,
  { replay = false, correctionAllowed } = {},
) {
  if (!handoff) return null;
  const result = {};
  const sources = replay
    ? handoff.continuity.sources
        .filter(
          (s) =>
            ![
              "message.received",
              "message.sent",
              "message.send-attempt",
              "legacy.message-observation",
            ].includes(s.kind),
        )
        .map((s) => ({
          id: s.id,
          available: s.available,
          corrections: correctionAllowed
            ? s.corrections?.filter(correctionAllowed)
            : s.corrections,
          recalled: s.recalled,
          recallNotice: s.recallNotice,
          kind: s.kind,
          epistemic: s.epistemic,
          platform: s.platform,
          key: s.key,
          readingScope: s.readingScope,
          coverage: s.coverage,
          excerpt: s.excerpt?.slice(0, 200),
          excerptTruncated:
            !!s.excerptTruncated || (s.excerpt?.length || 0) > 200,
          sourceMayBeTruncated: s.sourceMayBeTruncated,
          ...(s.protectedPeerQzoneTargets?.length
            ? {
                protectedPeerQzoneTargets: s.protectedPeerQzoneTargets,
                notice: s.notice || PEER_QZONE_NOTICE,
              }
            : {}),
          continuation: s.continuation,
        }))
    : handoff.continuity.sources;
  const hasPeerQzone = sources.some((s) => s.protectedPeerQzoneTargets?.length);
  if (sources.length)
    result.continuity = replay
      ? {
          sources,
          notice: [
            "其他来源仅列线索，摘录最多200字，不是聊天原文；完整内容按 continuation 回查。",
            hasPeerQzone ? PEER_QZONE_NOTICE : "",
          ]
            .filter(Boolean)
            .join(" "),
        }
      : handoff.continuity;
  if (handoff.notes?.length) {
    result.notes = handoff.notes.map((note) =>
      chatNote(note, correctionAllowed),
    );
    result.notesNotice =
      "未完成工作笔记：保留正文与不确定性，是工作解释而非客观事实；writtenAt 是记录时间，不是事件发生时间。来源及完整字段用 work_notes 读取，按 nextOffset 续页。";
    result.notesContinuation = { tool: "work_notes", offset: 0 };
  }
  for (const key of ["intents", "scheduled"])
    if (handoff[key]?.length) result[key] = handoff[key];
  if (handoff.notesOverflow)
    Object.assign(result, {
      notesOverflow: handoff.notesOverflow,
      notice: handoff.notice,
    });
  if (handoff.intentsOverflow)
    Object.assign(result, {
      intentsOverflow: handoff.intentsOverflow,
      intentsContinuation: handoff.intentsContinuation,
    });
  return result;
}

export function chatStatus(runtime, ctx, history, handoff, compact = false) {
  const memory = runtime.memory.bind(ctx.agentId),
    state = memory.state(ctx.conversation);
  const lines = [
    `处理水位：已处理至 seq=${state.readThroughSeq || 0}；本轮开场材料可提供的连续水位=${ctx.stagedOpening?.checkpoint.readThroughSeq ?? ctx.shownSeq ?? 0}。展示不等于处理，结束前只提交实际处理过的部分。`,
  ];
  if (
    compact &&
    ctx.allowedTools?.includes("conversation_read") &&
    ctx.stagedOpening?.checkpoint.readGap?.tool === "conversation_read"
  )
    lines.push(
      "旧输入有缺口，需补读时按 readGap 调用 conversation_read，再按返回的 nextAfterSeq 续页。",
    );
  if (
    !compact &&
    ctx.allowedTools?.some((name) =>
      [
        "qq_send",
        "qq_send_burst",
        "qq_send_voice",
        "qq_forward_send",
        "qq_send_file",
        "app_share_send",
        "qq_send_poke",
        "qq_react",
      ].includes(name),
    )
  )
    lines.push(
      "发送返回草稿时，先看 preparation。needs_input 按 hint 分批补齐原文，再核对当前草稿版本。ready 后自行决定，可修改或放弃，也可带 inputReview={token,decision:'continue'} 提交。普通群仅对确实无关的输入按记录 ID 给出原因。审阅和已读分别提交。",
    );
  const incomplete = history.items.filter(
    (x) => x.bodyTruncated || x.summaryOmitted,
  );
  if (incomplete.length && !compact)
    lines.push(
      `未完整读取（先按入口续读，不能当作已读全文）：${JSON.stringify(incomplete.map(({ id, seq }) => ({ id, seq, continuation: { tool: "memory_read", id, offset: 0 } })))}`,
    );
  if (history.truncated)
    lines.push(
      `还有未展示的消息：${JSON.stringify({ tool: "conversation_read", afterSeq: history.nextAfterSeq })}`,
    );
  if (handoff) {
    const receipts = deliveryPage(memory, ctx.conversation);
    if (receipts.total) lines.push(`待核对投递：${JSON.stringify(receipts)}`);
    else {
      const last = memory.db
        .prepare(
          "SELECT status,message_id AS messageId FROM deliveries WHERE agent_id=? AND conversation=? ORDER BY created_at DESC,rowid DESC LIMIT 1",
        )
        .get(ctx.agentId, ctx.conversation);
      if (last)
        lines.push(
          `最近一次投递：${JSON.stringify(last)}。完整账本可用 qq_delivery_status 按需查询。`,
        );
    }
  }
  return lines;
}

export function chatFloor(floor, compact, focusId) {
  if (!floor) return "";
  if (!compact)
    return `群聊现场（程序按 @、引用和发言记录算的，只是参考）：toYou 是对你说的；betweenOthers 是别人之间在说的话，to 是对象；answeredByOthers 是已经有别人接了的问题；recent 是最近 ${floor.recent.of} 条里你说了几条。${JSON.stringify(floor)}`;
  const { toYou = [], betweenOthers, answeredByOthers, recent } = floor;
  const others = toYou.filter((id) => id !== focusId);
  if (
    focusId &&
    !others.length &&
    !betweenOthers?.length &&
    !answeredByOthers?.length
  )
    return "";
  return `群聊现场（按 @ 与引用推断）：${JSON.stringify({
    ...(others.length ? { toYou: others } : {}),
    ...(betweenOthers?.length ? { betweenOthers } : {}),
    ...(answeredByOthers?.length ? { answeredByOthers } : {}),
    recent,
  })}`;
}

export function wakeBackground(reasons, focusSeq) {
  const scheduled = reasons.filter(
    (r) => r.reason === "scheduled" && r.taskRunId,
  );
  const background = reasons.filter(
    (r) =>
      !scheduled.includes(r) &&
      r.reason !== "memoryRecall" &&
      !(
        focusSeq !== undefined &&
        r.seq === focusSeq &&
        (r.firstSeq === undefined || r.firstSeq === focusSeq) &&
        ["private", "mention"].includes(r.reason) &&
        !r.instruction &&
        !r.intentId &&
        !r.taskRunId &&
        !r.rhythmWake
      ),
  );
  return [
    scheduled.length
      ? `本轮定时任务（管理员已登记的任务说明，结合当前聊天执行）：${JSON.stringify(scheduled)}`
      : "",
    background.length
      ? `唤醒背景（只说明为何开始这一轮；主动意图不是待发送台词，是否采用由你结合现场决定）：${JSON.stringify(background)}`
      : "",
  ].filter(Boolean);
}
