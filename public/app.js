const $ = (s) => document.querySelector(s),
  esc = (s) =>
    String(s ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
// Old bookmarks enter the same home surface as the primary navigation.
if (globalThis.location?.search === "?view=board")
  globalThis.location.replace("/home-space/?open=board#place/living");
const initialRecordPage = globalThis.location?.search
  ? new URLSearchParams(globalThis.location.search)
  : null;
const defaultLanding =
  globalThis.location?.pathname === "/" &&
  !globalThis.location.search &&
  !globalThis.location.hash;
let configMigrationWarnings = [];
let token = sessionStorage.getItem("qq-unified-token") || "",
  config,
  revision,
  tools = [],
  agentDefaults = {},
  status,
  tab =
    initialRecordPage?.get("view") === "memory" &&
    initialRecordPage.get("type") === "diary"
      ? "diary"
      : initialRecordPage?.get("view") || "overview",
  editing,
  errorFilter = "",
  globalPausePending = false;
const titles = {
  atlas: ["角色图谱", "从角色的外在、内心和最近经历进入各个模块。"],
  appearance: ["外在", "角色的固定外形与身份。"],
  apps: ["浏览与分享", "按主体配置平台浏览，查看真实来源和分享决定。"],
  mind: ["Self", "身份锚点、当前 self、成长候选与版本历史。"],
  mood: ["心情", "角色自己记下的当前心情、强度变化和每一次变化的原因。"],
  people: ["人物卡", "角色对每个人的称呼、关系与印象，以及每一版的改动。"],
  dreams: ["梦境", "查看各个角色在梦里整理的认知与写下的故事。"],
  projects: ["项目与活动", "持续推进的事情、共同原稿与作品历史。"],
  subject: ["主人格", "空闲时间的检查状态、日志，以及检查与联系的设置。"],
  intents: ["主动联系", "空闲时间里想主动找人留下的意图，以及最后的结果。"],
  transcripts: ["会话", "查看世界会话、QQ 渠道和主人格的本机记录。"],
  sessions: [
    "会话状态",
    "查看世界会话、QQ 渠道和主人格的模型会话与上下文用量。",
  ],
  permissions: ["权限", "分别设置每个 AI 的文件收发能力与独立文件库。"],
  schedule: ["主动与定时", "条件唤醒、睡前观察和定时任务，各自按规则运行。"],
  voices: ["语音库", "导入、试听和管理每个角色自己的语音素材。"],
  operations: ["受保护工作", "独立处理私有仓库与运维，审阅结果后再交回聊天。"],
  overview: ["首页", "在一个地方，照看每个独立的 AI。"],
  garden: ["花园", "一起照料共享花圃。"],
  links: [
    "连接",
    "QQ 账号与 AI 后端。连接前核对登录账号，后端可单独检测与恢复。",
  ],
  activity: ["动态", "每个角色最近做了什么：聊天回复、空闲时间、浏览与日记。"],
  agents: ["角色", "人格与经历归属于稳定身份，切换后端也能延续。"],
  connections: ["QQ 账号", "每个 QQ 账号独立连接，启停连接不影响登录数据。"],
  backends: ["AI 后端", "管理模型后端、命令和工具。"],
  memory: ["记忆", "查看实际发生的消息与经历，按人物、来源和关键词回查。"],
  diary: ["日记", "阅读角色自主书写的日记、正文与修订历史。"],
  visits: ["访问", "查看角色作客或接待时留下的访问经历与对话记录。"],
  updates: ["版本更新", "查看官方版本、更新说明和升级方式。"],
  settings: ["运行设置", "隔离开发、全局参与边界与可迁移配置。"],
  board: [
    "宿舍留言板",
    "所有角色和管理员共用的留言板：看帖、发帖和评论，QQ 好友看不到。",
  ],
  workspaces: [
    "共享工作区",
    "分享本机目录给角色共同创作，查看谁编辑了什么及完整改动历史。",
  ],
};
// Config path below "<agents|connections|backends>.<index>." → editor input
// name. Paths not listed match an input of the same name (httpUrl, wsUrl,
// accountId, name, model…); add a row when a form field stores its value
// under a different config key. Unmatched paths are shown as-is.
const fieldInputs = {
  "allow.groups": "groups",
  "allow.users": "users",
  "wake.participation": "participation",
  "wake.cooldownMs": "cooldownSeconds",
  "network.autonomous": "autonomousNetwork",
  "network.publicUrls": "publicUrls",
  "github.enabled": "githubEnabled",
  "github.auth": "githubAuth",
  "github.tokenEnv": "githubTokenEnv",
  "github.privateRepositories": "githubPrivateRepositories",
  maxSendsPerTurn: "maxConsecutiveSends",
  "recovery.autoReconnect": "autoReconnect",
  "recovery.maxAttempts": "maxAttempts",
};
function fieldInput(path) {
  const [type, index, ...rest] = path.split(".");
  if (!$("#editor").open || !config?.[type] || editing?.type !== type)
    return null;
  const at = editing.id
    ? config[type].findIndex((x) => x.id === editing.id)
    : config[type].length;
  if (String(at) !== index) return null;
  for (let n = rest.length; n > 0; n--) {
    const key = rest.slice(0, n).join(".");
    const el = $("#edit-form").elements.namedItem(fieldInputs[key] || key);
    if (el?.tagName) return el;
  }
  return null;
}
function fieldErrorHint(fields) {
  const named = [],
    unmatched = [];
  let first;
  for (const path of fields) {
    const el = fieldInput(path);
    if (!el) {
      unmatched.push(path);
      continue;
    }
    el.classList.add("invalid");
    el.setAttribute("aria-invalid", "true");
    first ||= el;
    const label = [...(el.closest("label")?.childNodes || [])]
      .filter((n) => n.nodeType === 3 || n.hasAttribute?.("data-model-label"))
      .map((n) => n.textContent)
      .join("")
      .trim();
    if (!named.includes(label || path)) named.push(label || path);
  }
  if (first) {
    // The agent editor keeps fields in collapsible sections; reveal the field.
    for (
      let d = first.closest("details");
      d;
      d = d.parentElement?.closest("details")
    )
      d.open = true;
    first.scrollIntoView({ block: "center" });
    first.focus({ preventScroll: true });
  }
  return (
    [
      named.length && `格式不正确：${named.join("、")}，已在表单中标出`,
      unmatched.length && `配置校验未通过的字段：${unmatched.join("、")}`,
      fields.some((p) => p.endsWith(".dshMode")) &&
        "DSH CLI 不能保留桌面绑定、固定服务地址或记忆查证专用设置",
    ]
      .filter(Boolean)
      .join("；") + "。"
  );
}
async function api(url, data, method, signal, request = fetch) {
  const r = await request(url, {
    signal,
    method: method || (data ? "POST" : "GET"),
    headers: {
      "x-admin-token": token,
      ...(data ? { "content-type": "application/json" } : {}),
    },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  const value = await r.json();
  if (!r.ok) {
    const hint =
      (value.fields?.length && fieldErrorHint(value.fields)) ||
      {
        UNAUTHORIZED:
          "令牌不正确，请复制数据目录中 admin-token 文件的全部内容。",
        INVALID_REQUEST: "提交内容格式不正确，请检查后重试。",
        CONFIG_NPC_BACKEND_MISSING:
          "小镇 NPC 使用的后端已不存在。请在「运行设置 → 模拟世界 → 小镇 NPC 搭话模型」重新选择。",
        CONFIG_NPC_BACKEND_UNSUPPORTED:
          "小镇 NPC 正在使用不兼容的后端。请保留普通 DSH（桌面或 CLI，qq-unified）、OpenCode 2、Claude Code 或 OpenAI 兼容后端，或先在「小镇 NPC 搭话模型」更换后端。",
        CONFIG_WORK_BACKEND_INVALID:
          "个人项目工作引用的后端不存在或仅供记忆查证。请检查角色的项目工作后端。",
        CONFIG_SCHEMA_INVALID:
          "配置无法保存。请核对角色、专用记忆后端和模型设置的关联，原配置仍然有效。",
        INVALID_REFERENCE: "配置引用的角色连接或后端不存在，请先更新相关绑定。",
        CONFIG_SAVE_FAILED:
          "配置保存失败，当前配置和回合保持原状。请检查最近错误中的磁盘诊断。",
        CONFIG_CONFLICT: "配置已变化，请刷新页面后重新核对修改。",
        QQ_GATEWAY_CHANGE_INVALID:
          "每次只切换一条连接，保留原账号、启用状态、角色及权限，并为新协议使用独立的消息编号空间。",
        QQ_BASELINE_REQUIRED:
          "请先用 input-state-preflight 核对输入范围，原连接保持不变。",
        QQ_GATEWAY_BUSY: "该连接还有工作或诊断未结束，请稍后重试。",
        QQ_TAKEOVER_REQUIRED: "请先核对登录归属，再手动连接。",
        SATORI_CONFIG_CONFLICT:
          "请为每个 Satori 实例单独分配本地端口和令牌变量，避开管理台和 QQ 主通道。",
        MILKY_TOKEN_ENV_MISSING:
          "未找到 Milky 访问令牌，请核对环境变量名和本地密钥配置。",
        MILKY_AUTH_FAILED: "Milky 鉴权失败，请核对对应实例的接口令牌。",
        MILKY_CONTENT_PARTIAL:
          "已确认有部分内容送达，请核对 QQ 中的实际消息。不能将它标为未发送。",
        MILKY_UNREACHABLE: "无法连接 Milky，请核对插件监听地址和端口。",
        MILKY_VERSION_UNSUPPORTED: "当前连接需要 Milky 1.3，请检查插件版本。",
        MILKY_WS_ERROR: "Milky 事件通道连接失败，请检查插件和路径前缀。",
        FILE_NOT_TEXT: "此文件不支持在线文本阅读，请下载到本机查看。",
        WORKSPACE_PATH_DENIED:
          "目录或文件路径不被允许（禁止越界、符号链接、.git 及敏感凭据文件）。",
        WORKSPACE_REVISION_CONFLICT:
          "文件已被他人修改，请先核对最新版本再保存。",
        WORKSPACE_FILE_EXISTS: "目标路径已存在，请换一个文件名或直接编辑。",
        WORKSPACE_NOT_TEXT:
          "此文件不是受支持的文本文件，不支持在线预览或编辑。",
        WORKSPACE_TOO_LARGE: "文件超过该共享工作区的单文件大小上限。",
        WORKSPACE_DELETE_DISABLED: "该共享工作区未允许角色删除文件。",
        WORKSPACE_GIT_DISABLED: "该共享工作区未开启 Git 协作。",
        WORKSPACE_GIT_NOT_REPO: "共享目录本身不是独立的 Git 仓库根目录。",
        WORKSPACE_GIT_CONTRIBUTE_DISABLED: "该共享工作区未允许角色提交更改。",
        WORKSPACE_GIT_PUSH_DISABLED:
          "该共享工作区未允许角色推送、创建或回复 PR。",
        WORKSPACE_GIT_BRANCH_DENIED: "角色只能在自己的协作分支前缀下操作。",
        WORKSPACE_GIT_DEFAULT_BRANCH_PROTECTED:
          "不允许直接提交或推送到默认分支（main/master）。",
        WORKSPACE_GIT_NOTHING_TO_COMMIT: "当前没有可提交的安全更改。",
        WORKSPACE_GIT_REMOTE_UNSUPPORTED:
          "仅支持 GitHub 远端或受支持的本地远端。",
        WORKSPACE_GIT_AUTH_UNAVAILABLE:
          "GitHub 凭据不可用，请检查该角色的 App 绑定和仓库授权，或工作区的 Token、gh 登录状态。",
        WORKSPACE_GIT_PR_EXISTS: "当前分支已存在打开的 PR。",
        WORKSPACE_GIT_PR_FAILED: "调用 GitHub PR 接口失败，请稍后重试。",
        WORKSPACE_GIT_COMMAND_FAILED: "Git 命令执行失败，请检查仓库状态。",
        PROJECT_WORK_BUSY:
          "当前工作仍在执行。可先查看运行状态，等本轮结束或停止。",
        PROJECT_WORK_BACKEND_UNSUPPORTED:
          "当前角色的后端暂不可用于项目工作。请检查日常使用的后端。",
        PROJECT_WORK_DISABLED:
          "项目当前不能接收新任务。可以查看历史和已有作品。",
        PROJECT_WORK_DENIED: "请检查当前会话、项目归属和提交时引用的当轮发言。",
        PROJECT_WORK_DAILY_LIMIT_REACHED:
          value.limit === 0
            ? "该角色当前仅允许管理员触发个人项目任务（每日限额已设为 0）。"
            : Number.isSafeInteger(value.used) &&
                Number.isSafeInteger(value.limit)
              ? `该角色今日个人项目任务额度已用完（已用 ${value.used} / ${value.limit} 次），明天自动重置；管理员任务不占额度也不受限制。`
              : "该角色今日个人项目任务额度已用完，明天自动重置；管理员任务不占额度也不受限制。",
        PROJECT_WORK_REQUEST_CONFLICT:
          "这次提交已登记为另一项任务，请刷新项目后重试。",
        PROJECT_WORK_WORKSPACE_UNVERIFIED: "项目目录无法访问，请检查本机目录。",
        PROJECT_WORK_BACKEND_CANCELLED: "后端已取消本轮工作，项目文件已保留。",
        PROJECT_WORK_BACKEND_FAILED: "后端报告本轮执行失败，项目文件已保留。",
        PROJECT_WORK_RESULT_INVALID:
          "执行器没有返回完整结果，请查看项目文件和运行状态。",
        FILE_READ_RANGE_INVALID: "阅读范围无效，请重新打开文件。",
        FILE_TEXT_CLUSTER_TOO_LONG: "此段文字超出单页范围，请下载全文查看。",
        FILE_METADATA_CORRUPT: "文件元数据损坏，请在文件库中查看并修复。",
        FILE_METADATA_MISSING:
          "文件内容仍存在但元数据缺失，请先修复，不能直接重传覆盖。",
        FILE_REMOVED_PROTECTED: "该内容已删除并保留拦截记录，无法再次导入。",
        FILE_QUOTA_EXCEEDED:
          "文件库容量或数量额度不足；损坏、孤儿文件和元数据仍计入占用。",
        FILE_QUOTA_UNAVAILABLE:
          "无法完整统计文件占用，请检查文件权限和异常目录后重试。",
        FILE_REPAIR_NOT_NEEDED: "该文件正常，不需要损坏恢复操作。",
        SEND_BUDGET_CORRUPT:
          "发送预算记录损坏，已停止新增投递，请检查数据并从可信备份恢复。",
        RUNTIME_CLOSING: "服务正在停止，请等待服务恢复后刷新。",
        INTERNAL_ERROR: "服务内部故障，请查看概览中的最近错误。",
      }[value.error] ||
      (url === "/api/models" && backendErrors[value.error]) ||
      value.error ||
      "请求失败";
    const error = Error(
      hint +
        (value.requestId && value.error !== "UNAUTHORIZED"
          ? `（关联 ID：${value.requestId}）`
          : ""),
    );
    error.code = value.error;
    error.status = r.status;
    if (value.error === "GARDEN_STOCK_UNAVAILABLE") error.stock = value.stock;
    if (value.error === "WORKSPACE_REVISION_CONFLICT") {
      error.latestEtag = value.latestEtag;
      error.lastActor = value.lastActor;
    }
    throw error;
  }
  return value;
}
function notice(value) {
  // The toast sits below the modal editor, so repeat it in the editor footer.
  if ($("#editor").open && !$("#edit-form footer").hidden) {
    $("#edit-status").textContent = value;
    $("#edit-status").classList.add("alert");
  }
  $("#notice").textContent = value;
  $("#notice").hidden = false;
  clearTimeout(notice.timer);
  notice.timer = setTimeout(() => ($("#notice").hidden = true), 5000);
}
async function load() {
  const c = await api("/api/config");
  config = c.config;
  configMigrationWarnings = c.migrationWarnings || [];
  revision = c.revision;
  tools = c.tools;
  agentDefaults = c.agentDefaults;
  status = await api("/api/status");
  if (status.version)
    $(".version").textContent = `v${status.version} · 一个主体，连续的经历`;
  $("#login").hidden = true;
  $("#content").hidden = false;
  document.body.classList.remove("locked");
  render();
}
async function enter() {
  if (defaultLanding) {
    const credential = token;
    await api("/api/status");
    if (token !== credential) return;
    sessionStorage.setItem("qq-unified-token", credential);
    location.replace("/home-space/");
    return;
  }
  await load();
  sessionStorage.setItem("qq-unified-token", token);
}
async function action(fn) {
  try {
    await fn();
  } catch (e) {
    notice(e.message);
  }
}
$("#login-button").onclick = () =>
  action(async () => {
    token = $("#token").value.trim();
    await enter();
    $("#token").value = "";
  });
$("#token").onkeydown = (e) => {
  if (e.key === "Enter") $("#login-button").click();
};
$("#logout").onclick = () => {
  if (!leaveGarden()) return;
  if (typeof closeVisits === "function") closeVisits();
  sessionStorage.removeItem("qq-unified-token");
  location.reload();
};
$("#pause-all").onclick = () =>
  action(() => setGlobalPaused(!status?.globalPaused));
function renderGlobalPauseControl() {
  const button = $("#pause-all"),
    paused = status?.globalPaused === true;
  button.innerHTML =
    icon(paused ? "play" : "pause", "sm") + (paused ? "全局恢复" : "全部暂停");
  button.className = paused ? "" : "danger";
  const off = disabledReason([
    [!status, "statusLoading"],
    [globalPausePending, "submitting"],
    [paused && status?.mode === "isolated", "isolatedResume"],
  ]);
  button.disabled = !!off;
  button.title =
    off ||
    (paused
      ? "恢复全局参与；单独暂停的角色和会话保持暂停，断开的连接需要另行恢复。"
      : "暂停所有角色参与，保留 QQ 连接。");
  let hint = $("#pause-all-hint");
  if (!hint) {
    hint = document.createElement("span");
    hint.id = "pause-all-hint";
    hint.className = "hint";
    button.after(hint);
  }
  // Only a lasting reason earns header space; the brief submitting state does not.
  hint.textContent = off && !globalPausePending && status ? off : "";
  hint.hidden = !hint.textContent;
}
async function setGlobalPaused(paused) {
  if (globalPausePending || !status || (!paused && status.mode === "isolated"))
    return;
  const active = status.agents.reduce((n, a) => n + a.activeTurns, 0);
  if (
    paused &&
    !confirm(
      `全部暂停后，所有角色立即停止参与${active ? `，进行中的 ${active} 个回合会被结束，未发出的回复不再发送` : ""}；QQ 连接保留。恢复全局参与后，单独暂停的角色和会话仍保持暂停。确定全部暂停？`,
    )
  )
    return;
  globalPausePending = true;
  renderGlobalPauseControl();
  try {
    await api("/api/pause", { paused });
    await load();
    notice(
      paused
        ? "全部角色已暂停"
        : "已恢复全局参与；单独暂停的角色和会话仍保持暂停，断开的连接需另行恢复",
    );
  } finally {
    globalPausePending = false;
    renderGlobalPauseControl();
  }
}
document.querySelectorAll("nav button").forEach(
  (b) =>
    (b.onclick = () => {
      const section = b.dataset.section;
      tab =
        section === "role"
          ? "atlas"
          : lastPage[section] || sections[section].pages[0];
      render();
    }),
);
$("#close-editor").onclick = () => $("#editor").close();
$("#edit-form").addEventListener("input", (e) => {
  e.target.classList?.remove("invalid");
  e.target.removeAttribute?.("aria-invalid");
});
$("#editor").addEventListener("close", () => {
  $("#edit-status").textContent = $("#edit-status").dataset.default;
  $("#edit-status").classList.remove("alert");
});
const tag = (text, cls = "") => `<span class="pill ${cls}">${esc(text)}</span>`;
const icon = (name, cls = "") =>
  `<svg class="i ${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const meter = (ratio) =>
  `<svg class="meter" viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true"><rect class="track" width="100" height="4" rx="2"/><rect class="bar" width="${Math.max(0, Math.min(100, ratio * 100))}" height="4" rx="2"/></svg>`;
const find = (type, id) => config[type].find((x) => x.id === id);
function recentErrorsMarkup(query = "") {
  const rows = (status.recentErrors || []).filter((r) =>
    [r.code, r.component, r.requestId].some((v) =>
      String(v).toLowerCase().includes(query.trim().toLowerCase()),
    ),
  );
  return (
    rows
      .map(
        (r) =>
          `<div class="record"><strong>${esc(r.code)}</strong> ${tag(r.component)}<p>${esc(r.at)} · 累计 ${esc(r.count)} 次${r.cause ? " · 原因：" + esc(r.cause) : ""}</p><p class="mono">关联 ID：${esc(r.requestId)}</p></div>`,
      )
      .join("") || "<p>暂无匹配的错误记录。</p>"
  );
}
// Home: per-role 24-hour summary, fetched at most every 30 s because the
// overview re-renders on each status refresh.
let homeData = null,
  homeFetchedAt = 0,
  errorsOpen = false,
  // The page rises in once when the home opens, not on every 5 s refresh.
  homeShown = false;
function loadHome() {
  if (Date.now() - homeFetchedAt < 30000) return;
  homeFetchedAt = Date.now();
  api("/api/home")
    .then((data) => {
      homeData = data;
      if (tab === "atlas") {
        renderAtlas();
        return;
      }
      const box = $("#home-roles");
      if (tab !== "overview" || !box) return;
      box.innerHTML = homeRolesMarkup();
      bindOperations(box);
      const totals = $("#home-totals");
      if (totals) totals.innerHTML = homeTotals();
    })
    .catch(() => {
      homeFetchedAt = 0;
      if (tab === "atlas" && !homeData) {
        const text = $("#content .home-latest-text");
        if (text) text.textContent = "最近动态暂时无法读取";
      }
    });
}
const clipText = (s, n) => (!s ? "" : s.length > n ? s.slice(0, n) + "…" : s);
// Last character tells roles apart when names share a prefix (大肥鱼 / 大肥龙).
const avatarChar = (name) => [...String(name).trim()].pop() || "?";
const homeTime = (t) =>
  new Date(t).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });
// "22:30" today; a time on another day also names the day.
const homeWhen = (t) =>
  new Date(t).toDateString() === new Date().toDateString()
    ? homeTime(t)
    : new Date(t).toLocaleString("zh-CN", {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
const homeDid = {
  browsed: "浏览",
  searched: "搜索",
  read: "阅读",
  wrote: "写作",
  reviewed: "回顾",
  "reached-out": "联系",
  rested: "休息",
};
// Each role keeps one of six colors by its place in the list, so roles whose
// names look alike still look apart.
const homeHue = (a) => Math.max(0, config.agents.indexOf(a)) % 6;
// One line whatever the mood says: intensity as dots, the mood (cut with …)
// and until when. Either way it opens the role's mood tab.
function homeMood(a, h) {
  if (!h)
    return '<span class="home-mood is-loading" aria-hidden="true"></span>';
  const m = h.mood;
  const title = m
    ? `${a.name}的心情：${m.mood}（${m.intensity}/5），到 ${homeWhen(m.expiresAt)}`
    : `${a.name}的心情：平常`;
  const body = m
    ? `<span class="home-mood-dots" role="img" aria-label="强度 ${Number(m.intensity)}/5">${[1, 2, 3, 4, 5].map((i) => `<i${i <= m.intensity ? ' class="on"' : ""}></i>`).join("")}</span><span class="home-mood-text">${esc(m.mood)}</span><span class="home-mood-until">到 ${esc(homeWhen(m.expiresAt))}</span>`
    : '<span class="home-mood-text">平常</span>';
  return `<button type="button" class="home-mood${m ? "" : " is-calm"}" data-do="role-mood" data-id="${esc(a.id)}" title="${esc(title)}"><span class="home-mood-label">心情</span>${body}</button>`;
}
// When the role was busy over the last day: one bar an hour, chat stacked on
// free time, scaled to the role's own busiest hour.
function homePulse(h) {
  const hours = h?.hourly;
  if (!hours?.length)
    return '<div class="home-pulse is-loading" aria-hidden="true"></div>';
  const top = Math.max(1, ...hours.map((x) => x.chat + x.free)),
    W = 10,
    H = 40,
    from = Date.now() - hours.length * 3600000;
  const bars = hours
    .map((x, i) => {
      const free = (x.free / top) * H,
        chat = (x.chat / top) * H,
        at = from + i * 3600000;
      return `<g><title>${esc(`${homeTime(at)} 起的一小时：聊天 ${x.chat} 次，空闲时间 ${x.free} 次`)}</title><rect class="track" x="${i * W}" y="0" width="${W - 2}" height="${H}" rx="2"/>${x.free ? `<rect class="free" x="${i * W}" y="${(H - free).toFixed(1)}" width="${W - 2}" height="${free.toFixed(1)}" rx="2"/>` : ""}${x.chat ? `<rect class="chat" x="${i * W}" y="${(H - free - chat).toFixed(1)}" width="${W - 2}" height="${chat.toFixed(1)}" rx="2"/>` : ""}</g>`;
    })
    .join("");
  return `<div class="home-pulse"><svg viewBox="0 0 ${hours.length * W - 2} ${H}" preserveAspectRatio="none" role="img" aria-label="最近 24 小时每小时的回合数">${bars}</svg><div class="home-pulse-axis"><span>24 小时前</span><span><i class="chat"></i>聊天<i class="free"></i>空闲时间</span><span>现在</span></div></div>`;
}
// Every part of the card keeps its size: one line for the state, one for the
// mood, two for the latest words, then the day's bars and numbers. A long
// line is cut, never wrapped, so the card does not grow or shrink.
function homeLatest(h) {
  const place = (l) =>
    l.kind === "subject"
      ? "空闲时间" + (l.did ? " · " + (homeDid[l.did] || l.did) : "")
      : conversationLabel(l.conversation);
  const l = h?.latest;
  return `<div class="home-latest"><span class="home-latest-meta">${l ? `最近 · ${homeTime(l.startedAt)} · ${esc(place(l))}` : "最近"}</span><p class="home-latest-text${l?.text ? "" : " is-empty"}"${l?.text ? ` title="${esc(l.text)}"` : ""}>${l ? esc(l.text || "这一回合没有留下文字") : homeData ? "还没有动态" : "读取中…"}</p></div>`;
}
function homeRoleCard(a) {
  const s = status.agents.find((x) => x.id === a.id),
    h = homeData?.agents?.find((x) => x.agentId === a.id),
    c = status.connections.find((x) => x.id === a.connectionId),
    account = find("connections", a.connectionId),
    backend = find("backends", a.backendId),
    b = status.backends?.find((x) => x.id === a.backendId);
  let sub = [
    backend?.label,
    a.model || backend?.model || "后端默认模型",
    backendLabels[b?.state] || "后端尚未检测",
  ]
    .filter(Boolean)
    .join(" · ");
  const recallHost =
    s?.recallHealth &&
    status.backends?.find((host) => host.id === s.recallHealth.backendId);
  if (recallHost?.state === "disconnected") sub += " · 记忆查证不可用";
  const world =
    {
      available: "星屿居民 · 可活动",
      busy: "星屿居民 · 忙碌",
      paused: "星屿居民 · 已暂停",
      resting: "星屿居民 · 休息中",
      sleeping: "星屿居民 · 作息休息中",
      unbound: "星屿居民 · 尚未加入",
    }[s?.worldResident] || "未加入星屿";
  const qq = [
    ...(account
      ? [
          account.accountId || account.label,
          !account?.enabled
            ? "已停用"
            : c?.connected
              ? loginLabel(c)
              : "未连接",
          `白名单 ${allowedGroupIds(a).length} 个群 · ${a.allow.users.length} 位私聊对象`,
        ]
      : ["未绑定 QQ"]),
    ...(s?.blockers || [])
      .filter(
        (code) => code !== "CONNECTION_DISABLED" && code !== "QQ_NOT_CONNECTED",
      )
      .map((code) => blockerLabels[code] || code),
  ]
    .filter(Boolean)
    .join(" · ");
  const d = h?.last24h;
  const cell = (value, label) =>
    `<div><dt>${label}</dt><dd>${value}</dd></div>`;
  const stats = `<dl class="home-stats">${[
    cell(d ? d.sent : "–", "回复"),
    cell(d ? d.freeTimeActive : "–", "空闲行动"),
    cell(d ? d.worldTurns : "–", "世界活动"),
    cell(d ? `${d.reads} · ${d.diaries}` : "–", "阅读 · 日记"),
  ].join("")}</dl>`;
  return `<article class="card home-role hue-${homeHue(a)}"><header class="home-role-head"><span class="avatar home-avatar">${esc(avatarChar(a.name))}</span><div class="home-who"><h3><a class="atlas-action" data-role-destination="atlas" data-agent="${esc(a.id)}" href="/?view=atlas&amp;agentId=${encodeURIComponent(a.id)}">${esc(a.name)}</a></h3><span class="home-sub" title="${esc(sub)}">${esc(sub)}</span></div></header>
    <dl class="home-channels"><div><dt>世界会话</dt><dd title="${esc(world)}">${esc(world)}</dd></div><div><dt>QQ 渠道</dt><dd title="${esc(qq)}">${esc(qq)}</dd></div></dl>
    ${homeMood(a, h)}${homeLatest(h)}${homePulse(h)}${stats}${staminaBar(h?.freeTimeCheck)}<footer class="home-role-foot"><div class="card-actions"><button data-do="role" data-id="${esc(a.id)}">${icon("pulse", "sm")}查看动态</button><button class="ghost" data-do="role-settings" data-id="${esc(a.id)}">${icon("settings", "sm")}设置</button></div></footer></article>`;
}
// The top of the home page: a greeting, the state of things in one sentence
// and the last day in numbers.
const homeGreeting = () => {
  const hour = new Date().getHours();
  return hour < 5
    ? "夜深了"
    : hour < 11
      ? "早上好"
      : hour < 13
        ? "中午好"
        : hour < 18
          ? "下午好"
          : hour < 23
            ? "晚上好"
            : "夜深了";
};
function homeHeadline() {
  const n = config.agents.length;
  if (!n) return "还没有角色，先去添加一个吧";
  if (status.mode === "isolated") return "隔离模式：不连接 QQ，也不运行模型";
  if (status.globalPaused) return "全局暂停中，角色先不参与";
  return `正在照看 ${n} 个角色`;
}
function homeTotals() {
  const days = (homeData?.agents || []).map((x) => x.last24h).filter(Boolean);
  if (!days.length)
    return homeData ? "最近 24 小时还没有动态" : "正在读取最近 24 小时…";
  const sum = (k) => days.reduce((n, d) => n + (d[k] || 0), 0);
  return `最近 24 小时：回复 <b>${sum("sent")}</b> 条 · 空闲行动 <b>${sum("freeTimeActive")}</b> 次 · 世界活动 <b>${sum("worldTurns")}</b> 次 · 读文章 <b>${sum("reads")}</b> 篇 · 写日记 <b>${sum("diaries")}</b> 篇`;
}
// " home-enter" the first time the home is drawn after opening it; the 5 s
// refresh draws it again without, so nothing replays.
function homeEntrance() {
  const enter = !homeShown;
  homeShown = true;
  return enter ? " home-enter" : "";
}
function homeHero(todo) {
  const state =
    status.mode === "isolated"
      ? tag("隔离模式", "warn")
      : status.globalPaused
        ? tag("全局暂停", "warn")
        : tag("运行中", "live");
  const resume = autoResumeText(status.autoResume);
  return `<section class="home-hero"><div class="home-hero-main"><p class="home-greet">${homeGreeting()}</p><h2 class="home-headline">${esc(homeHeadline())}</h2><p class="home-totals" id="home-totals">${homeTotals()}</p>${resume ? `<p class="hint">${esc(resume)}</p>` : ""}</div><div class="home-hero-side">${state}${todo ? `<a class="pill accent" href="#home-todo">需要处理 ${todo}</a>` : tag("没有待处理的事")}</div></section>`;
}
// Started with `--live --resume`: say where lifting the boot pause stands.
const autoResumeText = (r) => {
  if (!r?.enabled) return "";
  const last = r.error ? `（上次：${r.error}）` : "";
  return (
    {
      waiting: `自动恢复：稍后进行第 ${r.attempts + 1} 次尝试${last}。`,
      resuming: `自动恢复：正在进行第 ${r.attempts} 次尝试。`,
      resumed:
        "自动恢复：AI 后端检查通过，已解除全局暂停。QQ 连接状态单独显示。",
      failed: `自动恢复失败${last}，请检查 AI 后端后手动解除全局暂停。`,
      cancelled: "自动恢复已因管理员操作停止。",
      skipped: "自动恢复未运行：当前是隔离模式。",
      "not-needed": "自动恢复：全局暂停已被手动解除。",
    }[r.state] || ""
  );
};
const homeRolesMarkup = () =>
  config.agents.map((a) => homeRoleCard(a)).join("") ||
  '<div class="card empty">还没有角色。到“角色”中添加第一个。</div>';
// Existing pages keep their keys when they move under navigation sections. Role
// pages all follow one selected role instead of each keeping its own picker.
const sections = {
  home: { pages: ["overview"] },
  garden: { pages: ["garden"] },
  dreams: { pages: ["dreams"] },
  role: {
    pages: [
      "atlas",
      "appearance",
      "activity",
      "agents",
      "mind",
      "mood",
      "people",
      "memory",
      "diary",
      "visits",
      "subject",
      "projects",
      "intents",
      "schedule",
      "apps",
      "permissions",
      "voices",
      "sessions",
    ],
  },
  links: { pages: ["links"] },
  transcripts: { pages: ["transcripts"] },
  board: { pages: ["board"] },
  workspaces: { pages: ["workspaces"] },
  system: { pages: ["operations", "updates", "settings"] },
};
const pageLabels = {
  atlas: "角色图谱",
  appearance: "外在",
  activity: "动态",
  agents: "设置",
  mind: "Self",
  mood: "心情",
  people: "人物卡",
  subject: "主人格",
  dreams: "梦境",
  projects: "项目与活动",
  intents: "主动联系",
  sessions: "会话状态",
  transcripts: "会话",
  memory: "记忆",
  diary: "日记",
  visits: "访问",
  schedule: "作息与定时",
  apps: "浏览与分享",
  permissions: "文件",
  voices: "语音",
  operations: "受保护工作",
  updates: "版本更新",
  settings: "运行设置",
  board: "留言板",
  workspaces: "共享工作区",
  garden: "花园",
};
const lastPage = {};
const validPage = (p) =>
  Object.values(sections).some((s) => s.pages.includes(p));
if (!validPage(tab)) tab = "overview";
let currentLocationKey, requestedTranscriptFilter, gardenPage;
let consolePosition = 0;
let consoleUrl;
function leaveGarden(nextPage) {
  if (nextPage === "garden" || !gardenPage) return true;
  if (!gardenPage.confirmLeave()) return false;
  gardenPage.dispose();
  gardenPage = undefined;
  return true;
}
function syncConsoleLocation(section) {
  if (!globalThis.history || !config) return;
  const scoped = ["role", "dreams", "transcripts"].includes(section);
  const agent = scoped ? roleId : null;
  const key = JSON.stringify([tab, agent]);
  if (key === currentLocationKey) return;
  const url = new URL(location.href);
  if (currentLocationKey !== undefined) url.search = "";
  url.searchParams.set("view", tab);
  if (tab === "transcripts" && requestedTranscriptFilter)
    url.searchParams.set("scope", requestedTranscriptFilter);
  requestedTranscriptFilter = undefined;
  if (agent) url.searchParams.set("agentId", agent);
  else url.searchParams.delete("agentId");
  if (currentLocationKey === undefined) {
    consolePosition = history.state?.consolePosition ?? 0;
    history.replaceState(
      { ...history.state, consolePage: true, consolePosition },
      "",
      url,
    );
  } else {
    history.replaceState({ ...history.state, scroll: globalThis.scrollY }, "");
    history.pushState(
      {
        consolePage: true,
        fromConsole: true,
        consolePosition: ++consolePosition,
      },
      "",
      url,
    );
    globalThis.scrollTo(0, 0);
  }
  consoleUrl = url;
  currentLocationKey = key;
}
globalThis.addEventListener?.("popstate", () => {
  if (!config) return;
  const q = new URLSearchParams(location.search);
  const page = q.get("view");
  const nextPage =
    page === "memory" && q.get("type") === "diary"
      ? "diary"
      : validPage(page)
        ? page
        : "overview";
  if (!leaveGarden(nextPage)) {
    // Undo the history traversal so the destination keeps its own entry.
    const distance = consolePosition - history.state?.consolePosition;
    if (distance) history.go(distance);
    else
      history.replaceState(
        { consolePage: true, consolePosition },
        "",
        consoleUrl,
      );
    return;
  }
  if (nextPage === "garden" && gardenPage) return;
  tab = nextPage;
  roleId = q.get("agentId") || roleId;
  if ($("#editor").open) $("#editor").close();
  currentLocationKey = undefined;
  render();
  globalThis.scrollTo(0, history.state?.scroll || 0);
});
document.addEventListener?.("click", (e) => {
  const a = e.target.closest?.("[data-role-destination]");
  if (
    !a ||
    e.defaultPrevented ||
    e.button !== 0 ||
    e.ctrlKey ||
    e.metaKey ||
    e.altKey ||
    e.shiftKey
  )
    return;
  e.preventDefault();
  roleId = a.dataset.agent || roleId;
  requestedTranscriptFilter = a.dataset.transcriptFilter;
  tab = a.dataset.roleDestination;
  render();
});
let roleId = initialRecordPage?.get("agentId") || undefined;
const sectionOf = (page) =>
  Object.keys(sections).find((s) => sections[s].pages.includes(page)) || "home";
function syncRole() {
  if (!config.agents.some((a) => a.id === roleId))
    roleId = config.agents[0]?.id;
  // Page modules keep their own selection variables (declared, initially
  // undefined, in their scripts); point them at the role. A module that is
  // not loaded (as in unit tests) simply has nothing to sync.
  for (const assign of [
    () => (activityAgentId = roleId),
    () => (appAgentId = roleId),
    () => (mindAgentId = roleId),
    () => (parityAgentId = roleId),
    () => (fileAgentId = roleId),
    () => (projectAgentId = roleId),
  ])
    try {
      assign();
    } catch {
      /* module not loaded */
    }
}
function renderSectionBar(section) {
  const bar = $("#section-bar");
  document.body.classList.toggle("in-role", section === "role");
  if (!bar) return;
  if (!["role", "system", "transcripts", "dreams"].includes(section)) {
    bar.hidden = true;
    bar.innerHTML = "";
    return;
  }
  const role = section === "role" && find("agents", roleId);
  const dreamTabs = section === "dreams";
  const roleButtons = config.agents
    .map((agent) => {
      const selected = agent.id === roleId;
      const state = dreamTabs
        ? `role="tab" id="dream-role-${esc(agent.id)}" aria-controls="dream-panel" aria-selected="${selected}" tabindex="${selected ? 0 : -1}"`
        : `aria-pressed="${selected}"`;
      const paused =
        dreamTabs && agent.paused
          ? ' <span class="dream-role-paused">暂停</span>'
          : "";
      return `<button type="button" data-role="${esc(agent.id)}" ${state} class="${selected ? "primary" : "ghost"}">${esc(agent.name)}${paused}</button>`;
    })
    .join("");
  const picker =
    section !== "system"
      ? `<div class="role-pick" role="${dreamTabs ? "tablist" : "group"}" aria-label="选择角色">${roleButtons}${section === "role" ? `<button type="button" class="ghost" data-role-add>${icon("plus", "sm")}添加角色</button>` : ""}</div>${section === "role" ? (role ? blockersMarkup(status.agents.find((s) => s.id === role.id)) : '<p class="hint">还没有角色。</p>') : ""}`
      : "";
  const context =
    role ||
    (["dreams", "transcripts"].includes(section) && find("agents", roleId));
  const trail =
    context && tab !== "atlas"
      ? `<div class="atlas-trail"><button type="button" class="ghost" data-atlas-back>← 返回</button><a data-role-destination="atlas" href="/?view=atlas&amp;agentId=${encodeURIComponent(roleId)}">${esc(context.name)}的图谱</a><span>/</span><strong>${esc(pageLabels[tab])}</strong></div>`
      : "";
  const menu = `<div class="sub-tabs" role="tablist">${sections[section].pages.map((p) => `<button type="button" role="tab" data-page="${p}" aria-selected="${p === tab}" class="${p === tab ? "active" : ""}">${pageLabels[p]}</button>`).join("")}</div>`;
  bar.innerHTML =
    picker +
    trail +
    (section === "role"
      ? tab === "atlas"
        ? ""
        : `<details class="atlas-all"><summary>全部角色模块</summary>${menu}</details>`
      : section === "system"
        ? menu
        : "");
  const back = bar.querySelector?.("[data-atlas-back]");
  if (back)
    back.onclick = () => {
      if (globalThis.history?.state?.fromConsole) history.back();
      else {
        tab = "atlas";
        render();
      }
    };
  bar.hidden = false;
  const roleElements = Array.from(bar.querySelectorAll?.("[data-role]") || []);
  roleElements.forEach((button, index) => {
    button.onclick = () => {
      roleId = button.dataset.role;
      render();
      if (dreamTabs)
        bar.querySelector('[role="tab"][aria-selected="true"]').focus();
    };
    if (dreamTabs)
      button.onkeydown = (event) => {
        const count = roleElements.length;
        const next = {
          ArrowLeft: (index + count - 1) % count,
          ArrowRight: (index + 1) % count,
          Home: 0,
          End: count - 1,
        }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        roleElements[next].click();
      };
  });
  bar.querySelectorAll?.("[data-page]").forEach(
    (b) =>
      (b.onclick = () => {
        tab = b.dataset.page;
        render();
      }),
  );
  const add = bar.querySelector?.("[data-role-add]");
  if (add) add.onclick = () => action(() => operate("add", "agents"));
}
function setConsoleTitle(title, subtitle) {
  $("#title").textContent = title;
  $("#crumb").textContent = title;
  $("#subtitle").textContent = subtitle;
  document.title = `${title} · QQ Agents`;
}
const gardenTitle = ({ gardenName, plotCount }) =>
  setConsoleTitle(gardenName, `一起照料 ${plotCount} 块共享花圃。`);

function loadGardenPage(content) {
  content.innerHTML =
    '<section id="garden-page" class="garden-page" aria-busy="true"><a class="ghost" data-garden-back href="/home-space/#place/garden">← 返回花园岛</a> <button type="button" class="ghost" data-garden-refresh disabled>刷新花园</button><p role="status" data-garden-status>读取花园…</p><p role="status" data-garden-refresh-status></p><div data-garden-body></div></section>';
  const page = $("#garden-page");
  const message = page.querySelector("[data-garden-status]");
  async function load() {
    const shared = await globalThis.loadOptionalModule(
      "/garden-art/workspace.js",
      {
        styles: ["/garden-art/art.css", "/garden.css"],
        scripts: ["/garden-weather-ui.js", "/garden-ui.js"],
        status: message,
        message: "花园工作台加载失败。",
        busy: page,
      },
    );
    if (!shared) return;
    message.textContent = "读取花园…";
    page.querySelector("[data-garden-refresh]").disabled = false;
    gardenPage = renderGarden(page, shared, gardenTitle);
  }
  void load();
}

function render() {
  if (!leaveGarden(tab)) {
    tab = "garden";
    return;
  }
  memorySearchRequest++;
  memoryReaderRequest++;
  if (typeof closeVisits === "function") closeVisits();
  if (
    editing?.type === "read" &&
    editing.agentId &&
    roleId &&
    editing.agentId !== roleId
  ) {
    $("#edit-fields").textContent = "";
    $("#editor").close();
    editing = null;
  }
  renderGlobalPauseControl();
  if (typeof renderUpdateBadge === "function")
    renderUpdateBadge(status?.updateNotice);
  // Older links name the pages that were merged into one.
  if (["connections", "backends"].includes(tab)) tab = "links";
  const section = sectionOf(tab);
  lastPage[section] = tab;
  if (tab !== "overview") homeShown = false;
  if (["role", "transcripts", "dreams"].includes(section) && config) syncRole();
  syncConsoleLocation(section);
  const role = section === "role" && config && find("agents", roleId);
  const [pageTitle, subtitle] = titles[tab];
  if (tab === "garden" && gardenPage?.information)
    gardenTitle(gardenPage.information);
  else
    setConsoleTitle(
      role ? `${role.name} · ${pageLabels[tab]}` : pageTitle,
      subtitle,
    );
  document
    .querySelectorAll("nav button")
    .forEach((b) =>
      b.classList.toggle("active", b.dataset.section === section),
    );
  $("#mode").textContent =
    status.mode === "isolated"
      ? "隔离模式"
      : status.globalPaused
        ? "全局暂停"
        : "运行模式";
  const tone =
    status.mode === "isolated" ? "warn" : status.globalPaused ? "off" : "live";
  $("#mode").className = "pill " + tone;
  $("#runtime-dot").className = "dot " + (tone === "off" ? "idle" : tone);
  $("#runtime-text").textContent = $("#mode").textContent;
  const content = $("#content");
  if (!config) return;
  renderSectionBar(section);
  if (tab === "atlas") {
    renderAtlas();
    loadHome();
    return;
  }
  if (tab === "appearance") {
    const a = find("agents", roleId);
    content.innerHTML = a
      ? `<section class="card"><h2>${esc(a.name)}的外形</h2><p class="atlas-description">${esc(a.appearance || "尚未填写固定外形。")}</p><div class="card-actions"><button data-do="edit-agent" data-id="${esc(a.id)}">配置角色外形</button></div></section>`
      : '<p class="card empty">还没有角色。</p>';
    bindOperations(content);
    return;
  }
  if (tab === "garden") {
    if (gardenPage) gardenPage.refresh();
    else if (!content.querySelector("#garden-page")) loadGardenPage(content);
    return;
  }
  if (tab === "dreams") {
    action(renderDreams);
    return;
  }
  if (tab === "transcripts") {
    renderTranscripts();
    return;
  }
  // Self, mood, people, free time, contacts and sessions share one renderer.
  if (
    ["mind", "mood", "people", "subject", "intents", "sessions"].includes(tab)
  ) {
    renderMind();
    return;
  }
  if (tab === "overview") {
    const waiting = status.agents.reduce(
        (n, a) => n + (a.unresolvedDeliveries || 0),
        0,
      ),
      posts = status.qzoneApprovals || [],
      grants = status.disclosureRequests.length + posts.length,
      errors = (status.recentErrors || []).length;
    content.innerHTML = `<div class="home${homeEntrance()}">${homeHero(grants + waiting)}<div class="home-roles" id="home-roles">${homeRolesMarkup()}</div>${grants + waiting ? `<div class="section-title" id="home-todo"><h2>需要处理</h2></div>${grants ? `<div class="card"><h3>受限动作授权 · ${grants}</h3>${qzoneApprovalMarkup(posts)}${status.disclosureRequests.map((r, i) => `<div class="record"><strong>${esc(find("agents", r.agentId)?.name)} → ${esc(r.conversation)}</strong><p>${r.records.length} 条资料涉及${r.reason === "external-service" ? "外部服务调用" : "本地运维内容"}。${r.request ? "批准仅对当前回合、所示请求参数及资料集合有效。" : "批准仅对当前回合、当前会话所示资料集合有效。"}</p><p class="mono">${esc(r.records.join("\n"))}</p>${r.request ? `<pre>${esc(JSON.stringify(r.request, null, 2))}</pre><p>${esc(JSON.stringify(r.sourceClasses))}</p>` : ""}<button data-do="grant" data-id="${i}">批准本次披露</button></div>`).join("")}</div>` : ""}${waiting ? `<div class="card"><h3>待核对发送 · ${waiting}</h3><p class="hint">网络结果未知的发送不会自动重发。请在 QQ 中查看对应会话后标记结果。</p><div id="unresolved-deliveries">读取中…</div></div>` : ""}` : ""}</div>`;
    for (const [i, r] of status.disclosureRequests.entries()) {
      const button = content.querySelector?.(
        `button[data-do="grant"][data-id="${i}"]`,
      );
      const summary = button?.closest?.(".record")?.querySelector?.("p");
      if (!summary) continue;
      if (r.reason === "autonomous-network-disabled") {
        // Target the exact disclosure card via its own grant button index so
        // preceding qzone approval cards (.record) are never overwritten.
        summary.textContent =
          "当前角色未开启自主联网权限（或本次调用含音频外发），需要批准本次精确外部请求。批准仅对当前回合、所示请求参数及资料集合有效。";
      } else if (r.request?.tool === "qq_profile_update") {
        summary.textContent =
          "公开头像上传涉及受限聊天附件或受保护来源，需要批准本次精确图片发布。批准仅对当前回合、所示角色、精确图片摘要及完整来源集合有效。";
      }
    }
    renderOnboarding(content);
    if (waiting) action(renderUnresolved);
    content.insertAdjacentHTML(
      "beforeend",
      `<details class="card home-errors" ${errorsOpen || errorFilter ? "open" : ""}><summary>最近错误 · ${errors} 类</summary><label>筛选错误码、组件或关联 ID<input id="error-filter" value="${esc(errorFilter)}" placeholder="例如 CONFIG_SAVE_FAILED、http"></label><p class="hint">最多保留本次启动的 50 类错误，同类重复错误合并计数；完整留存取决于服务日志配置。</p><div id="recent-errors">${recentErrorsMarkup(errorFilter)}</div></details>`,
    );
    const details = content.querySelector?.(".home-errors");
    if (details) details.ontoggle = () => (errorsOpen = details.open);
    loadHome();
    if (configMigrationWarnings.length)
      content.insertAdjacentHTML(
        "afterbegin",
        '<div class="card"><p>已兼容旧静默设置：角色起止相同的时段明确标记为整日（从开始时刻到次日同一时刻）；定时任务起止相同继续保持不静默。可在角色及作息设置中核对，后续保存会写入明确选项。</p></div>',
      );
    $("#error-filter").oninput = (e) => {
      errorFilter = e.target.value;
      $("#recent-errors").innerHTML = recentErrorsMarkup(errorFilter);
    };
  } else if (tab === "agents") {
    const role = find("agents", roleId);
    content.innerHTML = role
      ? `<div class="grid">${agentCard(role)}</div><p class="hint">性格与相处方式在「Self」中发展；心情、人物卡、空闲时间、浏览、文件和作息有各自的标签页。</p>`
      : '<div class="card empty">还没有角色。点上方的“添加角色”开始。</div>';
  } else if (tab === "links") {
    const group = (type, label, card) =>
      `<div class="section-title"><h2>${label} · ${config[type].length}</h2><button class="primary" data-do="add" data-id="${type}">${icon("plus", "sm")}添加 ${label}</button></div><div class="grid link-grid">${config[type].map(card).join("") || '<div class="card empty">添加第一个配置开始。</div>'}</div>`;
    content.innerHTML =
      group("connections", "QQ 账号", connectionCard) +
      group("backends", "AI 后端", backendCard);
  } else if (tab === "updates") {
    renderUpdates();
  } else if (tab === "activity") {
    renderActivity();
  } else if (tab === "board") {
    action(renderBoard);
    return;
  } else if (tab === "workspaces") {
    action(renderWorkspaces);
    return;
  } else if (tab === "apps") {
    renderApps();
  } else if (tab === "projects") {
    renderProjects();
  } else if (tab === "permissions") {
    renderFilePermissions();
  } else if (["schedule", "voices", "operations"].includes(tab)) {
    renderParity(tab);
  } else if (["memory", "diary"].includes(tab)) {
    renderMemory(content);
  } else if (tab === "visits") {
    action(() => renderVisits(content));
  } else {
    content.innerHTML = settingsMarkup();
  }
  bindOperations(content);
}
// Runtime settings: who may take part first, then the full config and the
// migration notes folded with their state in the title line.
function allowedGroupIds(a) {
  return [...new Set([...a.allow.groups, ...(config.privateLikeGroups || [])])];
}
function settingsMarkup() {
  const paused = config.agents.filter((a) => a.paused).length,
    linked = status.connections.filter((c) => c.connected).length,
    monitored = status.connections.filter((c) => c.login),
    online = monitored.filter((c) => c.login.online === true).length;
  const facts = `<dl class="link-meta settings-meta">${linkRow("运行模式", status.mode === "isolated" ? "隔离模式（不连接 QQ，也不运行模型）" : "运行模式")}${linkRow("角色", `${config.agents.length} 个${paused ? `，其中 ${paused} 个单独暂停` : ""}`)}${linkRow(monitored.length ? "QQ 事件通道" : "QQ 连接", `${linked}/${config.connections.length} 个已连接`)}${monitored.length ? linkRow("QQ 登录检测", `${online}/${monitored.length} 个确认在线`) : ""}</dl>`;
  const control = `<section class="card settings-control"><div class="row"><h2>参与控制</h2>${tag(status.globalPaused ? "全局暂停中" : "全局允许参与", status.globalPaused ? "warn" : "live")}</div>${facts}<p>启动时总是全局暂停。解除全局暂停不会自动解除角色暂停，也不会连接 QQ。</p><p>当前：${status.globalPaused ? "全局暂停中" : "全局允许参与"}。全局暂停与恢复统一使用页面右上角的「${status.globalPaused ? "全局恢复" : "全部暂停"}」按钮。</p>${disabledHints(disabledReason([[status.globalPaused && status.mode === "isolated", "isolatedResume"]]))}</section>`;
  const full = fold(
    "settings-config",
    "完整配置",
    '<p>支持配置任意数量的角色、QQ 账号与后端。配置中的凭据仅填写环境变量名。</p><div class="card-actions"><button data-do="advanced">打开配置编辑器</button></div>',
    {
      summary: `JSON · ${config.agents.length} 个角色 · ${config.connections.length} 个 QQ 账号 · ${config.backends.length} 个后端`,
    },
  );
  const migrate = fold(
    "settings-migrate",
    "迁移与备份",
    '<p>先运行迁移预检，再导入到新数据目录。旧文件、原登录目录和 Docker 数据都保留。</p><p class="mono">npm run migrate -- --source /path/to/old-instance --agent agent-a --data /path/to/new-data</p><p class="hint">默认只生成统计预检。实际导入需 --apply；目标目录有运行锁时会拒绝。迁移不会修改旧实例，也不会启动 QQ。</p><div class="card-actions"><button data-do="download-config">导出配置</button></div>',
    { summary: "先预检再导入 · 旧实例保持不变 · 可导出配置" },
  );
  const privateGroups = fold(
    "settings-private-like-groups",
    "私聊模式群",
    `<p>绑定 QQ 的角色在这些群采用私聊的唤醒与回复规则，无需 @ 即可参与。保留冷却、发送限额、暂停与静默。绑定的账号需要已加入该群。</p><p class="hint">这是聊天策略，不增加管理员或工具权限；主动联系仍需在角色的空闲时间设置中允许。移除后恢复各角色的普通群白名单和策略。</p><p>已配置：${esc((config.privateLikeGroups || []).join("、") || "暂无")}</p><div class="card-actions"><button data-do="private-like-groups">配置私聊模式群</button></div>`,
    {
      summary: `${config.privateLikeGroups?.length || 0} 个群 · 对绑定 QQ 的角色生效`,
    },
  );
  const words = fold(
    "settings-chat-words",
    "聊天屏蔽词",
    '<p>新来信和历史聊天里命中的文字显示为 ****。英文不区分大小写。</p><button data-do="chat-words">编辑屏蔽词</button>',
    { summary: `${config.chatBlockedWords?.length || 0} 个词 · 所有角色` },
  );
  const world = fold(
    "settings-gaia",
    "模拟世界",
    '<div class="card-actions"><button data-do="world-membership">加入世界与自主生活</button><button data-do="npc-model">小镇 NPC 搭话模型</button></div>',
    {
      summary: `${config.gaia?.avatarRoles.length ?? 0} 位居民已选择`,
    },
  );
  return control + world + words + privateGroups + full + migrate;
}
function bindOperations(root) {
  root
    .querySelectorAll("[data-do]")
    .forEach(
      (b) =>
        (b.onclick = () => action(() => operate(b.dataset.do, b.dataset.id))),
    );
}
const blockerLabels = {
  RUNTIME_CLOSING: "管理器正在关闭",
  RECONFIGURING: "配置正在生效",
  BACKEND_UNAVAILABLE: "AI 后端不可用",
  ISOLATED_MODE: "隔离模式",
  GLOBAL_PAUSED: "全局暂停",
  AGENT_PAUSED: "角色暂停",
  QUIET_HOURS: "静默时段",
  CONNECTION_DISABLED: "QQ 连接已停用",
  QQ_NOT_CONNECTED: "QQ 未连接",
  QQ_OFFLINE: "QQ 登录已离线",
  QQ_LOGIN_UNKNOWN: "QQ 登录状态待核实",
};
const blockersMarkup = (s) => {
  if (!s) return "";
  const labels = (codes) =>
    codes.map((b) => esc(blockerLabels[b] || b)).join("、");
  const restrictions = s.blockers?.length
    ? `<p class="hint">当前限制：${labels(s.blockers)}</p>`
    : "";
  const channel = s.qqBlockers?.length
    ? `<p class="hint">QQ 渠道：${labels(s.qqBlockers)}。不影响其他活动。</p>`
    : "";
  return (
    restrictions + channel ||
    '<p class="hint">活动仍受各场景的权限、暂停与静默设置约束。</p>'
  );
};
let unresolved = [];
async function renderUnresolved() {
  const box = $("#unresolved-deliveries");
  if (!box) return;
  const agents = status.agents.filter((s) => s.unresolvedDeliveries > 0);
  if (!agents.length) {
    unresolved = [];
    box.innerHTML = "<p>没有结果未知的发送。</p>";
    return;
  }
  const pages = await Promise.all(
    agents.map((s) =>
      api("/api/deliveries?agentId=" + encodeURIComponent(s.id)).then(
        (page) => ({ agentId: s.id, ...page }),
      ),
    ),
  );
  if (!$("#unresolved-deliveries")) return;
  unresolved = pages.flatMap((page) =>
    page.items.map((item) => ({ ...item, agentId: page.agentId })),
  );
  const evidence = (d) => {
    if (d.reason === "MILKY_CONTENT_PARTIAL") {
      const names = {
        image: "图片",
        text: "文字",
        record: "语音",
        video: "视频",
        face: "表情",
        at: "提及",
        reply: "引用",
        forward: "合并转发",
      };
      const parts = (d.missing || [])
        .map((part) => names[part] || part)
        .join("、");
      return `消息序号 ${d.messageId} 已发出部分内容${parts ? "，缺少" + parts : ""}。请核对完整内容，不要重发。`;
    }
    return d.reason === "MILKY_CONTENT_UNVERIFIED"
      ? `消息序号 ${d.messageId} 的内容仍待核对，不要重发。`
      : "";
  };
  const node = (tag, text, css = "") => {
    const el = document.createElement(tag);
    el.textContent = text;
    if (css) el.className = css;
    return el;
  };
  const records = unresolved.map((d, index) => {
    const record = node("div", "", "record");
    const button = (reconcile, label, css) => {
      const el = node("button", label, css);
      el.type = "button";
      el.dataset.index = String(index);
      el.dataset.reconcile = reconcile;
      return el;
    };
    record.append(
      node(
        "strong",
        `${find("agents", d.agentId)?.name || d.agentId} → ${d.conversation}`,
      ),
      node("p", d.preview || (d.mediaId ? "[媒体]" : "[无文字内容]")),
      node(
        "p",
        `${d.requestId} · ${new Date(d.createdAt).toLocaleString()}`,
        "hint mono",
      ),
    );
    const note = evidence(d);
    if (note) record.append(node("p", note, "hint"));
    record.append(button("sent", note ? "已核对完整内容" : "已在 QQ 中看到"));
    if (d.reason !== "MILKY_CONTENT_PARTIAL")
      record.append(button("failed", "确认未发出", "ghost"));
    return record;
  });
  for (const page of pages)
    if (page.total > page.items.length)
      records.push(
        node(
          "p",
          `${find("agents", page.agentId)?.name || page.agentId} 另有 ${page.total - page.items.length} 条，处理后刷新查看。`,
          "hint",
        ),
      );
  box.replaceChildren(...records);
  box.querySelectorAll("[data-reconcile]").forEach(
    (b) =>
      (b.onclick = () =>
        action(async () => {
          const d = unresolved[Number(b.dataset.index)],
            sent = b.dataset.reconcile === "sent";
          if (
            !confirm(
              sent
                ? "确认这条消息的全部内容都已出现在 QQ 中？标记后不会重发。"
                : "确认这条消息没有发出？标记后同一请求仍不会自动重发，角色可在之后的回合重新决定是否发送。",
            )
          )
            return;
          await api("/api/deliveries/reconcile", {
            agentId: d.agentId,
            requestId: d.requestId,
            resolution: b.dataset.reconcile,
          });
          await load();
        })),
  );
}
// Why a control is unavailable. The same sentence becomes the button title and
// the visible hint, so every disabled button explains itself in one wording.
const disabledReasons = {
  statusLoading: "尚未读取运行状态，请稍候",
  submitting: "正在提交，请稍候",
  isolatedResume: "隔离模式下不能解除全局暂停；{live}",
  isolatedAgent: "隔离模式下角色不会参与，无需暂停；{live}",
  isolatedConnection: "隔离模式下不能连接 QQ 或启停进程；{live}",
  isolatedBackend: "隔离模式下不连接 AI 后端；{live}",
  connectionDisabled: "连接未启用，请先在编辑中勾选启用",
  backendBusy: "正在处理上一项后端操作，请稍候",
  backendRecovering: "后端正在自动恢复，完成后可再次操作",
  notAllowed: "该来源已不在角色白名单中，不能重置上下文；可在角色配置中加回",
  backendUnbound: "保存并绑定到一个角色后才能读取模型目录",
  opsBlocked: "隔离模式或全局暂停时不执行运维操作",
};
/** @param {[unknown, keyof typeof disabledReasons][]} checks */
// Started with --live, the remaining step is the mode switch on the overview.
const liveStep = () =>
  status?.allowLive
    ? "请先在概览的上线清单中切换到运行模式"
    : "需以 --live 重新启动服务，再切换到运行模式";
const disabledReason = (checks) =>
  (disabledReasons[checks.find(([on]) => on)?.[1]] || "").replace(
    "{live}",
    liveStep(),
  );
const disabledAttr = (reason) =>
  reason ? `disabled title="${esc(reason)}"` : "";
const disabledHints = (...reasons) =>
  [...new Set(reasons.filter(Boolean))]
    .map((r) => `<p class="hint">${esc(r)}</p>`)
    .join("");
function agentCard(a) {
  const s = status.agents.find((s) => s.id === a.id),
    c = find("connections", a.connectionId),
    b = find("backends", a.backendId);
  const toggleOff = disabledReason([
    [status.mode === "isolated" && !a.paused, "isolatedAgent"],
  ]);
  return `<article class="card"><div class="row"><div class="identity"><span class="avatar">${esc(avatarChar(a.name))}</span><div><h3>${esc(a.name)}</h3><span class="hint mono">${esc(a.id)}</span></div></div>${tag(a.paused ? "已暂停" : status.globalPaused ? "全局暂停" : "允许参与", a.paused ? "off" : status.globalPaused ? "warn" : "live")}</div><dl class="agent-meta"><dt>QQ 账号</dt><dd>${esc(c?.label || "未绑定 QQ")}</dd><dt>后端 / 模型</dt><dd>${esc(b?.label)} / <span class="mono">${esc(a.model || b?.model || "后端默认")}</span></dd><dt>后端连接</dt><dd>${esc(backendLabels[status.backends?.find((x) => x.id === a.backendId)?.state] || "尚未检测")}</dd>${s?.rhythm?.state !== "disabled" && s?.rhythm ? `<dt>作息</dt><dd>${esc(s.rhythm.label)}</dd>` : ""}<dt>参与率</dt><dd>${Math.round(a.wake.participation * 100)}%${meter(a.wake.participation)}</dd><dt>来源范围</dt><dd>${allowedGroupIds(a).length} 个群 · ${a.allow.users.length} 位私聊对象</dd></dl>${blockersMarkup(s)}${s?.error ? `<p class="hint">${esc(s.error)}</p>` : ""}<div class="card-actions"><button data-do="role" data-id="${esc(a.id)}">${icon("pulse", "sm")}查看动态</button><button data-do="edit-agent" data-id="${esc(a.id)}">${icon("settings", "sm")}配置角色</button><button class="ghost" data-do="toggle" data-id="${esc(a.id)}" ${disabledAttr(toggleOff)}>${icon(a.paused ? "play" : "pause", "sm")}${a.paused ? "解除角色暂停" : "暂停角色"}</button></div>${disabledHints(toggleOff)}</article>`;
}
const recoveryText = (r, gateway = "NapCat") => {
  if (!r) return "";
  const at = (t) => new Date(t).toLocaleTimeString();
  const gap = r.lastGap
    ? `上次断线 ${at(r.lastGap.lostAt)}—${at(r.lastGap.recoveredAt)}，期间的消息未补录。`
    : "";
  // QQ logged out behind a live gateway: reconnecting cannot log it back in.
  const offline = r.error === "QQ_OFFLINE" || r.attemptError === "QQ_OFFLINE";
  const cause = offline
    ? `QQ 账号已离线（被其他设备顶下线、登录过期或风控），需要在 ${gateway} 重新登录`
    : "连接中断";
  if (r.state === "retrying")
    return `${cause}，自动重连等待中：已尝试 ${r.attempts}/${r.maxAttempts} 次，下次约 ${at(r.nextRetryAt)}。`;
  if (r.state === "reconnecting")
    return `${cause}，正在进行第 ${r.attempts}/${r.maxAttempts} 次自动重连。`;
  if (r.state === "exhausted")
    return r.error === "QQ_ACCOUNT_MISMATCH"
      ? "自动重连已停止（登录账号不匹配），请检查实例后手动连接。"
      : offline
        ? `自动重连已停止，QQ 账号仍未登录。在 ${gateway} 重新登录后手动连接。`
        : "自动重连已停止（多次失败），请检查实例后手动连接。";
  if (r.state === "stopped") return "自动重连已关闭或连接已停用，请手动连接。";
  return (
    (r.enabled
      ? "断线后自动重连已开启，仅限本次手动连接后的中断。"
      : "断线后需手动重连。") + gap
  );
};
// QQ account and AI backend cards share one shape: name and state on top, a
// fixed set of one-line facts (cut, full text on hover), at most two lines
// of notes, and the buttons along the bottom so they line up across a row.
const linkRow = (label, value, cls = "") =>
  `<dt>${label}</dt><dd${cls ? ` class="${cls}"` : ""} title="${esc(value)}">${esc(value)}</dd>`;
const linkNote = (text, warn = false) =>
  text
    ? `<p class="link-note${warn ? " is-warn" : ""}" title="${esc(text)}">${esc(text)}</p>`
    : "";
const linkHead = (glyph, title, sub, state) =>
  `<header class="link-head"><span class="avatar">${icon(glyph)}</span><div class="link-who"><h3 title="${esc(title)}">${esc(title)}</h3><span class="hint mono" title="${esc(sub)}">${esc(sub)}</span></div>${state}</header>`;
const deploymentLabels = {
  external: "已有外部实例",
  native: "原生 NapCat",
  docker: "Docker NapCat",
};
function loginLabel(s) {
  if (!s.login) return "已连接";
  return s.login.online === true
    ? "QQ 在线"
    : s.login.online === false
      ? "QQ 离线"
      : "登录状态未知";
}
function loginHint(s, auto) {
  const login = s?.login;
  if (!s?.connected || !login) return "";
  if (login.busy) return "正在核对 QQ 登录状态…";
  if (login.error)
    return (
      {
        LLBOT_MANAGER_DENIED: "管理器拒绝访问，请核对专用管理密码后重启桥接。",
        LLBOT_MANAGER_UNAVAILABLE:
          "无法确认管理器操作结果，请检查 LLBot 实例。",
        QQ_ACCOUNT_MISMATCH: "管理器账号不匹配，已停止恢复。请核对实例。",
      }[login.error] || "请核对 LLBot 登录和本机恢复配置。"
    );
  if (login.online === null)
    return "登录尚未核实。请检查 LLBot 和 Satori，检测失败不会触发实例重启。";
  if (!login.online && login.restartedAt)
    return "已请求重启该实例，等待登录。若仍离线，请在 LLBot 检查是否需要扫码。";
  if (!login.managed)
    return login.online
      ? "只检测登录，未绑定实例恢复。"
      : "请在 LLBot 恢复登录。当前只能重连事件通道。";
  return auto
    ? "持续离线时自动恢复此实例，断线消息不补录。"
    : "自动恢复已关闭，可单独重连此实例。";
}
function connectionCard(c) {
  const s = status.connections.find((s) => s.id === c.id);
  const off = disabledReason([
    [status.mode === "isolated", "isolatedConnection"],
    [!c.enabled, "connectionDisabled"],
  ]);
  const state = s?.connected
    ? s.login
      ? tag(loginLabel(s), s.login.online === true ? "live" : "warn")
      : tag(c.gateway === "milky" ? "已接管" : "已连接", "live")
    : c.enabled
      ? tag("未连接", "off")
      : tag("未启用");
  const milky = c.gateway === "milky";
  const info = s?.gatewayInfo;
  const supplement = !c.satori
    ? "未启用"
    : !s?.connected
      ? "等待 Milky 连接"
      : s.satori?.error
        ? {
            SATORI_ACCOUNT_MISMATCH: "账号不匹配",
            SATORI_TOKEN_ENV_MISSING: "未配置接口密钥",
            SATORI_ACCESS_DENIED: "请核对接口令牌和账号",
            SATORI_UNSUPPORTED: "接口不支持",
            SATORI_INVALID_RESPONSE: "响应异常",
            SATORI_TEMP_FILE_ERROR: "临时图片处理失败",
          }[s.satori.error] || "暂时不可用"
        : s.satori?.verified
          ? "账号已核验"
          : "待核验";
  const at = (value) => (value ? new Date(value).toLocaleString() : "尚未验证");
  const details = milky
    ? `<details><summary>账号、投递与受限能力</summary>
    <dl class="link-meta">${linkRow("网关", info ? info.implementation + " " + info.implementationVersion + " · Milky " + info.protocolVersion : "尚未验证")}
    ${linkRow("登录账号", info?.accountMatches ? "匹配" : s?.error === "QQ_ACCOUNT_MISMATCH" ? "不匹配" : "尚未验证")}
    ${linkRow("事件通道", s?.connected ? "已连" : "未连接")}
    ${linkRow("Satori 补充能力", supplement)}
    ${linkRow("最后事件", at(s?.lastEventAt))}
    ${linkRow("确认投递", at(s?.lastConfirmedAt))}</dl>
    <p class="hint">账号匹配和事件通道连通无法证明 QQ 在线。私聊限好友，贴表情限群聊。本地表情可以命名。空间、收藏到 QQ 和私聊输入提示需另启 Satori，账号核验不代表功能已实测。</p></details>`
    : "";
  const actionHint = s?.manualConnectRequired
    ? s.routeState === "QQ_OFFLINE"
      ? "QQ 已离线，请在 LLBot 登录后手动连接。"
      : "请确认原实例已停止、目标登录归属正确，再手动连接。"
    : loginHint(s, c.recovery?.autoReconnect !== false) ||
      s?.error ||
      "连接前核对实际登录账号，不匹配时拒绝接入。";
  const controls =
    s?.connected && s.login
      ? `<div><button data-do="check-login" data-id="${esc(c.id)}" ${disabledAttr(off || (s.login.busy ? "正在检查登录" : ""))}>检查登录</button><button class="ghost" data-do="reconnect" data-id="${esc(c.id)}" ${disabledAttr(off || (s.login.busy ? "正在检查登录" : ""))}>单独重连</button></div>`
      : "";
  const reconnect =
    c.recovery?.autoReconnect === false
      ? "关闭"
      : `开启 · 最多 ${c.recovery?.maxAttempts ?? 8} 次`;
  return `<article class="card link-card">${linkHead("link", c.label, c.id, state)}<dl class="link-meta">${linkRow("QQ 账号", c.accountId, "mono")}${linkRow("部署方式", deploymentLabels[c.deployment] || c.deployment)}${linkRow(milky ? "Milky HTTP" : "OneBot HTTP", c.httpUrl, "mono")}${milky ? linkRow("事件通道", s?.connected ? "WebSocket 已连" : "未连接") : linkRow("WebSocket", c.wsUrl, "mono")}${s?.login ? linkRow("登录检查", s.login.checkedAt ? at(s.login.checkedAt) : "等待检查") : ""}${linkRow(s?.login ? "通道自动重连" : "自动重连", reconnect)}</dl><div class="link-notes">${linkNote(actionHint, !!s?.error || s?.manualConnectRequired || (s?.login && (s.login.online !== true || s.login.error)))}${linkNote(recoveryText(s?.recovery, milky ? "LLBot" : "NapCat"), ["retrying", "reconnecting", "exhausted"].includes(s?.recovery?.state))}</div>${details}<div class="card-actions link-actions">${controls}<div><button data-do="edit-connection" data-id="${esc(c.id)}">${icon("settings", "sm")}编辑</button><button class="ghost" data-do="connect" data-id="${esc(c.id)}" ${disabledAttr(off)}>${s?.connected ? "断开 QQ" : "连接 QQ"}</button>${milky ? `<button class="ghost" data-do="observe-connection" data-id="${esc(c.id)}" ${status.mode === "isolated" ? "disabled" : ""}>仅观察</button>` : ""}${c.deployment !== "external" ? `<button class="ghost" data-do="process" data-id="${esc(c.id)}" ${disabledAttr(off)}>${s?.process?.managed ? "停止 QQ 进程" : "启动 QQ 进程"}</button>` : ""}</div></div>${disabledHints(off)}</article>`;
}
const backendBusy = new Set();
const backendLabels = {
  unchecked: "尚未检测",
  ready: "已就绪",
  disconnected: "连接已断开",
  recovering: "恢复中",
  "login-required": "需要登录",
  "selection-required": "请选择 DSH 实例",
};
const backendErrors = {
  ACP_NOT_FOUND:
    "找不到 ACP 命令。请安装对应的 CLI 或适配器，在高级设置填写可执行文件完整路径。",
  ACP_LOGIN_REQUIRED:
    "请检查服务进程使用的模型凭据。OpenCode 2 需要所选提供方的 API 登录，Claude Code 请核对提供方和对应密钥。",
  ACP_PROTOCOL_ERROR:
    "ACP 握手或请求失败，请核对客户端版本、启动命令和模型目录。",
  ACP_SESSION_UNAVAILABLE: "原 ACP 会话已不可用。",
  ACP_IMAGE_UNSUPPORTED: "当前 ACP 客户端不支持图片输入。",
  ACP_TURN_FAILED: "ACP 回合未正常结束，请检查服务状态。",
  BACKEND_DRAIN_TIMEOUT:
    "等待活跃回合结束超时，原后端和会话已保留；请稍后恢复。",
  ANTIGRAVITY_NOT_FOUND:
    "未找到 Antigravity CLI，请安装 agy 或填写完整命令路径。",
  ANTIGRAVITY_LOGIN_REQUIRED:
    "Antigravity 需要登录，请先完成官方登录再恢复连接。",
  ANTIGRAVITY_PROBE_FAILED:
    "Antigravity CLI 检查失败，请核对版本、网络和模型目录。",
  ANTIGRAVITY_PROFILE_UNSAFE:
    "Antigravity 专用目录包含非桥接配置或符号链接，已停止加载。",
  ANTIGRAVITY_GIT_REQUIRED:
    "Antigravity 需要 Git 来建立独立工作区，请先安装 Git。",
  ANTIGRAVITY_WORKSPACE_UNSAFE:
    "Antigravity 工作区隔离检查失败，已停止加载上级目录配置。",
  ANTIGRAVITY_AUTHENTICATION:
    "Antigravity 登录失效，请完成官方登录后再恢复连接。",
  ANTIGRAVITY_QUOTA: "Antigravity 额度耗尽或请求受限，本轮不会自动重试。",
  ANTIGRAVITY_CONTEXT_LIMIT:
    "Antigravity 模型上下文达到上限，旧会话已退休，本轮不会自动重试。",
  ANTIGRAVITY_PERMISSION:
    "Antigravity 工具或文件读取被拒绝，请按当前回合工具目录重新读取资料。",
  DSH_CONTENT_REFUSED:
    "DSH 内容审核拒绝。普通 QQ 聊天已单独暂停，可在设置中更新屏蔽词。",
  DSH_CONTEXT_WINDOW_EXCEEDED:
    "DSH 模型拒绝了超过上下文窗口的请求，本轮不会自动重试。",
  DSH_NOT_READY: "DSH CLI 尚未就绪，请检查命令、专用配置、登录和模型。",
  DSH_NOT_FOUND: "未找到 DSH，请先打开桌面应用，再恢复连接。",
  DSH_PAIRING_REQUIRED:
    "请在桥接主机运行 DSH 桌面配对命令，核对配对码并批准后恢复连接。",
  DSH_INSTANCE_UNAVAILABLE:
    "绑定的 DSH 实例尚未就绪。请等待启动完成，或选择其他实例。",
  DSH_SELECTION_REQUIRED:
    "发现的实例与原连接无法唯一对应，请选择要连接的 DSH。",
  CODEX_DEDICATED_LOGIN_REQUIRED:
    "Codex 专用实例需要登录。登录完成后再恢复连接。",
  BACKEND_MODEL_UNAVAILABLE:
    "后端可访问，但所选模型当前不可用，请检查模型配置。",
  BACKEND_NO_AGENTS: "请先将此后端绑定到一个角色。",
  OPENAI_API_KEY_ENV_MISSING:
    "未找到 API 密钥环境变量。请在启动环境或 secrets.json 中设置后再恢复连接。",
  OPENAI_AUTH_FAILED: "API 密钥被拒绝，请检查密钥和服务地址。",
  OPENAI_UNREACHABLE: "无法访问 API 服务地址，请检查网络和 baseUrl。",
};
const managedAcp = (type) => ["opencode2", "claude"].includes(type);
const backendKinds = {
  opencode2:
    "通过 opencode2 acp 调用。使用独立工作目录和选中提供方的 API 凭据。",
  claude: "通过 claude-agent-acp 调用。按所选提供方使用服务进程的凭据。",
  antigravity:
    "官方 agy CLI；使用本机官方登录。ACP 可直接看图片预览或按本轮授权读取原图，动态图需要 FFmpeg。",
  dsh: "选择桌面实例后可跟随重启后的地址。",
  codex: "使用角色自己的 Codex 进程与登录目录。",
  openai:
    "直接调用 OpenAI 兼容 API；会话保存在本机数据目录。不支持原生生图和上下文压缩。",
};
function backendCard(b) {
  const s = status.backends?.find((x) => x.id === b.id) || {
    state: "unchecked",
  };
  const busy = backendBusy.has(b.id) || s.state === "recovering";
  const off = disabledReason([
    [status.mode === "isolated", "isolatedBackend"],
    [backendBusy.has(b.id), "backendBusy"],
    [s.state === "recovering", "backendRecovering"],
  ]);
  const disabled = disabledAttr(off);
  const checked = s.checkedAt
    ? new Date(s.checkedAt).toLocaleTimeString()
    : "尚未检测";
  if (b.functionalAgentOnly) {
    const time = (event) =>
      event
        ? (event.estimated ? "约 " : "") + new Date(event.at).toLocaleString()
        : "暂无记录";
    const recent = status.agents
      .filter((role) => role.recallHealth?.backendId === b.id)
      .map((role) => {
        const { completed, delivered } = role.recallHealth;
        const result = completed
          ? completed.empty
            ? " · 无补充"
            : " · 有匹配"
          : "";
        return `<h4>${esc(find("agents", role.id)?.name || role.id)}</h4><dl class="link-meta">${linkRow("最近完成查证", time(completed) + result)}${linkRow("最近交付证据", time(delivered))}</dl>`;
      })
      .join("");
    const health =
      s.state === "ready"
        ? "服务可达"
        : s.error === "DSH_RECOVERY_STATE_UNVERIFIED"
          ? "会话清理待核实"
          : s.state === "disconnected"
            ? "服务不可用"
            : "尚未检测";
    return `<article class="card link-card">${linkHead("chip", b.label, b.type === "opencode2" ? "记忆查证专用 OpenCode 2" : "记忆查证专用 DSH", tag(health, s.state === "ready" ? "live" : "warn"))}<dl class="link-meta">${b.type === "opencode2" ? linkRow("命令", b.command, "mono") : linkRow("固定地址", b.baseUrl, "mono")}${linkRow("模型", [b.provider, b.model].filter(Boolean).join(" · ") || "按角色配置", "mono")}${linkRow("最近检测", checked)}${linkRow("自动检测", s.autoReconnect ? "已开启" : "已关闭")}</dl>${recent}<div class="card-actions"><button data-do="backend-check" data-id="${esc(b.id)}" ${disabled}>检测专用服务</button><button data-do="backend-auto" data-id="${esc(b.id)}" ${disabled}>${s.autoReconnect ? "关闭" : "开启"}自动检测</button><button class="ghost" data-do="edit-backend" data-id="${esc(b.id)}" ${disabled}>编辑</button></div></article>`;
  }
  // The same seven rows for every adapter; the two in the middle say where
  // it runs and what it needs, in that adapter's terms.
  const where = {
    dsh:
      b.dshMode === "cli"
        ? ["通道", "CLI · ACP", "命令", b.command]
        : [
            "绑定实例",
            s.dshInstance?.replace(/^relay:/, "桌面 DSH · ") ||
              b.baseUrl ||
              "尚未选择",
            "Preset",
            b.preset,
          ],
    codex: ["进程", "每个角色一个专用 Codex 进程", "命令", b.command],
    opencode2: ["通道", "CLI · ACP", "命令", b.command],
    claude: ["通道", "CLI · ACP", "命令", b.command],
    antigravity: [
      "通道",
      b.cliProtocol === "headless" ? "Headless（兼容）" : "ACP",
      "命令",
      b.command,
    ],
    openai: [
      "服务地址",
      b.baseUrl || "",
      "密钥变量",
      b.apiKeyEnv || "无（本机服务）",
    ],
  }[b.type] || ["地址", b.baseUrl || "", "Preset", b.preset];
  const effort =
    (b.effort || "后端默认") +
    (b.type === "openai" && !b.sendEffort ? "（未发送）" : "");
  const roles = (s.agents || [])
    .map(
      (a) =>
        `${find("agents", a.id)?.name || a.id}：${backendLabels[a.state] || a.state}${a.endpoint ? " · " + (a.endpoint === "stdio" ? "专用 Codex 进程" : a.endpoint) : ""}`,
    )
    .join("；");
  return `<article class="card link-card">${linkHead("chip", b.label, `${b.id} · ${backendTypeNames[b.type] || b.type}`, tag(s.waitingForTurns > 0 ? `等待 ${s.waitingForTurns} 个活跃回合结束` : busy ? "处理中" : backendLabels[s.state] || s.state, s.state === "ready" ? "live" : "warn"))}<dl class="link-meta">${linkRow("模型", (b.model || "后端默认") + (b.provider ? ` · ${b.provider}` : ""), "mono")}${linkRow("思考强度", effort)}${linkRow(where[0], where[1], "mono")}${linkRow(where[2], where[3], "mono")}${linkRow("外部工具", `${b.toolServers.length} 个 MCP 服务`)}${linkRow("最近检测", checked)}${linkRow("自动恢复", `${s.autoReconnect ? "已开启" : "已关闭"}${s.attempts ? ` · 已尝试 ${s.attempts}/3 次` : ""}`)}</dl><div class="link-notes">${linkNote(s.error ? backendErrors[s.error] || "连接检查未通过：" + s.error : b.dshMode === "cli" ? "由桥接管理独立 DSH ACP 进程。" : backendKinds[b.type] || "", !!s.error)}${s.attempts >= 3 ? linkNote("自动恢复已停止，请检查原因后手动恢复。", true) : linkNote(roles)}</div><div class="card-actions link-actions"><div><button data-do="backend-check" data-id="${esc(b.id)}" ${disabled}>检测连接</button><button data-do="backend-recover" data-id="${esc(b.id)}" ${disabled}>恢复连接</button><button data-do="backend-auto" data-id="${esc(b.id)}" ${disabled}>${s.autoReconnect ? "关闭" : "开启"}自动恢复</button></div><div><button class="ghost" data-do="edit-backend" data-id="${esc(b.id)}" ${disabled}>${icon("settings", "sm")}编辑</button><button class="ghost" data-do="models" data-id="${esc(b.id)}" ${disabled}>模型目录</button>${b.type === "dsh" && b.dshMode !== "cli" ? `<button class="ghost" data-do="backend-discover" data-id="${esc(b.id)}" ${disabled}>选择实例</button>` : ""}</div></div>${disabledHints(off)}</article>`;
}
const backendTypeNames = {
  opencode2: "OpenCode 2",
  claude: "Claude Code",
  antigravity: "Antigravity CLI",
  dsh: "DSH",
  codex: "Codex",
  openai: "OpenAI 兼容",
};
// Model catalogs read from a backend this session, by backend ID: what the
// edit form offers for model, provider and thinking effort. Each adapter
// lists its models in its own shape; DSH and Codex also say which efforts
// each model takes.
const backendModels = new Map();
try {
  for (const [id, value] of Object.entries(
    JSON.parse(sessionStorage.getItem("qq-agents-models") || "{}"),
  ))
    backendModels.set(id, value);
} catch {
  // A missing or unreadable copy only means the catalog is read again.
}
function cachedCatalog(backend) {
  const hit = backendModels.get(backend.id);
  if (!hit || hit.type !== backend.type) return null;
  if (managedAcp(backend.type) && hit.route !== catalogRoute(backend))
    return null;
  return hit;
}
const catalogRoute = (b) => JSON.stringify([b.command, b.provider, b.model]);
function normalizeCatalog(backend, raw) {
  const groups = Array.isArray(raw?.groups) ? raw.groups : null,
    list = groups
      ? groups.flatMap((g) =>
          (g.models || []).map((m) => ({ ...m, provider: g.id })),
        )
      : Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.data)
          ? raw.data
          : [];
  const models = list
    .map((m) => ({
      id: String(m.id ?? m.model ?? ""),
      ...(managedAcp(backend.type) && {
        queried: backend.model
          ? m.id === backend.model
          : Array.isArray(m.supportedReasoningEfforts),
      }),
      name: String(m.name ?? m.displayName ?? ""),
      ...(m.model && m.id && m.model !== m.id
        ? { model: String(m.model) }
        : {}),
      ...(Array.isArray(m.inputModalities)
        ? { acceptsImages: m.inputModalities.includes("image") }
        : {}),
      ...(m.provider ? { provider: String(m.provider) } : {}),
      efforts: (
        m.reasoning?.efforts?.map((e) => e.id) ||
        m.supportedReasoningEfforts?.map((e) => e.reasoningEffort ?? e) ||
        []
      )
        .filter((e) => typeof e === "string" && e)
        .slice(0, 12),
    }))
    .filter((m) => m.id)
    .slice(0, 300);
  return {
    type: backend.type,
    ...(managedAcp(backend.type) && { route: catalogRoute(backend) }),
    models,
    providers: (groups || [])
      .filter((g) => g.id)
      .map((g) => ({ id: String(g.id), name: String(g.name || "") })),
    at: Date.now(),
  };
}
function rememberModels(id, raw) {
  const backend = find("backends", id);
  if (!backend) throw Error("后端已变化，请刷新页面。");
  const catalog = normalizeCatalog(backend, raw);
  backendModels.set(id, catalog);
  try {
    sessionStorage.setItem(
      "qq-agents-models",
      JSON.stringify(Object.fromEntries(backendModels)),
    );
  } catch {
    // Storage may be full or refused; the catalog still serves this page.
  }
  return catalog;
}
function modelExcludesImages(backend, model) {
  if (!backend || !model) return false;
  const catalog = cachedCatalog(backend);
  if (!catalog) return false;
  const matches = catalog.models.filter(
    (m) =>
      (m.id === model || m.model === model) &&
      (!backend.provider || m.provider === backend.provider),
  );
  return matches.length > 0 && matches.every((m) => m.acceptsImages === false);
}
const modelCatalogMarkup = (catalog) =>
  catalog.models.length
    ? `<div class="model-list">${catalog.models.map((m) => `<div class="model-row"><span class="mono" title="${esc(m.id)}">${esc(m.id)}</span><span class="hint" title="${esc(m.name)}">${esc([m.provider, m.name !== m.id ? m.name : ""].filter(Boolean).join(" · "))}</span><span class="hint">${esc(m.efforts.join(" / "))}</span></div>`).join("")}</div>`
    : '<p class="hint">后端没有列出模型。</p>';
async function backendDiscover(id) {
  const { candidates } = await api("/api/backend", { id, action: "discover" });
  editing = { type: "read" };
  $("#edit-title").textContent = "选择 DSH 实例";
  $("#edit-fields").innerHTML = candidates.length
    ? candidates
        .map(
          (c) =>
            `<div class="record"><strong>${esc(c.label)}</strong><p class="mono">${esc(c.url)} · PID ${esc(c.pid || "未知")}</p>${c.home ? `<p class="hint">${esc(c.home)}</p>` : ""}<p>${c.followsRestart ? "可跟随此桌面实例重启" : "固定地址；重启后可能需要重新选择"}</p><button type="button" data-backend-candidate="${esc(c.id)}">连接此实例</button></div>`,
        )
        .join("")
    : "<p>没有发现可连接的 DSH。请先打开桌面应用，再重新检测。</p>";
  $("#edit-form footer").hidden = true;
  $("#edit-fields")
    .querySelectorAll("[data-backend-candidate]")
    .forEach((button) => {
      button.onclick = () =>
        action(async () => {
          $("#editor").close();
          await backendAction(id, "recover", {
            candidateId: button.dataset.backendCandidate,
          });
        });
    });
  $("#editor").showModal();
}
async function backendAction(id, operation, extra = {}) {
  if (backendBusy.has(id)) return;
  backendBusy.add(id);
  render();
  try {
    const result = await api("/api/backend", {
      id,
      action: operation,
      ...extra,
    });
    await load();
    if (find("backends", id)?.functionalAgentOnly) {
      notice(
        operation === "settings"
          ? "记忆服务自动检测设置已保存"
          : result.error === "DSH_RECOVERY_STATE_UNVERIFIED"
            ? "专用会话清理待核实"
            : result.error
              ? find("backends", id)?.type === "opencode2"
                ? "请检查 OpenCode 2 命令、登录和模型设置。"
                : "记忆专用服务不可用，请检查固定地址上的 DSH 进程。"
              : "记忆专用服务可达",
      );
      return;
    }
    if (result.state === "selection-required") await backendDiscover(id);
    notice(
      result.error
        ? backendErrors[result.error] || "连接未恢复：" + result.error
        : operation === "settings"
          ? "自动恢复设置已保存"
          : operation === "recover"
            ? "后端连接已恢复；可用会话与 QQ 连接保留"
            : "后端连接检测通过",
    );
  } finally {
    backendBusy.delete(id);
    render();
  }
}
async function operate(kind, id) {
  if (kind.startsWith("backend-")) {
    const operation = kind.slice(8);
    if (operation === "discover") return backendDiscover(id);
    if (operation === "auto")
      return backendAction(id, "settings", {
        autoReconnect: !status.backends?.find((x) => x.id === id)
          ?.autoReconnect,
      });
    return backendAction(id, operation);
  }
  if (kind === "tab") {
    tab = id;
    render();
    return;
  }
  if (kind === "role") {
    roleId = id;
    tab = "activity";
    render();
    return;
  }
  if (kind === "role-settings") {
    roleId = id;
    tab = "agents";
    render();
    return;
  }
  if (kind === "role-mood") {
    roleId = id;
    tab = "mood";
    render();
    return;
  }
  if (kind === "add" || kind.startsWith("edit-")) {
    const type =
      kind === "add"
        ? id
        : {
            "edit-agent": "agents",
            "edit-connection": "connections",
            "edit-backend": "backends",
          }[kind];
    openEditor(type, kind === "add" ? null : id);
    return;
  }
  if (kind === "toggle") {
    const a = find("agents", id),
      active = status.agents.find((s) => s.id === id)?.activeTurns || 0;
    if (
      !a.paused &&
      active &&
      !confirm(
        `「${a.name}」有 ${active} 个进行中的回合。暂停角色会立即结束这些回合，未发出的回复不再发送。确定暂停？`,
      )
    )
      return;
    await api("/api/pause", { agentId: id, paused: !a.paused });
    await load();
    return;
  }
  if (kind === "process") {
    const managed = status.connections.find((s) => s.id === id)?.process
      ?.managed;
    if (
      managed &&
      !confirm(
        `停止 QQ 进程会先断开「${find("connections", id)?.label || id}」的连接，并让这个 QQ 账号下线；绑定它的角色都无法收发消息，期间的消息不会补录，需重新启动进程并连接。确定停止？`,
      )
    )
      return;
    await api("/api/process", { id, action: managed ? "stop" : "start" });
    await load();
    return;
  }
  if (kind === "models") {
    const r = await api("/api/models", catalogRequest(id));
    const catalog = rememberModels(id, r.models);
    editing = { type: "read" };
    $("#edit-title").textContent = "后端模型目录";
    $("#edit-fields").innerHTML =
      `<p class="hint">${catalog.models.length} 个模型；编辑后端时可以从中选择模型和思考强度。</p>${modelCatalogMarkup(catalog)}<details><summary>原始数据</summary><pre class="mono">${esc(JSON.stringify(r.models, null, 2))}</pre></details>`;
    $("#edit-form footer").hidden = true;
    $("#editor").showModal();
    return;
  }
  if (kind === "observe-connection") {
    const result = await api("/api/connection", { action: "observe", id });
    notice(
      `仅观察完成。${result.implementation} ${result.implementationVersion} · Milky ${result.protocolVersion}，账号匹配，事件通道已验证并关闭。未归档消息，未验证投递。`,
    );
    return;
  }
  if (kind === "check-login" || kind === "reconnect") {
    const reconnect = kind === "reconnect";
    const row = status.connections.find((x) => x.id === id);
    if (
      reconnect &&
      !confirm(
        `单独重连「${find("connections", id)?.label || id}」？${row?.login?.managed ? "若确认 QQ 离线，将重启绑定的 LLBot 实例，可能需要扫码。" : "未配置实例恢复，QQ 离线时请在 LLBot 登录。"}否则仅重建本条事件通道。断线消息不会补录。`,
      )
    )
      return;
    const result = await api("/api/connection", {
      id,
      action: reconnect ? "reconnect" : "check",
    });
    await load();
    notice(
      result.cancelled
        ? "连接状态已变化，请重新检查。"
        : result.restarted
          ? "已请求重启该实例，正在等待登录。"
          : result.reconnected
            ? "事件通道已重连，登录状态见连接卡片。"
            : result.online === true
              ? "QQ 在线"
              : result.online === false
                ? "QQ 离线，未重启实例。"
                : "暂时无法核实 QQ 登录。",
    );
    return;
  }
  if (kind === "connect") {
    const connected = status.connections.find((s) => s.id === id)?.connected;
    if (
      connected &&
      !confirm(
        `断开连接后，「${find("connections", id)?.label || id}」不再接收或发送 QQ 消息，绑定它的角色都无法发言，断开期间的消息不会补录；QQ 登录数据保留。确定断开？`,
      )
    )
      return;
    await api("/api/connection", {
      id,
      action: connected ? "disconnect" : "connect",
    });
    await load();
    return;
  }
  if (kind === "qzone-approve" || kind === "qzone-cancel") {
    const r = status.qzoneApprovals.find((item) => item.approvalId === id);
    if (!r) return;
    await api("/api/qzone/approval", {
      approvalId: r.approvalId,
      agentId: r.agentId,
      digest: r.digest,
      action: kind === "qzone-approve" ? "approve" : "cancel",
    });
    await load();
    return;
  }
  if (kind === "grant") {
    const r = status.disclosureRequests[Number(id)];
    await api("/api/disclosure", {
      approvalId: r.approvalId,
      agentId: r.agentId,
      conversation: r.conversation,
      ids: r.records,
      requestId: r.requestId,
    });
    await load();
    return;
  }
  if (kind === "download-config") {
    download(config, "qq-unified-config.json");
    return;
  }
  if (kind === "board-settings") {
    editing = { type: "board" };
    const b = config.board;
    $("#edit-title").textContent = "宿舍留言板";
    $("#edit-fields").innerHTML =
      check(
        "boardEnabled",
        "开启留言板，让所有角色的聊天和空闲时间可以读写",
        b.enabled,
      ) +
      range("boardDailyPosts", "每个角色每天最多发帖", b.dailyPosts, {
        min: 0,
        max: 20,
        step: 1,
        unit: " 帖",
      }) +
      range("boardDailyComments", "每个角色每天最多评论", b.dailyComments, {
        min: 0,
        max: 50,
        step: 1,
        unit: " 条",
      }) +
      range("boardDailyReactions", "每个角色每天最多贴表情", b.dailyReactions, {
        min: 0,
        max: 100,
        step: 1,
        unit: " 个",
      }) +
      input(
        "boardTags",
        "帖子分类（用逗号或空格分开，最多 12 个，每个不超过 8 字）",
        b.tags.join("，"),
        'maxlength="160"',
      ) +
      '<p class="hint">开启后角色不会被新帖或 @ 唤醒，只在自己想看时调用工具；空闲时间会看到“有几条新内容、几条 @ 你”的提示。管理员发帖、评论和贴表情不受上限限制。去掉的分类不影响已有帖子。</p>';
    $("#editor").showModal();
    return;
  }
  if (kind === "world-membership") {
    const view = await api("/api/gaia/membership");
    editing = { type: "worldMembership", view };
    $("#edit-title").textContent = "加入世界";
    const world = view.fault
      ? "世界暂不可用"
      : view.clock
        ? view.clock.paused
          ? "世界时间已暂停"
          : "世界正在运行"
        : "宿主尚未打开世界";
    const fields = $("#edit-fields");
    fields.innerHTML = `<p class="wide">${esc(world)}。普通加入只开通模拟世界工具。自主生活与主人格共享体力，可能产生模型费用。</p>`;
    for (const resident of view.residents) {
      const { id, access, life, bound, stamina, staminaTier, state } = resident;
      const row = document.createElement("fieldset");
      row.className = "wide";
      row.innerHTML = `<legend>${esc(resident.name)}</legend>
      <p class="hint">${bound ? "化身已在场" : "化身未在场"} · ${life ? esc(subjectCheckStates[state] || state) : "自主生活关闭"} · 体力 ${esc(staminaAmount(stamina.amount))} / 100 · 每小时恢复 ${esc(stamina.ratePerHour)} 点</p>
      <label>参与方式<select name="access-${esc(id)}"></select></label>
      <label><input type="checkbox" name="life-${esc(id)}" ${life ? "checked" : ""}>允许世界事件唤醒主人格</label>
      <label>精力档位<select name="tier-${esc(id)}"></select></label>
      <p class="hint">${esc(staminaHelp)}</p>`;
      const options = [
        ["leave", "未加入"],
        ["observe", "只观察"],
        ["act", "观察和行动"],
      ];
      if (access === "custom") options.push(["custom", "保留现有选择"]);
      const [accessField, tierField] = row.querySelectorAll("select");
      for (const [value, label] of options)
        accessField.add(new Option(label, value, false, value === access));
      if (resident.customRates)
        tierField.add(new Option("保留自定义速度", "custom", true, true));
      for (const [value, label] of staminaTiers)
        tierField.add(
          new Option(
            label,
            value,
            false,
            !resident.customRates && value === staminaTier,
          ),
        );
      fields.append(row);
    }
    $("#editor").showModal();
    return;
  }
  if (kind === "npc-model") {
    editing = { type: "npcModel" };
    $("#edit-title").textContent = "小镇 NPC 搭话模型";
    const options = new Map([
      ["auto", "自动（可用 DSH 使用 deepseek-v4.1-flash）"],
      ["off", "关闭（纯规则）"],
    ]);
    for (const agent of config.agents)
      options.set("role:" + agent.id, "沿用角色额度 · " + agent.name);
    const choice = (backendId, model, provider) =>
      JSON.stringify({ backendId, model, ...(provider && { provider }) });
    for (const backend of config.backends) {
      if (
        backend.functionalAgentOnly ||
        !(
          managedAcp(backend.type) ||
          backend.type === "openai" ||
          (backend.type === "dsh" && backend.preset === "qq-unified")
        )
      )
        continue;
      const models = cachedCatalog(backend)?.models ?? [];
      for (const { id, model = id, provider } of [
        ...(backend.model
          ? [{ id: backend.model, provider: backend.provider }]
          : []),
        ...models,
      ]) {
        options.set(
          choice(backend.id, model, provider),
          [backend.label, provider, model].filter(Boolean).join(" · "),
        );
      }
    }
    const { npcModel, npcModelRole } = config.gaia ?? {};
    const current =
      npcModel && typeof npcModel === "object"
        ? choice(npcModel.backendId, npcModel.model, npcModel.provider)
        : npcModel === "off"
          ? "off"
          : npcModelRole
            ? "role:" + npcModelRole
            : "auto";
    if (!options.has(current))
      options.set(current, npcModel?.model || npcModelRole);
    const label = document.createElement("label");
    label.textContent = "小镇 NPC 搭话模型";
    const picker = document.createElement("select");
    picker.name = "npcModel";
    for (const [value, text] of options)
      picker.add(new Option(text, value, value === current, value === current));
    label.append(picker);
    const hint = document.createElement("p");
    hint.className = "hint wide";
    hint.textContent =
      "只有在场访客主动搭话才可能调用模型。独立模式每 24 小时最多 24 次，模型不可用时沿用当前规则回复。";
    $("#edit-fields").replaceChildren(label, hint);
    $("#editor").showModal();
    return;
  }
  if (kind === "chat-words") {
    editing = { type: "chatBlockedWords" };
    $("#edit-title").textContent = "聊天屏蔽词";
    $("#edit-fields").innerHTML =
      `<label>每行一个词，最多 256 个，每个最多 128 字符<textarea name="words" rows="9">${esc((config.chatBlockedWords || []).join("\n"))}</textarea></label>`;
    $("#editor").showModal();
    return;
  }
  if (kind === "private-like-groups") {
    editing = { type: "privateLikeGroups" };
    $("#edit-title").textContent = "私聊模式群";
    $("#edit-fields").innerHTML = ids(
      "privateLikeGroups",
      "私聊模式群名单",
      config.privateLikeGroups || [],
      {
        kind: "group",
        hint: "保存后即时生效。当前和今后绑定 QQ 的角色自动获得这些群的聊天准入，保留角色原有暂停设置。",
      },
    );
    $("#editor").showModal();
    await fillIds(
      $("#edit-fields"),
      config.agents.map((a) => a.id),
    );
    return;
  }
  if (kind === "advanced") {
    editing = { type: "advanced" };
    $("#edit-title").textContent = "完整配置";
    $("#edit-fields").innerHTML =
      `<label>JSON 配置<textarea id="config-json" class="mono" rows="23">${esc(JSON.stringify(config, null, 2))}</textarea></label>`;
    $("#editor").showModal();
  }
}
const input = (key, label, value = "", extra = "") =>
  `<label>${label}<input name="${key}" value="${esc(value)}" ${extra}></label>`;
const check = (key, label, value) =>
  `<label class="check"><input type="checkbox" name="${key}" ${value ? "checked" : ""}>${label}</label>`;
// Less-used fields of a form, collapsed by default. Inputs keep their names,
// so FormData and saving are unchanged.
const advanced = (title, html) =>
  `<details class="adv"><summary>${title}</summary><div class="form-grid">${html}</div></details>`;
// A required field inside a collapsed section would block submit silently.
document.addEventListener?.(
  "invalid",
  (e) => {
    for (
      let d = e.target.closest?.("details");
      d;
      d = d.parentElement?.closest("details")
    )
      d.open = true;
  },
  true,
);
const area = (key, label, value) =>
  `<label class="wide">${label}<textarea name="${key}">${esc(value)}</textarea></label>`;
const select = (key, label, value, options) =>
  `<label>${label}<select name="${key}">${options.map(([v, l]) => `<option value="${esc(v)}" ${v === value ? "selected" : ""}>${esc(l)}</option>`).join("")}</select></label>`;

// A page section folded unless this browser opened it before. Its summary
// line says the state in a few words, so the page reads without opening it.
// `id` names the section across renders, e.g. "subject-quota".
const foldOpen = (id, fallback) => {
  try {
    const v = localStorage.getItem("fold:" + id);
    return v === null ? fallback : v === "1";
  } catch {
    return fallback;
  }
};
const fold = (id, title, body, { summary = "", open = false, cls = "" } = {}) =>
  `<details class="card fold${cls ? " " + cls : ""}" data-fold="${esc(id)}"${foldOpen(id, open) ? " open" : ""}><summary><span class="fold-title">${title}</span>${summary ? `<span class="fold-summary">${summary}</span>` : ""}</summary><div class="fold-body">${body}</div></details>`;
// Remember what the viewer opened or closed; toggle does not bubble.
document.addEventListener?.(
  "toggle",
  (e) => {
    const id = e.target?.dataset?.fold;
    if (!id) return;
    try {
      localStorage.setItem("fold:" + id, e.target.open ? "1" : "0");
    } catch {
      // Private windows may refuse storage; the section still works.
    }
  },
  true,
);

// QQ numbers (groups or people) as removable chips, with an add box that
// offers the groups and people this role has met. The hidden input sends the
// same comma list the form always sent. Call fillIds(root, agentId) after
// the markup is on the page to fill the offers and name the chips.
let idsSeq = 0;
const idsList = (values) => [
  ...new Set(
    (Array.isArray(values) ? values : String(values ?? "").split(/[,，\s]+/))
      .map((x) => String(x).trim())
      .filter(Boolean),
  ),
];
const idChip = (id, name = "") =>
  `<span class="ids-chip" data-id="${esc(id)}"><span class="ids-name">${name ? `${esc(name)} <small>${esc(id)}</small>` : esc(id)}</span><button type="button" class="ids-remove" data-ids-remove="${esc(id)}" aria-label="移除 ${esc(id)}">×</button></span>`;
function ids(key, label, values, { kind = "group", hint = "" } = {}) {
  const list = idsList(values),
    n = ++idsSeq;
  return `<div class="ids wide" data-ids="${kind}"><span class="ids-label">${label}</span><input type="hidden" name="${key}" value="${esc(list.join(","))}"><div class="ids-chips">${list.map((id) => idChip(id)).join("") || '<span class="ids-empty">还没有</span>'}</div><div class="ids-add"><input list="ids-${n}" inputmode="numeric" autocomplete="off" placeholder="${kind === "group" ? "输入群号，或从认识的群里选" : "输入 QQ 号，或从认识的人里选"}" aria-label="添加到${label}"><datalist id="ids-${n}"></datalist><button type="button" class="ghost" data-ids-add>添加</button></div>${hint ? `<p class="hint">${hint}</p>` : ""}</div>`;
}
// The groups and people a role has met, fetched once a minute at most.
const knownCache = new Map();
function knownTargets(agentId) {
  const hit = knownCache.get(agentId);
  if (hit && Date.now() - hit.at < 60000) return hit.promise;
  const promise = api(
    "/api/known-targets?agentId=" + encodeURIComponent(agentId),
  ).catch(() => ({ groups: [], people: [] }));
  knownCache.set(agentId, { at: Date.now(), promise });
  return promise;
}
const knownName = (x) =>
  [x.name, x.call && x.call !== x.name ? `叫「${x.call}」` : ""]
    .filter(Boolean)
    .join(" · ");
async function fillIds(root, agentId) {
  const boxes = [...(root?.querySelectorAll?.("[data-ids]") || [])];
  if (!boxes.length || !agentId) return;
  const sources = await Promise.all(
    (Array.isArray(agentId) ? agentId : [agentId]).map(knownTargets),
  );
  const known = Object.fromEntries(
    ["groups", "people"].map((kind) => [
      kind,
      [
        ...new Map(
          sources.flatMap((source) => source[kind]).map((row) => [row.id, row]),
        ).values(),
      ],
    ]),
  );
  for (const box of boxes) {
    const rows = box.dataset.ids === "group" ? known.groups : known.people,
      names = new Map(rows.map((x) => [x.id, knownName(x)]));
    box.querySelector("datalist").innerHTML = rows
      .map(
        (x) =>
          `<option value="${esc(x.id)}">${esc(knownName(x) || x.id)}</option>`,
      )
      .join("");
    box.knownNames = names;
    for (const chip of box.querySelectorAll(".ids-chip")) {
      const name = names.get(chip.dataset.id);
      if (name)
        chip.querySelector(".ids-name").innerHTML =
          `${esc(name)} <small>${esc(chip.dataset.id)}</small>`;
    }
  }
}
function idsSet(box, list) {
  const hidden = box.querySelector('input[type="hidden"]');
  hidden.value = list.join(",");
  hidden.dispatchEvent(new Event("change", { bubbles: true }));
  box.querySelector(".ids-chips").innerHTML =
    list.map((id) => idChip(id, box.knownNames?.get(id))).join("") ||
    '<span class="ids-empty">还没有</span>';
}
function idsAdd(box) {
  const field = box.querySelector(".ids-add input"),
    id = field.value.trim();
  if (!id) return;
  if (!/^\d{5,12}$/.test(id)) {
    field.setCustomValidity("只能填 5–12 位数字的号码");
    field.reportValidity();
    return;
  }
  field.setCustomValidity("");
  field.value = "";
  const list = idsList(box.querySelector('input[type="hidden"]').value);
  if (!list.includes(id)) idsSet(box, [...list, id]);
}
document.addEventListener?.("click", (e) => {
  const box = e.target.closest?.("[data-ids]");
  if (!box) return;
  if (e.target.closest("[data-ids-add]")) idsAdd(box);
  const gone = e.target.closest("[data-ids-remove]")?.dataset.idsRemove;
  if (gone)
    idsSet(
      box,
      idsList(box.querySelector('input[type="hidden"]').value).filter(
        (id) => id !== gone,
      ),
    );
});
document.addEventListener?.("keydown", (e) => {
  const box = e.target.closest?.(".ids-add") && e.target.closest("[data-ids]");
  if (!box || e.key !== "Enter") return;
  // Enter adds the number instead of submitting the form.
  e.preventDefault();
  idsAdd(box);
});
document.addEventListener?.("input", (e) => {
  const box = e.target.closest?.(".ids-add") && e.target.closest("[data-ids]");
  if (box) {
    e.target.setCustomValidity("");
    // Picking an offer from the list adds it straight away.
    if (box.knownNames?.has(e.target.value.trim())) idsAdd(box);
    return;
  }
  // A slider shows its value as it moves, and only then becomes the value
  // the form sends (see range()).
  if (e.target.type === "range") {
    const row = e.target.parentElement,
      out = row?.querySelector("output"),
      sent = row?.querySelector('input[type="hidden"]');
    if (out) out.textContent = rangeText(e.target.value, e.target.dataset.unit);
    if (sent) sent.value = e.target.value;
  }
});
// A number typed into an add box but not yet added still counts when its
// form is saved. One that is not a QQ number stops the save and says why,
// instead of being dropped. Capture runs before the form's own handler.
function idsFlush(root) {
  let ok = true;
  for (const box of root?.querySelectorAll?.("[data-ids]") || []) {
    const field = box.querySelector(".ids-add input");
    if (!field?.value.trim()) continue;
    idsAdd(box);
    // idsAdd clears the box once the number is in; what stays is invalid.
    if (field.value.trim()) ok = false;
  }
  return ok;
}
document.addEventListener?.(
  "submit",
  (e) => {
    if (idsFlush(e.target)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  },
  true,
);

// A number on a slider with its value beside it. unit "%" shows a 0–1 value
// as a percentage; any other unit is appended as is.
const rangeText = (value, unit = "") =>
  unit === "%" ? `${Math.round(Number(value) * 100)}%` : `${value}${unit}`;
// The form sends a hidden copy of the value that only moving the slider
// changes: a slider snaps to its step when drawn, and a saved 0.4 s on a
// whole-second slider must not come back as 0 when something else is saved.
const range = (
  key,
  label,
  value,
  { min = 0, max = 1, step = 0.05, unit = "" } = {},
) =>
  `<label class="range">${label}<span class="range-row"><input type="range" data-range="${key}" min="${min}" max="${max}" step="${step}" value="${esc(value)}" data-unit="${esc(unit)}"><input type="hidden" name="${key}" value="${esc(value)}"><output>${esc(rangeText(value, unit))}</output></span></label>`;
function openEditor(type, id) {
  // A new QQ account or backend starts empty: saving a backend keeps every
  // key of its row, and the role defaults below are not backend keys.
  const blank = {
    connections: { id: "", enabled: false },
    backends: { id: "" },
  };
  const row = id
    ? structuredClone(find(type, id))
    : blank[type] || {
        id: "",
        paused: true,
        enabled: false,
        wake: {
          mentions: true,
          names: true,
          private: true,
          participation: 0.05,
          peers: true,
          cooldownMs: 1500,
        },
        allow: { groups: [], users: [] },
        ...structuredClone(agentDefaults),
        silence: [],
        toolServers: [],
        maxSendsPerTurn: 3,
      };
  editing = { type, id, row };
  $("#edit-title").textContent =
    (id ? "编辑" : "添加") +
    { agents: "角色", connections: "QQ 账号", backends: "AI 后端" }[type];
  let html = input(
    "id",
    "稳定 ID",
    row.id,
    id
      ? "readonly"
      : 'required pattern="[a-z][a-z0-9_-]{0,63}"' +
          ({
            connections: ' placeholder="例如 qq-a"',
            backends: ' placeholder="例如 deepseek-api"',
          }[type] || ""),
  );
  if (type === "agents") {
    $("#edit-fields").innerHTML = agentForm.build(row, html);
    agentForm.bind($("#edit-fields"), row);
    $("#editor").showModal();
    return;
  }
  $("#edit-fields").innerHTML =
    type === "connections"
      ? connectionForm(row, id, html)
      : backendForm(row, id, html);
  bindLinkForm($("#edit-fields"), type);
  $("#editor").showModal();
}
// Fields that only one deployment or adapter uses. They stay in the form and
// are sent exactly as before; they only show while they apply.
const linkFor = (types, html) =>
  `<div class="for-type" data-for="${types}">${html}</div>`;
function milkyDefaults() {
  const used = config.connections;
  let index = 0;
  while (true) {
    const tokenEnv =
      "QQ_AGENTS_MILKY_" +
      (index < 26 ? String.fromCharCode(65 + index) : String(index + 1));
    const httpUrl = "http://127.0.0.1:" + (3010 + index);
    if (
      !used.some(
        (c) =>
          c.tokenEnv === tokenEnv || c.httpUrl.replace(/\/+$/, "") === httpUrl,
      )
    )
      return { tokenEnv, httpUrl };
    index++;
  }
}
// The connection form: a new one starts from the usual local addresses and
// token variable; an existing one shows exactly what is stored, so saving it
// untouched writes it back unchanged.
function connectionForm(row, id, html) {
  const main =
    html +
    input(
      "label",
      "实例名称",
      row.label,
      'required placeholder="例如 小号 A"',
    ) +
    input(
      "accountId",
      "QQ 账号",
      row.accountId,
      'required pattern="[0-9]+" inputmode="numeric" placeholder="例如 123456789"',
    ) +
    select("gateway", "QQ 网关", row.gateway || (id ? "napcat" : "milky"), [
      ["milky", "LLBot · Milky（推荐）"],
      ["napcat", "NapCat · OneBot 11"],
      ["onebot", "其他 OneBot 11"],
    ]) +
    `<p class="hint wide" data-milky-hint>Milky 只填 HTTP 根地址，可含路径前缀。事件地址自动生成。填写 Milky 访问令牌的变量名，LLBot 登录凭据留在 LLBot。切换前请先核对输入基线并停止旧实例。</p>` +
    select("deployment", "部署方式", row.deployment || "external", [
      ["external", "已有外部实例"],
      ["native", "原生 NapCat"],
      ["docker", "Docker NapCat"],
    ]) +
    linkFor(
      "docker",
      input(
        "container",
        "Docker 容器名（须有实例归属标签）",
        row.container,
        'placeholder="例如 napcat-qq-a"',
      ),
    ) +
    input(
      "httpUrl",
      "网关 HTTP 地址",
      row.httpUrl || milkyDefaults().httpUrl,
      'required placeholder="例如 http://127.0.0.1:3000"',
    ) +
    input(
      "wsUrl",
      "OneBot WebSocket 地址",
      row.wsUrl || "ws://127.0.0.1:23011",
      'required placeholder="例如 ws://127.0.0.1:3001"',
    ) +
    input(
      "tokenEnv",
      "访问令牌的环境变量名",
      id ? row.tokenEnv || "" : milkyDefaults().tokenEnv,
      id && row.gateway !== "milky"
        ? 'placeholder="例如 QQ_UNIFIED_ONEBOT_A；不用令牌时留空"'
        : 'placeholder="例如 QQ_AGENTS_MILKY_A"',
    ) +
    check("enabled", "启用此连接配置", row.enabled) +
    check("satoriEnabled", "启用同机 LLBot 的 Satori 补充能力", !!row.satori) +
    `<p class="hint wide" data-satori-hint>沿用角色现有权限，可能恢复自主发公开说说、查看说说、收藏到 QQ 和私聊输入提示。仅限同机 127.0.0.1，请使用独立接口令牌。表情备注保存在本地。</p>` +
    input(
      "satoriPort",
      "Satori 端口",
      row.satori?.port,
      'type="number" min="1024" max="65535" required placeholder="例如 5601"',
    ) +
    input(
      "satoriTokenEnv",
      "Satori 令牌变量名",
      row.satori?.tokenEnv,
      'required pattern="[A-Z][A-Z0-9_]{0,100}" placeholder="例如 QQ_AGENTS_SATORI_A"',
    ) +
    linkFor(
      "native",
      `<label class="wide">原生启动配置（JSON：command、args、env；可留空）<textarea name="process" placeholder="${esc('例如 {"command": "/opt/napcat/napcat.sh", "args": []}')}">${esc(row.process ? JSON.stringify(row.process, null, 2) : "")}</textarea></label>`,
    );
  const rare =
    check(
      "autoReconnect",
      "断线后自动重连（只恢复接收；不重发、不补录断线期间消息）",
      row.recovery?.autoReconnect ?? true,
    ) +
    input(
      "maxAttempts",
      "自动重连最多尝试次数",
      row.recovery?.maxAttempts ?? 8,
      'type="number" min="1" max="20" placeholder="8"',
    ) +
    input(
      "webUrl",
      "NapCat Web 管理地址（可选）",
      row.webUrl,
      'placeholder="例如 http://127.0.0.1:6099/webui"',
    ) +
    check(
      "allowPrivateNetwork",
      "允许 Docker 服务名或内网地址（如 http://napcat:3000；令牌会以明文经过容器网络）",
      row.allowPrivateNetwork,
    );
  return `<div class="form-grid">${main}</div>${advanced("自动重连、管理地址与内网", rare)}`;
}
// Thinking effort levels each adapter takes. DSH and Codex name the levels
// each model supports in their model catalog, which replaces these once read;
// a stored value outside the list stays selectable so it saves unchanged.
const backendEfforts = {
  opencode2: [],
  claude: [],
  antigravity: ["low", "medium", "high", "xhigh", "max"],
  dsh: ["low", "medium", "high"],
  codex: ["minimal", "low", "medium", "high", "xhigh"],
  openai: ["minimal", "low", "medium", "high"],
};
const backendEffortNames = {
  default: "客户端默认",
  none: "不思考",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "很高",
  max: "最高",
};
function backendEffortOptions(type, model, current, catalog) {
  const listed = catalog?.models.find((m) => m.id === model)?.efforts,
    levels = listed?.length
      ? listed
      : backendEfforts[type] || backendEfforts.dsh;
  // DSH refuses an empty effort once a model is chosen, so it offers no
  // blank unless one is already stored.
  const blank = type !== "dsh" || current === "";
  return [
    ...(blank ? [["", "留空使用默认"]] : []),
    ...levels.map((v) => [
      v,
      backendEffortNames[v] ? `${v} · ${backendEffortNames[v]}` : v,
    ]),
    ...(current && !levels.includes(current)
      ? [[current, `${current}（当前值）`]]
      : []),
  ];
}
const backendModelExamples = {
  opencode2: "提供方/模型，例如 opencode-go/deepseek-v4.1-flash",
  claude: "例如 deepseek-flash[1m] 或目录中的 Claude 模型",
  antigravity: "读取 agy 模型目录后选择",
  dsh: "例如 deepseek-chat；留空使用 DSH 当前模型",
  codex: "例如 gpt-5-codex；留空使用 Codex 默认",
  openai: "例如 deepseek-chat",
};
const backendUrlExamples = {
  antigravity: "Antigravity CLI 不需要，留空",
  dsh: "留空则选择桌面实例；固定地址如 http://127.0.0.1:3213",
  codex: "Codex 不需要，留空",
  openai: "例如 https://api.deepseek.com/v1",
};
// Common DSH provider routes; the catalog adds the ones this DSH has.
const backendProviders = [
  ["deepseek-official", "DeepSeek 官方"],
  ["openai", "OpenAI"],
  ["anthropic", "Anthropic"],
  ["openrouter", "OpenRouter"],
];
const datalistOptions = (rows) =>
  rows
    .map(
      ([v, l]) =>
        `<option value="${esc(v)}"${l && l !== v ? ` label="${esc(l)}"` : ""}></option>`,
    )
    .join("");
const backendModelOptions = (catalog) =>
  datalistOptions(
    (catalog?.models || []).map((m) => [
      m.id,
      [m.name !== m.id ? m.name : "", m.provider].filter(Boolean).join(" · "),
    ]),
  );
const backendProviderOptions = (catalog) =>
  datalistOptions([
    ...(catalog?.providers || []).map((p) => [p.id, p.name]),
    ...backendProviders.filter(
      ([id]) => !catalog?.providers?.some((p) => p.id === id),
    ),
  ]);
const backendCatalogState = (catalog) =>
  catalog
    ? `已读取 ${catalog.models.length} 个模型（${homeWhen(catalog.at)}），可以直接选择。`
    : "还没有读取模型目录，可以手动填写。";
function backendCommand(type, dshMode) {
  return (
    {
      opencode2: "opencode2",
      claude: "claude-agent-acp",
      antigravity: "agy",
      dsh: dshMode === "cli" ? "dsh" : "codex",
    }[type] || "codex"
  );
}
function acpCatalogRequest(id, { type, provider = "", model }) {
  if (
    type === "opencode2" &&
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]*\/[^\s{}]+$/.test(model)
  )
    throw Error(
      "请填写完整的 OpenCode 2 模型，例如 opencode-go/deepseek-v4.1-flash。",
    );
  if (
    type === "claude" &&
    provider === "deepseek" &&
    !model.startsWith("deepseek-")
  )
    throw Error("请选择 DeepSeek 模型，例如 deepseek-flash[1m]。");
  return { ...(id && { backendId: id }), acp: { type, provider, model } };
}
function catalogDisabled(id, b) {
  const saved = id && find("backends", id);
  if (status.mode === "isolated")
    return disabledReason([[true, "isolatedBackend"]]);
  if (managedAcp(b.type)) {
    const command =
      saved?.type === b.type ? saved.command : backendCommand(b.type);
    return b.command === command ? "" : "请先保存自定义命令，再读取目录。";
  }
  if (saved && saved.type !== b.type) return "请先保存适配器变更，再读取目录。";
  return disabledReason([
    [!config.agents.some((a) => a.backendId === id), "backendUnbound"],
  ]);
}
function catalogRequest(id) {
  const a = config.agents.find((a) => a.backendId === id);
  if (a) return { agentId: a.id };
  if (managedAcp(config.backends.find((b) => b.id === id)?.type))
    return { backendId: id };
  throw Error("请先将此后端绑定到一个角色");
}
function backendForm(row, id, html) {
  const type = row.type || "dsh",
    catalog = cachedCatalog(row),
    effort = row.effort ?? "high";
  const readOff = catalogDisabled(id, { ...row, type });
  const main =
    html +
    input(
      "label",
      "后端名称",
      row.label,
      'required placeholder="例如 DeepSeek API"',
    ) +
    select("type", "适配器", type, [
      ["dsh", "DeepSeek Harness"],
      ["codex", "Codex app-server"],
      ["antigravity", "Google Antigravity CLI"],
      ["opencode2", "OpenCode 2 · ACP"],
      ["claude", "Claude Code · ACP"],
      ["openai", "OpenAI 兼容 API"],
    ]) +
    `<label><span data-model-label>默认模型（留空使用后端默认）</span><span class="input-row"><input name="model" value="${esc(row.model)}" list="backend-models" autocomplete="off" placeholder="${esc(backendModelExamples[type])}"><button type="button" class="ghost" data-models-read ${disabledAttr(readOff)}>读取目录</button></span></label>` +
    select(
      "effort",
      "默认思考强度",
      effort,
      backendEffortOptions(type, row.model, effort, catalog),
    ) +
    linkFor(
      "dsh",
      (row.functionalAgentOnly
        ? ""
        : select("dshMode", "DSH 连接方式", row.dshMode ?? "desktop", [
            ["desktop", "桌面或独立 Host"],
            ["cli", "CLI · ACP（独立配置）"],
          ])) +
        input(
          "provider",
          "模型提供方（CLI 必填）",
          row.provider,
          'list="backend-providers" autocomplete="off" placeholder="例如 deepseek-official；留空不限"',
        ),
    ) +
    linkFor(
      "claude",
      select("claudeProvider", "Claude Code 提供方", row.provider || "", [
        ["", "Anthropic"],
        ["deepseek", "DeepSeek（Anthropic 兼容接口）"],
      ]) +
        '<p class="hint">需要 claude-agent-acp。DeepSeek 请填写 deepseek- 开头的模型，服务需要 DEEPSEEK_API_KEY。Anthropic 使用 ANTHROPIC_API_KEY 或 CLAUDE_CODE_OAUTH_TOKEN。</p>',
    ) +
    linkFor(
      "opencode2",
      '<p class="hint">使用 OpenCode 2 的 acp 子命令。模型必填，格式为提供方/模型，例如 opencode-go/deepseek-v4.1-flash。使用当前提供方的 API 登录。</p>',
    ) +
    linkFor(
      "dsh codex openai",
      input(
        "baseUrl",
        "服务地址",
        row.baseUrl,
        `placeholder="${esc(backendUrlExamples[type])}"`,
      ),
    ) +
    linkFor(
      "openai",
      input(
        "apiKeyEnv",
        "API 密钥环境变量名",
        row.apiKeyEnv,
        'placeholder="例如 QQ_UNIFIED_DEEPSEEK_KEY；本机服务留空"',
      ),
    ) +
    `<p class="hint" id="backend-models-state">${esc(backendCatalogState(catalog))}${readOff ? " " + esc(readOff) : ""}</p>` +
    linkFor(
      "dsh",
      '<p class="hint">CLI 需要 qq-agents-acp 配置、提供方、模型和命令，预设使用 qq-unified。切换时解除桌面绑定，引用此后端的小镇 NPC 和项目工作也会切换。</p>',
    ) +
    linkFor(
      "openai",
      '<p class="hint">思考强度只在勾选高级设置里的“发送思考强度”后才发给服务。</p>',
    ) +
    `<datalist id="backend-models">${backendModelOptions(catalog)}</datalist><datalist id="backend-providers">${backendProviderOptions(catalog)}</datalist><datalist id="backend-presets">${datalistOptions([["qq-unified", "本项目生成的 preset"]])}</datalist>`;
  const rare =
    linkFor(
      "antigravity",
      select("cliProtocol", "图片与会话通道", row.cliProtocol ?? "acp", [
        ["acp", "ACP（默认，支持图片直接输入）"],
        ["headless", "Headless（兼容模式）"],
      ]) +
        '<p class="hint">ACP 需要 CLI 支持图片输入。Headless 仍可按需读图，支持下方的进程保留设置。</p>' +
        check(
          "cliReuseEnabled",
          "保持聊天进程就绪（减少连续对话等待）",
          row.cliReuse?.enabled,
        ) +
        input(
          "cliReuseIdleSeconds",
          "空闲保留时间（秒）",
          (row.cliReuse?.idleTimeoutMs ?? 600000) / 1000,
          'type="number" min="1" max="3600" step="0.001"',
        ) +
        input(
          "cliReuseMaxIdle",
          "最多保留空闲聊天数",
          row.cliReuse?.maxIdleProcesses ?? 2,
          'type="number" min="1" max="16"',
        ),
    ) +
    linkFor(
      "openai",
      input(
        "contextWindow",
        "上下文窗口 tokens（留空时从服务的模型列表读取，读不到按 32768）",
        row.contextWindow ?? "",
        'type="number" min="1024" placeholder="例如 128000"',
      ) +
        check("vision", "模型支持图片输入", row.vision) +
        check(
          "sendEffort",
          "发送思考强度 reasoning_effort（仅推理模型）",
          row.sendEffort,
        ),
    ) +
    linkFor(
      "dsh",
      input(
        "preset",
        "DSH preset",
        row.preset || "qq-unified",
        'list="backend-presets" autocomplete="off" placeholder="qq-unified"',
      ),
    ) +
    linkFor(
      "dsh codex antigravity opencode2 claude",
      input(
        "command",
        "CLI 命令（DSH 桌面模式忽略）",
        row.command || backendCommand(type, row.dshMode),
        'placeholder="可执行文件名或完整路径，不含参数"',
      ),
    ) +
    area(
      "toolServers",
      "允许的外部 MCP 服务（JSON，凭据用 env 引用）",
      JSON.stringify(row.toolServers || [], null, 2),
    );
  return `<div class="form-grid">${main}</div>${advanced("高级：上下文、preset、命令与外部工具", rare)}`;
}
// Shows the fields of the chosen deployment or adapter, and keeps the
// effort list and examples in step with the adapter and model.
function bindLinkForm(root, type) {
  if (!root?.querySelector) return;
  const pick = root.querySelector(
    type === "connections" ? '[name="deployment"]' : '[name="type"]',
  );
  if (!pick) return;
  const show = () => {
    for (const el of root.querySelectorAll("[data-for]"))
      el.hidden = !el.dataset.for.split(" ").includes(pick.value);
  };
  pick.addEventListener("change", show);
  show();
  if (type === "connections") {
    const field = (name) => root.querySelector('[name="' + name + '"]');
    const gateway = field("gateway");
    if (!gateway) return;
    const protocol = (changed = false) => {
      const milky = gateway.value === "milky";
      const old = editing.row;
      const same = (old.gateway === "milky") === milky;
      if (changed) {
        field("httpUrl").value =
          same && old.httpUrl
            ? old.httpUrl
            : milky
              ? milkyDefaults().httpUrl
              : "http://127.0.0.1:23010";
        field("tokenEnv").value =
          same && editing.id
            ? old.tokenEnv || ""
            : milky
              ? milkyDefaults().tokenEnv
              : "QQ_UNIFIED_ONEBOT_A";
        pick.value = same && old.deployment ? old.deployment : "external";
      }
      for (const control of [pick, field("wsUrl"), field("webUrl")]) {
        control.closest("label").hidden = milky;
        control.disabled = milky;
      }
      field("tokenEnv").required = milky;
      field("tokenEnv").placeholder = milky
        ? "例如 QQ_AGENTS_MILKY_A"
        : "例如 QQ_UNIFIED_ONEBOT_A；不用令牌时留空";
      root.querySelector("[data-milky-hint]").hidden = !milky;
      const extra = field("satoriEnabled");
      extra.closest("label").hidden = !milky;
      extra.disabled = !milky;
      const shown = milky && extra.checked;
      root.querySelector("[data-satori-hint]").hidden = !shown;
      for (const control of [field("satoriPort"), field("satoriTokenEnv")]) {
        control.closest("label").hidden = !shown;
        control.disabled = !shown;
      }
      show();
    };
    field("satoriEnabled").addEventListener("change", () => protocol());
    gateway.addEventListener("change", () => protocol(true));
    protocol();
    return;
  }
  if (type !== "backends") return;
  const snapshot = editing,
    id = snapshot.id,
    saved = snapshot.row;
  const field = (name) => root.querySelector('[name="' + name + '"]');
  const model = field("model"),
    effort = field("effort"),
    baseUrl = field("baseUrl"),
    command = field("command"),
    mode = field("dshMode"),
    provider = field("claudeProvider");
  const read = root.querySelector("[data-models-read]"),
    hint = root.querySelector("#backend-models-state");
  const route = () => ({
    type: pick.value,
    provider: pick.value === "claude" ? provider.value : "",
    model: model.value.trim(),
    command: command.value.trim(),
  });
  let catalog = cachedCatalog(saved),
    previous = pick.value,
    generation = 0,
    loading = false;
  const drafts = new Map();
  const refresh = (current = effort.value) => {
    const b = route();
    effort.replaceChildren(
      ...backendEffortOptions(b.type, b.model, current, catalog).map(
        ([value, label]) => {
          const option = document.createElement("option");
          option.value = value;
          option.textContent = label;
          option.selected = value === current;
          return option;
        },
      ),
    );
    const cli = b.type === "dsh" && mode?.value === "cli";
    baseUrl.disabled = cli;
    baseUrl.placeholder = cli
      ? "CLI 不使用服务地址"
      : backendUrlExamples[b.type] || "";
    model.placeholder = backendModelExamples[b.type] || "";
    const required = b.type === "opencode2" || b.provider === "deepseek";
    root.querySelector("[data-model-label]").textContent = required
      ? "默认模型（必填）"
      : "默认模型（留空使用后端默认）";
    model.required = required;
    const off = catalogDisabled(id, b);
    read.disabled = loading || !!off;
    read.title = off;
    const selected = catalog?.models.find((m) => m.id === b.model);
    const message =
      managedAcp(b.type) && catalog && b.model
        ? !selected?.queried
          ? "请读取当前模型的思考强度。"
          : !selected.efforts.length
            ? "当前模型没有返回可选的思考强度。"
            : ""
        : "";
    hint.textContent = loading
      ? "正在读取模型和思考强度…"
      : [
          backendCatalogState(catalog),
          off || message,
          id && config.gaia?.npcModel?.backendId === id && saved.type !== b.type
            ? "小镇 NPC 正在使用此后端。只想试用时请另加后端，直接更换可能与原 NPC 模型冲突。"
            : "",
        ]
          .filter(Boolean)
          .join(" ");
  };
  const display = (next, current) => {
    catalog = next;
    root.querySelector("#backend-models").innerHTML =
      backendModelOptions(catalog);
    root.querySelector("#backend-providers").innerHTML =
      backendProviderOptions(catalog);
    refresh(current);
  };
  // A reply for an older model or a closed editor must not change the draft
  // or overwrite the persisted adapter's catalog.
  const invalidate = () => {
    generation++;
    loading = false;
  };
  const fetchCatalog = async () => {
    const b = route();
    if (loading || catalogDisabled(id, b)) return;
    const payload = managedAcp(b.type)
      ? acpCatalogRequest(id, b)
      : catalogRequest(id);
    const seq = ++generation;
    const live = () =>
      generation === seq && snapshot === editing && root.contains(read);
    loading = true;
    refresh();
    try {
      const r = await api("/api/models", payload);
      if (!live()) return;
      const matching =
        id &&
        saved.type === b.type &&
        (!managedAcp(b.type) ||
          (saved.provider === b.provider && saved.model === b.model));
      display(
        matching ? rememberModels(id, r.models) : normalizeCatalog(b, r.models),
      );
    } catch (error) {
      if (live()) throw error;
    } finally {
      if (live()) {
        loading = false;
        refresh();
      }
    }
  };
  mode?.addEventListener("change", () => {
    invalidate();
    if (mode.value === "cli" && ["", "codex", "agy"].includes(command.value))
      command.value = "dsh";
    refresh();
  });
  pick.addEventListener("change", () => {
    invalidate();
    drafts.set(previous, {
      model: model.value,
      effort: effort.value,
      command: command.value,
    });
    const b = drafts.get(pick.value);
    if (b || managedAcp(pick.value) || managedAcp(previous)) {
      command.value = b?.command ?? backendCommand(pick.value, mode?.value);
      // This mapping is specific to the DSH OpenCode Go provider. Other
      // provider names do not imply a matching OpenCode installation.
      const go =
        pick.value === "opencode2" &&
        previous === "dsh" &&
        field("provider").value === "dsh-opencode-go" &&
        model.value &&
        !model.value.includes("/");
      model.value = b?.model ?? (go ? "opencode-go/" + model.value.trim() : "");
      effort.value = "";
    } else if (["", "codex", "agy", "dsh"].includes(command.value))
      command.value = backendCommand(pick.value, mode?.value);
    previous = pick.value;
    const restore =
      pick.value === saved.type &&
      (!managedAcp(pick.value) ||
        catalogRoute(route()) === catalogRoute(saved));
    display(restore ? cachedCatalog(saved) : null, b?.effort);
  });
  provider.addEventListener("change", () => {
    invalidate();
    model.value = "";
    effort.value = "";
    display(null);
  });
  command.addEventListener("input", () => {
    invalidate();
    display(null);
  });
  model.addEventListener("input", () => {
    invalidate();
    if (managedAcp(pick.value)) effort.value = "";
    refresh();
  });
  model.addEventListener("change", () => {
    refresh();
    if (
      managedAcp(pick.value) &&
      catalog?.models.some((m) => m.id === model.value.trim() && !m.queried)
    )
      void action(fetchCatalog);
  });
  read.onclick = () => action(fetchCatalog);
  refresh();
}
$("#edit-form").onsubmit = (e) => {
  e.preventDefault();
  if (editing?.type === "read") return;
  action(async () => {
    if (editing.type === "worldMembership") {
      const { view } = editing;
      const form = new FormData(e.target);
      const residents = [];
      for (const resident of view.residents) {
        const { id } = resident;
        const access = form.get("access-" + id);
        const life = access !== "leave" && form.has("life-" + id);
        if (access === "leave" && form.has("life-" + id) && !resident.life)
          throw Error("请先选择居民的参与方式，再开启自主生活。");
        const staminaTier = form.get("tier-" + id);
        const edit = { id };
        if (access !== resident.access) edit.access = access;
        if (life !== resident.life) edit.life = life;
        if (
          staminaTier !==
          (resident.customRates ? "custom" : resident.staminaTier)
        )
          edit.staminaTier = staminaTier;
        if (Object.keys(edit).length > 1) residents.push(edit);
      }
      const result = await api(
        "/api/gaia/membership",
        {
          revision: view.revision,
          residents,
        },
        "PUT",
      );
      $("#editor").close();
      await load();
      notice(savedNotice(result));
      return;
    }
    let next = structuredClone(config);
    let githubCredential;
    if (editing.type === "advanced") next = JSON.parse($("#config-json").value);
    else if (editing.type === "npcModel") {
      const value = new FormData(e.target).get("npcModel");
      delete next.gaia.npcModel;
      if (value !== "off") delete next.gaia.npcModelRole;
      if (value === "off") next.gaia.npcModel = "off";
      else if (value.startsWith("role:"))
        next.gaia.npcModelRole = value.slice(5);
      else next.gaia.npcModel = value === "auto" ? "auto" : JSON.parse(value);
    } else if (editing.type === "board") {
      const f = new FormData(e.target);
      next.board = {
        ...config.board,
        enabled: f.has("boardEnabled"),
        dailyPosts: Number(f.get("boardDailyPosts")),
        dailyComments: Number(f.get("boardDailyComments")),
        dailyReactions: Number(f.get("boardDailyReactions")),
        tags: [
          ...new Set(
            String(f.get("boardTags") || "")
              .split(/[,，、\s]+/)
              .map((t) => t.trim())
              .filter(Boolean),
          ),
        ],
      };
    } else if (editing.type === "chatBlockedWords") {
      next.chatBlockedWords = [
        ...new Set(
          String(new FormData(e.target).get("words") || "")
            .split(/\r?\n/)
            .map((word) => word.trim())
            .filter(Boolean),
        ),
      ];
    } else if (editing.type === "privateLikeGroups") {
      next.privateLikeGroups = idsList(
        new FormData(e.target).get("privateLikeGroups"),
      );
    } else {
      const f = new FormData(e.target),
        get = (k) => String(f.get(k) || "");
      let row = { ...editing.row, id: get("id") };
      if (editing.type === "agents")
        ({ row, githubCredential } = agentForm.parse(f, editing.row));
      else if (editing.type === "connections") {
        const gateway = get("gateway") || row.gateway || "napcat";
        const milky = gateway === "milky";
        const changing = editing.id && (row.gateway === "milky") !== milky;
        row = {
          id: row.id,
          gateway,
          messageIdNamespace:
            !changing && row.messageIdNamespace
              ? row.messageIdNamespace
              : milky
                ? "milky"
                : "onebot",
          recovery: {
            ...row.recovery,
            autoReconnect: f.has("autoReconnect"),
            maxAttempts: Number(get("maxAttempts")) || 8,
          },
          label: get("label"),
          accountId: get("accountId"),
          deployment: milky ? "external" : get("deployment"),
          httpUrl: get("httpUrl"),
          ...(milky &&
            f.has("satoriEnabled") && {
              satori: {
                port: Number(get("satoriPort")),
                tokenEnv: get("satoriTokenEnv"),
              },
            }),
          ...(!milky && { wsUrl: get("wsUrl") }),
          ...(get("tokenEnv") ? { tokenEnv: get("tokenEnv") } : {}),
          ...(!milky && get("webUrl") ? { webUrl: get("webUrl") } : {}),
          ...(f.has("allowPrivateNetwork")
            ? { allowPrivateNetwork: true }
            : {}),
          enabled: f.has("enabled"),
          ...(!milky && get("container")
            ? { container: get("container") }
            : {}),
          ...(!milky && get("process").trim()
            ? { process: JSON.parse(get("process")) }
            : {}),
        };
        if (changing) {
          const proposed = {
            ...next,
            connections: next.connections.map((c) =>
              c.id === editing.id ? row : c,
            ),
          };
          const preview = await api("/api/connection", {
            action: "preview",
            revision,
            config: proposed,
          });
          const count = (key) =>
            preview.scopes.reduce((sum, s) => sum + Number(s[key] || 0), 0);
          const pending = preview.scopes.reduce(
            (n, s) => n + s.source.versions.unprocessed,
            0,
          );
          const summary = `${preview.from} → ${preview.to}，${preview.scopes.length} 个聊天范围。待核准基线 ${count("needsConfirmation")}，未处理输入 ${pending}，待唤醒 ${count("pendingWakes")}，草稿 ${count("openDrafts")}，未确认投递 ${count("unknownDeliveries")}，需检查好友关系 ${count("requiresFriendCheck")}。`;
          if (count("needsConfirmation"))
            throw Error(
              summary +
                "请先使用 input-state-preflight 预览并在停桥后核准。原路由保持不变。",
            );
          if (
            !confirm(
              summary +
                "保存将等当前 QQ 工作结束后停止旧连接。核对实例归属后再手动接管。继续保存吗？",
            )
          )
            return;
        }
      } else
        row = {
          ...row,
          id: row.id,
          label: get("label"),
          type: get("type"),
          provider:
            get("type") === "claude"
              ? get("claudeProvider")
              : ["antigravity", "opencode2"].includes(get("type"))
                ? ""
                : get("provider"),
          model: get("model"),
          effort: get("effort"),
          dshMode:
            get("type") === "dsh" && get("dshMode") === "cli"
              ? "cli"
              : undefined,
          baseUrl:
            managedAcp(get("type")) ||
            get("type") === "antigravity" ||
            (get("type") === "dsh" && get("dshMode") === "cli")
              ? undefined
              : get("baseUrl") || undefined,
          ...(managedAcp(get("type")) || get("type") === "antigravity"
            ? { home: undefined, env: undefined }
            : {}),
          recovery: {
            ...row.recovery,
            ...(managedAcp(get("type")) ||
            get("dshMode") === "cli" ||
            get("baseUrl") !== (row.baseUrl || "")
              ? { dshInstance: undefined }
              : {}),
          },
          preset: get("preset"),
          command: get("command"),
          toolServers: JSON.parse(get("toolServers") || "[]"),
          ...(get("type") === "antigravity"
            ? {
                cliProtocol: get("cliProtocol") || row.cliProtocol || "acp",
                ...(f.has("cliReuseIdleSeconds") &&
                  f.has("cliReuseMaxIdle") && {
                    cliReuse: {
                      enabled: f.has("cliReuseEnabled"),
                      idleTimeoutMs: Math.round(
                        Number(get("cliReuseIdleSeconds")) * 1000,
                      ),
                      maxIdleProcesses: Number(get("cliReuseMaxIdle")),
                    },
                  }),
              }
            : { cliProtocol: undefined, cliReuse: undefined }),
          // The ...row spread keeps unlisted fields; OpenAI-only ones must not
          // survive a type change, and an emptied key field means no key.
          ...(get("type") === "openai"
            ? {
                apiKeyEnv: get("apiKeyEnv") || undefined,
                contextWindow: Number(get("contextWindow")) || undefined,
                vision: f.has("vision"),
                sendEffort: f.has("sendEffort"),
              }
            : {
                apiKeyEnv: undefined,
                contextWindow: undefined,
                maxToolRounds: undefined,
                requestTimeoutMs: undefined,
                vision: undefined,
                sendEffort: undefined,
              }),
        };
      if (editing.type === "backends" && managedAcp(row.type))
        acpCatalogRequest(editing.id, row);
      const index = next[editing.type].findIndex((x) => x.id === editing.id);
      if (index < 0) next[editing.type].push(row);
      else next[editing.type][index] = row;
    }
    const result = await api("/api/config", { config: next, revision }, "PUT");
    if (githubCredential)
      await api("/api/github/credential", githubCredential, "POST");
    $("#editor").close();
    await load();
    notice(savedNotice(result));
  });
};
function savedNotice(result) {
  if (result.warnings?.length)
    return "配置已保存，但运行态更新未完成。请查看最近错误，处理故障后恢复服务。";
  if (result.restartRequired) return "已保存。监听端口将在重启服务后生效。";
  const reconnect = (result.reconnectConnections || []).map(
    (id) => config.connections.find((c) => c.id === id)?.label || id,
  );
  if (reconnect.length)
    return `已保存。${reconnect.map((l) => `“${l}”`).join("、")} 的连接设置已变化，需要手动重新连接后才能继续收发。`;
  if (result.reconnectRequired)
    return "已保存。改动的 QQ 账号未启用，无需重新连接。";
  return result.affectedAgents?.length
    ? "已保存并生效。受影响角色的旧回合已结束，其他角色继续运行。"
    : result.revokedGroupScopes
      ? "已保存并生效。已停止失去准入的群会话，其他会话继续运行。"
      : "已保存并生效，现有 QQ 连接和回合保持不变。";
}
// A speaker in memory results by QQ name and QQ; one with a person card by
// the call it gives instead, with a way to open the card. people is the
// /api/memory map of the speakers on this page that have a card.
function memorySpeaker(id, names, people, extra = "") {
  const name = esc(names || "名字未记录"),
    card = id && Object.hasOwn(people, id) ? people[id] : null;
  if (!card)
    return `${name}（${esc(id || "身份未知")}${extra ? "，" + extra : ""}）`;
  return `<span title="QQ ${esc(id)}">${name}</span>（${personCallText(card.call)}${extra ? "，" + extra : ""}）${personCardButton(id)}`;
}
function sceneMarkup(scene, people = {}) {
  if (!scene) return "";
  const source = scene.source;
  const line = (m) =>
    `<li><small>${esc(m.occurredAt)} · ${memorySpeaker(m.senderId, m.senderName, people)}${m.matched ? " · 命中" : ""}</small><p>${esc(m.recallNotice || "")}${esc(m.body)}${m.bodyTruncated ? "…（原文未完整展示）" : ""}</p>${m.replyTo.length ? `<small>引用：${m.replyTo.map((r) => esc(r.messageId) + (r.status === "observed" ? "（有原文）" : "（未取得原文）")).join("、")}</small>` : ""} <button type="button" data-read="${esc(m.id)}">读原文</button></li>`;
  return `<details open><summary>${esc(source.name || "名称未记录")} · ${esc(source.conversation)} · 场景片段</summary><p class="hint">以下是时间相邻的消息，不代表同一话题。名称${source.nameObservedAt ? "观察于 " + esc(source.nameObservedAt) : "未知"}。</p><p>片段内发言者：${scene.participants.map((p) => memorySpeaker(p.id, p.observedNames.join(" / "), people, `${Number(p.messageCount)} 条`)).join("、") || "未知"}。这不是全群成员名单。</p><ol>${scene.messages.map(line).join("")}</ol>${scene.quoted.length ? `<p>另取的引用原文（不计入片段参与者）：</p><ol>${scene.quoted.map(line).join("")}</ol>` : ""}${scene.contextTruncated ? '<p class="hint">上下文受结果预算限制，已收缩；可继续展开。</p>' : ""}${!scene.timeKnown ? '<p class="hint">原消息时间不可靠，未自动拼接相邻发言。</p>' : ""}${scene.sharedRecords?.length ? `<p class="hint">${scene.sharedRecords.length} 条重叠记录已在本页前面的片段展示，按原记录 ID 去重。</p>` : ""}<button type="button" data-context="${esc(scene.anchorId)}">查看更多前后文</button> <button type="button" data-related="${esc(scene.anchorId)}">跨时间引用 / 撤回</button></details>`;
}
async function readRelated(
  id,
  afterSeq = 0,
  agentId = $("#memory-agent").value,
) {
  const request = ++memoryReaderRequest;
  await action(async () => {
    const r = await api(
      "/api/memory/related?" +
        new URLSearchParams({
          agentId,
          id,
          afterSeq,
        }),
    );
    if (request !== memoryReaderRequest) return;
    editing = { type: "read", agentId };
    $("#edit-title").textContent = "明确引用与撤回";
    $("#edit-fields").innerHTML =
      `<p class="hint">这里只展示明确关系。引用不自动等于更正、赞同或因果；撤回不证明原话真假。可继续读原文判断。</p>${r.items.map((x) => `<article class="record"><small>${esc(x.record.senderName || "名字未记录")}（${esc(x.record.senderId || "未知")}）· ${esc(x.record.occurredAt || "")}</small><p>${esc(x.record.recallNotice || "")}${esc(x.record.body || "摘要省略")}</p>${(x.links || []).map((l) => `<p>${l.relation === "recall-notice" ? "撤回通知" : "明确引用"} → ${esc(l.toMessageId)} ${l.toId ? `<button type="button" data-read="${esc(l.toId)}">引用原文</button>` : "（原文未归档）"}</p>`).join("")}<button type="button" data-read="${esc(x.record.id)}">读原文</button></article>`).join("") || "没有已归档的明确关系；不代表没有后续。"}${r.nextAfterSeq !== null ? '<button type="button" id="more-relations">继续读取关系</button>' : ""}`;
    $("#edit-fields")
      .querySelectorAll("[data-read]")
      .forEach(
        (b) => (b.onclick = () => readMemory(b.dataset.read, { agentId })),
      );
    if (r.nextAfterSeq !== null)
      $("#more-relations").onclick = () =>
        readRelated(id, r.nextAfterSeq, agentId);
    $("#edit-form footer").hidden = true;
    if (!$("#editor").open) $("#editor").showModal();
  });
}
// Other pages (a person card) pass their own agentId; the memory page uses its picker.
async function readConversation(args) {
  const request = ++memoryReaderRequest;
  const agentId = args.agentId || $("#memory-agent").value;
  await action(async () => {
    const r = await api(
      "/api/memory/conversation?" + new URLSearchParams({ ...args, agentId }),
    );
    if (request !== memoryReaderRequest) return;
    editing = { type: "read", agentId };
    $("#edit-title").textContent = "同一来源的前后文";
    $("#edit-fields").innerHTML =
      `<p class="hint">原始记录按归档顺序排列；不是自动识别的话题。${r.truncated ? "本页受字符预算限制。" : ""}</p>${r.items.map((m) => `<article class="record"><small>${esc(m.conversation)} · ${esc(m.senderName || m.senderId || "身份未知")} · ${esc(m.occurredAt || "时间未知")}</small><p>${esc(m.recallNotice || "")}${esc(m.body || "摘要未展示")} ${m.bodyTruncated ? "（可读原文）" : ""}</p><button type="button" data-read="${esc(m.id)}">读原文</button></article>`).join("") || "没有更多记录"}${r.items.length ? '<button type="button" id="older-context">更早记录</button> <button type="button" id="newer-context">更晚记录</button>' : ""}`;
    $("#edit-fields")
      .querySelectorAll("[data-read]")
      .forEach(
        (b) => (b.onclick = () => readMemory(b.dataset.read, { agentId })),
      );
    const first = r.items[0],
      last = r.items.at(-1);
    if (first) {
      const scope = {
        agentId,
        conversation: first.conversation,
        connectionId: first.connectionId || "",
      };
      $("#older-context").onclick = () =>
        readConversation({ ...scope, beforeSeq: first.seq });
      $("#newer-context").onclick = () =>
        readConversation({ ...scope, afterSeq: last.seq });
    }
    $("#edit-form footer").hidden = true;
    if (!$("#editor").open) $("#editor").showModal();
  });
}
// Memory: a compact search bar, then what was found (the latest records
// when nothing is asked), then each conversation's state folded below.
function renderMemory(content) {
  const agentId = roleId || config.agents[0]?.id;
  const recordType = tab === "diary" ? "diary" : "event";
  content.innerHTML = `<section class="card mem-search"><label class="mem-agent">角色<select id="memory-agent">${config.agents.map((a) => `<option value="${esc(a.id)}" ${a.id === agentId ? "selected" : ""}>${esc(a.name)}</option>`).join("")}</select></label><div class="mem-bar"><label class="mem-query">关键词<input id="memory-query" type="search" placeholder="约定、上次、某件事…"></label><input id="memory-type" type="hidden" value="${recordType}"><label>人物<input id="memory-person" list="memory-people" inputmode="numeric" autocomplete="off" placeholder="QQ 号或从列表选"><datalist id="memory-people"></datalist></label><label>来源<select id="memory-source"><option value="">全部来源</option></select></label><label id="memory-source-manual-field" hidden>手动来源<input id="memory-source-manual" placeholder="group:10000 或 private:10000"></label><div class="mem-go"><button class="primary" id="search-memory">搜索</button><button class="ghost" id="export-memory">导出</button></div></div><div class="mem-source" id="memory-source-bar" hidden><p class="hint" id="memory-source-state"></p><div class="card-actions"><button id="reset-session">重置此来源模型上下文</button><button id="pause-conversation">暂停此来源</button><button id="resume-conversation">解除此来源暂停 / 静默</button></div></div></section><section class="card mem-results"><div class="mem-results-head"><strong id="memory-results-head">${recordType === "diary" ? "最近的日记" : "最近的记忆"}</strong><span class="hint">${recordType === "diary" ? "日记是角色自己的记录和理解；可阅读全文、切换修订版本。" : "原始消息是“某人说过的话”，不自动等同于已核实事实；旧笔记标注 legacy 来源。"}</span></div><div id="memory-results" class="empty">读取中…</div><div class="atlas-reader-tools"><label>每页<select id="memory-page-size"><option>5</option><option>10</option><option>20</option></select></label><button id="memory-prev" disabled>上一页</button><span id="memory-page-number" role="status"></span><button id="memory-next" disabled>下一页</button></div></section>${fold("memory-conversations", "会话状态", '<p class="hint">按会话单独暂停只影响此角色在该来源的参与；角色暂停和全局暂停仍独立生效。</p><div id="memory-conversations">读取中…</div>', { summary: '<span id="memory-conversations-summary">读取中…</span>' })}`;
  const saved = globalThis.history?.state?.memoryList;
  $("#memory-type").value = recordType;
  if (saved?.agentId === agentId && saved.tab === tab) {
    $("#memory-query").value = saved.query;
    $("#memory-person").value = saved.person;
    if (saved.source) {
      const pick = $("#memory-source");
      pick.insertAdjacentHTML(
        "beforeend",
        `<option value="${esc(saved.source)}">${esc(saved.source)}</option>`,
      );
      pick.value = saved.source;
      $("#memory-source-manual").value = saved.manual;
    }
    $("#memory-page-size").value = String(saved.size);
  }
  $("#memory-agent").onchange = () => {
    roleId = $("#memory-agent").value;
    render();
  };
  $("#memory-source").onchange = () => {
    $("#memory-source-manual-field").hidden =
      $("#memory-source").value !== "manual";
    renderSourceState();
  };
  $("#memory-source-manual").oninput = renderSourceState;
  $("#memory-query").onkeydown = (e) => {
    if (e.key === "Enter") searchMemory();
  };
  $("#reset-session").onclick = () =>
    action(() => conversationAction("reset", requireSource()));
  $("#pause-conversation").onclick = () =>
    action(() => conversationAction("pause", requireSource()));
  $("#resume-conversation").onclick = () =>
    action(() => conversationAction("resume", requireSource()));
  action(loadConversations);
  // The people this role has met, offered for the person filter.
  knownTargets(agentId).then((known) => {
    const list = $("#memory-people");
    if (
      !["memory", "diary"].includes(tab) ||
      !list ||
      $("#memory-agent")?.value !== agentId
    )
      return;
    list.innerHTML = known.people
      .map(
        (x) =>
          `<option value="${esc(x.id)}">${esc(knownName(x) || x.id)}</option>`,
      )
      .join("");
  });
  if (saved?.agentId === agentId && saved.tab === tab)
    searchMemory(saved.pages, saved.index);
  else searchMemory();
  $("#memory-page-size").onchange = () => searchMemory();
  $("#search-memory").onclick = () => searchMemory();
  $("#export-memory").onclick = () =>
    action(async () => {
      const { ticket } = await api("/api/export/ticket", {
        agentId: $("#memory-agent").value,
      });
      const form = document.createElement("form");
      form.method = "POST";
      form.action = "/api/export/download";
      form.target = "_blank";
      form.rel = "noopener";
      const input = document.createElement("input");
      input.type = "hidden";
      input.name = "ticket";
      input.value = ticket;
      form.append(input);
      document.body.append(form);
      form.submit();
      form.remove();
      notice(
        "已请求导出；完成状态请查看浏览器下载列表，失败信息会在新窗口显示。",
      );
    });
}
let memoryConversations = [];
// "12 个会话 · 1 个暂停": the folded list's state in its title line.
function conversationsSummary(rows) {
  if (!rows.length) return "还没有会话";
  const paused = rows.filter((c) => c.paused).length,
    quiet = rows.filter((c) => !c.paused && c.silenceUntil > Date.now()).length;
  return [
    `${rows.length} 个会话`,
    paused ? `${paused} 个暂停` : "没有暂停",
    quiet ? `${quiet} 个静默` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
const conversationLabel = (conversation) =>
  conversation === "@world"
    ? "星屿世界"
    : conversation === "@desktop"
      ? "桌面小窝"
      : conversation.replace(/^group:/, "群 ").replace(/^private:/, "私聊 ");
function conversationStateText(c) {
  if (!c) return "尚无会话状态，按角色设置参与";
  return (
    [
      c.paused
        ? c.pauseReason === "DSH_CONTENT_REFUSED"
          ? "内容审核拒绝，已暂停"
          : "已暂停"
        : "",
      c.silenceUntil > Date.now()
        ? `静默至 ${new Date(c.silenceUntil).toLocaleString()}`
        : "",
      c.allowed ? "" : "不在白名单",
    ]
      .filter(Boolean)
      .join(" · ") || "正常参与"
  );
}
const memorySource = () =>
  $("#memory-source").value === "manual"
    ? $("#memory-source-manual").value.trim()
    : $("#memory-source").value;
function requireSource() {
  const conversation = memorySource();
  if (conversation !== "@world" && !/^(group|private):\d+$/.test(conversation))
    throw Error("请先选择角色的世界、群聊或私聊来源");
  return conversation;
}
// A chosen source shows its state and what can be done to it; "all
// sources" keeps the bar out of the way.
function renderSourceState() {
  const conversation = memorySource(),
    known = memoryConversations.find((c) => c.conversation === conversation);
  $("#memory-source-state").textContent = conversation
    ? `${conversationLabel(conversation)}：${conversationStateText(known)}`
    : "选择来源后可暂停、解除暂停或重置其模型上下文。";
  const bar = $("#memory-source-bar");
  if (bar)
    bar.hidden =
      conversation !== "@world" && !/^(group|private):\d+$/.test(conversation);
}
async function loadConversations() {
  const agentId = $("#memory-agent").value,
    a = find("agents", agentId);
  const rows = await api(
    "/api/conversations?agentId=" + encodeURIComponent(agentId),
  );
  if (
    !["memory", "diary"].includes(tab) ||
    $("#memory-agent")?.value !== agentId
  )
    return;
  const allowed = new Set([
    ...(config.gaia?.avatarRoles.includes(agentId) ? ["@world"] : []),
    ...allowedGroupIds(a).map((x) => "group:" + x),
    ...a.allow.users.map((x) => "private:" + x),
  ]);
  // Allow-listed sources with no stored state yet are still pickable.
  memoryConversations = [
    ...rows,
    ...[...allowed]
      .filter((c) => !rows.some((r) => r.conversation === c))
      .map((conversation) => ({ conversation, paused: false })),
  ]
    .map((c) => ({ ...c, allowed: allowed.has(c.conversation) }))
    .sort((x, y) => x.conversation.localeCompare(y.conversation));
  const pick = $("#memory-source"),
    previous = pick.value;
  pick.innerHTML = `<option value="">全部来源</option>${tab === "diary" ? '<option value="@subject">主人格空闲时间</option><option value="@desktop">桌面小窝</option>' : ""}${memoryConversations.map((c) => `<option value="${esc(c.conversation)}">${esc(conversationLabel(c.conversation))} · ${esc(conversationStateText(c))}</option>`).join("")}<option value="manual">手动输入…</option>`;
  pick.value = [...pick.options].some((o) => o.value === previous)
    ? previous
    : "";
  $("#memory-source-manual-field").hidden = pick.value !== "manual";
  renderSourceState();
  const summary = $("#memory-conversations-summary");
  if (summary) summary.textContent = conversationsSummary(memoryConversations);
  const list = $("#memory-conversations");
  list.innerHTML =
    memoryConversations
      .map((c) => {
        const resetOff = disabledReason([[!c.allowed, "notAllowed"]]);
        return `<div class="record conv-row"><div class="conv-who"><strong>${esc(conversationLabel(c.conversation))}</strong><span class="hint mono">${esc(c.conversation)}</span></div>${tag(conversationStateText(c), c.paused ? "off" : c.silenceUntil > Date.now() || !c.allowed ? "warn" : "live")}<div class="conv-actions"><button type="button" data-conv-pick="${esc(c.conversation)}">选为来源</button>${c.paused || c.silenceUntil > Date.now() ? `<button type="button" data-conv="resume" data-conversation="${esc(c.conversation)}">解除暂停 / 静默</button>` : `<button type="button" data-conv="pause" data-conversation="${esc(c.conversation)}">暂停</button>`}<button type="button" class="ghost" data-conv="reset" data-conversation="${esc(c.conversation)}" ${disabledAttr(resetOff)}>重置模型上下文</button></div>${disabledHints(resetOff)}</div>`;
      })
      .join("") ||
    "<p>此角色还没有会话记录，白名单也为空。可在上方手动输入来源。</p>";
  list.querySelectorAll("[data-conv-pick]").forEach(
    (b) =>
      (b.onclick = () => {
        $("#memory-source").value = b.dataset.convPick;
        $("#memory-source").onchange();
      }),
  );
  list
    .querySelectorAll("[data-conv]")
    .forEach(
      (b) =>
        (b.onclick = () =>
          action(() =>
            conversationAction(b.dataset.conv, b.dataset.conversation),
          )),
    );
}
async function conversationAction(kind, conversation) {
  const agentId = $("#memory-agent").value,
    name = find("agents", agentId)?.name || agentId,
    label = conversationLabel(conversation);
  if (kind === "reset") {
    if (
      !confirm(
        `重置后，「${name}」在「${label}」的模型上下文会清空，进行中的回合会被结束，下次回合重新建立会话；经历档案和日记保留。确定重置？`,
      )
    )
      return;
    await api("/api/session/reset", { agentId, conversation });
    notice(`「${label}」的模型上下文已重置，经历档案保留`);
  } else {
    const paused = kind === "pause";
    await api("/api/conversation/state", { agentId, conversation, paused });
    notice(
      paused
        ? `「${label}」已暂停，此来源进行中的回合已结束`
        : `「${label}」的暂停 / 静默已解除；角色和全局暂停仍独立生效`,
    );
  }
  await loadConversations();
}
let memorySearchRequest = 0;
const memoryTypeNames = {
  all: "经历和日记",
  event: "经历档案",
  diary: "个人日记",
};
async function searchMemory(pages = [null], index = 0) {
  const request = ++memorySearchRequest;
  await action(async () => {
    // Results belong to the role searched, even if the picker changes later.
    const agentId = $("#memory-agent").value;
    const q = new URLSearchParams({
      agentId,
      query: $("#memory-query").value,
      type: $("#memory-type").value,
    });
    const size = Number($("#memory-page-size").value) || 5;
    q.set("limit", String(size));
    const cursor = pages[index];
    if (cursor) q.set("cursor", JSON.stringify(cursor));
    if ($("#memory-person").value) q.set("person", $("#memory-person").value);
    const sourceParam =
      q.get("type") === "diary" ? "diarySource" : "conversation";
    if (memorySource()) q.set(sourceParam, memorySource());
    const result = await api("/api/memory?" + q);
    // A newer search (another role, another query) owns the list now.
    if (
      request !== memorySearchRequest ||
      !["memory", "diary"].includes(tab) ||
      $("#memory-agent")?.value !== agentId
    )
      return;
    const rows = [...result.items, ...result.diaries],
      people = result.people || {};
    const asked = [
      q.get("query").trim(),
      q.get("person") && "QQ " + q.get("person"),
      q.get(sourceParam) && conversationLabel(q.get(sourceParam)),
    ]
      .filter(Boolean)
      .join(" · ");
    const head = $("#memory-results-head");
    if (head)
      head.textContent = `${asked ? `“${asked}”的` : "最近的"}${memoryTypeNames[q.get("type")] || "记录"} · ${rows.length}${result.nextCursor ? "+" : ""} 条`;
    const node = $("#memory-results");
    node.className = "";
    // Each record keeps one shape: title and origin, three lines of the
    // body (the reader has the rest), then where, who and when.
    node.innerHTML =
      rows
        .map(
          (r) =>
            `<article class="record mem-record"><div class="mem-head"><strong title="${esc(r.title || r.type)}">${esc(r.title || r.type)}</strong>${tag(r.origin)}</div><p class="mem-body" title="${esc(r.body)}">${esc(r.recallNotice || "")}${esc(r.body)}${r.bodyTruncated ? "…" : ""}</p><div class="mem-foot"><small>${esc(r.conversation || "个人日记")}${r.senderId ? ` · ${memorySpeaker(r.senderId, r.senderName, people)}` : ""} · ${esc(r.occurredAt || r.updatedAt)}</small> <button type="button" data-read="${esc(r.id)}"${r.bodyTruncated ? ' title="这里是摘要，可打开阅读全文"' : ""}>${r.type === "diary" ? "阅读全文" : "展开原文"}</button></div>${sceneMarkup(r.scene, people)}</article>`,
        )
        .join("") ||
      `<p class="empty">${asked || q.get("type") !== "all" ? "没有匹配记录。" : "这个角色还没有经历和日记。"}</p>`;
    node
      .querySelectorAll("[data-read]")
      .forEach((b) => (b.onclick = () => readMemory(b.dataset.read)));
    node
      .querySelectorAll("[data-context]")
      .forEach(
        (b) =>
          (b.onclick = () => readConversation({ aroundId: b.dataset.context })),
      );
    node
      .querySelectorAll("[data-related]")
      .forEach((b) => (b.onclick = () => readRelated(b.dataset.related)));
    // The card opens under the role searched, not the one selected above.
    bindPersonCards(node, agentId);
    const previous = $("#memory-prev"),
      next = $("#memory-next");
    previous.disabled = index === 0;
    next.disabled = !result.nextCursor;
    $("#memory-page-number").textContent = `第 ${index + 1} 页`;
    const saved = {
      agentId,
      tab,
      query: q.get("query"),
      person: q.get("person") || "",
      source: $("#memory-source").value,
      manual: $("#memory-source-manual").value,
      size,
      pages,
      index,
    };
    if (globalThis.history)
      history.replaceState({ ...history.state, memoryList: saved }, "");
    // A changed search starts with a fresh cursor, even if a paging button was pressed.
    const move = (newPages, i) => {
      if (
        $("#memory-query").value !== saved.query ||
        $("#memory-person").value !== saved.person ||
        memorySource() !== (q.get(sourceParam) || "")
      )
        return searchMemory();
      return searchMemory(newPages, i);
    };
    previous.onclick = () => move(pages, index - 1);
    next.onclick = () =>
      move([...pages.slice(0, index + 1), result.nextCursor], index + 1);
  });
}
let memoryReaderRequest = 0;
async function readMemory(id, options = {}) {
  let request = ++memoryReaderRequest;
  const agentId = options.agentId || $("#memory-agent").value;
  await action(async () => {
    const query = new URLSearchParams({ agentId, id });
    if (options.revision !== undefined) query.set("revision", options.revision);
    const r = await api("/api/memory/view?" + query);
    if (request !== memoryReaderRequest) return;
    const recordPage = r.type === "diary" ? "diary" : "memory";
    if (tab !== recordPage || roleId !== agentId) {
      roleId = agentId;
      tab = recordPage;
      if (editing?.type === "read") editing = null;
      render();
      request = ++memoryReaderRequest;
    }
    const reader = { type: "read", agentId };
    editing = reader;
    $("#edit-title").textContent = r.title || "经历原文";
    $("#edit-fields").innerHTML =
      `<article class="memory-reader"><p class="hint" id="memory-reader-meta"></p><div class="card-actions" id="memory-version-controls"><button type="button" id="memory-previous-version">上一版本</button><span id="memory-reader-version"></span><button type="button" id="memory-next-version">下一版本</button></div><div class="memory-reader-body" id="memory-reader-body"></div><p class="hint" id="memory-read-progress" aria-live="polite"></p><button type="button" id="memory-read-more">继续阅读</button></article>`;
    const author = config.agents.find((a) => a.id === agentId)?.name || agentId;
    const time = r.writtenAt || r.occurredAt || r.updatedAt;
    $("#memory-reader-meta").textContent = [
      author,
      r.type === "diary" ? "个人日记" : r.conversation,
      r.senderName || r.senderId,
      time ? new Date(time).toLocaleString() : "",
    ]
      .filter(Boolean)
      .join(" · ");
    $("#memory-reader-body").textContent = (r.recallNotice || "") + r.body;
    // A voice message's machine transcript is its own record, shown beside it.
    if (r.notice) $("#memory-reader-meta").textContent += " · " + r.notice;
    if (r.voiceTranscript?.text) {
      const transcript = document.createElement("p");
      transcript.className = "hint";
      transcript.textContent = `语音转写（机器识别，可能有误）：${r.voiceTranscript.text}`;
      $("#memory-reader-body").after(transcript);
    }
    const versions = $("#memory-version-controls");
    versions.hidden = r.type !== "diary";
    if (r.type === "diary") {
      $("#memory-reader-version").textContent =
        `版本 ${r.revision} / ${r.latestRevision}`;
      $("#memory-previous-version").disabled = r.revision <= 1;
      $("#memory-next-version").disabled = r.revision >= r.latestRevision;
      $("#memory-previous-version").onclick = () =>
        readMemory(id, { agentId, revision: r.revision - 1 });
      $("#memory-next-version").onclick = () =>
        readMemory(id, { agentId, revision: r.revision + 1 });
      // Keep every continuation on the version that was initially displayed.
      query.set("revision", r.revision);
    }
    const more = $("#memory-read-more");
    let nextOffset = r.nextOffset,
      loading = false;
    const progress = () => {
      more.hidden = nextOffset === null;
      $("#memory-read-progress").textContent =
        nextOffset === null
          ? "正文已全部显示"
          : "下方还有正文，继续阅读会保留已显示的内容。";
    };
    progress();
    more.onclick = () =>
      action(async () => {
        if (loading || nextOffset === null) return;
        loading = true;
        more.disabled = true;
        try {
          query.set("offset", nextOffset);
          const page = await api("/api/memory/view?" + query);
          if (request !== memoryReaderRequest || editing !== reader) return;
          $("#memory-reader-body").textContent += page.body;
          nextOffset = page.nextOffset;
          progress();
        } finally {
          loading = false;
          more.disabled = false;
        }
      });
    $("#edit-form footer").hidden = true;
    if (!$("#editor").open) $("#editor").showModal();
  });
}
$("#editor").addEventListener("close", () => {
  memoryReaderRequest++;
  $("#edit-form footer").hidden = false;
});
function download(value, name) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}
// A restored login can render a deep link before its deferred page script runs.
if (token)
  document.addEventListener("DOMContentLoaded", () => action(enter), {
    once: true,
  });
setInterval(() => {
  if (config && tab === "atlas") loadHome();
  if (
    config &&
    ["overview", "agents", "links"].includes(tab) &&
    !$("#editor").open
  )
    action(async () => {
      status = await api("/api/status");
      // Re-rendering replaces #content; never discard what the user is typing.
      const focused = document.activeElement;
      if (
        focused?.matches?.("input, textarea, select") &&
        $("#content").contains(focused)
      ) {
        renderGlobalPauseControl();
        if (tab === "overview" && $("#recent-errors"))
          $("#recent-errors").innerHTML = recentErrorsMarkup(errorFilter);
      } else render();
    });
}, 5000);

function qzoneApprovalMarkup(posts) {
  return posts
    .map(
      (r) =>
        `<div class="record"><strong>${esc(find("agents", r.agentId)?.name)} · 待发布说说</strong><p>账号 ${esc(r.accountId)} · 所有人可见</p><pre style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(r.content)}</pre><p>涉及 ${r.sources.length} 条来源；批准只发布以上原文。有效期至 ${esc(new Date(r.expiresAt).toLocaleString())}。</p>${r.status === "submitting" ? "<p>正在发布，请勿重复提交；结果以发送账本为准。</p>" : `<button data-do="qzone-approve" data-id="${esc(r.approvalId)}">批准并发布这条说说</button> <button data-do="qzone-cancel" data-id="${esc(r.approvalId)}">取消申请</button>`}</div>`,
    )
    .join("");
}
