import { catalog, paperAssetUrl } from "../home-preview/catalog.mjs";
import { element as el } from "./dom.mjs";

const states = {
  pending: "待主体决定",
  accepted: "已接受邀请",
  declined: "已拒绝",
  deferred: "稍后处理",
  cancelled: "已取消",
  active: "进行中",
  ended: "已结束",
  expired: "已到期",
  invalidated: "已失效",
  proposed: "等待双方同意",
  closed: "已关闭",
  interrupted: "已中断",
  committed: "已提交，未必已读",
  not_sent: "未发送",
  unknown: "结果待核对",
};
const fields = [
  ["durationMinutes", "每时段分钟数", 10, 1, 30],
  ["maxTurns", "每时段双方合计模型回合数", 12, 2, 24],
  ["maxMessagesPerTurn", "每回合最多消息条数", 3, 1, 3],
  ["invitationTtlHours", "邀请有效小时数", 48, 1, 168],
  ["visitTtlHours", "拜访有效小时数", 72, 1, 720],
  ["maxInvitationsPerDay", "每角色每日邀请次数", 5, 1, 100],
  ["maxMessagesPerVisitPerDay", "每拜访每角色每日成功消息条数", 20, 1, 200],
  ["cooldownHours", "拒绝或到期后冷却小时数", 24, 1, 168],
  ["retentionDays", "终态正文保留天数", 30, 1, 365],
];
export const socialBudgetFields = [
  ["maxInputTokensPerInference", "每次推理最多输入（token）", 2097152],
  ["maxOutputTokensPerInference", "每次推理最多输出（token，含推理）", 393216],
  ["maxTokensPerTurn", "每回合最多资源（token）", 100000000],
  ["maxTokensPerWindow", "每时段最多资源（token）", 1000000000],
  ["maxTokensPerDay", "每日最多资源（token，UTC日）", 1000000000],
  ["maxInferencesPerTurn", "每回合最多推理次数（次）", 32],
];
export function socialBudgetValues(mode, values) {
  if (mode === "unconfigured") return null;
  const budget = { unit: "tokens" };
  for (const [key, title, max] of socialBudgetFields) {
    const value = Number(values[key]);
    if (!Number.isSafeInteger(value) || value < 1 || value > max)
      throw Error(`${title}须填写1至${max}之间的整数。`);
    budget[key] = value;
  }
  if (
    budget.maxTokensPerTurn <
    budget.maxInputTokensPerInference + budget.maxOutputTokensPerInference
  )
    throw Error("每回合资源上限须不少于单次输入与输出上限之和。");
  if (
    budget.maxTokensPerWindow < budget.maxTokensPerTurn ||
    budget.maxTokensPerDay < budget.maxTokensPerTurn
  )
    throw Error("每时段和每日资源上限须不少于每回合上限。");
  return budget;
}
function button(text, action) {
  const node = el("button", "", text);
  node.type = "button";
  node.onclick = action;
  return node;
}
const time = (value) =>
  value ? new Date(value).toLocaleString("zh-CN") : "未设置";
const label = (state) => states[state] || "状态待核验";
const quantity = (value) => (value == null ? "待核对" : String(value));
export function socialResourceSummary(data, async = false) {
  const cap = (value) =>
    value === null ? "未设 token 硬上限" : `${quantity(value)} token`;
  const measured =
    data?.usageAvailable === false
      ? "后端未提供可信用量"
      : `${quantity(data?.used)}已用 / ${quantity(data?.reserved)}预留（token）`;
  return async
    ? `本拜访累计${measured}；每回合${cap(data?.limits?.perTurn)}，每日${cap(data?.limits?.perDay)}，累计值不与每日上限直接比较`
    : `${measured}；时段${cap(data?.limit)}`;
}

// Each view owns its generation and lease so unrelated scene polling cannot renew private text.
export function createSocialView({
  root,
  api,
  isActive,
  agentId,
  roomOwnerAgentId,
  presentation,
  onBack,
  onLatestVisible,
}) {
  const letters = presentation === "letters";
  if (letters) root.classList.add("social-letters");
  const letterTitle = (value) => {
    const counterpart =
      agentId && value.owner?.agentId !== agentId ? value.owner : value.visitor;
    return roomOwnerAgentId || agentId
      ? `与${counterpart?.name || "访客"}的往来`
      : `${value.owner?.name || "房主"}与${value.visitor?.name || "访客"}的往来`;
  };
  let generation = 0,
    expiryTimer,
    renewTimer,
    reading,
    renewal = 0,
    listCursor = null,
    closed = false;
  const alive = (id) => !closed && isActive() && id === generation;
  const latestObserver =
    onLatestVisible &&
    new IntersectionObserver(([entry]) => {
      if (
        entry.isIntersecting &&
        reading?.latestMarker === entry.target &&
        !document.hidden &&
        alive(reading.id) &&
        Date.now() < reading.expiresAt
      ) {
        onLatestVisible(reading.through);
        latestObserver.disconnect();
      }
    });
  function stopRenewal() {
    renewal++;
    clearTimeout(renewTimer);
  }
  function release() {
    latestObserver?.disconnect();
    stopRenewal();
    clearTimeout(expiryTimer);
    reading = undefined;
  }
  function clear(message) {
    generation++;
    release();
    root.replaceChildren(el("p", "social-notice", message));
    if (closed) return;
    if (onBack) root.append(button("返回往来列表", onBack));
    else if (letters) root.append(button("重新读取信件", render));
  }
  async function request(url, body) {
    const id = ++generation;
    release();
    root.replaceChildren(
      el("p", "social-notice", letters ? "正在取出信件…" : "正在核验往来权限…"),
    );
    try {
      const value = await api(url, body);
      if (!alive(id)) return null;
      return { value, id };
    } catch {
      if (alive(id))
        clear("无法确认往来权限或连接状态，已隐藏旧正文。请重新读取。");
      return null;
    }
  }
  function header(detail = false) {
    if (letters) {
      root.append(el("p", "letter-kicker", "往来信件"));
      if (!detail) root.append(button("刷新信件", render));
      return;
    }
    root.append(
      el(
        "p",
        "social-notice",
        "管理员可查看和管理往来；邀请、接受与发言由各角色主体自主决定。",
      ),
    );
    if (!onBack) root.append(button("重新读取往来", render));
  }
  function expire(current) {
    if (reading !== current || !alive(current.id)) return;
    stopRenewal();
    clearTimeout(expiryTimer);
    current.expiresAt = 0;
    root.replaceChildren(
      el("p", "social-notice", "正文授权已到期，正在重新核验。"),
    );
    if (!document.hidden) void detail(current.item, current.cursor);
  }
  function schedule(current) {
    clearTimeout(expiryTimer);
    clearTimeout(renewTimer);
    const remaining = current.expiresAt - Date.now();
    if (remaining <= 0) {
      expire(current);
      return;
    }
    expiryTimer = setTimeout(() => expire(current), remaining);
    if (!document.hidden)
      renewTimer = setTimeout(
        () => renew(current),
        Math.min(15_000, remaining / 2),
      );
  }
  async function renew(current) {
    if (reading !== current || !alive(current.id) || document.hidden) return;
    if (Date.now() >= current.expiresAt) return expire(current);
    const attempt = ++renewal;
    const active = () =>
      reading === current &&
      alive(current.id) &&
      !document.hidden &&
      renewal === attempt;
    try {
      const value = await api("/api/home-social/lease-renew", {
        kind: current.item.kind,
        id: current.item.id,
        auditId: current.auditId,
      });
      if (!active()) return;
      if (Date.now() >= current.expiresAt) return expire(current);
      if (
        value.pageVersion !== current.pageVersion ||
        value.policyRevision !== current.policyRevision ||
        (current.item.kind === "visit" &&
          (value.state !== current.state ||
            value.window?.revision !== current.window?.revision ||
            value.window?.state !== current.window?.state ||
            (!current.cursor &&
              !current.nextCursor &&
              value.latestSequence > current.latestSequence)))
      ) {
        root.replaceChildren();
        void detail(current.item, current.cursor);
        return;
      }
      current.expiresAt = value.lease.expiresAt;
      current.visitRevision = value.visitRevision;
      if (current.readNew)
        current.readNew.hidden = value.latestSequence <= current.through;
      schedule(current);
    } catch (error) {
      if (!active()) return;
      if (
        [401, 403, 410].includes(error.status) ||
        ["UNAUTHORIZED", "AUDIENCE_DENIED", "IDENTITY_DENIED"].includes(
          error.code ?? error.message,
        )
      )
        clear("正文无法继续核验，已清除。");
      // On a connection error, the original expiry still owns the display.
    }
  }
  function visibilityChanged() {
    root.style.visibility = document.hidden ? "hidden" : "";
    if (!reading || !alive(reading.id)) return;
    if (document.hidden) {
      latestObserver?.disconnect();
      stopRenewal();
    } else if (Date.now() >= reading.expiresAt) expire(reading);
    else {
      schedule(reading);
      if (reading.latestMarker) latestObserver.observe(reading.latestMarker);
    }
  }
  document.addEventListener("visibilitychange", visibilityChanged);
  visibilityChanged();

  async function detail(item, cursor = null, continueFrom = null) {
    const response = await request("/api/home-social/read", {
      kind: item.kind,
      id: item.id,
      limit: 30,
      ...(continueFrom ? { continueFrom } : cursor ? { cursor } : {}),
    });
    if (!response) return;
    const value = response.value;
    if (
      !Number.isFinite(value.lease?.expiresAt) ||
      value.lease.expiresAt <= Date.now()
    ) {
      clear("正文授权已到期，请重新读取。");
      return;
    }
    if (
      value.id !== item.id ||
      (item.kind === "visit" && !Array.isArray(value.messages))
    ) {
      clear("往来消息格式需要重新核验，已隐藏正文。");
      return;
    }
    reading = {
      item,
      cursor: value.pageCursor ?? cursor,
      id: response.id,
      expiresAt: value.lease.expiresAt,
      auditId: value.auditId,
      pageVersion: value.pageVersion,
      policyRevision: value.policyRevision,
      state: value.state,
      visitRevision: value.visitRevision,
      window: value.window,
      latestSequence: value.latestSequence,
      nextCursor: value.nextCursor,
      through: value.messages?.at(-1)?.sequence ?? 0,
    };
    schedule(reading);
    root.replaceChildren();
    header(true);
    root.append(
      button(letters ? "收起信纸" : "返回往来列表", async () => {
        if (onBack) return onBack();
        await render(letters ? listCursor : null);
        if (letters && alive(generation))
          root
            .querySelector(`[data-letter-id="${CSS.escape(item.id)}"]`)
            ?.focus();
      }),
    );
    const paper = letters ? el("article", "letter-paper") : root,
      metadata = letters ? el("details", "letter-metadata") : root;
    if (letters) {
      const heading = el("h3", "letter-title", letterTitle(value));
      heading.tabIndex = -1;
      paper.append(heading);
      metadata.append(el("summary", "", "往来详情与管理"));
      root.append(paper);
      heading.focus({ preventScroll: true });
    }
    metadata.append(el("h3", "", label(value.state)));
    if (value.purpose) metadata.append(el("p", "social-body", value.purpose));
    if (value.reason)
      metadata.append(el("p", "social-body", `可见理由：${value.reason}`));
    for (const [title, scope] of [
      ["申请范围", value.requestedScope],
      ["实际获准范围", value.effectiveScope],
    ])
      if (scope !== undefined)
        metadata.append(
          el(
            "p",
            "",
            `${title}：${Array.isArray(scope) ? scope.map((slot) => ({ layout: "布局", intro: "介绍", tagline: "门牌", "work-1": "作品1", "work-2": "作品2", "work-3": "作品3" })[slot] || "范围待核验").join("、") || "无房间访问" : "尚未获准房间访问"}`,
          ),
        );
    metadata.append(
      el(
        "p",
        "",
        `${item.kind === "invitation" ? "邀请" : "拜访"}截止：${time(value.expiresAt)} · 房间授权截止：${time(value.grantExpiresAt)}`,
      ),
    );
    if (value.window) {
      metadata.append(
        el("h4", "", "交流时段"),
        el(
          "p",
          "",
          `${label(value.window.state)} · 截止 ${time(value.window.deadline)}`,
        ),
      );
      if (value.window.effectiveLimits) {
        const limits = value.window.effectiveLimits;
        metadata.append(
          el(
            "p",
            "",
            `实际条款：${quantity(limits.durationMinutes)}分钟 · 双方合计${quantity(limits.maxTurns)}回合 · 每回合${quantity(limits.maxMessagesPerTurn)}条`,
          ),
        );
      }
      if (value.window.closeReason)
        metadata.append(el("p", "", `关闭原因：${value.window.closeReason}`));
    }
    if (value.usage) {
      const usage = value.usage;
      const list = el("dl", "social-usage");
      for (const [title, data] of [
        ["本时段模型回合", usage.windowTurns],
        ["时段模型资源", usage.windowResources],
        ["异步运行资源", usage.asyncResources],
        ["每日成功消息", usage.dailyMessages],
      ]) {
        let summary;
        if (title === "每日成功消息")
          summary = `${quantity(data?.committed)} 已提交 / ${quantity(data?.limit)} 双方合计上限`;
        else if (title === "异步运行资源" || title === "时段模型资源")
          summary = socialResourceSummary(data, title === "异步运行资源");
        else
          summary = `${quantity(data?.used)} 已用 / ${quantity(data?.reserved)} 预留 / ${quantity(data?.limit)} 上限${data?.unit ? `（${data.unit}）` : ""}`;
        list.append(el("dt", "", title), el("dd", "", summary));
      }
      metadata.append(list);
      for (const daily of usage.dailyMessages?.byParticipant || []) {
        const participant = [value.owner, value.visitor].find(
          (identity) =>
            identity?.identityGeneration === daily.identityGeneration,
        );
        metadata.append(
          el(
            "p",
            "",
            `${participant?.name || "参与者"}：每日${quantity(daily.committed)} / ${quantity(daily.limit)}条成功消息`,
          ),
        );
      }
      if (usage.dailyMessages?.resetsAt)
        metadata.append(
          el(
            "small",
            "",
            `每日额度重置：${time(usage.dailyMessages.resetsAt)}（按UTC日）`,
          ),
        );
    }
    const messages = el("section", "social-messages");
    messages.setAttribute("aria-label", "真实往来消息");
    if (!value.messages?.length)
      messages.append(el("p", "", "尚无可显示的往来消息。"));
    for (const message of value.messages || []) {
      const row = el("article", "social-message");
      row.append(
        el("h4", "", message.author?.name || "作者待核验"),
        el("small", "", time(message.committedAt)),
        el(
          "p",
          "social-body",
          message.state === "hidden"
            ? "正文已由管理员隐藏。"
            : message.state === "retracted"
              ? "作者已撤回正文。"
              : message.state === "expired"
                ? "正文保留期已结束。"
                : message.body || "",
        ),
      );
      if (
        value.permittedActions?.includes("hide-message") &&
        message.state === "committed"
      ) {
        const control = button("隐藏这条消息（管理操作）", () =>
          moderate(
            "hide-message",
            message.messageId,
            message.messageRevision,
            value,
            item,
          ),
        );
        if (letters) {
          const menu = el("details", "letter-message-menu");
          menu.append(el("summary", "", "管理"), control);
          row.append(menu);
        } else row.append(control);
      }
      messages.append(row);
    }
    paper.append(messages);
    if (
      latestObserver &&
      reading.through &&
      reading.through === value.latestSequence
    ) {
      reading.latestMarker = el("div", "astral-chat-latest");
      messages.append(reading.latestMarker);
      if (!document.hidden) latestObserver.observe(reading.latestMarker);
    }
    if (value.nextCursor)
      paper.append(
        button(letters ? "继续读下一页" : "下一页消息（重新核验权限）", () =>
          detail(item, value.nextCursor),
        ),
      );
    if (reading.cursor) {
      if (!value.nextCursor) {
        const current = reading;
        current.readNew = button("读取新消息", () => {
          if (reading !== current || !alive(current.id) || document.hidden)
            return;
          if (Date.now() >= current.expiresAt) return expire(current);
          void detail(item, current.cursor, current.auditId);
        });
        current.readNew.hidden = value.latestSequence <= current.through;
        paper.append(current.readNew);
      }
      paper.append(button("从首条重新读取", () => detail(item)));
    }
    for (const receipt of value.operations || [])
      metadata.append(
        el(
          "p",
          "social-receipt",
          `${receipt.requestId}：${label(receipt.status)}`,
        ),
      );
    for (const [action, text, target, revision] of [
      [
        "close-window",
        "关闭交流时段（管理操作）",
        value.window?.id,
        value.window?.revision,
      ],
      ["terminate-visit", "终止拜访（管理操作）", value.id, value.revision],
    ])
      if (target && value.permittedActions?.includes(action))
        metadata.append(
          button(text, () => moderate(action, target, revision, value, item)),
        );
    if (letters) paper.append(metadata);
  }
  async function moderate(action, targetId, expectedRevision, value, item) {
    if (!confirm("此操作会立即收回相关互动权限。继续管理操作吗？")) return;
    const { cursor, visitRevision } = reading;
    const response = await request("/api/home-social/moderate", {
      action,
      targetId,
      expectedRevision:
        action === "terminate-visit" ? visitRevision : expectedRevision,
      policyRevision: value.policyRevision,
      requestId: crypto.randomUUID(),
    });
    if (response) await detail(item, cursor);
  }
  async function settings() {
    const response = await request("/api/config");
    if (!response) return;
    const loaded = response.value,
      draft = structuredClone(loaded.config),
      policy = draft.homeSocial || {};
    root.replaceChildren();
    header();
    const form = el("form", "social-settings");
    const status = el("p", "social-notice");
    status.setAttribute("role", "status");
    for (const [key, title] of [
      ["enabled", "启用实例社交"],
      ["exchangeEnabled", "启用双方同意的受控交流"],
    ]) {
      const input = document.createElement("input");
      input.type = "checkbox";
      input.name = key;
      input.checked = policy[key] === true;
      const row = el("label", "", title);
      row.prepend(input);
      form.append(row);
    }
    for (const [key, title, initial, min, max] of fields) {
      const row = el("label", "", title),
        input = document.createElement("input");
      input.type = "number";
      input.name = key;
      input.value = policy[key] ?? initial;
      input.min = min;
      input.max = max;
      input.step = "1";
      input.required = true;
      row.append(input);
      form.append(row);
    }
    const budgetLabel = el("label", "", "模型资源预算"),
      budgetMode = document.createElement("select");
    budgetMode.name = "budgetMode";
    for (const [value, title] of [
      ["unconfigured", "按回合运行（不设 token 硬上限）"],
      ["configured", "可选：配置 token 硬预算"],
    ]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = title;
      budgetMode.append(option);
    }
    budgetMode.value = policy.resourceBudget ? "configured" : "unconfigured";
    budgetLabel.append(budgetMode);
    form.append(budgetLabel);
    const budgetGroup = el("fieldset", "social-budget");
    budgetGroup.append(el("legend", "", "可选模型资源硬上限"));
    for (const [key, title, max] of socialBudgetFields) {
      const row = el("label", "", title),
        input = document.createElement("input");
      input.type = "number";
      input.name = key;
      input.min = "1";
      input.max = String(max);
      input.step = "1";
      input.value = policy.resourceBudget?.[key] ?? "";
      row.append(input);
      budgetGroup.append(row);
    }
    const toggleBudget = () => {
      budgetGroup.hidden = budgetMode.value !== "configured";
      for (const input of budgetGroup.querySelectorAll("input")) {
        input.disabled = budgetGroup.hidden;
        input.required = !budgetGroup.hidden;
      }
    };
    budgetMode.onchange = toggleBudget;
    toggleBudget();
    form.append(budgetGroup);
    form.append(
      el(
        "p",
        "social-notice",
        "DSH、Codex、Antigravity 可使用现有后端按回合运行，无需填写 token 预算或选择社交 profile；DSH 须使用 qq-unified preset。可选硬预算仍仅支持官方 OpenAI gpt-4.1-mini-2025-04-14 配置；每次推理预留 1,047,576 输入 token 加输出上限，结果未知时保留预留。保存不会替换模型、服务地址或凭据。",
      ),
    );
    form.append(
      el(
        "p",
        "social-notice",
        "默认双方合计 12 回合，一方运行一次计 1 回合。同一时段各自接着自己的会话聊；退出、暂停或到期就结束。保存设置不会自动开启角色参与。",
      ),
    );
    const submit = document.createElement("button");
    submit.type = "submit";
    submit.textContent = "保存实例设置";
    form.append(submit, status);
    root.append(form, button("放弃草稿并重新读取设置", settings));
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      let resourceBudget;
      try {
        resourceBudget = socialBudgetValues(
          budgetMode.value,
          Object.fromEntries(new FormData(form)),
        );
      } catch (error) {
        status.textContent = error.message;
        return;
      }
      const values = new FormData(form);
      draft.homeSocial = {
        ...policy,
        enabled: values.has("enabled"),
        exchangeEnabled: values.has("exchangeEnabled"),
        resourceBudget,
      };
      for (const [key] of fields)
        draft.homeSocial[key] = Number(values.get(key));
      const id = generation;
      submit.disabled = true;
      try {
        const saved = await api(
          "/api/config",
          { config: draft, revision: loaded.revision },
          "PUT",
        );
        if (!alive(id)) return;
        loaded.revision = saved.revision;
        status.textContent = "实例设置已保存；角色仍需自主同意。";
      } catch (error) {
        if (alive(id))
          status.textContent =
            error.code === "CONFIG_CONFLICT"
              ? "配置已有新版本，草稿已保留。请重新读取并核对后再保存。"
              : ["CONFIG_SCHEMA_INVALID", "INVALID_REQUEST"].includes(
                    error.code,
                  )
                ? "服务端拒绝配置：请核对整数范围、可选预算与后端能力。草稿已保留。"
                : "设置未保存，草稿已保留。请核对配置与可选资源预算。";
      } finally {
        if (alive(id)) submit.disabled = false;
      }
    };
  }
  async function render(cursor = null) {
    if (typeof cursor !== "string") cursor = null;
    const query = new URLSearchParams();
    if (agentId) query.set("agentId", agentId);
    if (roomOwnerAgentId) query.set("roomOwnerAgentId", roomOwnerAgentId);
    if (letters) query.set("kind", "visit");
    if (cursor) query.set("cursor", cursor);
    const response = await request(
      "/api/home-social/overview" + (query.size ? "?" + query : ""),
    );
    if (!response) return;
    if (!Array.isArray(response.value.items)) {
      clear("往来列表格式需要重新核验。");
      return;
    }
    listCursor = cursor;
    root.replaceChildren();
    header();
    const list = el(
      letters ? "ol" : "section",
      letters ? "letter-list" : "social-list",
    );
    list.setAttribute("aria-label", letters ? "往来信件" : "往来记录");
    const items = letters
      ? response.value.items.filter((item) => item.kind === "visit")
      : response.value.items;
    for (const item of items) {
      if (letters) {
        const row = el("li"),
          envelope = button("", () => detail(item)),
          art = el("img"),
          address = el("span", "letter-address");
        envelope.className = "letter-envelope";
        envelope.dataset.letterId = item.id;
        envelope.setAttribute("aria-label", `展开${letterTitle(item)}`);
        art.src = paperAssetUrl(catalog.envelope);
        art.alt = "";
        art.loading = "lazy";
        art.decoding = "async";
        art.width = catalog.envelope.width;
        art.height = catalog.envelope.height;
        art.draggable = false;
        const title = el("strong", "", letterTitle(item));
        title.title = title.textContent;
        address.append(
          title,
          el("small", "", `${label(item.state)} · ${time(item.startedAt)}`),
        );
        envelope.append(art, address, el("span", "letter-open", "展开信纸 →"));
        row.append(envelope);
        list.append(row);
        continue;
      }
      const row = el("article", "social-row");
      row.append(
        el(
          "h3",
          "",
          `${item.owner?.name || "房主"} · ${item.visitor?.name || "访客"}`,
        ),
        el("p", "", `${label(item.state)} · 到期 ${time(item.expiresAt)}`),
        button("核验权限并查看详情", () => detail(item)),
      );
      list.append(row);
    }
    if (!items.length)
      list.append(
        el(
          letters ? "li" : "p",
          "social-notice",
          letters ? "信封里还没有来信。" : "尚无可显示的往来记录。",
        ),
      );
    root.append(list);
    if (response.value.nextCursor)
      root.append(
        button(letters ? "下一页信件" : "下一页往来", () =>
          render(response.value.nextCursor),
        ),
      );
    if (cursor)
      root.append(
        button(letters ? "返回第一页信件" : "返回第一页往来", () => render()),
      );
    if (letters) return;
    const fold = el("details", "social-settings-fold");
    fold.append(
      el("summary", "", "实例社交设置"),
      button("读取当前设置", settings),
    );
    root.append(fold);
  }
  return {
    render,
    detail,
    close() {
      closed = true;
      document.removeEventListener("visibilitychange", visibilityChanged);
      root.style.visibility = "";
      clear("往来面板已关闭。");
      root.replaceChildren();
      root.classList.remove("social-letters");
    },
  };
}
