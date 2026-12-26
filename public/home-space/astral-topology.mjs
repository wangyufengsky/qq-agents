import {
  homeRequestSignal,
  projectionAccessDenied,
} from "./projection-poll.mjs";
function create(tag, text) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}

function control(tag, title, attributes = {}) {
  const field = create(tag);
  for (const [name, value] of Object.entries(attributes))
    field.setAttribute(name, value);
  const label = create("label", title);
  label.append(field);
  return { field, label };
}

function options(select, entries) {
  select.replaceChildren(
    ...entries.map(([value, text]) => {
      const option = create("option", text);
      option.value = value;
      return option;
    }),
  );
}

export function openAstralTopology({
  places,
  edges,
  token,
  onSaved,
  onClose,
  onInvalid,
}) {
  const available = places.filter((place) => place.canDesign === true);
  const placeOptions = available.map(({ id, name }) => [id, name]);
  const neighbors = new Map(available.map(({ id }) => [id, new Set()]));
  for (const { from, to } of edges) neighbors.get(from)?.add(to);

  const dialog = create("dialog");
  dialog.className = "astral-dialog astral-topology";
  dialog.setAttribute("aria-labelledby", "astral-topology-title");
  const heading = create("h2", "扩建世界");
  heading.id = "astral-topology-title";
  const operation = control("select", "操作");
  options(operation.field, [
    ["create-island", "新增公共岛屿"],
    ["connect", "新增双向航路"],
    ["install-town", "发布星灯宿街与夜航观星礁"],
    ["install-post", "发布流光灯塔邮局"],
    ["install-archipelago", "发布风屿五岛扩建"],
  ]);
  const name = control("input", "岛屿名称", { type: "text", maxlength: "60" });
  const blueprint = control("select", "初始图纸");
  const blank = ["", "空白岛屿"];
  options(blueprint.field, [blank]);
  const from = control("select", "相连的公共岛屿");
  options(from.field, placeOptions);
  const to = control("select", "终点公共岛屿");
  const form = create("form");
  const buttons = create("div");
  buttons.className = "astral-actions";
  const save = create("button", "新增岛屿");
  save.type = "submit";
  const close = create("button", "关闭");
  close.type = "button";
  const status = create("p");
  status.setAttribute("role", "status");
  buttons.append(save, close);
  form.append(
    operation.label,
    name.label,
    blueprint.label,
    from.label,
    to.label,
    buttons,
  );
  dialog.append(heading, form, status);
  document.getElementById("astral-home").append(dialog);

  const controller = new AbortController();
  let submitting = false;
  let pending;
  let committed;
  let townReady = false;
  let templateRevisions = new Map();
  let chooseTemplate = false;
  const connecting = () => operation.field.value === "connect";
  const installing = () => operation.field.value.startsWith("install-");
  function reflect() {
    const connect = connecting();
    const install = installing();
    const fromId = from.field.value;
    name.label.hidden = connect || install;
    blueprint.label.hidden = connect || install;
    from.label.hidden = install;
    to.label.hidden = !connect;
    save.textContent = install
      ? townReady
        ? operation.field.value === "install-town"
          ? "发布两岛"
          : operation.field.value === "install-archipelago"
            ? "发布五岛"
            : "发布扩建"
        : "预览扩建"
      : connect
        ? "新增航路"
        : "新增岛屿";
    if (connect) {
      const previousTo = to.field.value;
      options(
        to.field,
        placeOptions.filter(
          ([id]) =>
            id !== fromId &&
            !(neighbors.get(fromId)?.has(id) && neighbors.get(id)?.has(fromId)),
        ),
      );
      if ([...to.field.options].some(({ value }) => value === previousTo))
        to.field.value = previousTo;
    }
    save.disabled =
      submitting ||
      (!connect && !install && chooseTemplate) ||
      (!install &&
        (!fromId || (connect ? !to.field.value : !name.field.value.trim())));
    for (const { field } of [operation, name, blueprint, from, to])
      field.disabled = submitting;
    close.disabled = submitting;
  }

  form.addEventListener("input", () => {
    townReady = false;
    reflect();
    status.textContent =
      connecting() && !to.field.value ? "此岛屿已与所有可用公共岛屿相连。" : "";
  });
  blueprint.field.addEventListener("change", () => {
    chooseTemplate = false;
    reflect();
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (save.disabled) return;
    const action = operation.field.value;
    const blueprintTemplateId = blueprint.field.value;
    const blueprintTemplateRevision =
      templateRevisions.get(blueprintTemplateId);
    const body = installing()
      ? { action, preview: !townReady }
      : {
          action,
          from: from.field.value,
          ...(connecting()
            ? { to: to.field.value }
            : {
                name: name.field.value.trim(),
                ...(blueprintTemplateId && { blueprintTemplateId }),
                ...(blueprintTemplateRevision && { blueprintTemplateRevision }),
              }),
        };
    // A lost response can follow a committed write, so retry the same payload with its original ID.
    const draft = JSON.stringify(body);
    const requestId =
      pending?.draft === draft ? pending.requestId : crypto.randomUUID();
    pending = { draft, requestId };
    submitting = true;
    reflect();
    status.textContent = "正在更新世界…";
    try {
      const response = await fetch("/api/gaia/astral-topology", {
        method: "POST",
        headers: {
          "x-admin-token": token,
          "content-type": "application/json",
        },
        body: JSON.stringify(installing() ? body : { ...body, requestId }),
        cache: "no-store",
        signal: homeRequestSignal(controller.signal),
      });
      if (projectionAccessDenied(response)) return onInvalid();
      if (!response.ok) {
        const failure = await response.json().catch(() => ({}));
        if (
          failure.error === "HOME_REVISION_CONFLICT" &&
          blueprintTemplateRevision
        ) {
          chooseTemplate = true;
          await loadTemplates();
          status.textContent = "样板已更新或归档，请重新选择初始图纸。";
        } else
          status.textContent = failure.anchorId
            ? `航路锚点「${failure.anchorId}」需要存在且可从入口到达。`
            : response.status === 409
              ? "地图已有更新，请关闭后重新打开扩建面板。"
              : "世界未更新。请检查岛屿名称或航路后重试。";
        return;
      }
      const result = await response.json();
      if (installing()) {
        if (result.status === "ready") {
          townReady = true;
          status.textContent =
            "航路已连通，可以发布" + result.islands.join("、") + "。";
          return;
        }
        if (result.status === "blocked") {
          townReady = false;
          const labels = {
            "north-entry": "市集北口",
            "old-elm": "榆树桥口",
            pier: "南码头",
            handoff: "宿街街口",
            "tide-inn": "宿街潮汐小客栈",
            "post-pier": "远海小码头",
            "bottle-shore": "漂流瓶浅滩",
          };
          status.textContent =
            "请在图纸中补齐这些位置或步行通路。 " +
            result.missing.map((id) => labels[id] ?? id).join("、") +
            "。";
          return;
        }
      }
      committed = {
        action,
        placeId: result.placeId,
        blueprintTemplateId: body.blueprintTemplateId,
      };
      dialog.close();
    } catch {
      if (!controller.signal.aborted)
        status.textContent = "暂时无法确认更新结果，可重试相同内容。";
    } finally {
      submitting = false;
      reflect();
    }
  });
  close.onclick = () => dialog.close();
  dialog.addEventListener("cancel", (event) => {
    if (submitting) event.preventDefault();
  });
  dialog.addEventListener("close", () => {
    controller.abort();
    dialog.remove();
    onClose(!!committed);
    if (committed) void onSaved(committed);
  });
  reflect();
  dialog.showModal();
  async function loadTemplates() {
    try {
      const response = await fetch("/api/gaia/astral-blueprint-templates", {
        headers: { "x-admin-token": token },
        cache: "no-store",
        signal: homeRequestSignal(controller.signal),
      });
      if (!dialog.open || controller.signal.aborted) return;
      if (projectionAccessDenied(response)) return onInvalid();
      if (!response.ok) throw Error();
      const { templates } = await response.json();
      templateRevisions = new Map(
        templates.map(({ id, revision }) => [id, revision]),
      );
      options(blueprint.field, [
        blank,
        ...templates.map(({ id, label }) => [id, label]),
      ]);
      if (chooseTemplate) {
        const prompt = create("option", "请选择初始图纸");
        prompt.disabled = true;
        prompt.selected = true;
        blueprint.field.prepend(prompt);
      }
    } catch {
      if (!dialog.open || controller.signal.aborted) return;
      const unavailable = create("option", "样板暂不可用");
      unavailable.disabled = true;
      blueprint.field.append(unavailable);
    }
  }
  void loadTemplates();
  return () => {
    controller.abort();
    if (dialog.open) dialog.close();
  };
}
