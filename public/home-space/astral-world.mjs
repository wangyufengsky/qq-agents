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

async function openWorld() {
  const gate = byId("astral-gate");
  const worldPage = byId("astral-world");
  const placePage = byId("astral-place");
  const root = byId("astral-content");
  const editorSlot = { close: undefined };
  const directory = byId("astral-home-directory");
  let renderedLocation;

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
      place.clear();
      place.clearFeedback();
      worldMap.clear();
      announce("");
    },
  });
  const worldMap = createAstralMap({ worldPage, data, editorSlot, announce });
  const camera = createAstralCamera({
    worldPage,
    announce,
    paintIsland: worldMap.paintIsland,
    focusIsland: worldMap.focusIsland,
    onSettled: data.flush,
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
  });

  function renderRoute(focus = false) {
    if (!data.current) return;
    const bookmark = readAstralBookmark(data.current.viewPlaces);
    if (bookmark.archive) {
      location.replace(bookmark.archive);
      return;
    }
    const entered = renderedLocation !== location.href;
    renderedLocation = location.href;
    if (focus) {
      editorSlot.close?.();
      place.clearFeedback();
    }
    const inPlace = Boolean(bookmark.id);
    const wasInPlace = !placePage.hidden;
    const enteringMap = worldPage.hidden && !inPlace && !bookmark.chat;
    gate.hidden = true;
    directory.hidden = false;
    if (bookmark.missingRoom) announce("这个书签没有可用的居民房间。");
    chatPage.route(bookmark.chat, bookmark.id);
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
      heading.focus({ preventScroll: true });
    }
  }

  shell.querySelector(".astral-skip").onclick = (event) => {
    event.preventDefault();
    root.focus();
  };
  window.addEventListener("hashchange", (event) => {
    if (editorSlot.close?.approveClose && !editorSlot.close.approveClose()) {
      history.replaceState(null, "", event.oldURL);
      return;
    }
    renderRoute(true);
  });
  await data.refresh();
}

setupAttribution();
await openWorld();
