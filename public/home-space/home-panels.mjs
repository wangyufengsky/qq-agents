import { element as el } from "./dom.mjs";
import { areaAction } from "./area-kinds.mjs";
import { openHabitat } from "./habitat.js";
import { renderGuide, renderBoardPreferences } from "./interiors.mjs";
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
    const loaded = await globalThis.loadOptionalModule(
      new URL("./stories.mjs", import.meta.url),
      { status, message: "暂时无法打开书架。", busy: workspace, active },
    );
    if (!active()) return;
    if (loaded) dispose = loaded.mountStories(surface);
  }
  void load();
  return () => dispose?.();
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
    mount(root, { place, facility, api, active, signal, onUsed }) {
      root.append(el("p", "", "所在场所 · " + place.name));
      const work = facility.work;
      if (work?.template) {
        const link = el("a", "", "看看这件物件的往事");
        link.href = "#today/item/" + encodeURIComponent(facility.id);
        const history = el("p");
        history.append(link);
        root.append(
          el("p", "", "制作者 · " + work.creatorName),
          el("p", "", work.description),
          ...(work.derivedFrom
            ? [
                el(
                  "p",
                  "",
                  "改编自 " + work.derivedFrom.originalAuthorName + " 的做法",
                ),
              ]
            : []),
          el(
            "small",
            "",
            work.template.authorAvatarId === work.creatorAvatarId
              ? "按自己的做法制成"
              : "按 " + work.template.authorName + " 分享的做法制成",
          ),
        );
        const card = el("div", "home-text-card astral-piece");
        const current = el("p");
        const counter = el("small");
        const feedback = el("p");
        const use = el("button", "piece-use", work.interaction.label);
        use.type = "button";
        counter.setAttribute("aria-live", "polite");
        current.setAttribute("aria-live", "polite");
        feedback.setAttribute("role", "status");
        const pages = work.interaction.pages;
        function display(index) {
          if (!pages) return;
          current.textContent = pages[index - 1];
          current.classList.toggle(
            "piece-page",
            current.textContent.length <= 32,
          );
          counter.textContent = "第 " + index + " / " + pages.length + " 页";
        }
        display(work.page);
        if (pages) card.append(current, counter);
        card.append(use, feedback);
        root.append(card, history);
        let requestId;
        use.onclick = async () => {
          requestId ??= crypto.randomUUID();
          use.disabled = true;
          try {
            const result = await api(
              "/api/gaia/astral-item",
              {
                placeId: place.id,
                target: facility.id,
                expectedVersion: facility.version,
                requestId,
              },
              "POST",
              signal,
            );
            if (!active()) return;
            requestId = undefined;
            onUsed?.();
            if (result.status !== "succeeded") {
              feedback.textContent = "摆件已经变化，请返回场所再看看。";
              return;
            }
            display(result.page);
            feedback.textContent = work.interaction.effect;
          } catch (error) {
            if (active())
              feedback.textContent = error.code
                ? error.message
                : "还没收到结果。再点一次可查询这次操作。";
          } finally {
            if (active()) use.disabled = false;
          }
        };
      }
    },
  },
  habitat: { title: title("habitat"), mount: mountHabitat },
  desktop: { title: title("desktop"), mount: mountDesktopSettings },
  letters: {
    title: ({ ownerName }) => `${ownerName}的信件`,
    mount(root, { route }) {
      const link = el("a", "", "在管理台查看访问归档");
      link.href =
        "/?" + new URLSearchParams({ view: "visits", agentId: route.agentId });
      root.append(link);
    },
  },
  board: { title: title("board"), mount: mountBoard },
  intro: { title: title("intro"), mount: mountHomeContent },
  works: { title: title("works"), mount: mountHomeContent },
  gifts: { title: title("gifts"), mount: mountHomeContent },
  guide: { title: title("guide"), mount: renderGuide },
};
