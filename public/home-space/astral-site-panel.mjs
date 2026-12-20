import { element } from "./astral-map.mjs";

function controls(dialog, frame, data, token, target, expectedVersion, room) {
  const box = element("section", {
    class: "astral-web-controls",
    "aria-label": "使用作品",
  });
  const text = element("p", { "aria-live": "polite" }, "正在翻开…");
  const buttons = element("div");
  const status = element("small", { role: "status" });
  if (room) {
    const refresh = element("button", { type: "button" }, "刷新进度");
    refresh.onclick = () => run();
    const row = element("div", { class: "astral-web-room" });
    row.append(element("small", {}, "共同存档 · " + room), refresh);
    box.append(row);
  }
  box.append(text, buttons, status);
  dialog.append(box);
  let page;
  let busy = false;
  const pending = new Map();
  let port;
  const active = () =>
    dialog.open && dialog.isConnected && data.authorizedToken() === token;
  async function play(command) {
    const response = await fetch("/api/gaia/astral-web-play", {
      method: "POST",
      headers: { "x-admin-token": token, "content-type": "application/json" },
      body: JSON.stringify({ target, expectedVersion, room, ...command }),
    });
    if (response.status === 401 || response.status === 403) data.hideAccess();
    const value = await response.json();
    if (!response.ok && value.error !== "PAUSED") throw Error();
    return value;
  }
  async function run(actionId) {
    if (
      !active() ||
      busy ||
      (actionId !== undefined && !page?.actions.some((a) => a.id === actionId))
    )
      return;
    // A shared read cannot acknowledge a write. Keep each unconfirmed action
    // available to both the host controls and the author's page.
    const retry = pending.has(actionId);
    if (actionId !== undefined && !retry)
      pending.set(actionId, { actionId, requestId: crypto.randomUUID() });
    let confirmed = false;
    busy = true;
    status.textContent = "";
    try {
      let value = await play(pending.get(actionId));
      if (!active()) return;
      if (value.requestId) pending.delete(actionId);
      confirmed = retry && value.status === "succeeded";
      // Another action or visitor may have changed the save since the receipt.
      if (confirmed) {
        value = await play();
        if (!active()) return;
      }
      const paused = value.error === "PAUSED";
      if (room && value.reason === "GAIA_VERSION_CONFLICT") {
        status.textContent = "有人刚刚更新了共同存档，刷新进度再看看。";
        return;
      }
      if (value.readOnly || paused)
        status.textContent = "现在只能阅读，恢复活动后重新打开即可操作。";
      const next = paused && page ? { ...page, actions: [] } : value.page;
      if (!next) throw Error();
      page = next;
      text.textContent = page.text;
      const waiting = page.actions.filter((a) => pending.has(a.id));
      if (waiting.length)
        status.textContent =
          waiting.map((a) => "「" + a.label + "」").join("、") +
          "还没收到结果，再点同一按钮可确认。";
      else if (confirmed && !status.textContent)
        status.textContent = "上次操作已确认。";
      const focused = buttons.querySelector(":focus")?.value;
      buttons.replaceChildren(
        ...page.actions.map(({ id, label }) => {
          const button = element(
            "button",
            { type: "button", value: id },
            label,
          );
          button.onclick = () => run(id);
          return button;
        }),
      );
      if (focused)
        Array.from(buttons.children)
          .find((button) => button.value === focused)
          ?.focus({ preventScroll: true });
      port?.postMessage(page);
    } catch {
      if (!page) text.textContent = "";
      status.textContent = confirmed
        ? "上次操作已确认，暂时没读到最新进度。"
        : pending.has(actionId)
          ? "还没收到结果，再点同一个按钮可确认这次操作。"
          : "暂时没法继续，请重新打开，或先看看别的作品。";
    } finally {
      busy = false;
    }
  }
  // Each document gets its own port. Navigation must not replay an action.
  frame.addEventListener("load", () => {
    port?.close();
    if (!active()) return;
    const { port1, port2 } = new MessageChannel();
    port = port1;
    port1.onmessage = ({ data }) => {
      if (port === port1 && typeof data === "string") run(data);
    };
    frame.contentWindow.postMessage({ type: "gaia.play" }, "*", [port2]);
    if (page) port1.postMessage(page);
  });
  dialog.addEventListener("close", () => port?.close(), { once: true });
  return () => run();
}

function siteCard(
  {
    id,
    version,
    name,
    description,
    authorName,
    playable,
    rooms,
    derivedFrom,
    allowRemix,
  },
  data,
) {
  const card = element("article", {
    class: "astral-site",
    "data-site": id + "@" + version,
  });
  const open = element("button", { type: "button" }, "打开");
  const status = element("small", { role: "status" });
  card.append(
    element("strong", {}, name),
    element("small", {}, "作者 · " + authorName),
    element("p", {}, description),
  );
  if (derivedFrom)
    card.append(
      element(
        "small",
        {},
        "改自 " +
          derivedFrom.authorName +
          " 的《" +
          derivedFrom.name +
          "》第 " +
          derivedFrom.version +
          " 版",
      ),
    );
  if (allowRemix)
    card.append(element("small", {}, "作者允许居民取用这一版改作"));
  let saves;
  if (rooms?.length) {
    saves = element("select", { "aria-label": "选择存档" });
    saves.append(element("option", { value: "" }, "个人存档"));
    for (const room of rooms)
      saves.append(element("option", { value: room }, "共同存档 · " + room));
    card.append(saves);
  }
  card.append(open, status);
  open.onclick = async () => {
    const token = data.authorizedToken();
    if (!token) return;
    open.disabled = true;
    status.textContent = "正在打开…";
    try {
      const response = await fetch("/api/gaia/astral-web", {
        method: "POST",
        headers: { "x-admin-token": token, "content-type": "application/json" },
        body: JSON.stringify({ target: id, version }),
      });
      if (response.status === 401 || response.status === 403) data.hideAccess();
      if (!response.ok) throw Error("UNAVAILABLE");
      const { url } = await response.json();
      if (!card.isConnected || data.authorizedToken() !== token) return;
      status.textContent = "";
      const dialog = element("dialog", {
        class: "astral-dialog astral-site-view",
        "aria-label": name,
      });
      const close = element("button", { type: "button" }, "收起");
      close.onclick = () => dialog.close();
      const bar = element("header");
      bar.append(element("strong", {}, name), close);
      const frame = element("iframe", {
        title: name,
        sandbox: "allow-scripts",
        referrerpolicy: "no-referrer",
        src: url,
      });
      dialog.append(bar, frame);
      const start =
        playable &&
        controls(
          dialog,
          frame,
          data,
          token,
          id,
          version,
          saves?.value || undefined,
        );
      dialog.onclose = () => {
        dialog.remove();
        if (open.isConnected) open.focus({ preventScroll: true });
      };
      card.append(dialog);
      dialog.showModal();
      if (start) start();
    } catch {
      status.textContent = "暂时打不开，请稍后重新查看作品。";
    } finally {
      open.disabled = false;
    }
  };
  return card;
}

// Replacing an unrelated card must not reload an open frame.
export function updateSitePanel(panel, sites, data) {
  panel.hidden = !sites.length;
  const current = new Map(
    Array.from(panel.querySelectorAll(".astral-site"), (node) => [
      node.dataset.site,
      node,
    ]),
  );
  for (const site of sites) {
    if (!current.delete(site.id + "@" + site.version))
      panel.append(siteCard(site, data));
  }
  for (const node of current.values()) {
    node.querySelector("dialog")?.close();
    node.remove();
  }
}
