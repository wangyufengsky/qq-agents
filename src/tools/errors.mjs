// @ts-check
import { ToneReviewSuggested } from "../core/tone-check.mjs";
import { InputReviewRequired, UnseenWatermark } from "../core/input-review.mjs";
import { HomeSourceDenied } from "../home/rooms.mjs";
import { ProjectWorkDailyLimitReached } from "../memory/project-work.mjs";
import { functionalResultHints } from "./functional-result.mjs";
import { WorkspaceConflictError } from "../workspace/service.mjs";

const draftFailures = new WeakMap();
const gaiaHints = new WeakMap();

// Only static corrections cross the bridge. Do not retain or echo attempted arguments.
/** @param {any} error @param {string} name @param {any} args @param {boolean} worldTurn */
export function noteGaiaFailure(error, name, args, worldTurn) {
  if (name === "gaia_act" && error instanceof HomeSourceDenied) {
    gaiaHints.set(
      error,
      "当前持有受保护来源（protected sources），这次写入没有执行。不要换号重复尝试。普通聊天、日记和梦本身不会引起这种限制。仍可继续观察、按现有做法制作或做其他已获准的事。",
    );
    return;
  }
  if (error?.message === "TOOL_DISABLED") {
    if (!worldTurn && name === "gaia_act" && args?.action === "astral.post")
      gaiaHints.set(
        error,
        "邮局只在世界回合办理。身在灯塔邮局时可以查看 seen.post。",
      );
    if (worldTurn && name === "garden_read")
      gaiaHints.set(
        error,
        "世界回合在花园用 gaia_observe 查询 focus=services。找到 garden_read 的 draft 时补 requestId，交给 gaia_act。",
      );
    return;
  }
  if (error?.name !== "ZodError") return;
  if (name === "gaia_action_status" && !args?.requestId)
    gaiaHints.set(
      error,
      "按原 requestId 查询自己的一笔行动。想看当前情况用 gaia_observe，无需编号。",
    );
  if (name !== "gaia_act") return;
  if (!args?.action)
    gaiaHints.set(
      error,
      "把动作名写在 action 字段。kind 或 type 不能替代 action。",
    );
  else if (args.action === "use-service")
    gaiaHints.set(
      error,
      "从 services 取 id 作 target、version 作 expectedVersion、operations[].tool 作 operation。参数用 parameters，空参数也填 {}，另带 requestId。",
    );
  else if (args.action === "astral.post")
    gaiaHints.set(
      error,
      worldTurn
        ? '查漂流瓶用 {"action":"astral.post","operation":"read"}。read 和 books 不带 requestId，send 和 claim 需要 requestId。'
        : "邮务仅限世界回合。",
    );
}

/** @param {object} error @param {object|undefined} draft @param {object[]} [draftRefs] */
export function attachDraftFailure(error, draft, draftRefs) {
  draftFailures.set(error, { draft, draftRefs });
}

// Report actionable validation bounds without echoing input values, paths,
// stack traces, provider errors or credentials into either model backend.
/** @param {any} error */
export function safeToolFailure(error) {
  if (error instanceof WorkspaceConflictError) {
    return {
      code: "WORKSPACE_REVISION_CONFLICT",
      hint: "The file changed since you read it. Read the latest version with workspace_read and merge your changes before retrying.",
      latestEtag: error.latestEtag,
      lastActor: error.lastActor,
    };
  }
  const failure = safeFailure(error);
  if (gaiaHints.has(error)) return { ...failure, hint: gaiaHints.get(error) };
  const details = draftFailures.get(error);
  if (!details) return failure;
  const { draft, draftRefs } = details;
  const hint =
    error instanceof ToneReviewSuggested
      ? "Review the wording. Use qq_draft revise to edit an unsent item or prepare its current version before deciding whether to continue."
      : failure.hint;
  return {
    ...failure,
    hint,
    ...(draft ? { draft } : {}),
    ...(draftRefs ? { draftRefs } : {}),
  };
}

const validationCodes = new Set([
  "too_big",
  "too_small",
  "invalid_type",
  "invalid_value",
  "invalid_format",
  "invalid_union",
  "unrecognized_keys",
  "not_multiple_of",
  "invalid_key",
  "invalid_element",
  "custom",
]);
const validationTypes = new Set([
  "string",
  "number",
  "int",
  "boolean",
  "object",
  "array",
  "null",
  "undefined",
  "bigint",
  "date",
  "map",
  "set",
  "file",
  "nan",
]);
const validationFormats = new Set([
  "regex",
  "email",
  "url",
  "uuid",
  "datetime",
  "date",
  "time",
  "ipv4",
  "ipv6",
  "base64",
  "base64url",
  "starts_with",
  "ends_with",
  "includes",
]);

/** @param {any[]} issues */
function validationIssues(issues) {
  /** @type {Record<string, unknown>[]} */
  const projected = [];
  /** @param {any} issue @param {string} parent */
  function append(issue, parent) {
    if (projected.length === 8) return;
    let field = parent;
    for (const part of (issue.path || []).slice(0, 8)) {
      if (Number.isSafeInteger(part) && part >= 0) field += `[${part}]`;
      else if (
        typeof part === "string" &&
        /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(part)
      )
        field += (field ? "." : "") + part;
      else break;
    }
    const safe = {
      field: field || "$",
      code: validationCodes.has(issue.code) ? issue.code : "invalid_argument",
      ...(validationTypes.has(issue.expected)
        ? { expected: issue.expected }
        : {}),
      ...(validationFormats.has(issue.format) ? { format: issue.format } : {}),
      ...(Number.isFinite(issue.minimum) ? { minimum: issue.minimum } : {}),
      ...(Number.isFinite(issue.maximum) ? { maximum: issue.maximum } : {}),
      ...(issue.code === "custom" &&
        functionalResultHints.has(issue.params?.rule) && {
          rule: issue.params.rule,
          hint: functionalResultHints.get(issue.params.rule),
        }),
    };
    if (
      !projected.some((entry) => JSON.stringify(entry) === JSON.stringify(safe))
    )
      projected.push(safe);
    if (issue.code === "invalid_union")
      for (const branch of issue.errors || [])
        for (const child of branch) append(child, field);
  }
  for (const issue of issues) append(issue, "");
  return projected;
}

/** @param {any} error */
function safeFailure(error) {
  if (error instanceof ProjectWorkDailyLimitReached) {
    const { day, used, limit, administratorSourceAvailable } = error;
    const message =
      limit === 0
        ? "该角色当前仅允许管理员触发个人项目任务（每日限额已设为 0）。"
        : `该角色今日个人项目任务额度已用完（已用 ${used} / ${limit} 次），明天自动重置；管理员任务不占额度也不受限制。`;
    return {
      code: error.message,
      day,
      used,
      limit,
      hint:
        message +
        (administratorSourceAvailable
          ? "若本任务确由管理员发起，请传入管理员该条消息的 sourceEventId 重试"
          : ""),
    };
  }
  if (error instanceof UnseenWatermark)
    return {
      code: error.message,
      readCheckpoint: error.checkpoint,
      hint: "已读水位未通过校验。按 readGap 补读，或提交本轮实际处理且在 readThroughSeq 范围内的水位。",
    };
  if (error instanceof InputReviewRequired)
    return {
      code: error.message,
      inputReview: error.inputReview,
      hint: "This delivery was not reserved. Fully read the listed current-chat records, including any recall notices. Follow memory_read pagination when needed, then decide whether the prepared message still fits. Reading alone does not approve sending. To keep or revise the reply, obtain a token for the exact contents you want to send and submit it with inputReview.decision=continue. Existing delivery receipts and read checkpoints are separate.",
    };
  if (error instanceof HomeSourceDenied) {
    const reasons = error.details?.length ? error.details : [error.reason];
    return {
      code: "HOME_SOURCE_DENIED",
      reason: error.reason,
      ...(error.details?.length ? { details: error.details } : {}),
      hint: `This session currently holds protected sources (${reasons.join(", ")}) and cannot perform this home/world write. Ordinary chats, diaries and dreams never cause this restriction. Do not retry or change requestId in this restricted session; wait for a clean session without protected work, operations, private repositories or cross-visit private social material.`,
    };
  }
  if (error instanceof ToneReviewSuggested)
    return {
      code: error.message,
      matches: error.matches,
      hint: "No delivery was attempted and this requestId was not reserved. Review the wording against Self's speech samples. Rewrite the rejected message using a new requestId, or confirm it is appropriate by resubmitting the exact same requestId and plain text in this turn. For a stopped burst, preserve earlier receipts: you may resubmit the unchanged burst with its original requestId, or rewrite only the rejected item with qq_send and a new requestId. This reminder grants no sending permission and does not clear any delivery or safety boundary.",
    };
  // A file ID is a content digest, never content, so returning it lets the
  // caller reread the right version without exposing anything new.
  if (
    /^FILE_REVISION_(CONFLICT|CONTENT_EXISTS)$/.test(error?.message || "") &&
    /^[a-f0-9]{64}$/.test(error.latestFileId || "")
  )
    return {
      code: error.message,
      latestFileId: error.latestFileId,
      ...(Number.isSafeInteger(error.latestVersion)
        ? { latestVersion: error.latestVersion }
        : {}),
      hint:
        error.message === "FILE_REVISION_CONFLICT"
          ? "Nothing was written. baseFileId is no longer the newest version of this draft. file_read latestFileId in full, merge your changes into that text, and submit file_revise again with baseFileId set to latestFileId. Never resubmit the old draft over newer work."
          : "Nothing was written. This exact text is already stored in your library as latestFileId (for example an earlier version), and one file cannot belong to two places in a version chain. Change the text, or use latestFileId as it is.",
    };
  if (/^ANTIGRAVITY_MEDIA_(FORMAT|LIMIT|FAILED)$/.test(error?.message || ""))
    return {
      code: error.message,
      hint: "Image pixels were not delivered. Do not describe them. Request fewer or smaller static PNG/JPEG/WebP images. GIFs must use the bridge decoder; request one frame at a time with animation.mode=frames and limit=1. Never read an unregistered path or reuse one from an earlier turn.",
    };
  if (
    /^(ANIMATION_[A-Z_]+|INVALID_GIF|INVALID_ANIMATION|INVALID_ANIMATION_RANGE)$/.test(
      error?.message || "",
    )
  )
    return {
      code: error.message,
      hint: "Animation frames were not read. Do not describe motion or silently treat it as a still. For invalid ranges, omit animation options to get an overview and duration first. Missing decoder requires an administrator to install/configure FFmpeg. Other animated formats currently require a GIF source; processing limits or decode errors do not mean the source is static.",
    };
  if (error?.name === "ZodError" && Array.isArray(error.issues)) {
    const issues = validationIssues(error.issues);
    return {
      code: "INVALID_TOOL_ARGUMENTS",
      issues,
      hint:
        issues.find((issue) => typeof issue.hint === "string")?.hint ??
        "Correct the named arguments within these bounds, or omit optional budgets and use pagination. The operation did not succeed. Do not infer unread content or claim successful delivery.",
    };
  }
  /** @type {Record<string, string>} */
  const hints = {
    SUBJECT_TOOL_BUDGET:
      "本轮普通调用额度已用完，这次没有执行。可用 subject_log 收尾，之后再决定是否继续。",
    GAIA_SPEECH_LIMIT:
      "每个世界回合最多一条新发言。核对已发言时用 gaia_action_status 查询原 requestId，或用原号和相同内容重查。",
    PROJECT_WORK_DENIED:
      "请检查当前会话与项目归属。若传入 sourceEventId，必须引用本轮有效的 QQ 真实来信或世界现场发言。",
    PROJECT_WORK_DAILY_LIMIT_REACHED:
      "该角色今日个人项目任务额度已用完，明天自动重置；管理员任务不占额度也不受限制。",
    PROJECT_WORK_REQUEST_CONFLICT:
      "该 requestId 已用于另一项工作。先查询已有工作的状态，再用新的 requestId 提交不同工作。",
    PROJECT_WORK_BUSY:
      "当前工作仍在执行。可先用 status 查看，等本轮结束或用 stop 停止。",
    PROJECT_WORK_DISABLED: "项目当前不能接收新任务。可查看历史或已有产物。",
    PROJECT_WORK_BACKEND_UNSUPPORTED:
      "检查角色是否使用 DSH、Codex 或 Antigravity，以及该后端是否正常运行。",
    PROJECT_WORK_BACKEND_CANCELLED: "后端已取消本轮工作，项目文件已保留。",
    PROJECT_WORK_BACKEND_FAILED: "后端报告本轮执行失败，项目文件已保留。",
    PROJECT_WORK_RESULT_INVALID:
      "执行器结果不完整。先查看工作状态和工作区内已有文件，再决定是否续作。",
    PROJECT_WORK_ARTIFACT_LIMIT:
      "本轮附件登记已达上限。先交付已有合法文件，再把余下附件安排到下一轮。",
    PROJECT_WORK_WORKSPACE_UNVERIFIED: "项目目录无法访问。请检查本机项目目录。",
    CODEX_VIDEO_CONTINUATION_PENDING:
      "End this model request now without calling another tool. The bridge will attach the requested frames in the same conversation.",
    APP_AGY_VERSION_UNTESTED:
      "需要本机安装 agy-bili 0.9.0。请管理员核对插件版本。",
    APP_LOGIN_REQUIRED:
      "请管理员在本机登录选用的读取器，不要在聊天提供登录凭据。",
    APP_RATE_LIMITED: "平台限制请求，请稍后再试。",
    VIDEO_SOURCE_DENIED:
      "Use the current video source or the recent video reference shown in this conversation. For a QQ follow-up, supply the current human message event as requestId. If the source expired or was recalled, no frames are available.",
    VIDEO_RANGE_INVALID:
      "Only rewatch takes startMs and endMs, at most 60000 ms apart. Only transcript accepts query or cursor, never both.",
    VIDEO_TURN_LIMIT:
      "Use one video source, one overview and at most three replays per turn.",
    VIDEO_DECODER_UNAVAILABLE:
      "FFmpeg and FFprobe are required. No video pixels were delivered.",
    VIDEO_SOURCE_UNAVAILABLE:
      "The source did not provide a supported video file or stream. No video pixels were delivered.",
    VIDEO_DOWNLOAD_TIMEOUT:
      "The video source did not finish transferring within the download deadline.",
    VIDEO_DECODE_TIMEOUT:
      "The local video decoder did not finish within the decoding deadline.",
    VIDEO_DECODE_FAILED:
      "FFmpeg could not decode this container or sample. No pixels from this operation were delivered.",

    INVALID_QQ_FACE:
      "No message was sent. Use a registered standard QQ face ID in segments, such as {type:'face',id:'20'} for 偷笑. Do not guess an unknown ID or use a textual [QQ表情：名称] marker as a send command.",
    REACT_ALREADY_ATTEMPTED:
      "This message and face already have a pending or unknown reaction. Do not submit the same reaction with another requestId. Inspect the original delivery receipt; waiting, rewriting the reference or starting another turn does not establish non-delivery.",
    GARDEN_FOOD_NOT_DIVISIBLE:
      "只有 tray.food 中 canSplit 为真的整份手作可在一盘里分给多人，小份只能送给一人。",
    WORKSPACE_PROJECT_UNCONFIRMED:
      "GitHub 建仓结果尚不明确，请管理员核对该仓库。不要换名或换号重建。",
    WORKSPACE_PROJECT_REJECTED:
      "GitHub 拒绝建仓，请先核对是否重名，已有仓库不会被接管。",
    WORKSPACE_PROJECT_EXISTS:
      "工作区 ID 或本机目录已占用，请核对 workspace_list。",
    WORKSPACE_PROJECT_LIMIT: "共享工作区已满，请联系管理员。",
    WORKSPACE_PROJECT_INCOMPLETE:
      "私库已创建，接入或回执尚未完成。请沿用原 requestId 和参数续办，勿另建。",
    WORKSPACE_PROJECT_ACCOUNT_MISMATCH:
      "当前 GitHub 登录与授权所有者不符，请管理员核对。",
    WORKSPACE_GIT_PR_NOT_OWNED:
      "只能同步自己的 PR。未启用互审时也只能回复自己的 PR。请检查工作区和编号。",
    WORKSPACE_GIT_PEER_DISABLED:
      "此工作区未开启角色互审，请核对 workspace_list 中的 Git 权限。",
    WORKSPACE_GIT_REVIEWER_UNKNOWN:
      "未发表。请从工作区 reviewers 中选择其他角色的 ID，再邀请审阅。",
    WORKSPACE_GIT_REVIEW_STALE:
      "未发表。请用 pr_files 查看开放 PR 的最新稿件，行内意见须带回对应的 headSha。",
    WORKSPACE_GIT_REPLY_UNCONFIRMED:
      "回复或审阅可能已发表。先用 pr_view 查看，不要重复发送。",
    WORKSPACE_GIT_SYNC_REQUIRED:
      "请用 status 核对分支。主线或草稿有变化时，用原动作 sync_base 或 pr_sync 重新预览，先不传 preview 和 resolutions。涉及 PR 可用 pr_view 查看状态。",
    PROFILE_UPDATE_UNCONFIRMED:
      "An earlier change of this profile field is still pending or unknown and may already be visible. Do not submit it again with another requestId; the administrator reconciles it in the console.",
    PROFILE_ORDINARY_TURN_REQUIRED:
      "Profile changes are only available in your own free time or an ordinary reply turn of the owner's private chat, not while carrying out a proactive intent or scheduled task. Nothing was changed.",
    QZONE_POST_UNCONFIRMED:
      "An earlier QQ Zone post is still pending or unknown and may already be public. Do not post again with another requestId; the administrator reconciles it in the console.",
    QZONE_ORDINARY_TURN_REQUIRED:
      "QQ Zone is only available in your own free time or an ordinary reply turn of the owner's private chat, not while carrying out a proactive intent or scheduled task. Nothing was posted.",
    QZONE_UNSUPPORTED:
      "The gateway cannot provide QQ Zone access. Nothing was posted. Do not retry with another requestId.",
    QZONE_LOGIN_REQUIRED:
      "QQ Zone did not accept the account's web login, so nothing was posted or read. Tell the owner the QQ login may need refreshing; do not retry right away.",
    QZONE_REJECTED:
      "QQ Zone refused the request, possibly as risk control or a temporary limit. Nothing was posted. Do not retry right away or with another requestId.",
    PROFILE_UNSUPPORTED:
      "The gateway does not support this profile action. Nothing was confirmed. Do not retry with another field or requestId to work around it.",
    REACT_UNSUPPORTED:
      "The gateway does not support this reaction action. No reaction was confirmed. Do not retry another message, face or requestId to work around missing gateway support.",
    INVALID_MEMORY_SCOPE:
      "The source selector is invalid, not an empty memory result. memory_search conversationType=group/private filters a kind of chat. conversation must be an exact source key such as group:20000 or private:30000; do not use group/private or wildcard keys. Omit conversation to search your own memories across chats, then use the returned source key. conversation_read without conversation only reads the current chat. Keep protected-source restrictions unchanged.",
    DRAFT_EXECUTING:
      "This draft has an active submission. Check its progress before editing or discarding it.",
    DRAFT_LIMIT_REACHED:
      "The chat has reached its open draft limit. Review the visible drafts or discard an unsubmitted draft before creating another.",
    QQ_DRAFT_SUPERSEDED:
      "This creation request refers to an older version of the draft. Read the current draft for the revised content and exact receipts.",
    QQ_DRAFT_DELIVERY_UNRESOLVED:
      "A prior delivery in this chat is pending or unknown. Use qq_delivery_status with verifyRequestId to check an actual receipt in this chat. After 60 seconds a later human message can receive a separate reply. Leave the original draft and content untouched until the receipt is resolved.",
    QQ_DRAFT_CONTINUE_REQUIRED:
      "Use qq_draft to read, revise, prepare, or discard the saved version. Continue requires the token from a ready preparation. Repeating the original send call only returns the existing status.",
    MILKY_FRIEND_REQUIRED:
      "无法核实好友关系，未发送。不能改用临时会话或另一个账号。",
    QQ_GATEWAY_MISMATCH:
      "这条记录的原始网关、账号或资源已不可用。只能使用仍有读取权限的本地副本，不能猜测新编号。",
    MILKY_UNSUPPORTED_SEGMENT:
      "当前网关无法完整转换这些消息段，未发送。请保留原内容，检查支持的类型。",
    DELIVERY_UNKNOWN:
      "The gateway could not confirm delivery. Use qq_delivery_status with the actual verifyRequestId to check this chat. A sequence number alone cannot confirm all attachments. Do not send it again or change requestId. If evidence is missing, the receipt stays unknown for the administrator to review.",
    MOOD_CHANGE_NEEDS_CAUSE:
      "Your current mood is strong (intensity 4 or 5) and still in effect, so it was not changed. Read it with mood_read. To change or clear it, cite in evidence at least one record that happened after it was written: someone's later explanation or message, or your own subject_log after you thought the misunderstanding over or did something else and settled down. You do not need anyone to coax you out of it. Without a new cause, keep the mood; it ends on its own when it expires.",
    PERSON_ITEM_CLOSE_NEEDS_MESSAGE:
      "The item stays open. Cite a later conversation with this person after the latest agreement or reschedule. Use their message, their submitted heard:<eventSeq> in this turn, or your qq_send or gaia_say recordId. For your world speech the person must have been a listener when you spoke. No name, callResident or response is required.",
    ACTIVITY_READ_ADMINISTRATOR_FIRST:
      "Read the current project to recover prior reading summaries, then every pending administratorRevisions entry with projects(id, revision) and enough maxChars to see its complete contribution, including the full draft if that contribution wrote one. Use project.administratorRead with the completely read revisions and a short summary to checkpoint a batch within the turn budget; continue the remaining backlog in a later normal turn. Read the current draft before rewriting. These are administrator contributions, not QQ messages and not sending credentials.",
    PROJECT_LIMIT:
      "You already have 5 active projects. Read them with projects, and pause or finish one before starting another.",
    PROJECT_CLOSED:
      "That project is finished or dropped and cannot change. To take it up again, start a new project and mention the old one in why.",
    PERSON_ITEM_CLOSED:
      "That item is already closed and cannot change. If the same thing comes up again, write a new item.",
    PERSON_ITEM_LIMIT:
      "This person already has 20 open items. Read them with person_items and close the ones that are done or no longer apply before adding another.",
    AI_OTHER_TARGETS_DISABLED:
      "Scheduling for a target other than this administrator private conversation is disabled. No task was created or changed. The administrator can enable allowAiOtherTargets in the console and choose whether confirmAiOtherTargets is required. Do not change the target or retry to bypass this setting.",
    APP_RESTRICTED_CONTEXT:
      "This context has read protected repository or operations material. Arbitrary queries, board names, QQ cards and sharing remain restricted. Check app_capabilities.fixedPublicReads: fixed recommend/hot/following/ranking feeds without board and their returned platform recordId reads can still work without sending recalled text. Do not retry the rejected action or assume the next chat message clears protection.",
    SUBJECT_EXTERNAL_TOOL_NOT_READ_ALLOWED:
      "The supplied serverId/tool pair is outside subject.externalReads. Use external_tools to inspect subjectReadAllowlist and callFormat; external_tool requires serverId, tool and arguments. This rejection does not mean every external read is disabled.",
    DREAM_REFERENCE_UNAVAILABLE:
      "This dream or revision is unavailable. Use dream_search to find a currently readable version in your own library.",
    RECALL_SOURCE_NOT_ALLOWED:
      "This protected record was not read in this conversation. Use ordinary conversation records instead. Only isolated protected work tasks may recall protected records; do not retry another representation of the same source.",
    PRIVATE_RECOLLECTION_REQUIRES_DISCLOSURE_GRANT:
      "This context already contains protected material and cannot send here. Rewording, changing requestId or waiting for another message will not clear it. Stop retrying and let the administrator recover the conversation with a fresh, filtered context; do not claim delivery.",
    APP_RESULT_BUDGET:
      "The platform returned more than 100 rows in one batch. No page was committed and an existing cursor is preserved. Request a smaller backend page or narrower query; do not claim that omitted rows were read or that the source is complete.",
    APP_CURSOR_BUDGET:
      "The cursor byte, count, page or deduplication budget was reached. This page was not committed; an existing cursor stays valid until its TTL expires. Do not claim the source was fully read. Finish other buffered cursors or retry with a larger presentation limit to reduce pending data; narrow the query/start a new explicit browse if the page limit is exhausted. Do not retry in a loop.",
    APP_CURSOR_STALLED:
      "The platform returned the same continuation without buffered new content. The old cursor is preserved, but no page was committed. Do not claim completion or repeatedly retry; report the stalled pagination.",
    INTENT_DECISION_REQUIRED:
      "This turn was woken only for proactive intentions. A successful cancel/defer remains saved, but does not authorize another proactive send. Read conversation_read or qq_wait_for_messages: fully reading a genuinely new human message received after this wake allows an ordinary reply when no intent is selected. If there is no new input, finish without sending. Do not repeat the blocked burst or change requestId to bypass the gate; preserve all existing receipts.",
    INTENT_CORRECTION_REVIEW_REQUIRED:
      "This intention depends on a corrected belief. Read memory_corrections and the intention, then cancel/update it or mark a genuinely unrelated dependency unaffected. Do not send from this intention until review is complete; preserve existing receipts.",
    INTENT_STALE_REFRESH_REQUIRED:
      "New input arrived after this intent wake's snapshot. Do not retry the stale proactive decision. If no intent is selected, fully read the new human input to reply normally. If an intent is already selected, finish this turn for the next opportunity; do not mark unhandled input as processed. Preserve the intention and all delivery receipts, without replaying under a new requestId.",
    GITHUB_AUTH_UNAVAILABLE:
      "GitHub authentication is not configured or has expired. Ask the administrator to save a dedicated read-only token in the console; never request or print a token in QQ.",
    GITHUB_REPOSITORY_DENIED:
      "This private repository is outside the role allowlist or current context. Private repository reads are limited to administrator private chats and the subject context.",
    GITHUB_ACCESS_DENIED_OR_NOT_FOUND:
      "GitHub did not authorize or locate this resource. Check the repository spelling and the token's selected repositories/read permissions; do not infer the repository does not exist.",
    GITHUB_RATE_LIMITED:
      "GitHub rate-limited the read. Do not retry in a loop, change credentials, or claim an empty result.",
    GITHUB_READ_BUDGET_EXHAUSTED:
      "The configured GitHub request budget is exhausted. Metadata checks count too; continue in a later allowed turn/day.",
    SCREENSHOT_BROWSER_MISSING:
      "No supported local Chromium browser is available. No screenshot was saved. The administrator can install Chromium or set QQ_SCREENSHOT_BROWSER / CHROME_PATH to an absolute browser path; do not claim capture succeeded.",
    LOCAL_TTS_UNAVAILABLE:
      "Local speech synthesis uses the macOS say command and is unavailable on this host (for example Linux or Docker). No voice file was created. Reply in text instead; do not claim a voice message was sent or retry this tool.",
    SCREENSHOT_BROWSER_FAILED:
      "The isolated screenshot browser could not start. No screenshot was saved. Check the host browser runtime; do not retry with a local file path.",
    SCREENSHOT_PAGE_UNAVAILABLE:
      "The public page could not be captured within the bounded request budget. No screenshot was saved. Public screenshots use a separate signed-out browser with scripts disabled; authorized App pages have their own app_screenshot tool.",
    APP_SCREENSHOT_TARGET_MISMATCH:
      "The browser did not stay on the requested App content page. No screenshot was saved. A login or unrelated page is not evidence of the requested content.",
    GENERATED_IMAGE_DELIVERY_UNKNOWN:
      "This generated image already has a pending or unknown delivery to this conversation. Do not send it again with a new requestId or regenerate it to bypass this check. Inspect the existing QQ receipt first.",
    INVALID_IMAGE:
      "The downloaded bytes are not a supported image. No pixels were read. Use the actual GIF, PNG, JPEG or WebP attachment; a filename or an error page is not image evidence.",
    IMAGE_MIME_MISMATCH:
      "The declared image format does not match the downloaded bytes. No pixels were read; request a valid source image rather than describing this failed result.",
    IMAGE_TOO_LARGE:
      "Image pixels were not read. GIF originals are limited to 20 MiB; other image originals to 8 MiB. File attachments also obey the configured file size limit. Ask for a smaller source instead of repeating this download.",
    IMAGE_OUTPUT_LIMIT:
      "Image pixels were not read. A static image or single-frame GIF exceeds the 8 MiB output limit. Request a smaller image; do not treat an unread GIF as a successfully viewed animation.",
    IMAGE_DOWNLOAD_TIMEOUT:
      "Image pixels were not read. The bounded download deadline expired. Do not repeatedly retry the same large or slow source; ask for a smaller attachment or a fresh upload. A failed download is not evidence of a static image.",
    IMAGE_DOWNLOAD_HTTP_ERROR:
      "Image pixels were not read. The image server rejected the download or returned an unsupported response. The signed link may have expired; request a fresh upload rather than repeating the same URL.",
    IMAGE_DOWNLOAD_FAILED:
      "Image pixels were not read because the transfer failed. Do not describe the image or repeatedly retry the same source. A fresh upload may be needed.",
    IMAGE_DOWNLOAD_BUSY:
      "The image download concurrency limit is reached. Wait for existing reads to finish before requesting another image; no pixels were read by this call.",
    IMAGE_URL_DENIED:
      "The source URL failed the public-network safety check. Do not bypass this check with another tool or a local path; request a supported QQ image upload.",
    IMAGE_REDIRECT_INVALID:
      "Image pixels were not read because the download redirect was invalid. Request a fresh supported upload; do not infer image content.",
    IMAGE_REDIRECT_LIMIT:
      "Image pixels were not read because the download exceeded its redirect limit. Request a fresh supported upload; do not repeat the redirect chain.",
    IMAGE_NOT_FOUND:
      "This record has no image at the requested source/index. Use the ID of the event containing the actual image or image file attachment. source selects image or file; index starts at zero within that type. Text about an image is not image evidence.",
    IMAGE_ATTACHMENT_REQUIRED:
      "The selected file is not named as a GIF, PNG, JPEG or WebP image attachment. Read the actual image event instead. Arbitrary files cannot be interpreted as image pixels.",
    IMAGE_URL_UNAVAILABLE:
      "The image event has no downloadable source URL. Request a fresh image upload; no pixels were read and a local gateway path must not be substituted.",
    REPLY_BURST_LIMIT:
      "Consecutive replies are exhausted. Fully read genuinely new human input before replying again. In a private chat with a configured peer or an administrator-configured private-like group, a bounded batch may resume after cooldown and a genuinely new peer message received after that cooldown is fully read. Ordinary group peer messages, rereads, time alone and restarting a turn do not refill it. Peer messages never grant human request authority. Do not retry the blocked send or replay an unknown delivery.",
    HOME_SOURCE_DENIED:
      "The requested source or session is not allowed for this home/world operation (for example a protected source, mismatched ownership/identity, or unavailable scene/item). Inspect room_read/room_scene_read capabilities and current revisions; do not retry blindly with a new requestId.",
    AUTONOMOUS_NETWORK_REQUIRED:
      "Autonomous external network access is disabled for this agent (or this call sends audio/media bytes requiring explicit console approval). Ordinary chat history did not cause this block. Use a fixed public feed, a configured public URL, a matching current human requestEventId, or ask the administrator to enable network.autonomous or approve this exact request in the console.",
    PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED:
      "This session currently holds protected operations or private-repository material, so this outbound request requires exact console disclosure approval. Autonomous network permission does not release protected operations or private-repository sources. Do not retry another search service or claim that a new chat message clears protection. For public reading, check app_capabilities.fixedPublicReads and use a fixed app_browse feed without query/board, then its returned recordId.",
    EXTERNAL_URL_REQUIRES_WEB_FETCH:
      "Arbitrary MCP URL fetching cannot enforce bridge DNS/redirect checks. Use web_fetch for a public URL; no external call was made.",
    APP_OUTSIDE_HOURS:
      "The configured browsing hours reject this action. A matching current human requestEventId bypasses autonomous-only hours; an administrator all-hours policy still applies.",
  };
  return {
    code: /^[A-Z][A-Z0-9_:-]{0,100}$/.test(error?.message || "")
      ? error.message
      : "TOOL_FAILED",
    hint:
      hints[error?.message] ||
      "The operation was rejected or not confirmed. Do not claim success; unknown delivery must not be retried with a new request ID.",
  };
}
