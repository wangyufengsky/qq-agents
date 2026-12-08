import { createAstralAdminChat } from "./astral-admin-chat.mjs";
import { createAstralChatPage } from "./astral-chat-page.mjs";
import { createAstralCamera } from "./astral-camera.mjs";
import { byId, createAstralMap, element } from "./astral-map.mjs";
import { createAstralPlace } from "./astral-place.mjs";
import { createAstralSync } from "./astral-sync.mjs";
import { astralPlaceId, readAstralBookmark } from "./home-router.mjs";
import { homeRequestSignal } from "./projection-poll.mjs";

const shell = byId("astral-home");

function setupAttribution() {
  const details = byId("astral-pet-attribution");
  const content = byId("astral-attribution-content");
  let loaded = false;
  details.addEventListener("toggle", async () => {
    if (!details.open || loaded) return;
    loaded = true;
    content.textContent = "正在读取署名…";
    try {
      const response = await fetch("/home-space/pet-assets/catalog.json", {
        signal: homeRequestSignal(),
      });
      if (!response.ok) throw Error();
      const { attribution } = await response.json();
      const list = element("ul");
      for (const [role, label] of [
        ["fish", "鱼"],
        ["cat", "猫"],
        ["dragon", "龙"],
      ]) {
        const credit = attribution.credits[role];
        if (credit) list.append(element("li", {}, label + " · " + credit));
      }
      const links = element("div", { class: "astral-attribution-links" });
      links.append(
        element("a", { href: attribution.source }, "素材来源"),
        element("a", { href: attribution.license }, "CC BY-NC-SA 4.0"),
      );
      content.replaceChildren(list, links);
    } catch {
      content.textContent = "暂时无法读取桌宠素材署名。";
      loaded = false;
    }
  });
}

function createTownChronicle(data) {
  const dialog = element("dialog", {
    class: "astral-dialog astral-chronicle",
    "aria-labelledby": "astral-chronicle-title",
  });
  const title = element("h2", { id: "astral-chronicle-title" }, "星屿小镇志");
  const status = element("p", { role: "status" });
  const pages = element("ol", { class: "astral-list" });
  const actions = element("div", { class: "astral-actions" });
  const newer = element("button", { type: "button" }, "较新");
  const older = element("button", { type: "button" }, "较早");
  const close = element("button", { type: "button", autofocus: "" }, "关闭");
  actions.append(newer, older, close);
  dialog.append(title, status, pages, actions);
  shell.append(dialog);
  let request, cursors, next;

  async function load(cursorStack) {
    const token = data.authorizedToken();
    if (!token) return;
    const controller = new AbortController();
    request = controller;
    newer.disabled = older.disabled = true;
    status.textContent = "正在翻页…";
    const before = cursorStack.at(-1);
    try {
      const response = await fetch(
        "/api/gaia/astral-town-chronicle" + (before ? "?before=" + before : ""),
        {
          headers: { "x-admin-token": token },
          signal: homeRequestSignal(controller.signal),
        },
      );
      if (controller.signal.aborted || token !== data.authorizedToken()) return;
      if ([401, 403].includes(response.status)) return data.hideAccess();
      if (!response.ok) throw Error();
      const result = await response.json();
      if (controller.signal.aborted) return;
      cursors = cursorStack;
      next = result.next;
      pages.replaceChildren(
        ...result.entries.map(({ text, author }) =>
          element("li", {}, author ? `${text} · ${author}` : text),
        ),
      );
      status.textContent = result.entries.length ? "" : "还没有纪念页。";
    } catch {
      if (!controller.signal.aborted)
        status.textContent = "暂时无法读取，关闭后可重新打开。";
    } finally {
      if (request === controller) {
        newer.disabled = cursors.length <= 1;
        older.disabled = !next;
      }
    }
  }

  function dismiss() {
    request?.abort();
    pages.replaceChildren();
    if (dialog.open) dialog.close();
  }
  close.onclick = dismiss;
  newer.onclick = () => void load(cursors.slice(0, -1));
  older.onclick = () => void load([...cursors, next]);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    dismiss();
  });
  return {
    open() {
      cursors = [undefined];
      next = null;
      dialog.showModal();
      void load(cursors);
    },
    close: dismiss,
  };
}

async function openWorld() {
  const gate = byId("astral-gate");
  const worldPage = byId("astral-world");
  const placePage = byId("astral-place");
  const root = byId("astral-content");
  const editorSlot = { close: undefined };
  const directory = byId("astral-home-directory");
  let renderedLocation;
  let historyPosition = history.state?.astralPosition ?? 0;
  let restoringHistory = false;
  function markHistoryPosition(position) {
    history.replaceState({ ...history.state, astralPosition: position }, "");
  }
  markHistoryPosition(historyPosition);

  function announce(text) {
    byId("astral-announcement").textContent = text;
  }

  const data = createAstralSync({
    shell,
    gate,
    routePlace: astralPlaceId,
    shouldDefer: () => camera.gesturing,
    onWorld(current, previous) {
      const { scrollX, scrollY } = window;
      worldMap.update(current, previous, camera);
      chatPage.update(current);
      renderRoute();
      if (scrollX !== window.scrollX || scrollY !== window.scrollY)
        window.scrollTo(scrollX, scrollY);
    },
    onClear() {
      worldPage.hidden = placePage.hidden = directory.hidden = true;
      directory.open = false;
      renderedLocation = undefined;
      chatPage.clear();
      adminChat.clear();
      camera.clear();
      editorSlot.close?.();
      editorSlot.close = undefined;
      chronicle.close();
      place.clear();
      place.clearFeedback();
      worldMap.clear();
      announce("");
    },
  });
  const chronicle = createTownChronicle(data);
  byId("astral-town-chronicle-open").onclick = chronicle.open;
  const worldMap = createAstralMap({ worldPage, data, editorSlot, announce });
  const camera = createAstralCamera({
    worldPage,
    announce,
    paintIsland: worldMap.paintIsland,
    focusIsland: worldMap.focusIsland,
    onSettled: data.flush,
    onViewChange: () =>
      worldMap.update(data.current, data.current.places, camera),
  });
  const adminChat = createAstralAdminChat({
    credential: data.authorizedToken,
    hideAccess: data.hideAccess,
    readResident: (id) => chatPage.readResident(id),
    onLatest: (id, seq) => chatPage.onLatest(id, seq),
    markSeen: (id, seq) => chatPage.markSeen(id, seq),
  });
  const chatPage = createAstralChatPage({
    chat: adminChat,
    credential: data.authorizedToken,
    onUnreadChange: () => place.updateChatPreview(),
  });
  const place = createAstralPlace({
    placePage,
    data,
    editorSlot,
    chatPage,
    routePlace: astralPlaceId,
    announce,
    directory,
    onAssetsReady: renderRoute,
    openChronicle: chronicle.open,
  });

  function renderRoute(focus = false) {
    if (restoringHistory || !data.current) return;
    // Projection refreshes must let the hashchange handler approve the route first.
    if (
      !focus &&
      editorSlot.close?.approveClose &&
      renderedLocation !== location.href
    )
      return;
    const bookmark = readAstralBookmark(data.current.viewPlaces);
    if (bookmark.archive) {
      location.replace(bookmark.archive);
      return;
    }
    const entered = renderedLocation !== location.href;
    renderedLocation = location.href;
    if (focus) {
      editorSlot.close?.();
      chronicle.close();
      place.clearFeedback();
    }
    const inPlace = Boolean(bookmark.id);
    const wasInPlace = !placePage.hidden;
    const enteringMap = worldPage.hidden && !inPlace && !bookmark.chat;
    gate.hidden = true;
    directory.hidden = false;
    if (bookmark.missingRoom) announce("这个书签没有可用的居民房间。");
    const restorePlaceFocus = chatPage.route(bookmark.chat, bookmark.id);
    worldPage.hidden = inPlace || Boolean(bookmark.chat);
    placePage.hidden = !inPlace;
    const worldLink = byId("astral-world-link");
    const chatLink = byId("astral-chat-open");
    if (bookmark.chat) {
      worldLink.removeAttribute("aria-current");
      chatLink.setAttribute("aria-current", "page");
    } else {
      worldLink.setAttribute("aria-current", inPlace ? "location" : "page");
      chatLink.removeAttribute("aria-current");
    }

    let heading = byId("astral-world-title");
    if (inPlace) {
      heading = place.update(bookmark.id, bookmark.page);
      if (bookmark.open) place.openBookmark(bookmark.open);
      if (
        (entered || focus) &&
        !bookmark.open &&
        bookmark.focus &&
        place.focusStudy(bookmark.focus)
      )
        return;
    } else {
      if (wasInPlace) place.clear();
      if (enteringMap) camera.fitIfFitted();
      if (bookmark.chat) heading = byId("astral-chat-title");
    }
    if (
      focus &&
      !bookmark.open &&
      !(
        bookmark.chat &&
        document.activeElement.matches(
          ".astral-chat textarea, #astral-chat-directory a, #astral-chat-directory-toggle, #astral-chat-search",
        )
      )
    ) {
      window.scrollTo(0, 0);
      const target = restorePlaceFocus && byId("astral-place-chat-open");
      (target || heading).focus({ preventScroll: true });
    }
  }

  shell.querySelector(".astral-skip").onclick = (event) => {
    event.preventDefault();
    root.focus();
  };
  window.addEventListener("hashchange", () => {
    const marked = history.state?.astralPosition;
    const destination = marked ?? historyPosition + 1;
    if (restoringHistory && destination === historyPosition) {
      restoringHistory = false;
      return;
    }
    if (editorSlot.close?.approveClose?.() === false) {
      // Undo the history traversal without rewriting the destination's URL.
      restoringHistory = true;
      history.go(historyPosition - destination);
      return;
    }
    historyPosition = destination;
    if (marked === undefined) markHistoryPosition(destination);
    renderRoute(true);
  });
  await data.refresh();
}

setupAttribution();
await openWorld();
