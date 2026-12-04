import { element as el } from "./dom.mjs";
import { areaKind } from "./area-kinds.mjs";

export function createDesktopControls({
  root = document.getElementById("desktop-controls"),
  api,
  toast,
}) {
  const $ = (id) =>
    root.querySelector(`[data-desktop-control="${id}"]`) ??
    root.querySelector("#" + id);
  let desktopState = null;
  let desktopRequest = 0;
  let desktopTimer;
  let desktopChanging = false;
  function renderDesktopControls(loading = false) {
    const toggle = $("desktop-toggle"),
      reopen = $("desktop-reopen");
    const link = $("desktop-world-room");
    link.hidden = !desktopState?.worldDoor;
    if (!link.hidden)
      link.textContent = `${areaKind("admin-room").label} · ${desktopState.worldDoor.online ? "在线" : "离线"} · ${desktopState.residentCount} 人`;
    toggle.disabled = desktopChanging || loading;
    toggle.textContent = desktopState
      ? desktopState.enabled
        ? "关闭桌面小窝"
        : "开启桌面小窝"
      : loading
        ? "桌面小窝"
        : "重试读取桌面小窝";
    toggle.dataset.enabled = String(desktopState?.enabled === true);
    reopen.hidden =
      !desktopState?.enabled ||
      !desktopState.canLaunch ||
      desktopState.window === "open";
    reopen.disabled = desktopChanging || desktopState?.window === "opening";
    reopen.textContent =
      {
        opening: "打开中…",
        failed: "重试打开",
      }[desktopState?.window] ?? "打开窗口";
  }

  function applyDesktopStatus(status) {
    const { room, residentCount, ...state } = status;
    desktopState = {
      ...state,
      residentCount: room ? room.residents.length : residentCount,
    };
    renderDesktopControls();
  }

  async function refreshDesktopControls(enabled) {
    if (document.hidden && typeof enabled !== "boolean") return;
    clearTimeout(desktopTimer);
    const request = ++desktopRequest;
    const changing = typeof enabled === "boolean";
    desktopChanging = changing;
    renderDesktopControls(!changing && !desktopState);
    try {
      const next = await api(
        "/api/desktop-home",
        changing ? { enabled } : undefined,
      );
      if (request !== desktopRequest) return;
      if (
        changing ||
        (desktopState?.window === "opening" && next.window !== "opening")
      ) {
        toast(
          next.enabled
            ? {
                open: "桌面窗口已打开。",
                opening: "正在打开桌面窗口…",
                failed: "桌面窗口启动失败，可以再试一次。",
                idle: "桌面小窝已开启。",
              }[next.window]
            : "桌面小窝已关闭。",
        );
      }
      applyDesktopStatus(next);
    } catch (error) {
      if (changing && request === desktopRequest)
        toast(
          error.code === "DESKTOP_VISIT_UNAVAILABLE"
            ? "请先在管理台恢复运行，再打开桌面小窝。"
            : error.message,
        );
    } finally {
      if (request === desktopRequest) {
        desktopChanging = false;
        renderDesktopControls();
        if (!document.hidden && desktopState?.window === "opening")
          desktopTimer = setTimeout(() => void refreshDesktopControls(), 1000);
      }
    }
  }
  $("desktop-toggle").onclick = () =>
    refreshDesktopControls(desktopState ? !desktopState.enabled : undefined);
  $("desktop-reopen").onclick = () => refreshDesktopControls(true);
  return {
    get revision() {
      return desktopRequest;
    },
    apply(status, revision = desktopRequest) {
      if (status && revision === desktopRequest && !desktopChanging)
        applyDesktopStatus(status);
    },
    refresh: refreshDesktopControls,
    pause() {
      clearTimeout(desktopTimer);
    },
    reset() {
      clearTimeout(desktopTimer);
      desktopRequest++;
      desktopState = null;
      desktopChanging = false;
    },
  };
}

export function mountDesktopSettings(root, context) {
  if (!context.astral) {
    void desktopSettings(root, context);
    return;
  }
  const controlsRoot = el("div", "astral-desktop-controls");
  for (const [tag, id, label] of [
    ["button", "desktop-toggle", "桌面小窝"],
    ["a", "desktop-world-room", "桌面小窝"],
    ["button", "desktop-reopen", "打开窗口"],
  ]) {
    const control = el(tag, "", label);
    control.dataset.desktopControl = id;
    if (tag === "button") control.type = "button";
    else {
      control.href = "#place/admin-room";
      control.onclick = context.closeReader;
    }
    controlsRoot.append(control);
  }
  const settings = el("div");
  root.append(controlsRoot, settings);
  const controls = createDesktopControls({ ...context, root: controlsRoot });
  void controls.refresh();
  void desktopSettings(settings, context);
  return () => controls.reset();
}

async function desktopSettings(root, context) {
  const { active, api, signal, toast } = context;
  const readConfig = () => api("/api/config", undefined, undefined, signal);
  root.append(el("p", "", "正在读取桌面小窝设置…"));
  try {
    const current = await readConfig();
    if (!active()) return;
    const policy = current.config.desktopHome;
    const unified = current.desktopUnified === true;
    const form = el("form", "social-settings desktop-settings");
    const fields = [
      ["maxTurns", "共用回合上限", 1, 24],
      ["refreshMinutes", "额度补满间隔（分钟）", 0, 1440],
      ...(unified
        ? [["autonomyMinutes", "自主唤醒间隔（分钟）", 1, 1440]]
        : []),
    ];
    const inputs = {};
    for (const [key, title, min, max] of fields) {
      const label = el("label", "desktop-field", title);
      const input = document.createElement("input");
      input.type = "number";
      input.required = true;
      input.min = String(min);
      input.max = String(max);
      input.value = String(policy[key] ?? (key === "maxTurns" ? 6 : 10));
      label.append(input);
      inputs[key] = input;
      form.append(label);
    }
    form.append(
      el(
        "p",
        "social-notice",
        "你发新消息也会补满额度。间隔设为 0 时，由新消息补满。",
      ),
    );
    const { read, changed } = unified
      ? unifiedDesktopPermissions(form, policy)
      : legacyDesktopPermissions(form, current, policy);
    const status = el("p", "social-notice");
    status.setAttribute("role", "status");
    const save = el("button", "primary", "保存桌面设置");
    save.type = "submit";
    form.append(save, status);
    root.replaceChildren(form);
    let busy = false;
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (busy || !form.reportValidity()) return;
      const limits = {
        ...Object.fromEntries(
          Object.entries(inputs).map(([key, field]) => [
            key,
            field.valueAsNumber,
          ]),
        ),
        ...read(),
      };
      busy = true;
      const enabledFields = [...form.elements].filter(
        (field) => "disabled" in field && !field.disabled,
      );
      for (const field of enabledFields) field.disabled = true;
      status.textContent = "";
      try {
        const current = await readConfig();
        if (!active()) return;
        const existing = current.config.desktopHome;
        if (
          (current.desktopUnified === true) !== unified ||
          Object.keys(inputs).some((key) => existing[key] !== policy[key]) ||
          changed(existing)
        ) {
          await desktopSettings(root, context);
          if (active()) toast("桌面小窝设置已更新，请核对后再保存。");
          return;
        }
        await api(
          "/api/config",
          {
            config: {
              ...current.config,
              desktopHome: { ...existing, ...limits },
            },
            revision: current.revision,
          },
          "PUT",
        );
        if (active()) {
          await desktopSettings(root, context);
          if (active()) toast("桌面小窝设置已保存。");
        }
      } catch (error) {
        if (active()) status.textContent = error.message;
      } finally {
        busy = false;
        for (const field of enabledFields) field.disabled = false;
      }
    };
  } catch (error) {
    if (active()) root.replaceChildren(el("p", "", error.message));
  }
}

function unifiedDesktopPermissions(form, policy) {
  const label = el("label", "desktop-field", "允许观察整个桌面");
  const observe = document.createElement("input");
  observe.type = "checkbox";
  observe.checked = policy.observeDesktop === true;
  label.prepend(observe);
  form.append(
    label,
    el(
      "p",
      "social-notice",
      "所有在场角色可以按你的请求或自主查看全部显示器。操作窗口或网页请在桌面小窝中选择目标并授权。",
    ),
  );
  return {
    read: () => ({ observeDesktop: observe.checked }),
    changed: (existing) => existing.observeDesktop !== policy.observeDesktop,
  };
}

function legacyDesktopPermissions(form, current, policy) {
  function roleCheckboxes(title, enabled) {
    const group = el("fieldset", "desktop-tools");
    group.append(el("legend", "", title));
    const checkboxes = current.config.agents.map((agent) => {
      const label = el("label", "", agent.name);
      const input = document.createElement("input");
      input.type = "checkbox";
      input.value = agent.id;
      input.checked = enabled.includes(agent.id);
      label.prepend(input);
      group.append(label);
      return input;
    });
    form.append(group);
    return checkboxes;
  }
  const checkedRoles = (checkboxes) =>
    checkboxes.filter((input) => input.checked).map((input) => input.value);
  const roleInputs = roleCheckboxes("允许在桌面使用额外工具", policy.toolRoles);
  form.append(
    el(
      "p",
      "social-notice",
      "角色仍受自己的工具和文件权限约束。联系 QQ 由同角色的主人格审阅，再交给目标 QQ 会话。",
    ),
  );
  const bodyInputs = roleCheckboxes(
    "允许控制自己的桌宠",
    policy.bodyControlRoles,
  );
  const activityInputs = roleCheckboxes(
    "允许在场时自主活动",
    policy.activityRoles,
  );
  const interactionsLabel = el("label", "desktop-field", "启用桌宠互动");
  const interactionsEnabled = document.createElement("input");
  interactionsEnabled.type = "checkbox";
  interactionsEnabled.checked = policy.interactionsEnabled;
  interactionsLabel.prepend(interactionsEnabled);
  const preferencesGroup = el("fieldset", "social-budget");
  preferencesGroup.append(el("legend", "", "角色生活偏好"));
  const preferenceInputs = current.config.agents.map(({ id, name }) => {
    const preference = Object.hasOwn(policy.residentPreferences, id)
      ? policy.residentPreferences[id]
      : {};
    const group = el("fieldset", "desktop-tools");
    group.append(el("legend", "", name));
    const quietLabel = el("label", "desktop-field", "安静模式");
    const quiet = document.createElement("input");
    quiet.type = "checkbox";
    quiet.checked = preference.quiet === true;
    quietLabel.prepend(quiet);
    const cadenceLabel = el("label", "desktop-field", "自主活动间隔");
    const cadence = document.createElement("select");
    const defaultOption = el("option", "", "使用小窝默认间隔");
    defaultOption.value = "";
    cadence.append(defaultOption);
    for (let minutes = 2; minutes <= 30; minutes++) {
      const option = el("option", "", `${minutes} 分钟`);
      option.value = String(minutes);
      cadence.append(option);
    }
    cadence.value = preference.activityMinutes ?? "";
    cadenceLabel.append(cadence);
    group.append(quietLabel, cadenceLabel);
    preferencesGroup.append(group);
    return { id, quiet, cadence };
  });
  preferencesGroup.append(
    el(
      "p",
      "social-notice",
      "安静模式暂停该角色的自主活动。活动仍受每小时额度和休息时段限制。",
    ),
  );
  form.append(interactionsLabel);
  form.append(preferencesGroup);
  const perception = policy.publicPerception;
  const perceptionGroup = el("fieldset", "social-budget");
  perceptionGroup.append(el("legend", "", "公共感知与自主唤醒"));
  const perceptionLabel = el(
    "label",
    "desktop-field",
    "启用公共感知与自主唤醒",
  );
  const perceptionEnabled = document.createElement("input");
  perceptionEnabled.type = "checkbox";
  perceptionEnabled.checked = perception.enabled;
  perceptionLabel.prepend(perceptionEnabled);
  perceptionGroup.append(
    perceptionLabel,
    el(
      "p",
      "social-notice",
      "桌边发言对所有在场角色公开。自主活动与休息仍按角色设置。",
    ),
  );
  const advanced = el("details", "board-settings");
  advanced.append(el("summary", "", "高级设置"));
  const perceptionInputs = Object.fromEntries(
    Object.entries(current.desktopPublicFields ?? {}).map(
      ([key, [title, min, max]]) => {
        const label = el("label", "desktop-field", title);
        const input = document.createElement("input");
        input.type = "number";
        input.required = true;
        input.min = String(min);
        input.max = String(max);
        input.value = String(perception[key]);
        label.append(input);
        advanced.append(label);
        return [key, input];
      },
    ),
  );
  const cadenceLabel = el("label", "desktop-field", "公共活动节奏");
  const cadence = document.createElement("select");
  for (const [value, title] of [
    ["quiet", "安静"],
    ["normal", "正常"],
    ["clingy", "黏人"],
    ["custom", "自定义"],
  ]) {
    const option = el("option", "", title);
    option.value = value;
    option.disabled = value === "custom";
    cadence.append(option);
  }
  const presets = current.desktopPublicCadences;
  const syncCadence = () => {
    cadence.value =
      Object.entries(presets).find(([, values]) =>
        Object.entries(values).every(
          ([key, value]) => perceptionInputs[key].valueAsNumber === value,
        ),
      )?.[0] ?? "custom";
  };
  cadence.onchange = () => {
    if (cadence.value === "custom") return;
    for (const [key, value] of Object.entries(presets[cadence.value]))
      perceptionInputs[key].value = String(value);
  };
  for (const input of Object.values(perceptionInputs))
    input.addEventListener("input", syncCadence);
  syncCadence();
  cadenceLabel.append(cadence);
  perceptionGroup.append(cadenceLabel, advanced);
  form.append(perceptionGroup);
  const screenLabel = el("label", "desktop-field", "允许在本机授权看桌面");
  const screenEnabled = document.createElement("input");
  screenEnabled.type = "checkbox";
  screenEnabled.checked = policy.screenView.enabled;
  screenLabel.prepend(screenEnabled);
  const nativeLabel = el("label", "desktop-field", "允许在本机授权操作窗口");
  const nativeEnabled = document.createElement("input");
  nativeEnabled.type = "checkbox";
  nativeEnabled.checked = policy.nativeControl.enabled;
  nativeLabel.prepend(nativeEnabled);
  const browserLabel = el("label", "desktop-field", "允许在本机授权浏览网页");
  const browserEnabled = document.createElement("input");
  browserEnabled.type = "checkbox";
  browserEnabled.checked = policy.browserControl.enabled;
  browserLabel.prepend(browserEnabled);
  const observationLabel = el(
    "label",
    "desktop-field",
    "允许在本机授权自主观察窗口",
  );
  const observationEnabled = document.createElement("input");
  observationEnabled.type = "checkbox";
  observationEnabled.checked = policy.autonomousObservation;
  observationLabel.prepend(observationEnabled);
  form.append(screenLabel);
  form.append(nativeLabel, browserLabel, observationLabel);
  const legacyObservation = policy.observationRoles === undefined;
  const separateObservation = document.createElement("input");
  separateObservation.type = "checkbox";
  if (legacyObservation) {
    const separateLabel = el("label", "desktop-field", "使用独立观察角色名单");
    separateLabel.prepend(separateObservation);
    form.append(separateLabel);
  }
  const observationInputs = roleCheckboxes(
    "可获窗口观察授权的角色",
    policy.observationRoles ?? policy.activityRoles,
  );
  const initialObservationRoles = JSON.stringify(
    checkedRoles(observationInputs),
  );
  const updateObservationInputs = () => {
    for (const input of observationInputs)
      input.disabled = legacyObservation && !separateObservation.checked;
  };
  if (legacyObservation) {
    separateObservation.addEventListener("change", updateObservationInputs);
    updateObservationInputs();
    form.append(
      el(
        "p",
        "social-notice",
        "当前沿用自主活动角色。勾选后可以单独选择可观察的角色。",
      ),
    );
  }
  form.append(
    el(
      "p",
      "social-notice",
      "角色须获准自主活动和看屏。每次到访仍需在桌面小窝选定窗口或显示器。",
    ),
  );
  const displayLimits = policy.displayObservation;
  const displayInputs = {};
  for (const [key, title, max] of [
    ["minutes", "显示器观察授权时长（分钟）", 60],
    ["attempts", "显示器观察最多取图尝试次数", 12],
  ]) {
    const label = el("label", "desktop-field", title);
    const input = document.createElement("input");
    input.type = "number";
    input.required = true;
    input.min = "1";
    input.max = String(max);
    input.value = String(displayLimits[key]);
    displayInputs[key] = input;
    label.append(input);
    form.append(label);
  }
  const retentionLabel = el(
    "label",
    "desktop-field",
    "已保存观察摘要的保留期限",
  );
  const retention = document.createElement("select");
  for (let days = 1; days <= 30; days++) {
    const option = el("option", "", `${days} 天`);
    option.value = String(days);
    retention.append(option);
  }
  retention.value = String(policy.observationRetentionDays);
  retentionLabel.append(retention);
  form.append(retentionLabel);
  return {
    read() {
      const observationRoles = checkedRoles(observationInputs);
      const residentPreferences = { ...policy.residentPreferences };
      for (const { id, quiet, cadence } of preferenceInputs) {
        delete residentPreferences[id];
        if (quiet.checked || cadence.value)
          residentPreferences[id] = {
            ...(quiet.checked && { quiet: true }),
            ...(cadence.value && { activityMinutes: Number(cadence.value) }),
          };
      }
      return {
        interactionsEnabled: interactionsEnabled.checked,
        screenView: { enabled: screenEnabled.checked },
        publicPerception: {
          enabled: perceptionEnabled.checked,
          ...Object.fromEntries(
            Object.entries(perceptionInputs).map(([key, field]) => [
              key,
              field.valueAsNumber,
            ]),
          ),
        },
        residentPreferences,
        autonomousObservation: observationEnabled.checked,
        observationRetentionDays: Number(retention.value),
        displayObservation: {
          minutes: displayInputs.minutes.valueAsNumber,
          attempts: displayInputs.attempts.valueAsNumber,
        },
        ...((legacyObservation
          ? separateObservation.checked
          : JSON.stringify(observationRoles) !== initialObservationRoles) && {
          observationRoles,
        }),
        nativeControl: { enabled: nativeEnabled.checked },
        browserControl: { enabled: browserEnabled.checked },
        activityRoles: checkedRoles(activityInputs),
        bodyControlRoles: checkedRoles(bodyInputs),
        toolRoles: checkedRoles(roleInputs),
      };
    },
    changed: (existing) =>
      existing.interactionsEnabled !== policy.interactionsEnabled ||
      JSON.stringify(existing.publicPerception) !==
        JSON.stringify(perception) ||
      JSON.stringify(existing.residentPreferences) !==
        JSON.stringify(policy.residentPreferences) ||
      existing.screenView.enabled !== policy.screenView.enabled ||
      existing.autonomousObservation !== policy.autonomousObservation ||
      existing.displayObservation.minutes !== displayLimits.minutes ||
      existing.displayObservation.attempts !== displayLimits.attempts ||
      existing.observationRetentionDays !== policy.observationRetentionDays ||
      JSON.stringify(existing.observationRoles) !==
        JSON.stringify(policy.observationRoles) ||
      existing.nativeControl.enabled !== policy.nativeControl.enabled ||
      existing.browserControl.enabled !== policy.browserControl.enabled ||
      JSON.stringify(existing.activityRoles) !==
        JSON.stringify(policy.activityRoles) ||
      JSON.stringify(existing.bodyControlRoles) !==
        JSON.stringify(policy.bodyControlRoles) ||
      JSON.stringify(existing.toolRoles) !== JSON.stringify(policy.toolRoles),
  };
}
