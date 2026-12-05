import { byId, element, updateRows } from "./astral-map.mjs";
import { createSocialView } from "./social.mjs";

const activeForMs = 10 * 60_000;
const activeVisit = (visit) =>
  Number(visit.state === "active") + Number(visit.window?.state === "active");

export function createAstralChatDrawer({ chat, credential, visiblePlace }) {
  const dialog = byId("astral-chat-drawer");
  const trigger = byId("astral-chat-open");
  const dot = byId("astral-chat-dot");
  const filter = byId("astral-chat-filter");
  const directory = byId("astral-chat-directory");
  const pane = byId("astral-chat-pane");
  const active = byId("astral-active-chats");
  const activeList = active.querySelector("ul");
  const notice = byId("astral-chat-directory-status");
  let worldId,
    controller,
    timer,
    activeTimer,
    validator,
    dispose,
    selection,
    opener;
  let places = new Map(),
    visits = [];
  const seen = new Map();

  function markSeen(placeId, eventSeq) {
    if (eventSeq > (seen.get(placeId) || 0)) {
      seen.set(placeId, eventSeq);
      paintDot();
    }
  }
  function paintDot() {
    const unread = [...places.values()].some(
      (place) => place.chatSummary?.lastSeq > (seen.get(place.id) || 0),
    );
    dot.hidden = !unread;
    trigger.setAttribute(
      "aria-label",
      unread ? "世界对话，有新消息" : "世界对话",
    );
  }
  function mergePlaces(entries) {
    const next = new Map();
    for (const place of entries) {
      const previous = places.get(place.id)?.chatSummary;
      const summary =
        previous?.lastSeq > (place.chatSummary?.lastSeq ?? 0)
          ? previous
          : place.chatSummary;
      next.set(place.id, { ...place, chatSummary: summary });
    }
    places = next;
  }
  function entryButton(item, action, previous) {
    const row = previous ?? element("li", { "data-key": item.key });
    const button =
      previous?.firstElementChild ?? element("button", { type: "button" });
    if (!previous) {
      button.append(element("strong"), element("small"));
      row.append(button);
    }
    button.firstElementChild.textContent = item.title;
    button.lastElementChild.textContent = item.summary ?? "";
    button.lastElementChild.hidden = !item.summary;
    button.onclick = action;
    return row;
  }
  function paintActive() {
    clearTimeout(activeTimer);
    const now = Date.now();
    const recent = [...places.values()]
      .filter(
        ({ chatSummary }) =>
          chatSummary && now - chatSummary.lastAtMs < activeForMs,
      )
      .sort((a, b) => b.chatSummary.lastAtMs - a.chatSummary.lastAtMs)
      .slice(0, 5);
    active.hidden = !recent.length;
    if (recent.length)
      activeTimer = setTimeout(
        paintActive,
        recent.at(-1).chatSummary.lastAtMs + activeForMs - now,
      );
    updateRows(
      activeList,
      recent.map((place) => ({
        key: place.id,
        title: place.name,
        summary: place.chatSummary.preview,
      })),
      (item, old) => entryButton(item, () => open(item.key), old),
    );
  }

  function paintDirectory() {
    const rows = [];
    if (filter.value !== "visit") {
      for (const place of places.values())
        rows.push({
          key: place.id,
          title: place.name,
          summary:
            place.chatSummary?.preview ||
            (place.residents?.length ? "有居民在场" : "暂无消息"),
          select: () => selectPlace(place.id),
        });
    }
    if (filter.value !== "place") {
      const ordered = [...visits].sort(
        (a, b) =>
          activeVisit(b) - activeVisit(a) ||
          (b.lastMessageAt ?? b.startedAt) - (a.lastMessageAt ?? a.startedAt),
      );
      for (const visit of ordered)
        rows.push({
          key: "visit:" + visit.id,
          title: visit.owner.name + " · " + visit.visitor.name,
          summary:
            visit.window?.state === "active"
              ? "交流时段 · 串门"
              : visit.state === "active"
                ? "正在串门"
                : "串门记录",
          select: () => selectVisit(visit),
        });
    }
    updateRows(directory, rows, (item, previous) => {
      const row = entryButton(item, item.select, previous);
      row.firstElementChild.setAttribute(
        "aria-pressed",
        String(selection === item.key),
      );
      return row;
    });
  }

  function select(key) {
    dispose?.();
    dispose = undefined;
    pane.replaceChildren();
    selection = key;
    paintDirectory();
  }

  function selectPlace(placeId) {
    const place = places.get(placeId);
    if (!place || selection === placeId) return;
    select(placeId);
    dispose = chat.mount(pane, {
      placeId,
      worldId,
      title: place.name,
      visible: () => dialog.open,
    });
  }

  function selectVisit(visit) {
    const key = "visit:" + visit.id;
    if (selection === key) return;
    select(key);
    const token = credential();
    const view = createSocialView({
      root: pane,
      isActive: () =>
        dialog.open && selection === key && credential() === token,
      api: async (url, body) => (await chat.request(url, { body })).value,
      onBack: () => {
        select(undefined);
        directory.querySelector("button")?.focus();
      },
    });
    dispose = () => view.close();
    void view.detail(visit);
  }

  async function refreshDirectory(current) {
    clearTimeout(timer);
    try {
      const { value, etag } = await chat.request("/api/gaia/chats", {
        etag: validator,
        signal: current.signal,
      });
      if (current.signal.aborted) return;
      if (value) {
        if (value.worldId !== worldId) return close();
        validator = etag;
        mergePlaces(value.places);
        visits = value.visits;
        if (
          selection?.startsWith("visit:") &&
          !visits.some(({ id }) => "visit:" + id === selection)
        )
          select(undefined);
        paintDirectory();
        paintDot();
        paintActive();
      }
      notice.textContent = "";
    } catch {
      if (!current.signal.aborted)
        notice.textContent = "暂时无法更新对话目录。";
    } finally {
      if (!current.signal.aborted && !document.hidden)
        timer = setTimeout(() => refreshDirectory(current), 10_000);
    }
  }

  function close() {
    controller?.abort();
    controller = undefined;
    clearTimeout(timer);
    dispose?.();
    dispose = selection = undefined;
    pane.replaceChildren();
    if (dialog.open) dialog.close();
    if (opener?.isConnected) opener.focus();
    opener = undefined;
  }

  function open(placeId) {
    if (!worldId) return;
    if (!dialog.open) {
      opener = document.activeElement;
      dialog.showModal();
      filter.value = "all";
      paintDirectory();
      controller = new AbortController();
      void refreshDirectory(controller);
    }
    const entry = placeId ?? visiblePlace();
    if (places.has(entry)) selectPlace(entry);
  }
  trigger.onclick = () => open();
  byId("astral-chat-close").onclick = close;
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener("close", () => {
    if (!dialog.open && controller) close();
  });
  filter.onchange = paintDirectory;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) clearTimeout(timer);
    else if (dialog.open) {
      controller?.abort();
      controller = new AbortController();
      void refreshDirectory(controller);
    }
  });
  window.addEventListener("pagehide", close);
  window.addEventListener("storage", (event) => {
    if (event.key === "qq-unified-token" && dialog.open) credential();
  });

  return {
    open,
    close,
    markSeen,
    update(world) {
      worldId = world.worldId;
      mergePlaces(world.places);
      trigger.hidden = false;
      paintDot();
      paintActive();
      if (dialog.open) paintDirectory();
    },
    clear() {
      close();
      clearTimeout(activeTimer);
      worldId = validator = undefined;
      places.clear();
      seen.clear();
      visits = [];
      directory.replaceChildren();
      activeList.replaceChildren();
      trigger.hidden = active.hidden = true;
    },
  };
}
