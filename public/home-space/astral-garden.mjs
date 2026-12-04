import { readCredential } from "./home-api-lease.mjs";
import {
  gardenActionFrom,
  gardenApiPath,
  gardenLabels,
  gardenPlotDetail,
  gardenReceipt,
} from "../garden-art/workspace.js";
import {
  homeRequestSignal,
  projectionAccessDenied,
} from "./projection-poll.mjs";

export function openAstralGardenPlot({
  place,
  plotId,
  token,
  onInvalid,
  onChanged,
  onClose,
}) {
  const dialog = document.createElement("dialog");
  dialog.className = "astral-dialog garden-plot-dialog";
  dialog.setAttribute("data-astral-garden-dialog", "");
  dialog.setAttribute("aria-label", `第 ${plotId} 块花圃`);
  dialog.innerHTML = `<div class="garden-paper garden-workspace garden-compact">
    <header><h2>花圃</h2><button type="button" autofocus>关闭</button></header>
    <div data-astral-garden-detail><p>读取花圃…</p></div>
    <p role="status"></p>
  </div>`;
  const close = dialog.querySelector("header button");
  const content = dialog.querySelector("[data-astral-garden-detail]");
  const status = dialog.querySelector('[role="status"]');
  const controller = new AbortController();
  let garden, busy, pending;
  document.getElementById("astral-home").append(dialog);

  function current() {
    if (controller.signal.aborted) return false;
    if (readCredential() === token) return true;
    onInvalid();
    return false;
  }

  async function request(action) {
    if (busy || !current()) return;
    if (action) {
      const key = JSON.stringify(action);
      if (pending?.key !== key)
        pending = { key, requestId: crypto.randomUUID() };
    }
    busy = true;
    const button =
      action && content.querySelector(`[data-garden-act="${action.kind}"]`);
    const restoreFocus =
      content.contains(document.activeElement) ||
      status.contains(document.activeElement);
    const fail = (message, retry, label) => {
      globalThis.showRetryNotice(status, message, retry, label);
      if (restoreFocus) status.querySelector("button").focus();
    };
    let updated = false;
    if (button) button.disabled = close.disabled = true;
    content.setAttribute("aria-busy", "true");
    try {
      const response = await globalThis.fetchBrowserResponse(
        gardenApiPath(place.gardenId, action && "act"),
        {
          method: action ? "POST" : "GET",
          headers: {
            "x-admin-token": token,
            ...(action && { "content-type": "application/json" }),
          },
          ...(action && {
            body: JSON.stringify({ action, requestId: pending.requestId }),
          }),
          cache: "no-store",
          signal: homeRequestSignal(controller.signal),
        },
      );
      if (controller.signal.aborted) return;
      if (projectionAccessDenied(response)) return onInvalid();
      const result = await response.json();
      if (!current()) return;
      if (!response.ok) {
        const message =
          gardenLabels[result.error] ?? "花圃操作失败：" + result.error;
        if (response.status >= 500) {
          fail(message, () => void request(action));
        } else {
          pending = undefined;
          fail(message, () => void request(), "重新读取");
        }
        return;
      }
      garden = action ? result.garden : result;
      const plot = garden.plots?.find(({ id }) => id === plotId);
      content.innerHTML = plot
        ? gardenPlotDetail(garden, plot, { compact: true })
        : "<p>当前花园中没有这块花圃。</p>";
      updated = true;
      status.textContent = action
        ? gardenReceipt(garden, action, result.receipt)
        : "";
      if (action) {
        pending = undefined;
        void onChanged();
      }
    } catch (error) {
      if (!current()) return;
      const network = globalThis.isBrowserConnectionError(error);
      if (!network) console.error(error);
      fail(
        network && action ? "暂时无法确认花圃操作结果。" : error.message,
        () => void request(action),
      );
    } finally {
      busy = false;
      close.disabled = false;
      if (button) button.disabled = false;
      content.removeAttribute("aria-busy");
      if (updated && restoreFocus)
        (content.querySelector("button:enabled") ?? close).focus();
    }
  }

  function dispose() {
    if (controller.signal.aborted) return;
    controller.abort();
    if (dialog.open) dialog.close();
    dialog.remove();
    onClose();
  }

  close.onclick = () => dialog.close();
  content.onclick = (event) => {
    const button = event.target.closest("[data-garden-act]");
    if (button) void request(gardenActionFrom(button, garden));
  };
  dialog.addEventListener("cancel", (event) => {
    if (close.disabled) event.preventDefault();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog && !close.disabled) dialog.close();
  });
  dialog.addEventListener("close", dispose);
  dialog.showModal();
  void request();
  return dispose;
}
