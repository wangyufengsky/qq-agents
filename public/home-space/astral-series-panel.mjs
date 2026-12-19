import { element as el } from "./astral-map.mjs";
import {
  homeRequestSignal,
  projectionAccessDenied,
} from "./projection-poll.mjs";

function button(label, run) {
  const b = el("button", { type: "button" }, label);
  b.onclick = run;
  return b;
}

function pager(data, host, params, render, label) {
  const more = button(label, load);
  host.append(more);
  async function load() {
    const token = data.authorizedToken();
    if (!token || more.disabled) return;
    more.disabled = true;
    try {
      const response = await fetch(
        "/api/gaia/astral-series?" + new URLSearchParams(params),
        {
          headers: { "x-admin-token": token },
          signal: homeRequestSignal(),
          cache: "no-store",
        },
      );
      if (projectionAccessDenied(response)) {
        host.closest("dialog")?.close();
        return data.hideAccess();
      }
      if (response.status === 404 && params.id) {
        host.close();
        return;
      }
      if (!response.ok) throw Error();
      const page = await response.json();
      if (!host.isConnected || token !== data.authorizedToken()) return;
      if (page.restart) {
        delete params.cursor;
        render(page, more);
        more.textContent = "展品有变化，重新查看";
        return;
      }
      render(page, more);
      if (page.nextCursor) {
        params.cursor = page.nextCursor;
        more.textContent = page.nextCursor.startsWith("h.")
          ? "加载更早改动"
          : label;
      } else more.remove();
    } catch {
      more.textContent = "暂时没读到，点此重试";
    } finally {
      more.disabled = false;
    }
  }
  return load;
}
export function pastSeries(data, place) {
  const list = el("details");
  list.append(el("summary", {}, "曾在此办过的系列"));
  const load = pager(
    data,
    list,
    { place },
    ({ seriesList }, more) => {
      for (const item of seriesList)
        more.before(seriesButton(data, item.id, item.name));
    },
    "加载更多系列",
  );
  list.ontoggle = () => {
    if (list.open) {
      list.ontoggle = null;
      void load();
    }
  };
  return list;
}
export function seriesButton(data, id, label = "系列传承") {
  return button(label, (event) => {
    const dialog = el("dialog", {
      class: "astral-dialog astral-series",
      "aria-label": "系列传承",
    });
    const history = el("details"),
      editions = el("section"),
      header = el("header");
    dialog.append(
      button("关闭", () => dialog.close()),
      header,
      history,
      editions,
    );
    dialog.onclose = () => dialog.remove();
    event.currentTarget.closest("#astral-home").append(dialog);
    dialog.showModal();
    const rows = new Map();
    const load = pager(
      data,
      dialog,
      { id },
      ({ series: s, restart }, more) => {
        if (restart) {
          rows.clear();
          for (const section of [header, history, editions])
            section.replaceChildren();
          return;
        }
        if (!header.childElementCount) {
          const ended = s.status === "concluded";
          header.append(
            el("h2", {}, s.name),
            el(
              "small",
              {},
              (ended ? "已圆满收官 · 共 " : "已办 ") + s.editionCount + " 届",
            ),
          );
          if (s.closingNote)
            header.append(
              el(
                "blockquote",
                {},
                "停办结语 · " +
                  s.closingNote +
                  " — " +
                  (s.editorName || "往届策展人"),
              ),
            );
          if (s.purpose || !ended)
            header.append(
              el("h3", {}, "为什么想办这个展"),
              el(
                "p",
                {},
                s.purpose || "还没写下办展缘由，现任策展人随时可以补上几句。",
              ),
            );
          header.append(
            el("h3", {}, "大家沿用的约定"),
            ...(s.conventions.length
              ? s.conventions
              : ["还没有记下约定，每一届都可以自由商量。"]
            ).map((text) => el("p", {}, text)),
          );
          history.append(
            el(
              "summary",
              {},
              "看看约定的改动记录（" + s.historyCount + " 次）",
            ),
          );
          editions.append(el("h3", {}, "历届回顾"));
        }
        for (const change of s.conventionHistory)
          history.append(
            el(
              "p",
              {},
              [
                "第 " + change.version + " 版",
                change.editorName,
                change.note,
                change.purpose,
                ...change.conventions,
              ]
                .filter(Boolean)
                .join(" · "),
            ),
          );
        for (const e of s.editions) {
          if (!rows.has(e.edition)) {
            const row = el("article");
            rows.set(e.edition, row);
            row.append(
              el("h4", {}, "第 " + e.edition + " 届 · " + e.theme),
              el(
                "small",
                {},
                [
                  e.placeName,
                  e.ownerName || "往届策展人",
                  e.partnerName,
                  { open: "展出中", ended: "已结束" }[e.phase] || "已定档",
                ]
                  .filter(Boolean)
                  .join(" · "),
              ),
            );
            editions.append(row);
          }
          for (const item of e.entries)
            rows
              .get(e.edition)
              .append(
                el(
                  "p",
                  {},
                  item.vacant
                    ? "此处暂空 · 展品已收起"
                    : [
                        item.title,
                        item.authorName,
                        item.credit && "灵感源自 " + item.credit,
                      ]
                        .filter(Boolean)
                        .join(" · "),
                ),
              );
        }
        if (!s.editions.length) history.open = true;
        dialog.append(more);
      },
      "加载更早届次",
    );
    void load();
  });
}
