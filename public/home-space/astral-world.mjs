import { createAstralAdminChat } from "./astral-admin-chat.mjs";
import { createAstralChatDrawer } from "./astral-chat-drawer.mjs";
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
      chatDrawer.update(current.world);
      renderRoute();
      if (scrollX !== window.scrollX || scrollY !== window.scrollY)
        window.scrollTo(scrollX, scrollY);
    },
    onClear() {
      worldPage.hidden = placePage.hidden = directory.hidden = true;
      directory.open = false;
      renderedLocation = undefined;
      chatDrawer.clear();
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
    residentName: (id) => worldMap.residentNames.get(id) ?? id,
    markSeen: (id, seq) => chatDrawer.markSeen(id, seq),
    openDrawer: (id) => chatDrawer.open(id),
  });
  const chatDrawer = createAstralChatDrawer({
    chat: adminChat,
    credential: data.authorizedToken,
    visiblePlace: astralPlaceId,
  });
  const place = createAstralPlace({
    placePage,
    data,
    editorSlot,
    adminChat,
    routePlace: astralPlaceId,
    announce,
    directory,
    onAssetsReady: renderRoute,
  });

  function renderRoute(focus = false) {
    if (!data.current) return;
    const bookmark = readAstralBookmark(data.current.viewPlaces);
    const entered = renderedLocation !== location.href;
    renderedLocation = location.href;
    if (focus) {
      editorSlot.close?.();
      place.clearFeedback();
    }
    const inPlace = Boolean(bookmark.id);
    const enteringMap = worldPage.hidden && !inPlace;
    gate.hidden = true;
    directory.hidden = false;
    if (bookmark.missingRoom) announce("这个书签没有可用的居民房间。");
    worldPage.hidden = inPlace;
    placePage.hidden = !inPlace;
    byId("astral-world-link").setAttribute(
      "aria-current",
      inPlace ? "location" : "page",
    );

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
    } else if (enteringMap) {
      place.clear();
      camera.fitIfFitted();
    }
    if (focus && !bookmark.open) {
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
    chatDrawer.close();
    renderRoute(true);
  });
  await data.refresh();
}

setupAttribution();
await openWorld();
