import {
  homeRequestSignal,
  projectionAccessDenied,
} from "./projection-poll.mjs";
import {
  astralSkinKeys,
  checkAstralBlueprintSize,
  validateAstralBlueprint,
} from "./astral-blueprint.mjs";
import { renderAstralScene } from "./astral-scene.mjs";
import { renderAstralPixelScene } from "./astral-pixel-scene.mjs";
import { markAstralTiles } from "./astral-tile-overlay.mjs";
import { protectAstralDraftOnUnload } from "./home-router.mjs";
import { npcDependencyMessage } from "./astral-workshop-npc-rules.mjs";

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
  routeAnchors,
  gardenArt,
  token,
  loadLatest,
  onSaved,
  onClose,
  onInvalid,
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
  field.value = original;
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
  const template = button("载入内置样板：潮汐市集");
  if (place.kind === "island") tools.prepend(template);
  dialog.append(heading, hint, field, stage, comparison, tools, status);
  document.getElementById("astral-home").append(dialog);

  const controller = new AbortController();
  let pending;
  let sending = false;
  let loadingTemplate = false;
  let templateDraft = false;
  let conflict = false;
  let committed;
  let draft;
  function paint(blueprint) {
    stage.replaceChildren(
      renderAstralScene({ ...place, blueprint }, { gardenArt }),
    );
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
    draft = blueprint;
    const skinKeys = astralSkinKeys(place.kind, {
      furnitureIds: place.sceneObjects?.map(
        ({ instanceId, id }) => instanceId ?? id,
      ),
      cropIds: place.cropIds,
      facilityKinds: place.facilities.map(({ kind }) => kind),
    });
    return validateAstralBlueprint(blueprint, {
      allowPreset: false,
      allowGrid: place.kind === "island",
      requiredAnchors: routeAnchors(),
      skinKeys,
    });
  }
  function showError(error) {
    const purpose = error.scheduleAnchor ? "日程" : "航路";
    const anchorMessage = error.anchorId
      ? error.reason === "missing"
        ? `${purpose}仍引用锚点「${error.anchorId}」。请保留该锚点。`
        : `${purpose}锚点「${error.anchorId}」无法从入口到达。请留出通路。`
      : "";
    const cells = error.layout?.blockedCells
      .slice(0, 6)
      .map(([x, y]) => "(" + x + ", " + y + ")");
    status.textContent =
      npcDependencyMessage(error.npcDependencies) +
      (anchorMessage || (error.layout ? "" : error.message)) +
      (error.layout?.suggest.join(" ") ?? "") +
      (cells?.length ? " 受影响的格子 " + cells.join("、") + "。" : "");
    if (error.layout && draft?.grid) {
      const scene = renderAstralPixelScene(place, draft, {
        document,
        preview: true,
      });
      stage.replaceChildren(scene);
      markAstralTiles(
        scene,
        error.layout.blockedCells,
        "blocked",
        error.anchorId
          ? purpose + "受阻"
          : error.layout.blocked.some(({ reason }) => reason === "cart")
            ? "推车受阻"
            : "",
      );
    }
  }
  function updateControls() {
    const busy = sending || loadingTemplate;
    field.disabled = busy;
    preview.disabled = busy;
    template.disabled = busy;
    save.disabled =
      busy || conflict || committed !== undefined || !field.value.trim();
    clear.disabled =
      busy || conflict || committed !== undefined || !place.blueprint;
    close.disabled = sending;
    reload.hidden = !conflict && !templateDraft;
    reload.disabled = busy;
  }

  async function send(blueprint, checking = false) {
    const draft = JSON.stringify(blueprint);
    const requestId =
      pending?.draft === draft ? pending.requestId : crypto.randomUUID();
    if (!checking) pending = { draft, requestId };
    sending = true;
    updateControls();
    status.textContent = checking ? "正在检查图纸…" : "正在保存…";
    try {
      const response = await fetch("/api/gaia/astral-blueprint", {
        method: checking ? "POST" : "PUT",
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
        signal: homeRequestSignal(controller.signal),
      });
      if (projectionAccessDenied(response)) return onInvalid();
      if (!response.ok) {
        const failure = await response.json().catch(() => ({}));
        if (
          response.status === 409 ||
          failure.error === "HOME_REVISION_CONFLICT"
        ) {
          conflict = true;
          status.textContent =
            "此场所的图纸已变化。请重新读取当前版本，草稿会保留。";
        } else if (failure.anchorId)
          showError({
            anchorId: failure.anchorId,
            reason: failure.anchorReason,
            scheduleAnchor: failure.scheduleAnchor,
            npcDependencies: failure.npcDependencies,
            layout: failure.layout,
          });
        else if (failure.layout)
          showError({
            message: failure.layout.suggest.join(" "),
            npcDependencies: failure.npcDependencies,
            layout: failure.layout,
          });
        else
          status.textContent = checking
            ? "图纸检查未通过，请核对后重试。"
            : "图纸保存失败。请检查图纸后重试。";
        return;
      }
      if (checking) {
        status.textContent = "预览已更新。";
        return;
      }
      committed = blueprint;
      dialog.close();
    } catch {
      if (!controller.signal.aborted)
        status.textContent = checking
          ? "暂时无法检查图纸，可以重试。"
          : "暂时无法确认存储结果，可重试相同内容。";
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
    const keepDraft = conflict;
    sending = true;
    updateControls();
    try {
      place = await loadLatest(controller.signal);
      original = formatted(place.blueprint);
      conflict = false;
      pending = undefined;
      if (keepDraft) {
        showCurrent();
        status.textContent =
          "已读取当前版本，原草稿仍在输入框内。核对后可重新预览和保存。";
      } else {
        comparison.hidden = true;
        field.value = original;
        templateDraft = false;
        paint(place.blueprint);
        status.textContent = "已恢复当前已保存的图纸。";
      }
    } catch {
      if (!controller.signal.aborted)
        status.textContent = "暂时无法重新读取，请检查登录状态后重试。";
    } finally {
      sending = false;
      updateControls();
    }
  };

  field.addEventListener("input", updateControls);
  function previewDraft() {
    try {
      const blueprint = read();
      paint(blueprint);
      void send(blueprint, true);
    } catch (error) {
      showError(error);
    }
  }
  preview.onclick = previewDraft;
  template.onclick = async () => {
    loadingTemplate = true;
    updateControls();
    status.textContent = "正在读取内置样板…";
    try {
      const response = await fetch(
        "/api/gaia/astral-blueprint-templates?id=tide-market",
        {
          headers: { "x-admin-token": token },
          cache: "no-store",
          signal: homeRequestSignal(controller.signal),
        },
      );
      if (!dialog.open || controller.signal.aborted) return;
      if (projectionAccessDenied(response)) return onInvalid();
      if (!response.ok) throw Error();
      const { blueprint } = await response.json();
      if (!dialog.open || controller.signal.aborted) return;
      field.value = formatted(blueprint);
      templateDraft = true;
      previewDraft();
    } catch {
      if (dialog.open && !controller.signal.aborted)
        status.textContent = "内置样板读取失败，请重试。";
    } finally {
      loadingTemplate = false;
      updateControls();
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
  const stopProtecting = protectAstralDraftOnUnload(
    () => field.value !== original && committed === undefined,
  );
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
    stopProtecting();
    controller.abort();
    dialog.remove();
    onClose(conflict);
    if (committed !== undefined) void onSaved(committed);
  }
  dialog.addEventListener("close", releaseDialog);
  paint(place.blueprint);
  updateControls();
  dialog.showModal();
  const dispose = () => {
    controller.abort();
    if (dialog.open) dialog.close();
    releaseDialog();
  };
  dispose.approveClose = canClose;
  return dispose;
}
