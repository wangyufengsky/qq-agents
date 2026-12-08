import { element } from "./astral-map.mjs";
import { signPalette } from "./astral-sign-art.mjs";
import { markAstralTiles } from "./astral-tile-overlay.mjs";
import { tileColumns, tileRows, validateAstralTiles } from "./astral-tiles.mjs";
import { npcDependencyMessage } from "./astral-workshop-npc-rules.mjs";

const props = {
  "sea-bench": "朝海长椅",
  "warm-lamp": "暖光路灯",
  "wood-sign": "手写木牌",
  "star-planter": "星光花箱",
};

export function astralDiyPanel({ place, scene, renderer, data }) {
  const root = element("details", { class: "astral-diy-panel" });
  const status = element("p", { role: "status" });
  const toolbar = element("div", { class: "astral-actions" });
  const section = element("div");
  const save = element("button", { type: "button" }, "发布布置");
  const cancel = element("button", { type: "button" }, "取消预览");
  const repreview = element(
    "button",
    { type: "button", hidden: "" },
    "用当前图纸重新预览",
  );
  save.disabled = true;
  cancel.hidden = true;
  root.append(
    element("summary", {}, "岛屿布置"),
    toolbar,
    section,
    status,
    save,
    cancel,
    repreview,
  );
  const draftLayer = element("div", { class: "astral-diy-draft", hidden: "" });
  let staged,
    busy,
    placement,
    guide,
    ghostTarget,
    hover,
    activePage,
    draft,
    dirty;

  function reset() {
    staged = undefined;
    draftLayer.hidden = true;
    draftLayer.replaceChildren();
    markAstralTiles(scene, []);
    markAstralTiles(scene, [], "candidate");
    markAstralTiles(scene, [], "selected");
    markAstralTiles(scene, [], "hover");
    save.disabled = true;
    cancel.hidden = true;
    repreview.hidden = true;
  }

  function state(text, cells) {
    status.textContent = text;
    markAstralTiles(scene, cells);
  }

  function revisePreview() {
    reset();
    guide = ghostTarget = hover = undefined;
    repreview.hidden = !draft;
    state("图纸已变化，草稿仍保留。请重新预览当前修订。");
  }

  async function submit(fields, publish = false) {
    if (busy) return;
    const token = data.authorizedToken();
    if (!token) return;
    const command = publish
      ? staged
      : {
          action: "astral.diy",
          expectedRevision: place.blueprintRevision,
          requestId: crypto.randomUUID(),
          ...fields,
        };
    if (!publish) {
      draft = fields;
      reset();
    }
    busy = true;
    save.disabled = true;
    cancel.disabled = true;
    toolbar.inert = section.inert = true;
    try {
      const response = await globalThis.fetchBrowserResponse(
        "/api/gaia/astral-diy",
        {
          method: "POST",
          headers: {
            "x-admin-token": token,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            placeId: place.id,
            command: { ...command, dryRun: !publish },
          }),
        },
      );
      if (!root.isConnected || (!root.open && !publish)) return;
      if (response.status === 401) return data.hideAccess();
      const receipt = await response.json();
      if (receipt.status === "preview") {
        if (place.blueprintRevision !== command.expectedRevision)
          return revisePreview();
        staged = receipt.at ? { ...command, at: receipt.at } : command;
        guide = receipt.blueprint;
        ghostTarget = receipt.target;
        draftLayer.replaceChildren(
          renderer.renderAstralScene(
            {
              ...place,
              blueprint: receipt.blueprint,
              surfaces: receipt.surfaces,
            },
            { preview: true },
          ),
        );
        draftLayer.hidden = false;
        markAstralTiles(scene, receipt.candidates, "candidate");
        markAstralTiles(scene, receipt.at ? [receipt.at] : [], "selected");
        if (receipt.candidates) candidates.replaceChildren();
        for (const at of receipt.candidates ?? []) {
          const button = element("button", { type: "button" }, at.join(", "));
          button.onclick = () => void submit({ ...fields, at });
          candidates.append(button);
        }
        state("预览就绪。");
        cancel.hidden = false;
      } else if (receipt.status === "succeeded") {
        clearPlacement();
        state("已发布。");
        root.open = false;
        await data.refresh();
      } else if (receipt.reason === "HOME_REVISION_CONFLICT") {
        revisePreview();
        await data.refresh();
      } else {
        reset();
        state(
          npcDependencyMessage(receipt.npcDependencies) ||
            receipt.layout?.suggest.join(" ") ||
            (receipt.error === "GAIA_ASTRAL_FLAG_SLOTS_FULL"
              ? "旗位已满。"
              : receipt.error === "HOME_WRITE_DENIED"
                ? "当前插槽不可编辑。"
                : "操作未保存，请核对场所与选中的插槽。"),
          receipt.layout?.blockedCells,
        );
      }
    } catch {
      state(publish ? "暂时无法确认，可用原按钮重试。" : "预览暂不可用。");
    } finally {
      busy = false;
      save.disabled = !staged;
      cancel.disabled = false;
      toolbar.inert = section.inert = false;
    }
  }

  function clearPlacement() {
    placement = guide = undefined;
    draft = dirty = undefined;
    hover = ghostTarget = undefined;
    scene.removeAttribute("data-placing");
    reset();
  }
  cancel.onclick = () => {
    clearPlacement();
    state("");
  };
  save.onclick = () => void submit(undefined, true);
  repreview.onclick = () => draft && void submit(draft);

  const cellAt = (event) => {
    const rect = scene.getBoundingClientRect();
    return [
      Math.floor(((event.clientX - rect.left) / rect.width) * tileColumns),
      Math.floor(((event.clientY - rect.top) / rect.height) * tileRows),
    ];
  };
  function pickCell(event) {
    if (!placement || !event.target.matches("canvas")) return;
    void submit({ ...placement, at: cellAt(event) });
  }
  function hoverCell(event) {
    if (!placement || !guide || event.pointerType === "touch") return;
    const at = cellAt(event);
    if (at.join(",") === hover) return;
    hover = at.join(",");
    const objects = guide.objects.map((object) =>
      object.id === ghostTarget ? { ...object, at } : object,
    );
    const provisional = validateAstralTiles({ ...guide, objects });
    markAstralTiles(scene, provisional.blockedCells, "hover");
  }
  function bindScene() {
    scene.append(draftLayer);
    scene.addEventListener("click", pickCell);
    scene.addEventListener("pointermove", hoverCell);
    scene.toggleAttribute("data-placing", Boolean(placement));
  }
  bindScene();
  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      clearPlacement();
      state("");
    }
  });

  let candidates;
  function placementControls() {
    const propsMenu = element("div", { class: "astral-actions" });
    candidates = element("div", {
      class: "astral-actions",
      "aria-label": "推荐格",
    });
    const select = element("select", { "aria-label": "已摆放的摆件" });
    select.append(element("option", { value: "" }, "选择已有摆件"));
    const move = element("button", { type: "button" }, "挪动");
    const remove = element("button", { type: "button" }, "移除");
    const x = element("input", {
      type: "number",
      min: "0",
      max: "19",
      "aria-label": "横坐标",
    });
    const y = element("input", {
      type: "number",
      min: "0",
      max: "11",
      "aria-label": "纵坐标",
    });
    const exact = element("button", { type: "button" }, "预览坐标");
    exact.disabled = true;
    const begin = (fields, at) => {
      clearPlacement();
      candidates.replaceChildren();
      placement = fields;
      scene.dataset.placing = "";
      exact.disabled = false;
      void submit({ ...fields, at });
    };
    for (const [kind, label] of Object.entries(props)) {
      const button = element("button", { type: "button" }, label);
      button.onclick = () =>
        begin(
          { operation: "place", kind },
          kind === "sea-bench" ? "sea" : "path",
        );
      propsMenu.append(button);
    }
    for (const { id, ref, at } of place.blueprint.objects)
      if (id.startsWith("diy-") && Object.hasOwn(props, ref.slice(4)))
        select.append(
          element(
            "option",
            { value: id },
            props[ref.slice(4)] + " · " + at.join(", "),
          ),
        );
    move.onclick = () => {
      const prop = place.blueprint.objects.find(
        ({ id }) => id === select.value,
      );
      if (prop)
        begin(
          { operation: "move", target: prop.id },
          prop.ref === "diy-sea-bench" ? "sea" : "path",
        );
    };
    remove.onclick = () => {
      if (!select.value) return;
      clearPlacement();
      void submit({ operation: "remove", target: select.value });
    };
    exact.onclick = () =>
      placement &&
      x.value &&
      y.value &&
      x.checkValidity() &&
      y.checkValidity() &&
      void submit({ ...placement, at: [x.valueAsNumber, y.valueAsNumber] });
    const tools = element("div", { class: "astral-actions" });
    tools.append(select, move, remove, x, y, exact);
    section.append(propsMenu, candidates, tools);
  }

  function selectSurface(filter) {
    const entries = (place.surfaces ?? []).filter(({ id }) => filter(id));
    const select = element("select", { "aria-label": "插槽" });
    for (const { id, label } of entries)
      select.append(element("option", { value: id }, label));
    section.append(select);
    return { select, get: () => entries.find(({ id }) => id === select.value) };
  }

  function paintControls() {
    const { select, get } = selectSurface((id) => id.includes(":"));
    if (!get()) return;
    if (
      place.surfaces.some(({ id }) => id.startsWith("flag:")) &&
      !place.surfaces.some(({ id }) => id === "flag:admin.public")
    )
      section.append(element("p", {}, "旗位已满。"));
    const palette = signPalette(place.blueprint.palette);
    const grid = element("div", {
      class: "astral-paint-grid",
      role: "group",
      "aria-label": "8×8 像素画格",
    });
    const colors = element("div", { class: "astral-paint-colors" });
    const author = element("p");
    const preview = element("button", { type: "button" }, "预览画稿");
    const restore = element("button", { type: "button" }, "恢复默认预设");
    let pixels,
      ink = "f";
    const buttons = [];
    const choose = (button) => {
      ink = button.value;
      for (const child of colors.children)
        child.setAttribute("aria-pressed", String(child === button));
    };
    for (const [symbol, hex] of [
      [".", undefined],
      ...Object.entries(palette),
    ]) {
      const button = element("button", {
        type: "button",
        value: symbol,
        "aria-label": symbol === "." ? "橡皮" : "颜色 " + symbol,
      });
      if (hex) button.style.backgroundColor = hex;
      else button.textContent = "橡皮";
      button.onclick = () => choose(button);
      colors.append(button);
    }
    choose(
      [...colors.children].find((button) => button.value === ink) ??
        colors.firstChild,
    );
    const paint = (i) => {
      dirty = true;
      draft = undefined;
      pixels[i] = ink;
      buttons[i].style.backgroundColor = palette[ink] ?? "";
      reset();
    };
    for (let i = 0; i < 64; i++) {
      const cell = element("button", {
        type: "button",
        tabindex: i ? "-1" : "0",
        "aria-label": `第 ${(i % 8) + 1} 列，第 ${Math.floor(i / 8) + 1} 行`,
      });
      cell.onclick = () => paint(i);
      cell.onpointerover = (event) => {
        if (event.buttons === 1) paint(i);
      };
      cell.onfocus = () => {
        for (const button of buttons)
          button.tabIndex = button === cell ? 0 : -1;
      };
      cell.onkeydown = (event) => {
        const advance = {
          ArrowLeft: -1,
          ArrowRight: 1,
          ArrowUp: -8,
          ArrowDown: 8,
        }[event.key];
        if (advance === undefined) return;
        event.preventDefault();
        buttons[(i + advance + 64) % 64].focus();
      };
      buttons.push(cell);
      grid.append(cell);
    }
    const load = () => {
      dirty = draft = undefined;
      reset();
      const current = get();
      pixels = [...(current.pixels?.join("") ?? ".".repeat(64))];
      buttons.forEach(
        (button, i) =>
          (button.style.backgroundColor = palette[pixels[i]] ?? ""),
      );
      author.textContent = current.author
        ? "署名 " + current.author
        : "默认预设";
    };
    select.onchange = load;
    preview.onclick = () =>
      void submit({
        operation: "paint",
        slot: select.value,
        pixels: Array.from({ length: 8 }, (_, i) =>
          pixels.slice(i * 8, i * 8 + 8).join(""),
        ),
      });
    restore.onclick = () =>
      void submit({ operation: "paint", slot: select.value, pixels: null });
    load();
    section.append(colors, grid, author, preview, restore);
  }

  function noteControls() {
    const { select, get } = selectSurface((id) => !id.includes(":"));
    if (!get()) return;
    const card = element("div", { class: "astral-diy-note" });
    const text = element("input", {
      type: "text",
      maxlength: "36",
      "aria-label": "短句",
    });
    const preview = element("button", { type: "button" }, "预览短句");
    const show = () => {
      dirty = draft = undefined;
      reset();
      const surface = get();
      card.toggleAttribute("data-blackboard", surface.id === "tea-stall");
      card.replaceChildren(
        ...(surface.notes ?? (surface.text ? [surface] : [])).map((note) => {
          const row = element("p", {}, note.text);
          row.append(element("small", {}, note.author));
          return row;
        }),
      );
      text.value = surface.id === "tea-stall" ? "" : (surface.text ?? "");
    };
    select.onchange = show;
    text.oninput = () => {
      dirty = true;
      draft = undefined;
      reset();
    };
    preview.onclick = () =>
      void submit({
        operation: "write",
        target: select.value,
        text: text.value,
      });
    show();
    section.append(card, text, preview);
  }

  const pages = [
    ["摆件", placementControls],
    ["自绘店招与小旗", paintControls],
    ["木牌与茶摊黑板", noteControls],
  ];
  for (const [label, render] of pages) {
    const button = element("button", { type: "button" }, label);
    button.onclick = () => {
      clearPlacement();
      section.replaceChildren();
      for (const other of toolbar.children)
        other.setAttribute("aria-pressed", String(other === button));
      activePage = render;
      render();
      state("");
    };
    toolbar.append(button);
  }
  toolbar.firstChild.click();
  root.addEventListener("toggle", () => {
    if (!root.open) clearPlacement();
  });
  return {
    root,
    hasDraft: () => root.open && Boolean(dirty || draft),
    rebind(next, nextScene) {
      const changed = next.blueprintRevision !== place.blueprintRevision;
      scene.removeEventListener("click", pickCell);
      scene.removeEventListener("pointermove", hoverCell);
      place = next;
      scene = nextScene;
      bindScene();
      if (changed) revisePreview();
    },
    update(next) {
      if (
        activePage !== noteControls ||
        busy ||
        dirty ||
        draft ||
        staged ||
        section.contains(document.activeElement)
      )
        return;
      if (JSON.stringify(place.surfaces) === JSON.stringify(next.surfaces))
        return;
      place = next;
      section.replaceChildren();
      activePage();
    },
  };
}
