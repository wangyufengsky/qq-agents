import {
  checkAstralBlueprintSize,
  validateAstralBlueprint,
} from "./astral-blueprint.mjs";
import { renderAstralScene } from "./astral-scene.mjs";

function node(tag, label) {
  const element = document.createElement(tag);
  if (label) element.textContent = label;
  return element;
}

function button(label) {
  const element = node("button", label);
  element.type = "button";
  return element;
}

export function openAstralDesign({
  place,
  token,
  draft,
  loadLatest,
  onSaved,
  onClose,
}) {
  const dialog = node("dialog");
  dialog.className = "astral-dialog astral-design";
  dialog.setAttribute("aria-labelledby", "astral-design-title");
  const heading = node("h2", "星屿图纸");
  heading.id = "astral-design-title";
  const field = node("textarea");
  field.spellcheck = false;
  field.setAttribute("aria-label", "星屿图纸 JSON");
  field.placeholder = "粘贴第 1 版星屿图纸 JSON";
  const formatted = (blueprint) =>
    blueprint ? JSON.stringify(blueprint, null, 2) : "";
  let original = formatted(place.blueprint);
  field.value = draft?.text ?? original;
  const hint = node("p", "粘贴或编辑 JSON。存储上限为 64,000 字节（UTF-8）。");
  const stage = node("div");
  stage.className = "astral-stage astral-design-preview";
  const comparison = node("details");
  comparison.className = "astral-design-current";
  comparison.hidden = true;
  const current = node("pre");
  comparison.append(node("summary", "当前已保存的图纸"), current);
  const status = node("p");
  status.setAttribute("role", "status");
  const tools = node("div");
  tools.className = "astral-actions";
  const preview = button("预览图纸");
  const save = button("保存图纸");
  const clear = button("清除图纸");
  const close = button("关闭");
  const reload = button("重新读取当前版本");
  tools.append(preview, save, clear, reload, close);
  dialog.append(heading, hint, field, stage, comparison, tools, status);
  document.getElementById("astral-home").append(dialog);

  const controller = new AbortController();
  let pending = draft?.pending;
  let sending = false;
  let conflict = Boolean(draft && draft.revision !== place.blueprintRevision);
  let authLost = false;
  let committed;
  function paint(blueprint) {
    stage.replaceChildren(renderAstralScene({ ...place, blueprint }));
  }
  function read() {
    if (field.value.length > 512 * 1024)
      throw Error("输入太长，请移除多余的空白或缩小图纸。");
    let blueprint;
    try {
      blueprint = JSON.parse(field.value);
    } catch {
      throw Error("请输入有效的 JSON。");
    }
    checkAstralBlueprintSize(JSON.stringify(blueprint));
    return validateAstralBlueprint(blueprint);
  }
  function showError(error) {
    status.textContent = error.message;
  }
  function updateControls() {
    field.disabled = sending;
    preview.disabled = sending;
    save.disabled =
      sending || conflict || committed !== undefined || !field.value.trim();
    clear.disabled =
      sending || conflict || committed !== undefined || !place.blueprint;
    close.disabled = sending;
    reload.hidden = !conflict || authLost;
    reload.disabled = sending;
  }

  async function send(blueprint) {
    const draft = JSON.stringify(blueprint);
    const requestId =
      pending?.draft === draft ? pending.requestId : crypto.randomUUID();
    pending = { draft, requestId };
    sending = true;
    updateControls();
    status.textContent = "正在保存…";
    try {
      const response = await fetch("/api/gaia/astral-blueprint", {
        method: "PUT",
        headers: {
          "x-admin-token": token,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          placeId: place.id,
          expectedRevision: place.blueprintRevision,
          blueprint,
          requestId,
        }),
        cache: "no-store",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      });
      if ([401, 403].includes(response.status)) {
        authLost = true;
        conflict = true;
        field.value = original = "";
        current.textContent = "";
        stage.replaceChildren();
        pending = undefined;
        status.textContent = "图纸权限已变化，请关闭后重新登录。";
        return;
      }
      if (!response.ok) {
        const failure = await response.json().catch(() => ({}));
        if (
          response.status === 409 ||
          failure.error === "HOME_REVISION_CONFLICT"
        ) {
          conflict = true;
          status.textContent =
            "此场所的图纸已变化。请重新读取当前版本，草稿会保留。";
        } else status.textContent = "图纸保存失败。请检查图纸后重试。";
        return;
      }
      committed = blueprint;
      dialog.close();
    } catch {
      if (!controller.signal.aborted)
        status.textContent = "暂时无法确认存储结果，可重试相同内容。";
    } finally {
      sending = false;
      updateControls();
    }
  }

  function showCurrent() {
    current.textContent = original || "当前使用默认场景。";
    comparison.hidden = false;
  }
  reload.onclick = async () => {
    sending = true;
    updateControls();
    try {
      place = await loadLatest(controller.signal);
      original = formatted(place.blueprint);
      conflict = false;
      pending = undefined;
      showCurrent();
      status.textContent =
        "已读取当前版本，原草稿仍在输入框内。核对后可重新预览和保存。";
    } catch {
      if (!controller.signal.aborted)
        status.textContent = "暂时无法重新读取，请检查登录状态后重试。";
    } finally {
      sending = false;
      updateControls();
    }
  };

  field.addEventListener("input", updateControls);
  preview.onclick = () => {
    try {
      paint(read());
      status.textContent = "预览已更新。";
    } catch (error) {
      showError(error);
    }
  };
  save.onclick = () => {
    try {
      const blueprint = read();
      paint(blueprint);
      void send(blueprint);
    } catch (error) {
      showError(error);
    }
  };
  clear.onclick = () => {
    if (confirm("清除此场所的星屿图纸并恢复基础场景？")) void send(null);
  };
  const preventUnload = (event) => {
    if (field.value === original || committed !== undefined) return;
    event.preventDefault();
    event.returnValue = "";
  };
  window.addEventListener("beforeunload", preventUnload);
  const canClose = () =>
    !sending &&
    (field.value === original ||
      confirm("关闭图纸编辑会放弃尚未保存的草稿，继续吗？"));
  close.onclick = () => {
    if (canClose()) dialog.close();
  };
  dialog.addEventListener("cancel", (event) => {
    if (!canClose()) event.preventDefault();
  });
  function releaseDialog() {
    if (!dialog.isConnected) return;
    window.removeEventListener("beforeunload", preventUnload);
    controller.abort();
    dialog.remove();
    onClose(conflict);
    if (committed !== undefined) void onSaved(committed);
  }
  dialog.addEventListener("close", releaseDialog);
  paint(place.blueprint);
  if (conflict) {
    showCurrent();
    status.textContent = "草稿已恢复。场所图纸已变化，请重新读取当前版本。";
  } else if (draft) status.textContent = "已恢复尚未保存的草稿。";
  updateControls();
  dialog.showModal();
  const dispose = () => {
    controller.abort();
    if (dialog.open) dialog.close();
    releaseDialog();
  };
  dispose.approveClose = canClose;
  dispose.captureDraft = () =>
    !authLost && committed === undefined && field.value !== original
      ? { text: field.value, revision: place.blueprintRevision, pending, token }
      : undefined;
  return dispose;
}
