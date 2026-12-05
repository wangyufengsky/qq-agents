import { element, panel, updateRows } from "./astral-map.mjs";
import { homeRequestSignal } from "./projection-poll.mjs";

const pageSize = 50;
const pollInterval = 2750;
const statusLabels = {
  busy: "忙碌",
  paused: "暂停",
  resting: "休息",
  sleeping: "睡眠",
};

export function createAstralAdminChat({
  credential,
  hideAccess,
  markSeen,
  openDrawer,
  residentName,
}) {
  const places = new Map();

  async function request(url, { body, etag, signal } = {}) {
    const token = credential();
    if (!token) throw Error("HOME_VIEW_EXPIRED");
    const response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "x-admin-token": token,
        ...(body !== undefined && { "content-type": "application/json" }),
        ...(etag && { "if-none-match": etag }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: homeRequestSignal(signal),
      cache: "no-store",
    });
    if (signal?.aborted || credential() !== token)
      throw Error("HOME_VIEW_EXPIRED");
    if (response.status === 401) hideAccess();
    if (response.status === 304) return {};
    const value = await response.json();
    if (!response.ok) {
      const error = Error(value.error);
      error.status = response.status;
      throw error;
    }
    return { value, etag: response.headers.get("etag") };
  }

  function notify(state) {
    for (const update of state.views) update();
  }

  async function poll(state, immediate = false) {
    if (document.hidden || state.controller.signal.aborted) return;
    if (state.running) {
      state.again ||= immediate;
      return;
    }
    clearTimeout(state.timer);
    state.running = true;
    try {
      do {
        const after = state.loaded
          ? (state.rows.at(-1)?.eventSeq ?? 0)
          : undefined;
        const query = new URLSearchParams({
          placeId: state.placeId,
          limit: pageSize,
        });
        if (after !== undefined) query.set("after", after);
        const { value, etag } = await request(
          "/api/gaia/chats/messages?" + query,
          {
            signal: state.controller.signal,
            etag:
              state.validator?.after === after
                ? state.validator?.etag
                : undefined,
          },
        );
        if (state.controller.signal.aborted) break;
        if (!value) {
          if (state.error) {
            state.error = "";
            notify(state);
          }
          break;
        }
        if (value.worldId !== state.worldId) throw Error("HOME_VIEW_EXPIRED");
        state.validator = { after, etag };
        state.residents = value.residents;
        state.latestSeq = value.latestSeq;
        if (!state.loaded)
          state.moreHistory = value.messages.length === pageSize;
        state.loaded = true;
        if (value.messages.length)
          state.rows = [...state.rows, ...value.messages];
        state.error = "";
        notify(state);
        if (
          value.messages.length < pageSize ||
          state.rows.at(-1).eventSeq >= value.latestSeq
        )
          break;
      } while (!document.hidden && !state.controller.signal.aborted);
    } catch (error) {
      if (!state.controller.signal.aborted) {
        state.error = "暂时无法读取现场对话。";
        if (
          [401, 403, 410].includes(error.status) ||
          error.message === "HOME_VIEW_EXPIRED"
        ) {
          state.rows = [];
          state.residents = [];
          state.loaded = false;
          state.validator = undefined;
          state.latestSeq = 0;
          state.moreHistory = false;
        }
        notify(state);
      }
    } finally {
      state.running = false;
      if (!state.controller.signal.aborted && !document.hidden) {
        const wait = state.again ? 0 : pollInterval;
        state.again = false;
        state.timer = setTimeout(() => poll(state), wait);
      }
    }
  }

  async function older(state) {
    if (state.loadingOlder || !state.moreHistory) return;
    state.loadingOlder = true;
    notify(state);
    try {
      const query = new URLSearchParams({
        placeId: state.placeId,
        before: state.rows[0].eventSeq,
        limit: pageSize,
      });
      const { value } = await request("/api/gaia/chats/messages?" + query, {
        signal: state.controller.signal,
      });
      if (value.worldId !== state.worldId) return;
      state.moreHistory = value.messages.length === pageSize;
      state.rows = [...value.messages, ...state.rows];
      state.error = "";
    } catch {
      state.error = "暂时无法读取更早的消息。";
    } finally {
      state.loadingOlder = false;
      notify(state);
    }
  }

  function mount(root, { placeId, worldId, title, sidebar = false, visible }) {
    const key = JSON.stringify([worldId, placeId]);
    const storageKey = "astral-chat-joined:" + key;
    let state = places.get(key);
    if (!state) {
      state = {
        placeId,
        worldId,
        joined: sessionStorage.getItem(storageKey) === "yes",
        rows: [],
        residents: [],
        views: new Set(),
        controller: new AbortController(),
      };
      places.set(key, state);
    }
    const chat = panel(title);
    chat.classList.add("astral-chat");
    chat.dataset.chatPlace = placeId;
    const actions = element("div", { class: "astral-actions" });
    const toggle = element("button", { type: "button" });
    const earlier = element("button", { type: "button" }, "加载更早消息");
    const people = element("ul", {
      class: "astral-chat-chips",
      "aria-label": "在场居民",
    });
    const list = element("ol", {
      class: "astral-list astral-chat-flow",
      "aria-label": "现场消息",
      tabindex: "0",
    });
    const status = element("p", { role: "status" });
    const form = element("form", { class: "astral-chat-compose" });
    const chips = element("div", {
      class: "astral-chat-chips",
      "aria-label": "点名居民",
    });
    const input = element("textarea", {
      "aria-label": "管理员发言",
      maxlength: "4000",
      required: "",
      rows: "2",
      placeholder: "对在场居民说…",
    });
    const send = element("button", { type: "submit" }, "发言");
    const sendStatus = element("p", { role: "status" });
    form.append(chips, input, send, sendStatus);
    actions.append(toggle);
    if (sidebar) {
      const expand = element("button", { type: "button" }, "在世界对话打开");
      expand.onclick = () => openDrawer(placeId);
      actions.append(expand);
    }
    chat.append(people, earlier, list, status, actions, form);
    root.append(chat);

    const mentions = new Set();
    let requestId,
      renderedRows,
      renderedPeople,
      live = true;
    const edited = () => {
      requestId = undefined;
      sendStatus.textContent = "";
    };
    input.oninput = edited;
    earlier.onclick = () => older(state);
    function update() {
      if (!live) return;
      toggle.textContent = state.joined ? "退回旁观" : "加入对话";
      form.hidden = !state.joined;
      input.placeholder = state.residents.length
        ? "对在场居民说…"
        : "给这个地点留言…";
      earlier.hidden = !state.moreHistory;
      earlier.disabled = state.loadingOlder ?? false;
      status.textContent =
        state.error ||
        (state.loaded
          ? state.rows.length
            ? ""
            : "这里还没有消息。"
          : "正在读取现场对话…");
      if (renderedPeople !== state.residents) {
        renderedPeople = state.residents;
        people.replaceChildren(
          ...state.residents.map(({ name, status }) =>
            element(
              "li",
              {},
              statusLabels[status] ? name + " · " + statusLabels[status] : name,
            ),
          ),
        );
        const targets = new Map(
          state.residents.map(({ agentId, name }) => [agentId, name]),
        );
        for (const agentId of mentions)
          if (!targets.has(agentId))
            targets.set(agentId, residentName(agentId));
        chips.replaceChildren(
          ...[...targets].map(([agentId, name]) => {
            const chip = element(
              "button",
              { type: "button", "aria-pressed": String(mentions.has(agentId)) },
              "@" + name,
            );
            chip.disabled = send.disabled;
            chip.onclick = () => {
              if (mentions.has(agentId)) mentions.delete(agentId);
              else mentions.add(agentId);
              chip.setAttribute("aria-pressed", String(mentions.has(agentId)));
              edited();
            };
            return chip;
          }),
        );
      }
      if (renderedRows !== state.rows) {
        const distance = list.scrollHeight - list.scrollTop;
        const nearBottom = distance - list.clientHeight < 32;
        const prepended =
          renderedRows?.length &&
          state.rows[0]?.eventSeq < renderedRows[0].eventSeq;
        updateRows(
          list,
          state.rows.map((message) => ({
            key: String(message.eventSeq),
            message,
          })),
          ({ key, message }, row) => {
            if (row) return row;
            const item = element("li", { "data-key": key, "data-event": key });
            const name = message.speaker.administrator
              ? "管理员"
              : residentName(message.speaker.agentId);
            item.append(
              element("strong", {}, name),
              element("p", {}, message.text),
            );
            for (const attachment of message.attachments ?? [])
              item.append(element("small", {}, attachment.name));
            return item;
          },
        );
        if (prepended) list.scrollTop = list.scrollHeight - distance;
        else if (nearBottom) list.scrollTop = list.scrollHeight;
        renderedRows = state.rows;
      }
      if (!document.hidden && visible() && state.latestSeq)
        markSeen(placeId, state.rows.at(-1)?.eventSeq ?? 0);
    }
    toggle.onclick = () => {
      state.joined = !state.joined;
      sessionStorage.setItem(storageKey, state.joined ? "yes" : "no");
      notify(state);
      if (state.joined) input.focus();
    };
    form.onsubmit = async (event) => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text || send.disabled) return;
      send.disabled = true;
      input.readOnly = true;
      for (const chip of chips.children) chip.disabled = true;
      requestId ??= crypto.randomUUID();
      try {
        await request("/api/gaia/chats/send", {
          body: { requestId, placeId, text, mentions: [...mentions] },
        });
        if (live) {
          input.value = "";
          requestId = undefined;
          sendStatus.textContent = "已发表。";
        }
        void poll(state, true);
      } catch (error) {
        if (live)
          sendStatus.textContent =
            error.message === "SENSITIVE_OUTPUT_BLOCKED"
              ? "正文疑似包含凭据，请移除后再发送。"
              : "尚未确认发表，保留原文可重试同一次发言。";
      } finally {
        send.disabled = false;
        input.readOnly = false;
        for (const chip of chips.children) chip.disabled = false;
      }
    };
    state.views.add(update);
    update();
    if (!state.loaded) void poll(state);
    return () => {
      live = false;
      state.views.delete(update);
      chat.remove();
      if (!state.views.size && places.get(key) === state) {
        state.controller.abort();
        clearTimeout(state.timer);
        places.delete(key);
      }
    };
  }

  function clear() {
    for (const state of places.values()) {
      clearTimeout(state.timer);
      state.controller.abort();
    }
    places.clear();
  }
  document.addEventListener("visibilitychange", () => {
    for (const state of places.values()) {
      if (document.hidden) clearTimeout(state.timer);
      else void poll(state, true);
    }
  });
  return { mount, request, clear };
}
