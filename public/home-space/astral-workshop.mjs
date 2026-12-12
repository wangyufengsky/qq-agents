import { element } from "./astral-map.mjs";
import { protectAstralDraftOnUnload } from "./home-router.mjs";
import { astralNpcWorkshop } from "./astral-workshop-npcs.mjs";
import { checkAstralBlueprintSize } from "./astral-blueprint.mjs";
import { renderAstralPixelScene } from "./astral-pixel-scene.mjs";
import { markAstralTiles } from "./astral-tile-overlay.mjs";
import { tileColumns, tileRows, validateAstralTiles } from "./astral-tiles.mjs";
import {
  copyWorkshopDraft,
  emptyWorkshopDraft,
  workshopBlueprint,
  workshopBrushes,
  workshopStation,
} from "./astral-workshop-blueprint.mjs";
import {
  homeRequestSignal,
  projectionAccessDenied,
} from "./projection-poll.mjs";

const endpoint = "/api/gaia/astral-blueprint-templates";
const button = (text, attrs = {}) =>
  element("button", { type: "button", ...attrs }, text);
const input = () => element("input", { type: "text", maxlength: 60 });
const withLabel = (text, field) => {
  const label = element("label", {}, text);
  label.append(field);
  return label;
};
const option = (id, label) => element("option", { value: id }, label);
const inside = ([x, y]) => x >= 0 && x < tileColumns && y >= 0 && y < tileRows;
const sameCell = (a, b) => a && b && a[0] === b[0] && a[1] === b[1];

export function openAstralWorkshop({ token, onInvalid, onClose }) {
  const dialog = element("dialog", {
    class: "astral-dialog astral-design astral-workshop",
    "aria-labelledby": "astral-workshop-title",
  });
  const heading = element("h2", { id: "astral-workshop-title" }, "造物台");
  const source = element("select");
  const load = button("载入");
  const close = button("关闭", { autofocus: "" });
  const sources = element("div", { class: "astral-workshop-sources" });
  sources.append(withLabel("岛屿样板", source), load);

  const workspace = element("div", {
    class: "astral-workshop-grid",
    hidden: "",
  });
  const stage = element("div", {
    class: "astral-stage astral-design-preview astral-workshop-stage",
  });
  const cursor = element("div", {
    class: "astral-workshop-cursor",
    tabindex: 0,
    role: "group",
    "aria-label": "岛屿画布，方向键选格，回车应用工具",
  });
  stage.append(cursor);
  const inspector = element("div", { class: "astral-workshop-inspector" });
  const name = input();
  const brushes = element("div", {
    class: "astral-actions",
    role: "group",
    "aria-label": "涂地形",
  });
  const brushButtons = workshopBrushes.map(([symbol, label]) =>
    button(label, { "data-tool": symbol, "aria-pressed": "false" }),
  );
  brushes.append(...brushButtons);
  const prefab = element("select");
  const place = button("摆放", {
    "data-tool": "place",
    "aria-pressed": "false",
  });
  const remove = button("移除", {
    "data-tool": "remove",
    "aria-pressed": "false",
  });
  const furniture = element("div", { class: "astral-workshop-tools" });
  furniture.append(withLabel("建筑与摆件", prefab), place, remove);
  const points = [
    ["entry", "码头 / 入口", "标记入口"],
    ["station", "街坊站位点", "标记站位"],
  ].map(([key, label, text]) => {
    const alias = input();
    const select = button(text, { "data-tool": key, "aria-pressed": "false" });
    const row = element("div", { class: "astral-workshop-tools" });
    row.append(withLabel(label + "别名", alias), select);
    return { key, alias, select, row };
  });
  inspector.append(
    withLabel("样板名称", name),
    brushes,
    furniture,
    ...points.map(({ row }) => row),
  );
  workspace.append(stage, inspector);
  const json = element("details", {
    class: "astral-workshop-json",
    hidden: "",
  });
  const field = element("textarea", {
    "aria-label": "样板 JSON",
    spellcheck: "false",
    rows: 6,
  });
  const importJson = button("导入 JSON");
  const exportJson = button("导出当前草稿");
  const jsonTools = element("div", { class: "astral-actions" });
  jsonTools.append(importJson, exportJson);
  json.append(element("summary", {}, "JSON 导入 / 导出"), field, jsonTools);
  const actions = element("div", {
    class: "astral-actions astral-workshop-actions",
    hidden: "",
  });
  const save = button("保存样板");
  const archive = button("归档样板");
  const undo = button("撤回一步");
  const reload = button("重新读取样板", { hidden: "" });
  actions.append(save, undo, archive, reload);
  const status = element("p", {
    role: "status",
    class: "astral-workshop-status",
  });
  const tabs = element("div", {
    class: "astral-actions astral-workshop-tabs",
    role: "tablist",
    "aria-label": "造物台分类",
  });
  const panels = ["岛屿样板", "街坊 NPC"].map((title, index) => {
    const id = "astral-workshop-panel-" + index;
    const tab = button(title, {
      id: id + "-tab",
      role: "tab",
      "aria-controls": id,
      "aria-selected": String(index === 0),
      tabindex: index === 0 ? 0 : -1,
    });
    const panel = element("div", {
      id,
      role: "tabpanel",
      "aria-labelledby": tab.id,
    });
    panel.hidden = index !== 0;
    tabs.append(tab);
    return { tab, panel };
  });
  panels[0].panel.append(sources, workspace, actions, status, json);
  const header = element("div", { class: "astral-workshop-header" });
  header.append(heading, close);
  dialog.append(header, tabs, ...panels.map(({ panel }) => panel));
  document.getElementById("astral-home").append(dialog);

  const controller = new AbortController();
  let catalog, draft, id, baseline, previous, pending, scene, frame, issue;
  let revision = 0;
  let busy = false;
  let active = 0;
  let lastFocus;
  let conflict = false;
  let valid = false;
  let tool = ",";
  let keyboardCell = [9, 4];
  let dragging, hover;
  const toolButtons = [
    ...brushButtons,
    place,
    remove,
    ...points.map(({ select }) => select),
  ];
  const anchor = (key) =>
    draft.anchors.find(
      (item) =>
        item.id === (key === "entry" ? draft.access.entry : workshopStation),
    );
  const digest = () => JSON.stringify([name.value, draft]);
  const changed = () => draft && digest() !== baseline;
  const canDiscard = () =>
    !changed() || confirm("要放弃尚未保存的样板草稿吗？");
  let npc;
  const dirty = () => (active === 0 ? changed() : npc?.changed());
  const approveClose = () =>
    !busy &&
    (!dirty() ||
      confirm(
        active === 0
          ? "要放弃尚未保存的样板草稿吗？"
          : "要放弃尚未发布的街坊草稿吗？",
      ));
  dialog.addEventListener("focusin", ({ target }) => {
    if (panels[active].panel.contains(target)) lastFocus = target;
  });
  for (const [index, { tab }] of panels.entries()) {
    tab.onclick = () => {
      if (active === index) return;
      if (!approveClose()) {
        (lastFocus ?? panels[active].tab).focus();
        return;
      }
      if (index === 1 && changed()) {
        const [label, savedDraft] = JSON.parse(baseline);
        loadDraft(savedDraft, label, id, revision);
      }
      active = index;
      lastFocus = undefined;
      panels.forEach(({ tab, panel }, position) => {
        const selected = active === position;
        panel.hidden = !selected;
        tab.setAttribute("aria-selected", String(selected));
        tab.tabIndex = selected ? 0 : -1;
      });
      tab.focus();
      if (index === 1) {
        npc ??= astralNpcWorkshop({
          panel: panels[1].panel,
          request,
          run,
          approveClose,
        });
        npc.open();
      }
    };
    tab.onkeydown = (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
        return;
      event.preventDefault();
      panels[
        event.key === "Home" ? 0 : event.key === "End" ? 1 : 1 - index
      ].tab.click();
    };
  }

  function reflect() {
    for (const region of [workspace, json, actions]) region.hidden = !draft;
    workspace.inert = json.inert = busy;
    source.disabled = busy;
    load.disabled = busy;
    save.disabled =
      busy ||
      conflict ||
      !valid ||
      !name.value.trim() ||
      (revision > 0 && !changed());
    undo.disabled = busy || !previous;
    archive.disabled = busy || conflict;
    archive.hidden = !id;
    reload.hidden = !conflict;
    reload.disabled = busy;
    close.disabled = busy;
    for (const { tab } of panels) tab.disabled = busy;
    panels[1].panel.inert = busy;
  }

  function choose(value) {
    tool = value;
    for (const control of toolButtons)
      control.setAttribute(
        "aria-pressed",
        String(control.dataset.tool === tool),
      );
    cursor.dataset.tool = tool;
    cursor.style.touchAction = tool.length === 1 ? "none" : "";
    hover = undefined;
    if (scene) markAstralTiles(scene, [], "hover");
  }
  for (const control of toolButtons)
    control.onclick = () => choose(control.dataset.tool);
  prefab.onchange = () => choose("place");
  for (const { key, alias } of points)
    alias.oninput = () => {
      anchor(key).label = alias.value.trim() || undefined;
      present();
    };
  name.oninput = () => present();

  function present(message) {
    status.textContent = message ?? issue ?? "步行通路连通，可以保存。";
    reflect();
  }
  function markLayout(layout, preview = false) {
    const cells = layout.blockedCells.map(([x, y]) => [
      Math.max(0, Math.min(tileColumns - 1, x)),
      Math.max(0, Math.min(tileRows - 1, y)),
    ]);
    markAstralTiles(scene, cells, preview ? "hover" : "blocked");
    return layout.suggest[0];
  }
  function render(message) {
    const blueprint = workshopBlueprint(draft, catalog);
    scene?.remove();
    scene = renderAstralPixelScene(
      { name: name.value, dayPhase: "day" },
      blueprint,
      { document, preview: true, pixelScale: 2 },
    );
    stage.prepend(scene);
    markAstralTiles(scene, [anchor("entry").at], "selected");
    markAstralTiles(scene, [anchor("station").at], "candidate");
    showCursor();
    const layout = validateAstralTiles(blueprint);
    valid = layout.ok;
    issue = markLayout(layout);
    present(message);
  }
  function repaint() {
    if (frame !== undefined) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      render();
    });
  }
  function checkpoint() {
    previous = structuredClone(draft);
  }
  function showCursor() {
    markAstralTiles(
      scene,
      document.activeElement === cursor ? [keyboardCell] : [],
      "cursor",
    );
  }
  function cellAt(event) {
    const rect = cursor.getBoundingClientRect();
    return [
      Math.floor(((event.clientX - rect.left) / rect.width) * tileColumns),
      Math.floor(((event.clientY - rect.top) / rect.height) * tileRows),
    ];
  }
  function terrainAt([x, y]) {
    const line = draft.rows[y];
    draft.rows[y] = line.slice(0, x) + tool + line.slice(x + 1);
  }
  function dragTo(at) {
    if (!inside(at) || sameCell(dragging.at, at)) return;
    const [x, y] = dragging.at ?? at;
    const dx = at[0] - x,
      dy = at[1] - y;
    const steps = Math.max(Math.abs(dx), Math.abs(dy), 1);
    for (let n = 1; n <= steps; n++)
      terrainAt([
        x + Math.round((dx * n) / steps),
        y + Math.round((dy * n) / steps),
      ]);
    dragging.at = at;
    repaint();
  }
  function edit(at) {
    checkpoint();
    if (tool.length === 1) terrainAt(at);
    else if (tool === "place") {
      draft.objects.push({
        id: "object-" + crypto.randomUUID(),
        ref: prefab.value,
        at,
      });
    } else if (tool === "remove") {
      const definitions = new Map(
        catalog.prefabs.map((entry) => [entry.id, entry]),
      );
      const index = draft.objects.findLastIndex(({ ref, at: [x, y] }) =>
        definitions
          .get(ref)
          .parts.some(({ at: [dx, dy] }) => sameCell(at, [x + dx, y + dy])),
      );
      if (index !== -1) draft.objects.splice(index, 1);
    } else anchor(tool).at = at;
    repaint();
  }
  cursor.onpointerdown = (event) => {
    const at = cellAt(event);
    if (event.button !== 0 || !inside(at)) return;
    event.preventDefault();
    if (tool.length !== 1) return edit(at);
    checkpoint();
    dragging = { pointerId: event.pointerId };
    cursor.setPointerCapture(event.pointerId);
    dragTo(at);
  };
  cursor.onpointermove = (event) => {
    const at = cellAt(event);
    if (dragging?.pointerId === event.pointerId) return dragTo(at);
    if (tool !== "place" || !inside(at) || sameCell(at, hover)) return;
    hover = at;
    const objects = [
      ...draft.objects,
      { id: "workshop-preview", ref: prefab.value, at },
    ];
    const layout = validateAstralTiles(
      workshopBlueprint({ ...draft, objects }, catalog),
    );
    present(markLayout(layout, true));
  };
  cursor.onlostpointercapture = () => {
    dragging = undefined;
  };
  cursor.onpointerleave = () => {
    hover = undefined;
    markAstralTiles(scene, [], "hover");
    present();
  };
  cursor.onfocus = cursor.onblur = showCursor;
  cursor.onkeydown = (event) => {
    const direction = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    }[event.key];
    if (direction) {
      event.preventDefault();
      const next = keyboardCell.map((value, i) => value + direction[i]);
      if (inside(next)) keyboardCell = next;
      showCursor();
      present(`第 ${keyboardCell[1] + 1} 行，第 ${keyboardCell[0] + 1} 列。`);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      edit(keyboardCell);
    }
  };

  async function request(query = "", method = "GET", body, path = endpoint) {
    const response = await fetch(path + query, {
      method,
      headers: { "x-admin-token": token, "content-type": "application/json" },
      body: body && JSON.stringify(body),
      cache: "no-store",
      signal: homeRequestSignal(controller.signal),
    });
    if (projectionAccessDenied(response)) {
      onInvalid();
      throw Error("登录已失效或当前没有权限。");
    }
    const result = await response.json();
    if (!response.ok) throw Object.assign(Error(result.error), { result });
    return result;
  }
  async function run(apply, fallback, onError) {
    if (busy) return;
    busy = true;
    reflect();
    try {
      await apply();
    } catch (error) {
      if (controller.signal.aborted) return;
      if (onError) return onError(error, fallback);
      if (error.message === "HOME_REVISION_CONFLICT") {
        conflict = true;
        present("当前样板已被其他窗口修改或归档，请重新读取。");
      } else if (error.message === "HOME_REQUEST_CONFLICT") {
        present("这次保存与已处理的请求不一致，请重新载入样板。");
      } else if (error.result?.layout) {
        present(error.result.layout.suggest[0]);
      } else if (
        error.message === "HOME_SCENE_INVALID" ||
        error.message === "BODY_TOO_LARGE"
      ) {
        present("图纸格式、素材或大小不符合要求，请检查 JSON。");
      } else present(fallback);
    } finally {
      busy = false;
      reflect();
    }
  }
  async function refreshSources(selection = source.value) {
    const { templates } = await request("?resident=1");
    source.replaceChildren(
      option("", "标准海岛空地"),
      ...templates.map(({ id, label, revision }) =>
        option(id, revision ? label + " · 自定义" : "复制 " + label),
      ),
    );
    if ([...source.options].some(({ value }) => value === selection))
      source.value = selection;
  }
  async function initialize() {
    await refreshSources();
    catalog = await request("?catalog=1");
    prefab.replaceChildren(
      ...catalog.prefabs
        .filter(({ id }) => catalog.placeable.includes(id))
        .map(({ id, label }) => option(id, label)),
    );
  }
  function setAliases() {
    for (const { key, alias } of points) alias.value = anchor(key).label ?? "";
  }
  function loadDraft(next, label, templateId, templateRevision) {
    id = templateId;
    revision = templateRevision ?? 0;
    conflict = false;
    pending = previous = undefined;
    draft = next;
    name.value = label;
    setAliases();
    field.value = "";
    baseline = digest();
    choose(",");
    render();
  }
  async function loadSource(value) {
    if (!catalog) await initialize();
    if (!value) {
      loadDraft(emptyWorkshopDraft(), "");
      return;
    }
    const template = await request(
      (value.startsWith("pavilion:") ? "?resident=1&id=" : "?id=") +
        encodeURIComponent(value),
    );
    if (template.archived) {
      conflict = true;
      await refreshSources("");
      present("此样板已经归档，请选择其他样板。");
      return;
    }
    loadDraft(
      copyWorkshopDraft(template.blueprint),
      template.label ??
        source.selectedOptions[0].textContent.replace(/^复制 /, "") + "副本",
      template.id,
      template.revision,
    );
  }
  load.onclick = () => {
    if (canDiscard())
      void run(() => loadSource(source.value), "无法读取样板，请重试。");
  };
  reload.onclick = () => {
    if (canDiscard())
      void run(() => loadSource(id ?? ""), "无法重新读取样板。");
  };
  undo.onclick = () => {
    draft = previous;
    previous = undefined;
    setAliases();
    render();
  };
  function operation(action, details = {}) {
    return { action, id, expectedRevision: revision, ...details };
  }
  function write(body) {
    const fingerprint = JSON.stringify(body);
    if (pending?.fingerprint !== fingerprint)
      pending = { fingerprint, requestId: crypto.randomUUID() };
    return request("", "PUT", { ...body, requestId: pending.requestId });
  }
  save.onclick = () =>
    void run(async () => {
      const result = await write(
        operation("save", { label: name.value, draft }),
      );
      id = result.id;
      revision = result.revision;
      name.value = name.value.trim();
      baseline = digest();
      source.querySelector(`option[value="${id}"]`)?.remove();
      source.append(option(id, name.value + " · 自定义"));
      source.value = id;
      present("样板已保存 · 修订 " + revision + "。");
    }, "暂时无法确认保存结果，可用原按钮重试。");
  archive.onclick = () => {
    if (!confirm("归档后无法再用此样板扩建，已建岛屿仍会保留。继续吗？"))
      return;
    void run(async () => {
      await write(operation("archive"));
      source.querySelector(`option[value="${id}"]`)?.remove();
      source.value = "";
      loadDraft(emptyWorkshopDraft(), "");
      present("样板已归档。");
    }, "暂时无法确认归档结果，可用原按钮重试。");
  };
  exportJson.onclick = () => {
    field.value = JSON.stringify(draft, null, 2);
  };
  importJson.onclick = () =>
    void run(async () => {
      let imported;
      try {
        imported = JSON.parse(field.value);
        checkAstralBlueprintSize(JSON.stringify(imported));
      } catch {
        present("请输入有效 JSON，图纸上限为 64,000 字节。");
        return;
      }
      const result = await request("", "POST", {
        ...operation("save", {
          label: name.value.trim() || "未命名样板",
          draft: imported,
        }),
        requestId: crypto.randomUUID(),
      });
      checkpoint();
      draft = copyWorkshopDraft(result.blueprint);
      setAliases();
      render("JSON 已导入草稿，可以保存。");
    }, "无法验证 JSON，请重试。");

  close.onclick = () => {
    if (approveClose()) dialog.close();
  };
  dialog.addEventListener("cancel", (event) => {
    if (!approveClose()) event.preventDefault();
  });
  const stopProtecting = protectAstralDraftOnUnload(dirty);
  function releaseDialog() {
    if (!dialog.isConnected) return;
    stopProtecting();
    controller.abort();
    cancelAnimationFrame(frame);
    dialog.remove();
    onClose();
  }
  dialog.addEventListener("close", releaseDialog);
  dialog.showModal();
  void run(async () => {
    await initialize();
    loadDraft(emptyWorkshopDraft(), "");
  }, "暂时无法读取岛屿样板，请重试载入。");
  const dispose = () => {
    if (dialog.open) dialog.close();
    releaseDialog();
  };
  dispose.approveClose = approveClose;
  return dispose;
}
