import { catalog } from "../home-preview/catalog.mjs";
import { makeScene } from "../home-preview/scene.mjs";
import { element as el } from "./dom.mjs";

export function createHomeLayoutEditor(
  root,
  {
    template,
    name,
    route,
    api,
    sceneURL,
    viewRevision,
    writeSignal,
    draw,
    reload,
    onSaved,
    onClose,
    thumbnail,
    hideLabel = "隐藏",
  },
) {
  const rootId = root.id;
  const $ = (key) => root.querySelector(`[data-home-editor="${key}"]`);
  let envelope,
    draft,
    pending,
    selection = "";
  let dirty = false,
    blocked = false,
    saving = false;

  function clear() {
    envelope = draft = pending = undefined;
    dirty = blocked = false;
    setSaving(false);
    selection = "";
    root.hidden = true;
    $("palette").value = "cream";
    for (const key of ["object-editor", "object-strip", "object-select"])
      $(key).replaceChildren();
    for (const key of ["layout-status", "selected-object", "save-status"])
      $(key).textContent = "";
  }

  function load(next) {
    envelope = next;
    draft = structuredClone(next.layout);
    pending = undefined;
    dirty = blocked = false;
    setSaving(false);
    $("editor-more").open = false;
    $("save-status").textContent = "";
  }

  function setSaving(value) {
    saving = value;
    $("editor-body").inert = value;
    $("reset").disabled = $("discard").disabled = value;
  }

  function render(open) {
    root.hidden = !open || !envelope?.capabilities.write;
    $("layout-status").textContent = blocked
      ? "布置已有变化，请重读后核对。"
      : dirty
        ? "正在试摆，记得保存。"
        : "布置已收好。";
    $("save").disabled = !dirty || blocked || saving;
    $("undo").disabled =
      dirty || blocked || saving || !envelope?.layoutRevision;
  }

  function changed() {
    dirty = true;
    pending = undefined;
    draw();
  }

  function choose(id) {
    selection = id;
    editor();
    draw();
  }

  async function save(undo = false) {
    if (!envelope?.capabilities.write || blocked || saving) return;
    const start = viewRevision();
    pending ||= {
      requestId: crypto.randomUUID(),
      expectedRevision: envelope.layoutRevision,
      rosterRevision: envelope.rosterRevision,
      ...(undo
        ? { undoRevision: envelope.layoutRevision - 1 }
        : { layout: structuredClone(draft) }),
    };
    setSaving(true);
    $("save").disabled = $("undo").disabled = true;
    try {
      await api(sceneURL(route()), pending, "PUT", writeSignal?.());
    } catch (error) {
      if (start !== viewRevision()) return;
      if (
        [
          "HOME_REVISION_CONFLICT",
          "HOME_ROSTER_CONFLICT",
          "HOME_REQUEST_CONFLICT",
        ].includes(error.code)
      )
        blocked = true;
      else if (error.code) pending = undefined;
      setSaving(false);
      $("save-status").textContent = error.message;
      draw();
      return;
    }
    if (start !== viewRevision()) return;
    pending = undefined;
    // Keep the editor locked until the saved revision is loaded or the view expires.
    await onSaved(undo ? "已生成撤销后的新版本。" : "布置已保存。");
  }

  function button(text, fn) {
    const n = el("button", "", text);
    n.type = "button";
    n.onclick = fn;
    return n;
  }

  function edit(key, value) {
    if (!envelope?.capabilities.write) return;
    const p = (draft.objects[selection] ||= {});
    p[key] = value;
    changed();
  }
  function editor() {
    if (!envelope?.capabilities.write) return;
    const t = template(),
      select = $("object-select");
    select.replaceChildren();
    for (const o of t.objects) {
      const label = o.id.startsWith("door-")
        ? `房门 · ${name(o.id.slice(5))}`
        : o.id.startsWith("sign-")
          ? `门牌 · ${name(o.id.slice(5))}`
          : catalog[o.asset].name;
      const opt = el("option", "", label);
      opt.value = o.id;
      select.append(opt);
    }
    if (!t.objects.some((o) => o.id === selection))
      selection = t.objects[0]?.id || "";
    select.value = selection;
    const strip = $("object-strip");
    strip.replaceChildren();
    for (const object of t.objects) {
      const asset = catalog[draft.objects[object.id]?.asset || object.asset];
      const choice = button("", () => {
        selection = object.id;
        editor();
        draw();
        strip
          .querySelector(`[data-object="${CSS.escape(object.id)}"]`)
          ?.focus({ preventScroll: true });
      });
      choice.dataset.object = object.id;
      choice.setAttribute("aria-label", `选择${asset.name}`);
      choice.setAttribute("aria-pressed", String(selection === object.id));
      const art = thumbnail(
        object,
        draft.objects[object.id]?.asset || object.asset,
      );
      choice.append(art, el("span", "", asset.name));
      strip.append(choice);
    }
    $("palette").value = draft.palette;
    editorFields();
  }
  function editorFields() {
    const root = $("object-editor");
    root.replaceChildren();
    const o = template().objects.find((o) => o.id === selection);
    if (!o) return;
    $("selected-object").textContent =
      catalog[draft.objects[o.id]?.asset || o.asset].name;
    const p = draft.objects[o.id] || {};
    const l = el("label", "", "款式"),
      s = el("select");
    s.id = rootId + "-asset-variant";
    for (const id of o.variants) {
      const opt = el("option", "", catalog[id].name);
      opt.value = id;
      s.append(opt);
    }
    s.value = p.asset || o.asset;
    s.onchange = () => edit("asset", s.value);
    l.append(s);
    root.append(l);
    for (const [key, title, min, max, step, def] of [
      ["dx", "横向偏移", -6, 6, 1, 0],
      ["dy", "纵向偏移", -5, 5, 1, 0],
      ["scale", "大小", 0.8, 1.15, 0.05, 1],
      ["z", "前后层级", 1, 8, 1, o.z],
    ]) {
      const label = el("label", "", title),
        input = el("input"),
        out = el("output", "", String(p[key] ?? def));
      input.type = "range";
      input.min = min;
      input.max = max;
      input.step = step;
      input.value = p[key] ?? def;
      input.setAttribute("aria-label", title);
      input.oninput = () => {
        out.value = input.value;
        edit(key, Number(input.value));
      };
      label.append(input, out);
      root.append(label);
    }
    for (const [key, title] of [
      ["hidden", hideLabel],
      ["flip", "水平镜像"],
    ]) {
      const label = el("label", "check"),
        input = el("input");
      input.type = "checkbox";
      input.checked = !!p[key];
      input.setAttribute("aria-label", title);
      input.onchange = () => edit(key, input.checked);
      label.append(input, document.createTextNode(title));
      root.append(label);
    }
  }

  $("editor-close").onclick = onClose;
  $("editor-more").addEventListener("click", (event) => {
    if (event.target.closest("button")) {
      $("editor-more").open = false;
      $("editor-more").querySelector("summary").focus({ preventScroll: true });
    }
  });
  $("palette").onchange = () => {
    draft.palette = $("palette").value;
    if (route().type === "room") draft.paletteSelected = true;
    changed();
  };
  $("object-select").onchange = () => choose($("object-select").value);
  $("save").onclick = () => save();
  $("undo").onclick = () => save(true);
  $("reset").onclick = () => {
    draft = { ...makeScene(template(), route().type), kind: "scene-layout" };
    changed();
    editor();
  };
  $("discard").onclick = () => {
    if (!dirty || confirm("放弃尚未保存的草稿并重读？")) reload();
  };
  return {
    clear,
    load,
    render,
    editor,
    choose,
    get selection() {
      return selection;
    },
    get dirty() {
      return dirty;
    },
    get canReload() {
      return !dirty && !saving;
    },
    get envelope() {
      return envelope;
    },
    get draft() {
      return draft;
    },
  };
}
