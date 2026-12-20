import { element } from "./astral-map.mjs";

function siteCard({ id, version, name, description, authorName }, data) {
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
    open,
    status,
  );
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
      dialog.append(
        bar,
        element("iframe", {
          title: name,
          sandbox: "allow-scripts",
          referrerpolicy: "no-referrer",
          src: url,
        }),
      );
      dialog.onclose = () => {
        dialog.remove();
        if (open.isConnected) open.focus({ preventScroll: true });
      };
      card.append(dialog);
      dialog.showModal();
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
  for (const node of current.values()) node.remove();
}
