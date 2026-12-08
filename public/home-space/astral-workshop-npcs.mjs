import { element } from "./astral-map.mjs";
import {
  compatibleNpcTraits,
  npcFarewell,
  npcShifts,
  npcStandingPixels,
} from "./astral-workshop-npc-rules.mjs";
import { tileSize } from "./astral-tiles.mjs";

const endpoint = "/api/gaia/astral-workshop-npcs";
const colorNames = {
  roof: "雾绿",
  leaf: "松绿",
  rose: "珊瑚红",
  gold: "浅金",
  fabric: "青蓝",
  "sea-mid": "海蓝",
  amber: "琥珀",
};
const button = (text) => element("button", { type: "button" }, text);
const option = (value, text) => element("option", { value }, text);
function label(text, field) {
  const node = element("label", {}, text);
  node.append(field);
  return node;
}

export function astralNpcWorkshop({ panel, request, run, approveClose }) {
  const source = element("select");
  const load = button("载入街坊");
  const sources = element("div", { class: "astral-workshop-sources" });
  sources.append(label("街坊档案", source), load);
  const name = element("input", { type: "text", maxlength: 48, required: "" });
  const kind = element("select");
  kind.append(option("human", "人文街坊"), option("animal", "生态小动物"));
  const persona = element("textarea", {
    maxlength: 240,
    rows: 2,
    placeholder:
      "拾到漂亮贝壳就会拿去茶摊分享。\n也许每天数着潮声等候归船。\n或是在风里收集写诗的灵感。",
  });
  const identity = element("div", { class: "astral-npc-workshop-fields" });
  identity.append(label("名字 · 1～24 字", name), label("类型", kind));
  const traits = element("fieldset", { class: "astral-npc-traits" });
  const traitChoices = element("div");
  const traitHint = element("p");
  traits.append(element("legend", {}, "挑两种性格"), traitChoices, traitHint);
  const sprite = element("select");
  const palette = element("div", {
    class: "astral-npc-swatches",
    role: "group",
    "aria-label": "主衣色卡",
  });
  const canvas = element("canvas", {
    width: tileSize,
    height: tileSize,
    role: "img",
    "aria-label": "街坊站姿预览",
  });
  const paint = canvas.getContext("2d");
  const appearance = element("div", { class: "astral-npc-appearance" });
  const colors = element("div");
  colors.append(label("基础形象", sprite), palette);
  appearance.append(canvas, colors);
  const shifts = Object.entries(npcShifts).map(([key, title]) => {
    const place = element("select", { "aria-label": title + "岛屿" });
    const anchor = element("select", { "aria-label": title + "锚点" });
    const row = element("fieldset", { class: "astral-npc-workshop-fields" });
    row.append(element("legend", {}, title), place, anchor);
    return { key, place, anchor, row };
  });
  const preview = button("检查预览");
  const publish = button("发布街坊");
  const archive = button("暂别小镇");
  const actions = element("div", { class: "astral-actions" });
  actions.append(preview, publish, archive);
  const fields = element("div", {
    class: "astral-npc-workshop-form",
    hidden: "",
  });
  const character = element("div");
  character.append(
    identity,
    label("一句人设 · 最多 120 字", persona),
    traits,
    appearance,
  );
  const routine = element("div");
  routine.append(...shifts.map(({ row }) => row));
  fields.append(character, routine, actions);
  const status = element("p", {
    class: "astral-workshop-status",
    role: "status",
  });
  panel.append(sources, fields, status);

  let catalog, id, baseline, pending, conflict, color;
  let revision = 0;
  const get = (query = "") => request(query, "GET", undefined, endpoint);
  const draft = () => ({
    label: name.value,
    kind: kind.value,
    persona: persona.value,
    sprite: sprite.value,
    color,
    traits: [...traitChoices.querySelectorAll("input:checked")].map(
      ({ value }) => value,
    ),
    ...Object.fromEntries(
      shifts.map(({ key, place, anchor }) => [
        key,
        place.value && anchor.value
          ? { placeId: place.value, anchorId: anchor.value }
          : null,
      ]),
    ),
  });
  const changed = () =>
    Boolean(catalog && JSON.stringify(draft()) !== baseline);
  function draw(pixels) {
    paint.clearRect(0, 0, tileSize, tileSize);
    for (const { x, y, color } of pixels) {
      paint.fillStyle = color;
      paint.fillRect(x, y, 1, 1);
    }
  }
  function reflect() {
    const data = draft();
    traits.hidden = data.kind === "animal";
    const selected = catalog.traits.filter(({ id }) =>
      data.traits.includes(id),
    );
    const incompatible = [];
    for (const input of traitChoices.querySelectorAll("input")) {
      const trait = catalog.traits.find(({ id }) => id === input.value);
      const clashes =
        !input.checked &&
        selected.some((pick) => !compatibleNpcTraits(pick, trait));
      input.disabled = clashes || (!input.checked && selected.length === 2);
      if (clashes) incompatible.push(trait.label);
    }
    traitHint.textContent = incompatible.length
      ? incompatible.join("、") + "和已选的性格合不来。"
      : selected.length === 2
        ? "已选两种性格。"
        : "可以搭配两种性格。";
    for (const swatch of palette.children)
      swatch.setAttribute("aria-pressed", String(swatch.value === color));
    const model = catalog.appearances.find(({ id }) => id === data.sprite);
    const hex = catalog.swatches.find(({ id }) => id === color).hex;
    draw(
      npcStandingPixels(
        model.parts,
        catalog.tiles,
        catalog.palette,
        model.slot,
        hex,
      ),
    );
    const ready =
      data.label.trim() &&
      Array.from(data.label.trim()).length <= 24 &&
      Array.from(data.persona.trim()).length <= 120 &&
      data.day &&
      (data.kind === "animal" || selected.length === 2);
    preview.disabled = !ready || conflict;
    publish.disabled = !ready || conflict || (Boolean(id) && !changed());
    archive.hidden = !id;
    archive.disabled = conflict;
    status.textContent = "";
  }
  function setSprites(value) {
    sprite.replaceChildren(
      ...catalog.appearances
        .filter((item) => item.kind === kind.value)
        .map(({ id, label }) => option(id, label)),
    );
    if ([...sprite.options].some((item) => item.value === value))
      sprite.value = value;
  }
  function reachable(origin) {
    const visited = new Set();
    if (origin) visited.add(origin);
    for (const point of visited)
      for (const link of catalog.links)
        if (link.origin === point) visited.add(link.destination);
    return visited;
  }
  function setAnchors(shift, value) {
    const place = catalog.places.find(({ id }) => id === shift.place.value);
    shift.anchor.replaceChildren(
      ...(place?.anchors ?? []).map(({ id, label }) => option(id, label)),
    );
    shift.anchor.disabled = !place;
    if (place?.anchors.some(({ id }) => id === value))
      shift.anchor.value = value;
  }
  function setPlaces(shift, value) {
    const origin = shifts[0].place.value;
    const linked = reachable(origin);
    const tea = catalog.places.find(({ id }) => id === catalog.locators.tea);
    const blank =
      shift.key === "day"
        ? "选择已发布的像素岛"
        : shift.key === "night"
          ? "原地安静守夜"
          : linked.has(tea?.id) &&
              tea.anchors.some(({ id }) => id === "tea-stall")
            ? "默认 · " + tea.label + "的避雨茶摊"
            : "默认 · 就近屋檐或白天站位";
    const choices = catalog.places.filter(
      ({ id }) => shift.key === "day" || linked.has(id),
    );
    shift.place.replaceChildren(
      option("", blank),
      ...choices.map(({ id, label }) => option(id, label)),
    );
    if (choices.some(({ id }) => id === value?.placeId))
      shift.place.value = value.placeId;
    setAnchors(shift, value?.anchorId);
  }
  function fill(data) {
    id = data?.id;
    revision = data?.revision ?? 0;
    conflict = false;
    pending = undefined;
    name.value = data?.label ?? "";
    persona.value = data?.persona ?? "";
    kind.value = data?.kind ?? "human";
    color = data?.color ?? catalog.swatches[0].id;
    setSprites(data?.sprite);
    for (const input of traitChoices.querySelectorAll("input"))
      input.checked = data?.traits.includes(input.value) ?? false;
    for (const shift of shifts) setPlaces(shift, data?.[shift.key]);
    baseline = JSON.stringify(draft());
    source.value = id ?? "";
    fields.hidden = false;
    reflect();
  }
  function list(selection = id) {
    source.replaceChildren(
      option("", "新建街坊"),
      ...catalog.npcs.map(({ id, label }) => option(id, label)),
    );
    if (catalog.npcs.some(({ id }) => id === selection))
      source.value = selection;
  }
  async function initialize() {
    catalog = await get();
    list();
    traitChoices.replaceChildren(
      ...catalog.traits.map(({ id, label: text }) => {
        const input = element("input", { type: "checkbox", value: id });
        return label(text, input);
      }),
    );
    palette.replaceChildren(
      ...catalog.swatches.map(({ id, hex }) => {
        const swatch = button(colorNames[id]);
        swatch.value = id;
        swatch.style.setProperty("--swatch", hex);
        swatch.onclick = () => {
          color = id;
          reflect();
        };
        return swatch;
      }),
    );
    fill();
  }
  function handle(error, fallback) {
    if (error.message === "HOME_REVISION_CONFLICT") {
      conflict = true;
      reflect();
      status.textContent =
        "街坊档案已被另一个窗口修改或暂别。载入最新档案可继续编辑。";
    } else if (error.result?.npcShift)
      status.textContent =
        error.result.npcShift + "的地点不可达或锚点已变更，请重新选择。";
    else if (error.message === "HOME_SCENE_INVALID")
      status.textContent = "请核对名字、人设、两种相容的性格和作息地点。";
    else if (error.message === "HOME_REQUEST_CONFLICT")
      status.textContent = "请求与已处理的内容不同，请载入最新档案。";
    else status.textContent = fallback;
  }
  const perform = (apply, fallback) => run(apply, fallback, handle);
  fields.oninput = (event) => {
    if (event.target === kind) {
      setSprites();
      if (kind.value === "animal")
        for (const input of traitChoices.querySelectorAll("input"))
          input.checked = false;
    }
    for (const shift of shifts)
      if (event.target === shift.place) {
        if (shift.key === "day") {
          const previous = draft();
          for (const other of shifts.slice(1))
            setPlaces(other, previous[other.key]);
        }
        setAnchors(shift);
      }
    reflect();
  };
  load.onclick = () => {
    if (!approveClose()) return;
    const pick = source.value;
    if (!catalog)
      return perform(initialize, "暂时无法读取街坊工坊，请重试载入。");
    void perform(async () => {
      catalog = await get();
      list(pick);
      const data = pick && (await get("?id=" + encodeURIComponent(pick)));
      fill(data?.archived ? undefined : data);
      if (data?.archived) status.textContent = "这位街坊已经暂别小镇。";
    }, "暂时无法读取街坊档案。");
  };
  const operation = (action) => ({
    action,
    id,
    expectedRevision: revision,
    ...(action === "save" && { draft: draft() }),
  });
  preview.onclick = () =>
    void perform(async () => {
      const { pixels, shelter } = await request(
        "",
        "POST",
        { ...operation("save"), requestId: crypto.randomUUID() },
        endpoint,
      );
      draw(pixels);
      const place = catalog.places.find(({ id }) => id === shelter.placeId);
      status.textContent =
        "预览通过。雨雾去" +
        place.label +
        "的" +
        place.anchors.find(({ id }) => id === shelter.anchorId).label +
        "。";
    }, "暂时无法检查街坊预览。");
  function write(action) {
    const body = operation(action);
    const fingerprint = JSON.stringify(body);
    if (pending?.fingerprint !== fingerprint)
      pending = { fingerprint, requestId: crypto.randomUUID() };
    return request(
      "",
      "PUT",
      { ...body, requestId: pending.requestId },
      endpoint,
    );
  }
  publish.onclick = () =>
    void perform(async () => {
      const proposed = draft();
      const result = await write("save");
      proposed.label = proposed.label.trim();
      proposed.persona = proposed.persona.trim();
      catalog.npcs = catalog.npcs.filter((npc) => npc.id !== result.id);
      catalog.npcs.push({ id: result.id, label: proposed.label });
      list(result.id);
      fill({ ...proposed, ...result });
      status.textContent = "街坊已发布 · 修订 " + revision + "。";
    }, "暂时无法确认发布结果，可用原按钮重试。");
  archive.onclick = () => {
    if (!confirm(npcFarewell)) return;
    void perform(async () => {
      await write("archive");
      catalog.npcs = catalog.npcs.filter((npc) => npc.id !== id);
      list();
      fill();
      status.textContent = "这位街坊已暂别小镇。";
    }, "暂时无法确认暂别结果，可用原按钮重试。");
  };
  return {
    changed,
    open() {
      if (catalog)
        fill(id ? { ...JSON.parse(baseline), id, revision } : undefined);
      else void perform(initialize, "暂时无法读取街坊工坊，请重试载入。");
    },
  };
}
