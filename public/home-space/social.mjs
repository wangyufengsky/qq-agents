import { catalog, paperAssetUrl } from "../home-preview/catalog.mjs";
import { element as el } from "./dom.mjs";

function button(text, action) {
  const node = el("button", "", text);
  node.type = "button";
  node.onclick = action;
  return node;
}
const time = (value) =>
  value ? new Date(value).toLocaleString("zh-CN") : "未设置";
// Each view owns its generation and lease so unrelated scene polling cannot renew private text.
export function createSocialView({ root, api, isActive, agentId }) {
  root.classList.add("social-letters");
  const letterTitle = (value) =>
    "与" +
    ((value.owner?.agentId !== agentId ? value.owner : value.visitor)?.name ||
      "访客") +
    "的往来";
  let generation = 0,
    expiryTimer,
    renewTimer,
    reading,
    renewal = 0,
    listCursor = null,
    closed = false;
  const alive = (id) => !closed && isActive() && id === generation;
  function stopRenewal() {
    renewal++;
    clearTimeout(renewTimer);
  }
  function release() {
    stopRenewal();
    clearTimeout(expiryTimer);
    reading = undefined;
  }
  function clear(message) {
    generation++;
    release();
    root.replaceChildren(el("p", "social-notice", message));
    root.append(button("重新读取信件", render));
  }
  async function request(url, body) {
    const id = ++generation;
    release();
    root.replaceChildren(el("p", "social-notice", "正在取出信件…"));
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
        value.policyRevision !== current.policyRevision
      ) {
        root.replaceChildren();
        void detail(current.item, current.cursor);
        return;
      }
      current.expiresAt = value.lease.expiresAt;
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
    if (document.hidden) stopRenewal();
    else if (Date.now() >= reading.expiresAt) expire(reading);
    else schedule(reading);
  }
  document.addEventListener("visibilitychange", visibilityChanged);
  visibilityChanged();

  async function detail(item, cursor = null) {
    const response = await request("/api/home-social/read", {
      kind: "visit",
      id: item.id,
      limit: 30,
      ...(cursor && { cursor }),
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
    if (value.id !== item.id || !Array.isArray(value.messages)) {
      clear("往来消息格式需要重新核验，已隐藏正文。");
      return;
    }
    reading = {
      item,
      cursor,
      id: response.id,
      expiresAt: value.lease.expiresAt,
      auditId: value.auditId,
      pageVersion: value.pageVersion,
      policyRevision: value.policyRevision,
    };
    schedule(reading);
    root.replaceChildren();
    root.append(
      button("收起信纸", async () => {
        await render(listCursor);
        if (alive(generation))
          root
            .querySelector(`[data-letter-id="${CSS.escape(item.id)}"]`)
            ?.focus();
      }),
    );
    const paper = el("article", "letter-paper");
    const metadata = el("details", "letter-metadata");
    const heading = el("h3", "letter-title", letterTitle(value));
    heading.tabIndex = -1;
    paper.append(heading);
    metadata.append(el("summary", "", "归档详情"));
    root.append(paper);
    heading.focus({ preventScroll: true });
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
        `拜访原截止：${time(value.expiresAt)} · 房间授权截止：${time(value.grantExpiresAt)}`,
      ),
    );
    if (value.window) {
      metadata.append(
        el("h4", "", "交流时段"),
        el("p", "", "已归档 · 原截止 " + time(value.window.deadline)),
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
      messages.append(row);
    }
    paper.append(messages);
    if (value.nextCursor)
      paper.append(
        button("继续读下一页", () => detail(item, value.nextCursor)),
      );
    if (cursor) paper.append(button("从首条重新读取", () => detail(item)));
    paper.append(metadata);
  }
  async function render(cursor = null) {
    if (typeof cursor !== "string") cursor = null;
    const query = new URLSearchParams();
    if (agentId) query.set("agentId", agentId);
    query.set("kind", "visit");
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
    root.append(button("刷新信件", render));
    const list = el("ol", "letter-list");
    list.setAttribute("aria-label", "往来信件");
    const { items, nextCursor } = response.value;
    for (const item of items) {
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
        el("small", "", `已归档 · ${time(item.startedAt)}`),
      );
      envelope.append(art, address, el("span", "letter-open", "展开信纸 →"));
      row.append(envelope);
      list.append(row);
    }
    if (!items.length)
      list.append(el("li", "social-notice", "信封里还没有来信。"));
    root.append(list);
    if (nextCursor) root.append(button("下一页信件", () => render(nextCursor)));
    if (cursor) root.append(button("返回第一页信件", () => render()));
  }
  return {
    render,
    close() {
      closed = true;
      document.removeEventListener("visibilitychange", visibilityChanged);
      root.style.visibility = "";
      release();
      root.replaceChildren();
      root.classList.remove("social-letters");
    },
  };
}
