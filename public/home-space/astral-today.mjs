import { seriesButton } from "./astral-series-panel.mjs";
import { byId, element as el } from "./astral-map.mjs";
import {
  homeRequestSignal,
  projectionAccessDenied,
} from "./projection-poll.mjs";

export function showTitle(show) {
  return show.series
    ? show.series.name + " · 第 " + show.edition + " 届 · " + show.theme
    : show.theme;
}
export function appendExhibits(row, show) {
  const slots = [
    ...(show.entries ?? []),
    ...(show.vacantSlots ?? []).map((slot) => ({ slot, vacant: true })),
  ];
  for (const entry of slots.sort(
    (a, b) => (a.slot ?? Infinity) - (b.slot ?? Infinity),
  )) {
    const line = el(
      "span",
      {},
      entry.vacant
        ? "此处暂空 · 展品已收起"
        : [entry.title ?? entry.kind, entry.authorName]
            .filter(Boolean)
            .join(" · ") +
            (entry.credit ? "（灵感源自 " + entry.credit + " 的展品）" : ""),
    );
    if (entry.vacant) line.style.opacity = "0.65";
    row.append(el("br"), line);
  }
  return row;
}
const day = 86400000;
export function time(ms, dayOnly = false) {
  const date = "第 " + (Math.floor(ms / day) + 1) + " 日";
  const digits = (n) => String(Math.floor(n)).padStart(2, "0");
  return dayOnly
    ? date
    : date +
        " " +
        digits((ms % day) / 3600000) +
        ":" +
        digits((ms % 3600000) / 60000);
}
const link = (href, label) => el("a", { href }, label);
const button = (label, click) => {
  const node = el("button", { type: "button" }, label);
  node.onclick = click;
  return node;
};
export const todayHref = (type, id) =>
  "#today/" + type + "/" + encodeURIComponent(id);

export function createToday(data) {
  const root = byId("astral-today"),
    title = byId("astral-today-title"),
    now = byId("today-now"),
    upcoming = byId("today-next"),
    list = byId("today-changes"),
    status = byId("today-status"),
    controls = byId("today-pages");
  let token, worldId, key, query, request, next, restore, signature;
  let cursors = [];
  const urls = new Set();
  const placeName = (id) => data.current?.places.get(id)?.name ?? "公共地点";
  const here = (id) => link("#place/" + encodeURIComponent(id), placeName(id));
  function resetList() {
    list.replaceChildren();
    for (const url of urls) URL.revokeObjectURL(url);
    urls.clear();
    signature = undefined;
  }
  function clear() {
    request?.abort();
    request = undefined;
    resetList();
    byId("today-time").textContent = "";
    now.replaceChildren();
    upcoming.replaceChildren();
    controls.replaceChildren();
  }
  function hide() {
    clear();
    root.hidden = true;
    title.textContent = status.textContent = "";
    token = worldId = undefined;
  }
  function interrupted() {
    if (root.hidden) return;
    clear();
    status.textContent = "连接中断，恢复后重新核验。";
  }
  window.addEventListener("offline", interrupted);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) interrupted();
  });
  function remember() {
    if (root.hidden) return;
    const target = document.activeElement.closest("details");
    history.replaceState(
      {
        ...history.state,
        today: {
          worldId,
          query,
          cursors,
          scroll: window.scrollY,
          opened: target?.dataset.key,
        },
      },
      "",
    );
  }
  root.addEventListener("click", (e) => {
    if (e.target.closest("a")) remember();
  });

  function route(bookmark) {
    if (!bookmark) {
      if (!root.hidden) hide();
      return;
    }
    root.hidden = false;
    token = data.authorizedToken();
    if (!token) return;
    worldId = data.current.world.worldId;
    key = "gaia:today:admin:" + worldId;
    restore = history.state?.today;
    if (restore?.worldId !== worldId) restore = undefined;
    let since = {};
    if (!bookmark.type) {
      try {
        since = JSON.parse(localStorage.getItem(key)) ?? {};
      } catch {
        /* Storage is optional. */
      }
    }
    query =
      restore?.query ??
      (bookmark.type === "all"
        ? {}
        : bookmark.type
          ? { [bookmark.type]: bookmark.id }
          : since);
    cursors = restore?.cursors ?? [];
    title.textContent =
      bookmark.type === "place"
        ? placeName(bookmark.id) + "的往事"
        : bookmark.type === "item"
          ? "物件往事"
          : bookmark.type === "all"
            ? "小镇往事"
            : "今日星屿";
    byId("today-all").hidden = Boolean(bookmark.type);
    byId("today-return").hidden = !bookmark.type;
    byId("today-changes-title").textContent = bookmark.type
      ? "时间线"
      : "上次来过以后";
    clear();
    status.textContent = "正在翻阅…";
    void refresh();
  }

  // Keep keyboard focus on live links when polling returns the same rows.
  function showRows(parent, rows) {
    if (
      parent.childElementCount === rows.length &&
      rows.every((row, i) => row.isEqualNode(parent.children[i]))
    )
      return;
    parent.replaceChildren(...rows);
  }

  function present(v) {
    const lines = [];
    const verified = new Date().toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
    });
    byId("today-time").textContent = v.season + " · " + time(v.now);
    for (const role of v.residents) {
      const row = el("li", {}, role.name + " · ");
      if (role.destination)
        row.append(
          "从 ",
          here(role.place),
          " 前往 ",
          here(role.destination),
          "，预计 " + time(role.dueAt) + " 抵达",
        );
      else row.append(here(role.place));
      if (role.state !== "online")
        row.append(
          " · " +
            (role.state === "paused" ? "暂停" : "离线") +
            "，" +
            verified +
            " 核验",
        );
      lines.push(row);
    }
    const schedule = [];
    for (const show of v.exhibitions) {
      const row = el(
        "li",
        {},
        (show.statusLabel ?? "展出中") + " · " + showTitle(show) + " · ",
      );
      row.append(here(show.place));
      appendExhibits(row, show);
      (show.phase && show.phase !== "open" ? schedule : lines).push(row);
    }
    showRows(
      now,
      lines.length ? lines : [el("li", {}, "此刻没有公开的在场记录。")],
    );

    for (const entry of v.activities) {
      const row = el(
        "li",
        {},
        (entry.kind === "care-circle" ? "共同照料" : "邻里聚会") +
          (entry.status === "open" ? " · 可加入 · " : " · 进行中 · "),
      );
      row.append(here(entry.place), " · 至 " + time(entry.untilMs));
      schedule.push(row);
    }
    const g = v.gathering;
    if (g) {
      const row = el("li", {}, g.label + " · ");
      row.append(here(g.place), " · " + time(g.start) + " 至 " + time(g.end));
      schedule.push(row);
    }
    schedule.push(
      el("li", {}, time(v.nextSeason.at) + " · 进入" + v.nextSeason.label),
    );
    showRows(upcoming, schedule);
  }

  async function photo(target, id) {
    const auth = token;
    target.disabled = true;
    try {
      const response = await fetch(
        "/api/home-astral-gazette?" + new URLSearchParams({ photoId: id }),
        {
          headers: { "x-admin-token": auth },
          signal: homeRequestSignal(),
          cache: "no-store",
        },
      );
      if (!target.isConnected || auth !== data.authorizedToken()) return;
      if (response.status === 401) return data.hideAccess();
      if (!response.ok) throw Error();
      const blob = await response.blob();
      if (!target.isConnected || auth !== data.authorizedToken()) return;
      const url = URL.createObjectURL(blob);
      urls.add(url);
      target.replaceWith(el("img", { src: url, alt: "当时的公开合影" }));
    } catch {
      target.replaceWith(el("p", { role: "status" }, "这张合影暂不可见。"));
    }
  }
  function entry(e) {
    const row = el("details", { "data-key": e.key });
    const summary = el("summary");
    const subtitle =
      time(e.atMs, e.dayOnly) + " · " + (e.place ? placeName(e.place) : "全镇");
    summary.append(
      el("small", {}, subtitle),
      el(
        "strong",
        {},
        e.kind === "page" || e.kind === "growth"
          ? e.title.replace(/^第 \d+ 个潮汐日 · /, "")
          : e.title,
      ),
    );
    const proof = el("ul");
    for (const p of e.evidence)
      proof.append(
        el(
          "li",
          {},
          p.source +
            " #" +
            p.seq +
            (p.atMs === undefined ? "" : " · " + time(p.atMs)),
        ),
      );
    row.append(summary, proof);
    if (e.seriesId) row.append(seriesButton(data, e.seriesId));
    for (const id of e.photos ?? [])
      row.append(
        button("查看当时的合影", (ev) => void photo(ev.currentTarget, id)),
      );
    const links = el("div", { class: "today-links" });
    if (e.place)
      links.append(
        link(
          "#place/" + encodeURIComponent(e.place),
          "去现在的" + placeName(e.place),
        ),
        link(todayHref("place", e.place), "地点往事"),
      );
    if (e.item) links.append(link(todayHref("item", e.item), "物件往事"));
    row.append(links);
    return row;
  }

  function flip(forward) {
    request?.abort();
    request = undefined;
    if (forward) cursors.push(next);
    else cursors.pop();
    resetList();
    controls.replaceChildren();
    status.textContent = "正在翻页…";
    byId("today-changes-title").focus();
    void refresh();
  }
  function render(v) {
    present(v);
    const snapshot = JSON.stringify([v.entries, v.next]);
    if (snapshot === signature) return;
    resetList();
    signature = snapshot;
    next = v.next;
    const additions = v.entries.filter((e) =>
      ["growth", "item", "space", "game"].includes(e.kind),
    );
    if (location.hash === "#today" && additions.length) {
      const group = el("section");
      group.append(el("h3", {}, "小镇新添了什么"), ...additions.map(entry));
      list.append(group);
    }
    const rest = list.childElementCount
      ? v.entries.filter((e) => !additions.includes(e))
      : v.entries;
    if (list.childElementCount && rest.length)
      list.append(el("h3", {}, "其他往事"));
    list.append(...rest.map(entry));
    status.textContent = v.entries.length
      ? ""
      : query.place || query.item
        ? "这段没有记录。"
        : "安静的一天，没有新的公开变化。";
    controls.replaceChildren();
    if (cursors.length) controls.append(button("上一页", () => flip(false)));
    if (next) controls.append(button("下一页", () => flip(true)));
    if (restore) {
      const state = restore;
      restore = undefined;
      const row = [...list.querySelectorAll("details")].find(
        (item) => item.dataset.key === state.opened,
      );
      if (row) {
        row.open = true;
        row.querySelector("summary").focus({ preventScroll: true });
      }
      window.scrollTo(0, state.scroll);
    }
  }

  async function refresh() {
    if (request || root.hidden || document.hidden || !token) return;
    const controller = new AbortController();
    request = controller;
    const params = new URLSearchParams({ ...query, ...cursors.at(-1) });
    try {
      const response = await fetch("/api/gaia/astral-today?" + params, {
        headers: { "x-admin-token": token },
        signal: homeRequestSignal(controller.signal),
        cache: "no-store",
      });
      if (controller.signal.aborted || token !== data.authorizedToken()) return;
      if (projectionAccessDenied(response)) return data.hideAccess();
      if (!response.ok) throw Error();
      const v = await response.json();
      if (
        controller.signal.aborted ||
        document.hidden ||
        token !== data.authorizedToken()
      )
        return;
      if (v.worldId !== worldId) return data.hideAccess();
      query.throughPage = v.throughPage;
      query.throughEvent = v.throughEvent;
      render(v);
      // Only a complete, successfully displayed window advances this browser.
      if (!next && location.hash === "#today") {
        try {
          const old = JSON.parse(localStorage.getItem(key)) ?? {};
          localStorage.setItem(
            key,
            JSON.stringify({
              sincePage: Math.max(old.sincePage ?? 0, v.throughPage),
              sinceEvent: Math.max(old.sinceEvent ?? 0, v.throughEvent),
            }),
          );
        } catch {
          /* Reading remains available without persistent browser storage. */
        }
      }
    } catch {
      if (!controller.signal.aborted) interrupted();
    } finally {
      if (request === controller) request = undefined;
    }
  }
  return { route, hide, refresh };
}
