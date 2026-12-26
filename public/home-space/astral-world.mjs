import { createAstralAdminChat } from "./astral-admin-chat.mjs";
import { createAstralChatPage } from "./astral-chat-page.mjs";
import { createAstralCamera } from "./astral-camera.mjs";
import { byId, createAstralMap, element } from "./astral-map.mjs";
import { createAstralPlace } from "./astral-place.mjs";
import { createToday } from "./astral-today.mjs";
import { createAstralSync } from "./astral-sync.mjs";
import { astralPlaceId, readAstralBookmark } from "./home-router.mjs";
import { homeRequestSignal } from "./projection-poll.mjs";

const shell = byId("astral-home");
const atmospherePill = byId("astral-world-atmosphere");
const phaseLabels = {
  dawn: "破晓",
  morning: "清晨",
  afternoon: "午后",
  dusk: "黄昏",
  night: "星夜",
};
const weatherLabels = {
  drizzle: "细雨",
  storm: "风暴",
  "sea-fog": "海雾",
  "after-rain": "雨后",
  meteors: "流星夜",
  sun: "晴朗",
  clear: "晴朗",
};
const tideLabels = {
  low: "退潮",
  high: "涨潮",
};

function syncAtmosphere(world, place) {
  const source = place?.dayPhase ? place : world?.atmosphere;
  if (!source) {
    delete shell.dataset.phase;
    delete shell.dataset.weather;
    if (atmospherePill) {
      atmospherePill.textContent = "";
      atmospherePill.hidden = true;
    }
    return;
  }
  const phase = source.dayPhase || world?.atmosphere?.dayPhase;
  const sky = source.sky || world?.atmosphere?.sky;
  const weather = source.weather || world?.atmosphere?.weather;
  const tide = source.tide || world?.atmosphere?.tide;
  const season = source.season?.label || world?.atmosphere?.season?.label;
  if (phase) shell.dataset.phase = phase;
  else delete shell.dataset.phase;
  const visualWeather = ["drizzle", "storm"].includes(weather)
    ? weather
    : ["sea-fog", "after-rain", "meteors"].includes(sky)
      ? sky
      : "";
  if (visualWeather) shell.dataset.weather = visualWeather;
  else delete shell.dataset.weather;
  const parts = [
    phase && phaseLabels[phase],
    season,
    tide && tideLabels[tide],
    (sky && weatherLabels[sky]) || (weather && weatherLabels[weather]),
  ].filter(Boolean);
  if (atmospherePill) {
    atmospherePill.textContent = parts.join(" · ");
    atmospherePill.hidden = !parts.length;
  }
}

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
  const editorSlot = {
    close: undefined,
    release() {
      editorSlot.close = undefined;
      syncUnrestoredRoute();
    },
  };
  const directory = byId("astral-home-directory");
  let renderedLocation;
  let restoringHistory;
  const browserNavigation = window.navigation;
  const historyEntry = () => ({
    key: browserNavigation?.currentEntry?.key,
    state: history.state,
    length: history.length,
  });
  function markHistoryPosition(
    astralPosition = 0,
    astralTrail = crypto.randomUUID(),
  ) {
    history.replaceState({ ...history.state, astralPosition, astralTrail }, "");
  }
  if (history.state?.astralPosition === undefined) markHistoryPosition();
  let activeEntry = historyEntry();

  function acceptHistory() {
    if (history.state?.astralPosition === undefined) {
      // An unmarked traversal is ambiguous in the classic History API.
      if (
        activeEntry.state?.astralPosition !== undefined &&
        history.length === activeEntry.length + 1
      )
        markHistoryPosition(
          activeEntry.state.astralPosition + 1,
          activeEntry.state.astralTrail ?? null,
        );
      else markHistoryPosition();
    }
    activeEntry = historyEntry();
    renderRoute(true);
  }

  function syncUnrestoredRoute() {
    // The address can lead the rendered route if the browser refused recovery.
    if (
      restoringHistory ||
      !renderedLocation ||
      renderedLocation === location.href ||
      editorSlot.close?.approveClose
    )
      return;
    activeEntry = historyEntry();
    renderRoute(true);
  }

  function restoreHistory() {
    const source = activeEntry;
    const url = renderedLocation;
    const attempt = {};
    restoringHistory = attempt;
    function restoreWithoutTraversal() {
      if (restoringHistory !== attempt) return;
      clearTimeout(attempt.timer);
      restoringHistory = undefined;
      if (location.href !== url) {
        try {
          // Keep the destination intact when the browser cannot revisit the source entry.
          history.pushState(
            {
              ...source.state,
              astralPosition: 0,
              astralTrail: crypto.randomUUID(),
            },
            "",
            url,
          );
        } catch {
          syncUnrestoredRoute();
          return;
        }
      }
      activeEntry = historyEntry();
    }
    try {
      if (source.key) {
        const { committed, finished } = browserNavigation.traverseTo(
          source.key,
        );
        void Promise.all([committed, finished]).catch(restoreWithoutTraversal);
        return;
      }
      const target = history.state;
      const offset =
        (target?.astralTrail ?? null) === (source.state?.astralTrail ?? null)
          ? source.state?.astralPosition - target?.astralPosition
          : 0;
      if (offset) {
        // Unlike traverseTo, history.go may fail without an event or a receipt.
        attempt.timer = setTimeout(restoreWithoutTraversal, 1000);
        history.go(offset);
        return;
      }
    } catch {
      // History mutations can be rejected by the browser.
    }
    restoreWithoutTraversal();
  }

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
    onVerified: () => void today.refresh(),
    onClear() {
      syncAtmosphere();
      today.hide();
      worldPage.hidden = placePage.hidden = directory.hidden = true;
      directory.open = false;
      renderedLocation = undefined;
      clearTimeout(restoringHistory?.timer);
      restoringHistory = undefined;
      activeEntry = historyEntry();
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
  const today = createToday(data);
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
    const enteringMap =
      worldPage.hidden && !inPlace && !bookmark.chat && !bookmark.today;
    gate.hidden = true;
    directory.hidden = false;
    if (bookmark.missingRoom) announce("这个书签没有可用的居民房间。");
    const restorePlaceFocus = chatPage.route(bookmark.chat, bookmark.id);
    worldPage.hidden = inPlace || Boolean(bookmark.chat || bookmark.today);
    if (entered) today.route(bookmark.today);
    const todayLink = byId("astral-today-link");
    if (bookmark.today) todayLink.setAttribute("aria-current", "page");
    else todayLink.removeAttribute("aria-current");
    placePage.hidden = !inPlace;
    const worldLink = byId("astral-world-link");
    const chatLink = byId("astral-chat-open");
    if (bookmark.today) {
      worldLink.removeAttribute("aria-current");
      chatLink.removeAttribute("aria-current");
    } else if (bookmark.chat) {
      worldLink.removeAttribute("aria-current");
      chatLink.setAttribute("aria-current", "page");
    } else {
      worldLink.setAttribute("aria-current", inPlace ? "location" : "page");
      chatLink.removeAttribute("aria-current");
    }

    let heading = byId("astral-world-title");
    syncAtmosphere(
      data.current.world,
      inPlace ? data.current.viewPlaces.get(bookmark.id) : undefined,
    );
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
      if (bookmark.today) heading = byId("astral-today-title");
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
    if (restoringHistory) {
      clearTimeout(restoringHistory.timer);
      restoringHistory = undefined;
    }
    if (location.href === renderedLocation) {
      activeEntry = historyEntry();
      return;
    }
    if (editorSlot.close?.approveClose?.() === false) {
      restoreHistory();
      return;
    }
    acceptHistory();
  });
  await data.refresh();
}

setupAttribution();
await openWorld();
