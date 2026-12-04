import { paperElement as el } from "../home-preview/paper-board.mjs";
import { areaAction } from "./area-kinds.mjs";
import { openHabitat } from "./habitat.js";
import { renderGuide, renderBoardPreferences } from "./interiors.mjs";
import { createSocialView } from "./social.mjs";
import { mountHomeContent } from "./home-content-panel.mjs";
import { mountDesktopSettings } from "./home-desktop-panel.mjs";

const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );

function mountLibrary(root, { active }) {
  const surface = el("div", "story-surface astral-story-library");
  const nav = el("nav", "story-nav");
  nav.setAttribute("aria-label", "书架操作");
  const refresh = el("button", "refresh", "刷新书架");
  refresh.type = "button";
  refresh.dataset.action = "refresh";
  nav.append(refresh);
  const workspace = el("div", "", "正在打开故事会…");
  workspace.id = "story-workspace";
  const status = el("p");
  status.id = "story-status";
  status.setAttribute("role", "status");
  surface.append(nav, workspace, status);
  root.append(surface);
  let dispose;
  async function load() {
    workspace.setAttribute("aria-busy", "true");
    const loaded = await globalThis.loadOptionalModule(
      new URL("./stories.mjs", import.meta.url),
      { status, message: "暂时无法打开书架。", retry: load, active },
    );
    if (!active()) return;
    if (loaded) dispose = loaded.mountStories(surface);
    else {
      workspace.removeAttribute("aria-busy");
      workspace.textContent = "";
    }
  }
  void load();
  return () => dispose?.();
}

function mountSocial(root, { api, active, action, route }) {
  const view = createSocialView({
    root,
    api,
    isActive: active,
    ...(action === "letters"
      ? { roomOwnerAgentId: route.agentId, presentation: "letters" }
      : {}),
  });
  view.render();
  return () => view.close();
}

function mountBoard(root, { api, active, toast }) {
  const view = window.createBoardView({
    getRoot: () => root,
    isActive: active,
    api,
    esc,
    notice: toast,
    action: (fn) =>
      Promise.resolve()
        .then(fn)
        .catch((e) => toast(e.message)),
    fold: (id, title, body, { summary }) =>
      `<details class="board-settings"><summary>留言板约定</summary><div class="board-settings-body"><p>${esc(summary)}</p>${body}</div></details>`,
    operate: () =>
      renderBoardPreferences({
        root: root.querySelector(".board-settings-body"),
        api,
        isActive: active,
        onSaved: () => view.render(),
        onError: (error) => toast(error.message),
      }),
  });
  view.render().catch((e) => toast(e.message));
  return () => view.close();
}

function mountHabitat(
  root,
  { active, api, closeReader, overview, signal, visit },
) {
  return openHabitat(root, {
    residents: overview.habitatResidents || [],
    read: (id, itemAfter) => {
      const params = new URLSearchParams({ agentId: id });
      if (itemAfter) params.set("itemAfter", itemAfter);
      return api("/api/home/habitat?" + params, undefined, undefined, signal);
    },
    current: active,
    visit(place, id) {
      closeReader();
      visit(place, id);
    },
  });
}

const title = (action) => () => areaAction(action).title;

export const homePanels = {
  library: { title: title("library"), mount: mountLibrary },
  facility: {
    title: ({ facility }) => facility.label || facility.name || "场所摆件",
    mount(root, { place }) {
      root.append(el("p", "", "所在场所 · " + place.name));
    },
  },
  habitat: { title: title("habitat"), mount: mountHabitat },
  desktop: { title: title("desktop"), mount: mountDesktopSettings },
  social: { title: title("social"), mount: mountSocial },
  letters: {
    title: ({ ownerName }) => `${ownerName}的信件`,
    mount: mountSocial,
  },
  board: { title: title("board"), mount: mountBoard },
  intro: { title: title("intro"), mount: mountHomeContent },
  works: { title: title("works"), mount: mountHomeContent },
  gifts: { title: title("gifts"), mount: mountHomeContent },
  guide: { title: title("guide"), mount: renderGuide },
};
