import { createAstralAdminChat } from "./astral-admin-chat.mjs";
import { createAstralCamera } from "./astral-camera.mjs";
import { byId, createAstralMap, element } from "./astral-map.mjs";
import { createAstralPlace } from "./astral-place.mjs";
import { createAstralSync } from "./astral-sync.mjs";
import { homeRequestSignal } from "./projection-poll.mjs";

const paperRoute = () =>
  location.hash
    ? location.hash !== "#world" && !location.hash.startsWith("#place/")
    : ["board", "guide", "edit"].includes(
        new URLSearchParams(location.search).get("open"),
      );

const initialPaper = paperRoute();
const paper = byId("paper-home");
const shell = byId("astral-home");
shell.hidden = initialPaper;
paper.hidden = !initialPaper;

let changeWorldRoute;
window.addEventListener("hashchange", (event) => {
  if (initialPaper !== paperRoute()) location.reload();
  else changeWorldRoute?.(event);
});

function routePlace() {
  try {
    return decodeURIComponent(location.hash.slice("#place/".length));
  } catch {
    return "";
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

async function openWorld() {
  const gate = byId("astral-gate");
  const worldPage = byId("astral-world");
  const placePage = byId("astral-place");
  const root = byId("astral-content");
  const editorSlot = { close: undefined };

  function announce(text) {
    byId("astral-announcement").textContent = text;
  }

  const data = createAstralSync({
    shell,
    gate,
    routePlace,
    shouldDefer: () => camera.gesturing,
    onWorld(current, previous) {
      const { scrollX, scrollY } = window;
      worldMap.update(current, previous, camera);
      renderRoute();
      if (scrollX !== window.scrollX || scrollY !== window.scrollY)
        window.scrollTo(scrollX, scrollY);
    },
    onClear() {
      worldPage.hidden = placePage.hidden = true;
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
    credential: data.credential,
    hideAccess: data.hideAccess,
    refresh: data.refresh,
  });
  const place = createAstralPlace({
    placePage,
    data,
    editorSlot,
    adminChat,
    routePlace,
    announce,
    onAssetsReady: renderRoute,
  });

  function renderRoute(focus = false) {
    if (!data.current || paperRoute()) return;
    if (focus) {
      editorSlot.close?.();
      place.clearFeedback();
    }
    const inPlace = location.hash.startsWith("#place/");
    const enteringMap = worldPage.hidden && !inPlace;
    gate.hidden = true;
    worldPage.hidden = inPlace;
    placePage.hidden = !inPlace;
    byId("astral-world-link").setAttribute(
      "aria-current",
      inPlace ? "location" : "page",
    );

    let heading = byId("astral-world-title");
    if (inPlace) {
      const id = routePlace();
      heading = place.update(id, worldMap.residentNames);
      if (place.focusStory(id)) return;
    } else if (enteringMap) {
      place.clear();
      camera.fitIfFitted();
    }
    if (focus) {
      window.scrollTo(0, 0);
      heading.focus({ preventScroll: true });
    }
  }

  shell.querySelector(".astral-skip").onclick = (event) => {
    event.preventDefault();
    root.focus();
  };
  changeWorldRoute = (event) => {
    if (editorSlot.close?.approveClose && !editorSlot.close.approveClose()) {
      history.replaceState(null, "", event.oldURL);
      return;
    }
    renderRoute(true);
  };
  await data.refresh();
}

if (initialPaper) {
  document.title = "纸页小窝";
  for (const style of document.querySelectorAll("[data-paper-style]"))
    style.media = "all";
  const status = byId("gate").querySelector("p");
  const loadPaper = () =>
    globalThis.loadOptionalModule(new URL("./app.mjs", import.meta.url), {
      status,
      message: "暂时无法打开纸页小窝。",
      retry: loadPaper,
    });
  await loadPaper();
} else {
  for (const style of document.querySelectorAll("[data-astral-shared]"))
    style.media = "all";
  setupAttribution();
  await openWorld();
}
