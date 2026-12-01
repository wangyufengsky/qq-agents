// Web and desktop use the same renderer for a resident's actual world position.
export function openHabitat(root, { residents, read, current, visit }) {
  const doc = root.ownerDocument;
  function element(tag, text) {
    const node = doc.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  }
  const select = element("select");
  select.setAttribute("aria-label", "观察哪位居民所在的地点");
  const refresh = element("button", "刷新");
  refresh.type = "button";
  const controls = element("div");
  controls.className = "habitat-controls";
  const content = element("div");
  content.setAttribute("aria-live", "polite");
  root.replaceChildren(controls, content);
  for (const resident of residents) {
    const option = element("option", resident.name);
    option.value = resident.id;
    select.append(option);
  }
  if (!residents.length) {
    content.textContent = "当前没有已绑定化身的居民。";
    return () => {};
  }
  controls.append(select, refresh);
  let generation = 0;
  let active = true;
  async function draw() {
    const ticket = ++generation,
      resident = select.value;
    content.textContent = "正在读取所在地…";
    try {
      const result = await read(resident);
      if (!active || !current() || generation !== ticket) return;
      if (!result?.available) {
        content.textContent = "这位居民的世界当前不可用。";
        return;
      }
      const { view } = result;
      content.replaceChildren(element("h3", view.place.label || view.place.id));
      const exits = view.exits.map((item) => item.label || item.id);
      if (exits.length)
        content.append(element("p", "相邻地点 · " + exits.join("、")));
      const list = element("ul");
      for (const item of [...view.entities, ...(view.services || [])]) {
        const label = item.label || item.id;
        const row = element("li");
        row.dataset.entityId = item.id;
        const detail = item.state?.stageLabel || item.state?.stage;
        row.textContent = detail ? label + " · " + detail : label;
        list.append(row);
      }
      content.append(
        list.childElementCount ? list : element("p", "这里暂时没有可见物件。"),
      );
      if (visit) {
        const open = element("button", "打开所在场景");
        open.type = "button";
        open.onclick = () =>
          visit(view.place.id, view.place.ownerAgentId || resident);
        if (
          ["garden", "living", "hall"].includes(view.place.id) ||
          view.place.id.startsWith("room:")
        )
          content.append(open);
      }
    } catch {
      if (active && current() && generation === ticket)
        content.textContent = "读取失败，请刷新重试。";
    }
  }
  select.onchange = refresh.onclick = draw;
  void draw();
  return () => {
    active = false;
    content.replaceChildren();
  };
}
