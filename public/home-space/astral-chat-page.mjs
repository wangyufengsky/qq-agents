import { chatAvatar, chatTime, doorLabel } from "./astral-admin-chat.mjs";
import { byId, element, panel, updateRows } from "./astral-map.mjs";
import { astralChatHref, astralHref } from "./home-router.mjs";
import { createSocialView } from "./social.mjs";

const floatViewport = "(min-width: 760px) and (min-height: 520px)";
const placeIcons = {
  "admin-room": "⌂",
  garden: "✿",
  living: "◇",
  hall: "▤",
  study: "▥",
  room: "⌂",
};
const placeDescriptions = {
  "admin-room": "管理员房间与桌面小窝共用这条会话。",
  garden: "居民可以在公共花园照料花圃。",
  living: "居民可以在公共客厅交谈和查看留言。",
  hall: "门廊连接居民房间。",
  study: "居民可以在公共书房读书和写故事。",
  island: "供居民共同使用的公共星屿。",
  room: "居民布置的个人房间。",
};

export function createAstralChatPage({ chat, credential, onUnreadChange }) {
  const page = byId("astral-chat-page");
  const trigger = byId("astral-chat-open");
  const dot = byId("astral-chat-dot");
  const search = byId("astral-chat-search");
  const filters = byId("astral-chat-filter");
  const toggle = byId("astral-chat-directory-toggle");
  const directory = byId("astral-chat-directory");
  const notice = byId("astral-chat-directory-status");
  const pane = byId("astral-chat-pane");
  const context = byId("astral-chat-context");
  const dialog = byId("astral-chat-window");
  const wide = matchMedia(floatViewport);

  const seen = new Map();
  const latest = new Map();
  const residents = new Map();
  let world,
    worldPlaces,
    controller,
    timer,
    running,
    validator,
    route,
    selected,
    dispose,
    floating,
    returnVisit,
    focusPlace;
  let places,
    visits = [];

  function summary(placeId) {
    const scene = worldPlaces?.get(placeId)?.chatSummary;
    const entry = places?.get(placeId)?.chatSummary;
    return (entry?.lastSeq ?? 0) > (scene?.lastSeq ?? 0) ? entry : scene;
  }
  const keyFor = (type, id) => type + ":" + id;
  function unread(placeId) {
    return (
      Math.max(summary(placeId)?.lastSeq ?? 0, latest.get(placeId) ?? 0) >
      (seen.get(keyFor("place", placeId)) ?? 0)
    );
  }
  function visitUnread(visit) {
    return visit.latestSequence > (seen.get(keyFor("visit", visit.id)) ?? 0);
  }
  function markSeen(type, id, seq) {
    const key = keyFor(type, id);
    if (seq <= (seen.get(key) ?? 0)) return;
    seen.set(key, seq);
    paintUnread();
  }
  function paintUnread() {
    const available = places ?? worldPlaces;
    const any = [...available.keys()].some(unread) || visits.some(visitUnread);
    dot.hidden = !any;
    trigger.setAttribute("aria-label", any ? "世界会话，有新消息" : "世界会话");
    if (route) paintDirectory();
    onUnreadChange();
  }

  function paintDirectory() {
    const filter = filters.querySelector('[aria-pressed="true"]').dataset
      .filter;
    const query = search.value.trim().toLocaleLowerCase();
    const entries = [];
    if (filter !== "visit" && places) {
      const ordered = [...places.values()].sort(
        (a, b) =>
          Number(b.id === "admin-room") - Number(a.id === "admin-room") ||
          (summary(b.id)?.lastAtMs ?? 0) - (summary(a.id)?.lastAtMs ?? 0) ||
          (summary(b.id)?.lastSeq ?? 0) - (summary(a.id)?.lastSeq ?? 0),
      );
      for (const place of ordered) {
        const { id, name, kind } = place;
        const recent = summary(id);
        const scene = worldPlaces.get(id);
        entries.push({
          key: keyFor("place", id),
          href: astralChatHref("place", id),
          title: name,
          icon: placeIcons[kind] ?? "◇",
          art: scene?.ownerArt,
          at: recent?.lastAtMs,
          summary: recent?.preview ?? "暂无消息",
          present: place.residents.length > 0,
          unread: unread(id),
          pinned: id === "admin-room",
        });
      }
    }
    if (filter !== "place") {
      const active = (visit) =>
        Number(visit.state === "active") +
        Number(visit.window?.state === "active");
      const ordered = [...visits].sort(
        (a, b) =>
          active(b) - active(a) ||
          (b.lastMessageAt ?? b.startedAt) - (a.lastMessageAt ?? a.startedAt),
      );
      for (const visit of ordered) {
        const { id, owner, visitor } = visit;
        entries.push({
          key: keyFor("visit", id),
          href: astralChatHref("visit", id),
          title: owner.name + " · " + visitor.name,
          art: residents.get(owner.agentId)?.art,
          at: visit.lastMessageAt ?? visit.startedAt,
          summary: visit.state === "active" ? "串门进行中" : "串门已结束",
          present: visit.state === "active",
          unread: visitUnread(visit),
        });
      }
    }
    const rows = entries.filter(
      ({ title, summary }) =>
        !query || (title + " " + summary).toLocaleLowerCase().includes(query),
    );
    updateRows(directory, rows, (item, old) => {
      const row = old ?? element("li", { "data-key": item.key });
      const link = old?.firstElementChild ?? element("a", { href: item.href });
      const top = element("span", { class: "astral-chat-entry-top" });
      top.append(element("strong", {}, item.title));
      if (item.pinned)
        top.append(element("small", { class: "astral-chat-badge" }, "门牌"));
      if (item.at != null) top.append(chatTime(item.at));
      const line = element("span", { class: "astral-chat-entry-line" });
      if (item.present)
        line.append(
          element("span", {
            class: "astral-present",
            title: "有人在场",
            "aria-label": "有人在场",
          }),
        );
      line.append(
        element("small", { class: "astral-chat-entry-preview" }, item.summary),
      );
      if (item.unread)
        line.append(
          element("span", {
            class: "astral-unread",
            title: "有新消息",
            "aria-label": "有新消息",
          }),
        );
      const content = element("span", { class: "astral-chat-entry-text" });
      content.append(top, line);
      link.replaceChildren(
        chatAvatar(item.title, item.art, item.icon),
        content,
      );
      if (!old) row.append(link);
      if (selected === item.key) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
      return row;
    });
    byId("astral-chat-empty").hidden = Boolean(rows.length || !places);
  }

  function resetSelection() {
    dispose?.();
    dispose = selected = undefined;
    pane.replaceChildren();
    context.replaceChildren();
    context.hidden = true;
    pane.classList.remove("astral-chat-private");
  }

  function describePlace(id) {
    const place = worldPlaces.get(id) ?? places.get(id);
    const description = place.description || placeDescriptions[place.kind];
    const intro = pane.querySelector(".astral-chat-intro");
    const sign = context.querySelector(".astral-chat-door");
    intro.textContent = description ?? "";
    intro.hidden = !description;
    sign.textContent = place.door
      ? doorLabel(place.door)
      : (place.roomTagline ?? "");
    sign.parentElement.hidden = !sign.textContent;
  }

  function showPlace(entry) {
    const { id, name, residents: attendees } = entry;
    const heading = element("h2", {}, name);
    const header = element("header", { class: "astral-chat-header" });
    const group = element("div");
    const count = element("p", { class: "astral-chat-count" });
    group.append(heading, count, element("p", { class: "astral-chat-intro" }));
    header.append(
      group,
      element(
        "a",
        { href: astralHref(id), class: "astral-chat-control" },
        "进入实景",
      ),
    );
    pane.append(header);
    const members = panel("此刻在场成员");
    const list = element("ul", { class: "astral-chat-members" });
    members.append(list);
    const sign = panel("门牌");
    sign.append(element("p", { class: "astral-chat-door" }));
    context.append(members, sign);
    context.hidden = false;
    count.textContent = attendees.length + " 人在场";
    describePlace(id);
    const mounted = chat.mount(pane, {
      placeId: id,
      worldId: world.worldId,
      members: list,
      count,
    });
    dispose = mounted.close;
    if (focusPlace === id) mounted.focus(false);
    focusPlace = undefined;
  }

  function showVisit(visit) {
    const token = credential();
    pane.classList.add("astral-chat-private");
    const reader = element("div");
    pane.append(
      element("h2", {}, visit.owner.name + " · " + visit.visitor.name),
      reader,
    );
    const view = createSocialView({
      root: reader,
      isActive: () =>
        selected === keyFor("visit", visit.id) && credential() === token,
      api: async (url, body) => (await chat.request(url, { body })).value,
      onLatestVisible: (seq) => markSeen("visit", visit.id, seq),
      onBack: () => {
        returnVisit = visit.id;
        location.hash = "chat";
      },
    });
    dispose = view.close;
    void view.detail(visit);
  }

  function select() {
    if (!route) return;
    if (!places) {
      pane.textContent = "正在读取会话目录…";
      return;
    }
    const type = route.type || "place";
    const id = route.type
      ? route.id
      : places.has("admin-room")
        ? "admin-room"
        : places.keys().next().value;
    const key = keyFor(type, id);
    if (key === selected && (type !== "place" || places.has(id))) {
      if (type === "place") describePlace(id);
      return;
    }
    resetSelection();
    if (toggle.getClientRects().length) {
      const focusInDirectory = directory.contains(document.activeElement);
      toggle.setAttribute("aria-expanded", "false");
      if (focusInDirectory) toggle.focus({ preventScroll: true });
    }
    if (type === "place" && places.has(id)) {
      selected = key;
      showPlace(places.get(id));
    } else if (type === "visit") {
      const visit = visits.find((entry) => entry.id === id);
      if (visit) {
        selected = key;
        showVisit(visit);
      } else pane.textContent = "这次串门已失效或不在当前可用目录中。";
    } else pane.textContent = "这个场所会话当前不可用。";
    paintDirectory();
  }

  async function refresh(current) {
    if (document.hidden || running === current) return;
    clearTimeout(timer);
    running = current;
    try {
      const { value, etag } = await chat.request("/api/gaia/chats", {
        etag: validator,
        signal: current.signal,
      });
      if (current.signal.aborted) return;
      if (value) {
        if (value.worldId !== world.worldId) return;
        validator = etag;
        places = new Map(value.places.map((place) => [place.id, place]));
        visits = value.visits;
        select();
        paintUnread();
      }
      notice.textContent = "";
    } catch {
      if (!current.signal.aborted) {
        notice.textContent = "暂时无法更新会话目录。";
        if (!places && route) pane.textContent = notice.textContent;
      }
    } finally {
      if (running === current) running = undefined;
      if (!current.signal.aborted && !document.hidden)
        timer = setTimeout(() => refresh(current), 10_000);
    }
  }

  function closeFloat(restoreFocus = false) {
    if (!floating) return;
    const { placeId, opener, mounted } = floating;
    floating = undefined;
    mounted.close();
    dialog.close();
    dialog.replaceChildren();
    dialog.removeAttribute("style");
    if (!restoreFocus) return;
    const placePage = byId("astral-place");
    const member = opener?.dataset.residentId ?? opener?.dataset.chatMember;
    const fallback =
      member &&
      placePage.querySelector(
        '[data-chat-member="' + CSS.escape(member) + '"]',
      );
    if (placePage.dataset.placeId === placeId)
      (opener?.isConnected
        ? opener
        : (fallback ?? byId("astral-place-chat-open"))
      )?.focus({ preventScroll: true });
  }

  function clampWindow(x, y) {
    dialog.style.left =
      Math.min(Math.max(x, 0), Math.max(0, innerWidth - dialog.offsetWidth)) +
      "px";
    dialog.style.top =
      Math.min(Math.max(y, 0), Math.max(0, innerHeight - dialog.offsetHeight)) +
      "px";
  }

  function openFloat(place, opener, agentId) {
    if (agentId) chat.mention(world.worldId, place.id, agentId);
    if (!wide.matches) {
      focusPlace = place.id;
      location.hash = astralChatHref("place", place.id);
      return;
    }
    if (floating?.placeId === place.id) {
      floating.opener = opener;
      floating.mounted.focus();
      return;
    }
    closeFloat();
    const title = element("h2", { id: "astral-chat-window-title" }, place.name);
    const expand = element(
      "a",
      { href: astralChatHref("place", place.id), class: "astral-chat-control" },
      "展开全屏",
    );
    const close = element(
      "button",
      { type: "button", "aria-label": "关闭现场对话" },
      "×",
    );
    close.onclick = () => closeFloat(true);
    const header = element("header", { class: "astral-chat-window-head" });
    header.append(title, expand, close);
    dialog.append(header);
    dialog.show();
    const mounted = chat.mount(dialog, {
      placeId: place.id,
      worldId: world.worldId,
      inlineTargets: true,
    });
    floating = { placeId: place.id, opener, mounted };
    mounted.focus();

    let drag;
    header.onpointerdown = (event) => {
      if (event.button !== 0 || event.target.closest("button, a")) return;
      const { x, y } = dialog.getBoundingClientRect();
      drag = { x: event.clientX - x, y: event.clientY - y };
      header.setPointerCapture(event.pointerId);
      event.preventDefault();
    };
    header.onpointermove = (event) => {
      if (drag) clampWindow(event.clientX - drag.x, event.clientY - drag.y);
    };
    header.onlostpointercapture = () => {
      drag = undefined;
    };
  }

  window.addEventListener("resize", () => {
    if (!floating) return;
    if (!wide.matches) {
      location.hash = astralChatHref("place", floating.placeId);
      return;
    }
    const { x, y } = dialog.getBoundingClientRect();
    clampWindow(x, y);
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeFloat(true);
  });
  window.addEventListener("keydown", (event) => {
    if (
      !floating ||
      event.key !== "Escape" ||
      event.isComposing ||
      document.querySelector("dialog:modal")
    )
      return;
    event.preventDefault();
    closeFloat(true);
  });
  filters.onclick = (event) => {
    const button = event.target.closest("[data-filter]");
    if (!button) return;
    filters
      .querySelector('[aria-pressed="true"]')
      .setAttribute("aria-pressed", "false");
    button.setAttribute("aria-pressed", "true");
    paintDirectory();
  };
  toggle.onclick = () =>
    toggle.setAttribute(
      "aria-expanded",
      String(toggle.getAttribute("aria-expanded") !== "true"),
    );
  search.oninput = paintDirectory;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) clearTimeout(timer);
    else if (controller) void refresh(controller);
  });
  window.addEventListener("storage", (event) => {
    if (event.key === "qq-unified-token" && world) credential();
  });
  window.addEventListener("pagehide", () => {
    closeFloat();
    resetSelection();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) select();
  });

  return {
    openFloat,
    readResident: (id) => residents.get(id),
    unread,
    summary,
    markSeen: (id, seq) => markSeen("place", id, seq),
    onLatest(id, seq) {
      if (!world || seq <= (latest.get(id) ?? 0)) return;
      latest.set(id, seq);
      paintUnread();
    },
    route(chatRoute, placeId) {
      if (floating && (chatRoute || floating.placeId !== placeId)) closeFloat();
      if (route && !chatRoute) resetSelection();
      route = chatRoute;
      page.hidden = !route;
      if (route) select();
      if (returnVisit && route && !route.type) {
        toggle.setAttribute("aria-expanded", "true");
        const entry = directory.querySelector(
          `[data-key="${CSS.escape(keyFor("visit", returnVisit))}"] a`,
        );
        (entry ?? (toggle.getClientRects().length ? toggle : search)).focus();
      }
      returnVisit = undefined;
    },
    update(current) {
      world = current.world;
      worldPlaces = current.places;
      for (const place of current.viewPlaces.values()) {
        if (place.ownerAgentId)
          residents.set(place.ownerAgentId, {
            name: place.ownerName,
            art: place.ownerArt,
          });
        for (const resident of place.residents)
          residents.set(resident.id, resident);
      }
      trigger.hidden = false;
      paintUnread();
      if (!controller) {
        controller = new AbortController();
        void refresh(controller);
      }
    },
    clear() {
      controller?.abort();
      clearTimeout(timer);
      closeFloat();
      resetSelection();
      world =
        worldPlaces =
        controller =
        route =
        validator =
        places =
        returnVisit =
        focusPlace =
          undefined;
      visits = [];
      latest.clear();
      seen.clear();
      residents.clear();
      directory.replaceChildren();
      page.hidden = trigger.hidden = true;
    },
  };
}
