// @ts-check
export {
  cognitionContext,
  commitCognitionContext,
} from "../dream/context-builder.mjs";
import { PEER_QZONE_NOTICE } from "./peer-qzone-protection.mjs";

// A model-facing projection. The full handoff and delivery ledger remain intact.
/**
 * @param {any} memory
 * @param {string} conversation
 * @param {{ offset?: number, limit?: number, unresolvedOnly?: boolean }} [options]
 */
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
      "查询工具可核对当前会话的未决投递。verifyRequestId 可指定实际投递编号。已有序号但结果未知时，内容可能只送达一部分，禁止重发原请求；历史未决记录不会阻止后续发送新消息。",
  };
}

/** @param {any[]} items */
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

/** @param {any} history @param {((entry: any) => boolean) | undefined} [correctionAllowed] */
export function chatHistory(history, correctionAllowed) {
  return {
    ...history,
    source: undefined,
    items: history.items.map((/** @type {any} */ row) => {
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
/** @param {any[]} cards */
export function chatPersonCards(cards) {
  return cards.map(
    ({ revision: _revision, updatedAt: _updatedAt, ...card }) => card,
  );
}

/** @param {any} note @param {((entry: any) => boolean) | undefined} [correctionAllowed] */
function chatNote(note, correctionAllowed) {
  const unavailable = (note.sources || []).filter(
    (/** @type {any} */ source) => !source.available,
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

/**
 * @param {any} handoff
 * @param {{ replay?: boolean, correctionAllowed?: (entry: any) => boolean }} [options]
 */
export function chatHandoff(
  handoff,
  { replay = false, correctionAllowed } = {},
) {
  if (!handoff) return null;
  /** @type {Record<string, any>} */
  const result = {};
  const sources = replay
    ? handoff.continuity.sources
        .filter(
          (/** @type {any} */ s) =>
            ![
              "message.received",
              "message.sent",
              "message.send-attempt",
              "legacy.message-observation",
            ].includes(s.kind),
        )
        .map((/** @type {any} */ s) => ({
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
  const hasPeerQzone = sources.some(
    (/** @type {any} */ s) => s.protectedPeerQzoneTargets?.length,
  );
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
    result.notes = handoff.notes.map((/** @type {any} */ note) =>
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

/** @param {any} handoff */
export function subjectHandoff(handoff) {
  if (!handoff) return null;
  const {
    deliveries: _deliveries,
    notes: _notes,
    notesOverflow: _notesOverflow,
    notice: _notice,
    processedThroughSeq: _processedThroughSeq,
    seenThroughSeq: _seenThroughSeq,
    conversation: _conversation,
    subjectState,
    continuity,
    recentContacts,
    ...rest
  } = handoff;
  const result = { ...rest };
  if (subjectState)
    result.subjectState = {
      contactsLast24h: subjectState.contactsLast24h,
      ...(subjectState.lastContactAt !== undefined && {
        lastContactAt: subjectState.lastContactAt,
      }),
      ...(subjectState.nextCheckAt !== undefined && {
        nextCheckAt: subjectState.nextCheckAt,
      }),
    };
  if (continuity?.sources?.length) {
    const { maxExcerptChars: _maxExcerptChars, ...continuityRest } = continuity;
    const sources = continuity.sources.map(
      (/** @type {any} */ { excerpt, ...s }) => {
        if (excerpt === undefined) return s;
        const chars = Array.from(excerpt);
        const truncated = chars.length > 200;
        return {
          ...s,
          excerpt: truncated ? chars.slice(0, 200).join("") : excerpt,
          ...(s.excerptTruncated || truncated
            ? { excerptTruncated: true }
            : {}),
        };
      },
    );
    result.continuity = {
      ...continuityRest,
      sources,
      notice: [
        continuity.notice,
        "本视图每条摘录最多 200 字，完整内容按 continuation 回查。",
      ]
        .filter(Boolean)
        .join(" "),
    };
  }
  if (recentContacts?.length) {
    result.recentContacts = recentContacts
      .slice(0, 8)
      .map((/** @type {any} */ i) => ({
        ...i,
        ...(i.history ? { history: i.history.slice(-2) } : {}),
      }));
    if (recentContacts.length > 8)
      result.recentContactsOmitted = recentContacts.length - 8;
    result.contactHistoryNotice = [
      rest.contactHistoryNotice,
      "本视图只列前 8 项、每项最近 2 条进展，其余用 intent_list 回查。",
    ]
      .filter(Boolean)
      .join(" ");
  } else if ("contactHistoryNotice" in result) {
    delete result.contactHistoryNotice;
  }
  return Object.keys(result).length ? result : null;
}

/**
 * @param {any} runtime
 * @param {any} ctx
 * @param {any} history
 * @param {any} handoff
 * @param {boolean} [compact]
 */
export function chatStatus(runtime, ctx, history, handoff, compact = false) {
  const memory = runtime.memory.bind(ctx.agentId),
    state = memory.state(ctx.conversation);
  const lines = [
    `处理水位：已处理至 seq=${state.readThroughSeq || 0}；本轮开场可提供连续水位=${ctx.stagedOpening?.checkpoint.readThroughSeq ?? ctx.shownSeq ?? 0}。展示不等于处理，结束前只提交实际处理过的部分。`,
  ];
  if (
    ctx.allowedTools?.includes("conversation_read") &&
    ctx.stagedOpening?.checkpoint.readGap?.tool === "conversation_read"
  )
    lines.push("旧输入有缺口，按 readGap 调用 conversation_read 续页。");
  const incomplete = history.items.filter(
    (/** @type {any} */ x) => x.bodyTruncated || x.summaryOmitted,
  );
  if (incomplete.length && !compact)
    lines.push(
      `未完整读取（先按入口续读，不能当作已读全文）：${JSON.stringify(incomplete.map((/** @type {any} */ { id, seq }) => ({ id, seq, continuation: { tool: "memory_read", id, offset: 0 } })))}`,
    );
  if (history.truncated)
    lines.push(
      `还有未展示的消息：${JSON.stringify({ tool: "conversation_read", afterSeq: history.nextAfterSeq })}`,
    );
  if (handoff && ctx.allowedTools?.includes("qq_delivery_status")) {
    const unresolved = memory.db
      .prepare(
        "SELECT count(*) AS n FROM deliveries WHERE agent_id=? AND conversation=? AND status IN ('pending','unknown')",
      )
      .get(ctx.agentId, ctx.conversation).n;
    if (unresolved > 0)
      lines.push(
        `本聊天有 ${unresolved} 条投递结果未确认（pending/unknown），可能已部分送达；发送相近内容前先用 qq_delivery_status 核对，不换 requestId 重发。`,
      );
  }
  return lines;
}

/** @param {any} floor @param {boolean} [compact] @param {string} [focusId] */
export function chatFloor(floor, compact, focusId) {
  if (!floor) return "";
  if (!compact)
    return `群聊现场（按 @ 与引用推断，仅供参考，拿不准以消息本身为准；toYou 是对你说的，betweenOthers 是别人之间的对话，answeredByOthers 是已有人接的问题，${floor.recent ? `recent 是最近 ${floor.recent.of} 条里你说了几条，` : ""}说得多就少说）：${JSON.stringify(floor)}`;
  const { toYou = [], betweenOthers, answeredByOthers, recent } = floor;
  const others = toYou.filter((/** @type {any} */ id) => id !== focusId);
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

/** @param {any[]} reasons @param {number | undefined} [focusSeq] */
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
