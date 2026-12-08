import { element as el } from "./astral-map.mjs";

export function openAstralGazette(data, trigger) {
  const token = data.authorizedToken();
  if (!token) return;
  const controller = new AbortController();
  const images = [];
  const dialog = el("dialog", {
    class: "astral-dialog astral-chronicle astral-gazette",
    "aria-labelledby": "astral-gazette-title",
  });
  const heading = el("h2", { id: "astral-gazette-title" }, "星屿风物志");
  const status = el("p", { role: "status" });
  const pages = el("ol", { class: "astral-list" });
  const photos = el("div", { class: "astral-gazette-photos" });
  const more = el("button", { type: "button", hidden: "" }, "继续翻阅");
  const close = el("button", { type: "button", autofocus: "" }, "关闭");
  const controls = el("div", { class: "astral-actions" });
  controls.append(more, close);
  dialog.append(heading, status, photos, pages, controls);
  trigger.closest("#astral-place").append(dialog);
  dialog.addEventListener(
    "close",
    () => {
      controller.abort();
      for (const url of images) URL.revokeObjectURL(url);
      dialog.remove();
      if (trigger.isConnected) trigger.focus();
    },
    { once: true },
  );
  close.onclick = () => dialog.close();

  async function read(query) {
    const response = await fetch(
      "/api/home-astral-gazette?" + new URLSearchParams(query),
      {
        headers: { "x-admin-token": token },
        signal: controller.signal,
      },
    );
    const denial =
      response.status === 403
        ? (await response.json().catch(() => null))?.error
        : undefined;
    if (
      token !== data.authorizedToken() ||
      response.status === 401 ||
      denial === "UNAUTHORIZED"
    ) {
      dialog.close();
      data.hideAccess();
    }
    if (query.photoId && denial === "HOME_SOURCE_DENIED") throw Error(denial);
    if (!response.ok || controller.signal.aborted)
      throw Error("GAZETTE_UNAVAILABLE");
    return response;
  }

  async function load(cursor) {
    more.disabled = true;
    status.textContent = "正在翻阅…";
    try {
      const result = await (await read(cursor)).json();
      for (const { text, author } of result.entries)
        pages.append(el("li", {}, author ? `${text} · ${author}` : text));
      for (const { id, title } of result.photos) {
        const photo = el("figure");
        const show = el("button", { type: "button" }, `查看合影 · ${title}`);
        photo.append(show);
        photos.append(photo);
        show.onclick = async () => {
          show.disabled = true;
          try {
            const png = await (await read({ photoId: id })).blob();
            if (controller.signal.aborted) return;
            const url = URL.createObjectURL(png);
            images.push(url);
            const image = el("img", {
              src: url,
              alt: `${title}合影`,
            });
            await image.decode();
            if (controller.signal.aborted) return;
            photo.replaceChildren(image, el("figcaption", {}, title));
          } catch (error) {
            if (controller.signal.aborted) return;
            if (error.message === "HOME_SOURCE_DENIED") {
              photo.replaceChildren(
                el("p", { role: "status" }, "这张合影暂不可见"),
              );
              return;
            }
            show.disabled = false;
            status.textContent = "暂时无法查看这张合影。";
          }
        };
      }
      status.textContent =
        pages.childElementCount || photos.childElementCount
          ? ""
          : "还没有收录。";
      more.hidden = result.next === null;
      more.onclick = () => void load(result.next);
    } catch {
      if (!controller.signal.aborted) status.textContent = "暂时无法翻阅。";
    } finally {
      more.disabled = false;
    }
  }
  dialog.showModal();
  void load({});
}
