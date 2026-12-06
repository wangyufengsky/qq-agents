import { element, updateRows } from "./astral-map.mjs";
import { renderAstralResident } from "./astral-pet.mjs";
import { atlasHref } from "./home-router.mjs";
import { homeRequestSignal } from "./projection-poll.mjs";

const pageSize = 50;
const pollInterval = 2750;
const timestamp = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "short",
  timeStyle: "short",
});

export function chatTime(ms) {
  const date = new Date(ms);
  return element(
    "time",
    { datetime: date.toISOString() },
    timestamp.format(date),
  );
}

export function chatAvatar(name, art, icon) {
  const avatar = element("span", {
    class: "astral-chat-avatar",
    "aria-hidden": "true",
  });
  if (art) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "-21 -42 42 42");
    svg.append(renderAstralResident({ name, art }, { preview: true }));
    avatar.append(svg);
  } else avatar.textContent = icon ?? Array.from(name)[0];
  return avatar;
}

export function doorLabel({ mode, online, pending }) {
  return [
    { off: "关闭", welcome: "欢迎敲门", always: "随时欢迎", busy: "勿扰" }[
      mode
    ],
    online ? "桌面在线" : "桌面离线",
    pending ? pending + " 位居民正在敲门" : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

export function createAstralAdminChat({
  credential,
  hideAccess,
  readResident,
  onLatest,
  markSeen,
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
    if (signal?.aborted || credential() !== token)
      throw Error("HOME_VIEW_EXPIRED");
    if (!response.ok) {
      const error = Error(value.error);
      error.status = response.status;
      throw error;
    }
    return { value, etag: response.headers.get("etag") };
  }

  function stateFor(worldId, placeId) {
    const key = JSON.stringify([worldId, placeId]);
    if (!places.has(key))
      places.set(key, {
        placeId,
        worldId,
        draft: "",
        mentions: new Set(),
        rows: [],
        residents: [],
        views: new Set(),
      });
    return places.get(key);
  }

  function notify(state) {
    for (const update of state.views) update();
  }

  async function poll(state, immediate = false) {
    const current = state.poll;
    if (document.hidden || !current) return;
    const { signal } = current.controller;
    if (current.running) {
      current.again ||= immediate;
      return;
    }
    clearTimeout(current.timer);
    current.running = true;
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
            signal,
            etag:
              state.validator?.after === after
                ? state.validator?.etag
                : undefined,
          },
        );
        if (signal.aborted) break;
        state.error = "";
        if (!value) {
          notify(state);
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
        onLatest(state.placeId, value.latestSeq);
        notify(state);
        if (
          value.messages.length < pageSize ||
          state.rows.at(-1).eventSeq >= value.latestSeq
        )
          break;
      } while (!document.hidden && !signal.aborted);
    } catch (error) {
      if (!signal.aborted) {
        state.error = "暂时无法读取现场对话。";
        if (
          [401, 403, 410].includes(error.status) ||
          error.message === "HOME_VIEW_EXPIRED"
        ) {
          Object.assign(state, {
            rows: [],
            residents: [],
            loaded: false,
            validator: undefined,
            latestSeq: 0,
            moreHistory: false,
          });
        }
        notify(state);
      }
    } finally {
      current.running = false;
      if (!signal.aborted && !document.hidden) {
        current.timer = setTimeout(
          () => poll(state),
          current.again ? 0 : pollInterval,
        );
        current.again = false;
      }
    }
  }

  async function older(state) {
    const current = state.poll;
    if (current.loadingOlder || !state.moreHistory) return;
    current.loadingOlder = true;
    notify(state);
    const { signal } = current.controller;
    try {
      const query = new URLSearchParams({
        placeId: state.placeId,
        before: state.rows[0].eventSeq,
        limit: pageSize,
      });
      const { value } = await request("/api/gaia/chats/messages?" + query, {
        signal,
      });
      if (signal.aborted || value.worldId !== state.worldId) return;
      state.moreHistory = value.messages.length === pageSize;
      if (value.messages.length)
        state.rows = [...value.messages, ...state.rows];
      state.error = "";
    } catch {
      if (!signal.aborted) state.error = "暂时无法读取更早的消息。";
    } finally {
      current.loadingOlder = false;
      if (!signal.aborted) notify(state);
    }
  }

  function edit(state) {
    state.requestId = undefined;
    state.sendStatus = "";
  }

  function mention(worldId, placeId, agentId) {
    const state = stateFor(worldId, placeId);
    if (state.sending || state.mentions.has(agentId)) return;
    state.mentions.add(agentId);
    edit(state);
    notify(state);
  }

  async function publish(state) {
    const text = state.draft.trim();
    if (!text || state.sending) return;
    state.sending = true;
    state.sendStatus = "";
    state.requestId ??= crypto.randomUUID();
    notify(state);
    try {
      const { value } = await request("/api/gaia/chats/send", {
        body: {
          requestId: state.requestId,
          placeId: state.placeId,
          text,
          mentions: [...state.mentions],
        },
      });
      const { worldReceipt, delivery } = value;
      state.draft = "";
      state.requestId = undefined;
      state.sendStatus =
        delivery.placeMode === "empty"
          ? "已留言"
          : "已发表 · 当时在场 " + delivery.deliveredCount + " 人";
      onLatest(state.placeId, worldReceipt.eventSeq);
      void poll(state, true);
    } catch (error) {
      state.sendStatus =
        error.message === "SENSITIVE_OUTPUT_BLOCKED"
          ? "正文疑似包含凭据，请移除后再发送。"
          : "尚未确认发表，保留原文可重试同一次发言。";
    } finally {
      state.sending = false;
      notify(state);
    }
  }

  function mount(root, { placeId, worldId, count, members, inlineTargets }) {
    const state = stateFor(worldId, placeId);
    const chat = element("section", {
      class: "astral-chat",
      "data-chat-place": placeId,
      "aria-label": "场所会话",
    });
    const people =
      inlineTargets &&
      element("ul", {
        class: "astral-chat-chips astral-chat-people",
        "aria-label": "在场居民",
      });
    const earlier = element(
      "button",
      { type: "button", class: "astral-chat-earlier" },
      "加载更早消息",
    );
    const list = element("ol", {
      class: "astral-chat-flow",
      "aria-label": "现场消息",
      tabindex: "0",
    });
    const status = element("p", {
      class: "astral-chat-read-status",
      role: "status",
    });
    const form = element("form", { class: "astral-chat-compose" });
    const chips = element("ul", {
      class: "astral-chat-chips",
      "aria-label": "已点名居民",
    });
    const input = element("textarea", {
      "aria-label": "管理员发言",
      maxlength: "4000",
      rows: "2",
    });
    const send = element("button", { type: "submit" }, "发言");
    const sendStatus = element("p", { role: "status" });
    form.append(chips, input, send, sendStatus);
    if (people) chat.append(people);
    chat.append(earlier, list, status, form);
    root.append(chat);

    let renderedRows;
    let frame;
    const bottom = () =>
      list.scrollHeight - list.scrollTop - list.clientHeight <= 1;
    function readLatest() {
      if (
        document.hidden ||
        !chat.isConnected ||
        document.querySelector("dialog:modal") ||
        !state.latestSeq ||
        !bottom() ||
        getComputedStyle(list).visibility !== "visible" ||
        state.rows.at(-1)?.eventSeq !== state.latestSeq
      )
        return;
      const tail = list.lastElementChild.getBoundingClientRect();
      if (tail.bottom > 0 && tail.bottom <= window.innerHeight)
        markSeen(placeId, state.latestSeq);
    }
    function checkLatest() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(readLatest);
    }
    function scrollAnchor() {
      if (bottom()) return;
      const top = list.getBoundingClientRect().top;
      for (const row of list.children) {
        const bounds = row.getBoundingClientRect();
        if (bounds.bottom > top)
          return { seq: row.dataset.event, offset: bounds.top - top };
      }
    }
    function toggle(agentId) {
      if (state.mentions.has(agentId)) state.mentions.delete(agentId);
      else state.mentions.add(agentId);
      edit(state);
      notify(state);
    }

    function targetRows(target, entries, selected = false) {
      updateRows(target, entries, ({ key, name, away }, row) => {
        if (!row) {
          row = element("li", { "data-key": key });
          const button = element("button", { type: "button" });
          button.onclick = () => {
            toggle(key);
            if (selected) input.focus({ preventScroll: true });
          };
          row.append(button);
          if (target === members)
            row.append(
              element(
                "a",
                { href: atlasHref(key), class: "astral-chat-control" },
                "档案",
              ),
            );
        }
        const button = row.firstElementChild;
        button.textContent = selected
          ? "@" + name + (away ? " · 已离场" : "") + " ×"
          : (target === people ? "@" : "") + name;
        button.disabled = state.sending;
        if (selected)
          button.setAttribute(
            "aria-label",
            "取消点名 " + name + (away ? "（已离场）" : ""),
          );
        else
          button.setAttribute("aria-pressed", String(state.mentions.has(key)));
        return row;
      });
      target.hidden = !entries.length;
    }

    function update() {
      const current = state.poll;
      const anchor = renderedRows ? undefined : state.scrollAnchor;
      const top = list.scrollTop;
      const height = list.scrollHeight;
      const pinned = renderedRows ? bottom() : !anchor;
      earlier.hidden = !state.moreHistory;
      earlier.disabled = Boolean(current.loadingOlder);
      status.textContent =
        state.error ||
        (state.loaded
          ? state.rows.length
            ? ""
            : "这里还没有消息。"
          : "正在读取现场对话…");
      status.hidden = !status.textContent;

      const present = new Map(
        state.residents.map(({ agentId, name }) => [agentId, name]),
      );
      const entries = state.residents.map(({ agentId, name }) => ({
        key: agentId,
        name,
      }));
      if (people) targetRows(people, entries);
      if (members) targetRows(members, entries);
      if (count && state.loaded) count.textContent = entries.length + " 人在场";
      targetRows(
        chips,
        [...state.mentions].map((key) => ({
          key,
          name: present.get(key) ?? readResident(key)?.name ?? key,
          away: state.loaded && !present.has(key),
        })),
        true,
      );

      input.placeholder =
        state.loaded && !present.size ? "给这个地点留言…" : "对在场居民说…";
      if (input.value !== state.draft) input.value = state.draft;
      send.disabled = state.sending;
      input.readOnly = state.sending;
      sendStatus.textContent = state.sendStatus ?? "";
      sendStatus.hidden = !sendStatus.textContent;

      const prepended =
        renderedRows?.length &&
        state.rows[0]?.eventSeq < renderedRows[0].eventSeq;
      if (renderedRows !== state.rows) {
        updateRows(
          list,
          state.rows.map((message) => ({
            key: String(message.eventSeq),
            message,
          })),
          ({ key, message }, row) => {
            if (row) return row;
            const mine = message.speaker.administrator;
            const resident = readResident(message.speaker.agentId);
            const name = mine
              ? "管理员"
              : (resident?.name ?? message.speaker.agentId);
            const bubble = element("div", { class: "astral-chat-bubble" });
            const meta = element("div", { class: "astral-chat-meta" });
            meta.append(element("strong", {}, name), chatTime(message.wallMs));
            bubble.append(meta, element("p", {}, message.text));
            for (const attachment of message.attachments ?? [])
              bubble.append(element("small", {}, attachment.name));
            const item = element("li", {
              "data-key": key,
              "data-event": key,
              class: mine ? "is-admin" : "is-resident",
            });
            item.append(chatAvatar(name, resident?.art), bubble);
            return item;
          },
        );
        renderedRows = state.rows;
      }
      if (prepended) list.scrollTop = top + list.scrollHeight - height;
      else if (anchor) {
        const row = list.querySelector(`[data-event="${anchor.seq}"]`);
        if (row) {
          const bounds = row.getBoundingClientRect();
          const offset = Math.max(anchor.offset, 1 - bounds.height);
          list.scrollTop +=
            bounds.top - list.getBoundingClientRect().top - offset;
        }
      } else list.scrollTop = pinned ? list.scrollHeight : top;
      checkLatest();
    }

    input.oninput = () => {
      state.draft = input.value;
      edit(state);
      sendStatus.hidden = true;
    };
    input.onkeydown = (event) => {
      if (
        event.key !== "Enter" ||
        event.shiftKey ||
        event.isComposing ||
        event.keyCode === 229
      )
        return;
      event.preventDefault();
      form.requestSubmit();
    };
    form.onsubmit = (event) => {
      event.preventDefault();
      void publish(state);
    };
    earlier.onclick = () => void older(state);
    list.onscroll = checkLatest;
    document.addEventListener("close", checkLatest, true);
    window.addEventListener("scroll", checkLatest, { passive: true });
    const firstView = !state.poll;
    state.poll ??= { controller: new AbortController() };
    state.views.add(update);
    update();
    if (firstView) void poll(state);
    return {
      focus: (preventScroll = true) => input.focus({ preventScroll }),
      close() {
        state.scrollAnchor = scrollAnchor();
        cancelAnimationFrame(frame);
        document.removeEventListener("close", checkLatest, true);
        window.removeEventListener("scroll", checkLatest);
        state.views.delete(update);
        chat.remove();
        if (!state.views.size && state.poll) {
          state.poll.controller.abort();
          clearTimeout(state.poll.timer);
          state.poll = undefined;
        }
      },
    };
  }

  function clear() {
    for (const { poll: current } of places.values()) {
      current?.controller.abort();
      clearTimeout(current?.timer);
    }
    places.clear();
  }
  document.addEventListener("visibilitychange", () => {
    for (const state of places.values()) {
      if (document.hidden) clearTimeout(state.poll?.timer);
      else void poll(state, true);
    }
  });
  return { clear, mention, mount, request };
}
