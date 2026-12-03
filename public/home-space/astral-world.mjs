import { bindAstralPets } from "./astral-pet.mjs";

const byId = (id) => document.getElementById(id);
const paperRoute = () =>
  location.hash
    ? location.hash !== "#world" && !location.hash.startsWith("#place/")
    : ["board", "guide", "edit"].includes(
        new URLSearchParams(location.search).get("open"),
      );

const initialPaper = paperRoute();
const paper = byId("paper-home");
const shell = byId("astral-home");
shell.hidden = initialPaper;
paper.hidden = !initialPaper;

window.addEventListener("hashchange", () => {
  // Each shell owns its data refresh timers and focus lifecycle.
  if (initialPaper !== paperRoute()) location.reload();
});

function element(tag, attributes = {}, text) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes))
    node.setAttribute(key, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

const svg = (tag) =>
  document.createElementNS("http://www.w3.org/2000/svg", tag);

function panel(title) {
  const section = element("section");
  section.append(element("h2", {}, title));
  return section;
}

function row(list, label, href, suffix) {
  const item = element("li");
  const content = href
    ? element("a", { href }, label)
    : element("span", {}, label);
  if (suffix) content.append(element("small", {}, suffix));
  item.append(content);
  list.append(item);
  return content;
}

const worldEndpoint = "/api/gaia/astral-world";
const placeHref = (id) => "#place/" + encodeURIComponent(id);
const kindLabels = {
  garden: "公共花园",
  room: "居民房间",
  living: "公共客厅",
  study: "公共书房",
  hall: "门廊",
  "admin-room": "桌面小窝",
};
const labels = {
  board: "打开留言板",
  guide: "打开参观小册",
  intro: "查看介绍卡",
  works: "查看作品",
  gifts: "查看礼物",
  letters: "查看信件",
  "read-story": "阅读故事",
  "write-story": "写故事",
};

const localRoomActions = new Set([
  "board",
  "guide",
  "intro",
  "works",
  "gifts",
  "letters",
  "read-story",
  "edit",
]);

function placeActions(place) {
  const actions = [];
  if (place.kind === "garden") actions.push(["打开花园", "/?view=garden"]);
  for (const facility of place.facilities || []) {
    const type = facility.kind || facility.id;
    const label = facility.label || facility.name;
    if (!label) continue;
    actions.push([
      label,
      place.kind === "garden"
        ? facilityHref(type)
        : { action: "facility", facility },
    ]);
  }
  if (["living", "hall", "room"].includes(place.kind))
    actions.push([
      place.kind === "room" ? "查看布置" : "布置空间",
      {
        action: "edit",
      },
    ]);
  const keys =
    {
      living: ["board", "guide"],
      study: ["read-story", "write-story"],
      room: ["intro", "works", "gifts", "letters"],
    }[place.kind] || [];
  for (const action of keys)
    actions.push([
      labels[action],
      localRoomActions.has(action) ? { action } : actionHref(place, action),
    ]);
  return actions;
}

function facilityLandmark(node) {
  if (node.dataset.instance)
    return `[data-instance="${CSS.escape(node.dataset.instance)}"]`;
  if (node.dataset.astralFacility)
    return `[data-astral-facility="${CSS.escape(node.dataset.astralFacility)}"]`;
}

function facilityHref(type) {
  if (type === "warehouse") return "/?view=garden&facility=warehouse";
  if (["craft", "crafting", "craft-table", "craft-facility"].includes(type))
    return "/?view=garden&facility=craft";
  return "/?view=garden&facility=facilities";
}

function actionHref(place, action) {
  if (
    place.kind === "garden" &&
    action.startsWith("plot:") &&
    /^\d+$/.test(action.slice(5))
  )
    return "/?view=garden&plot=" + action.slice(5);
  if (action.startsWith("facility:") && place.kind === "garden")
    return facilityHref(action.slice(9));
  if (action.startsWith("resident:"))
    return "/?view=atlas&agentId=" + encodeURIComponent(action.slice(9));
  switch (action) {
    case "garden":
      return "/?view=garden";
    case "write-story":
      return "/home-space/stories/?return=astral-study";
    default:
      return null;
  }
}

function getStorage(key) {
  try {
    return JSON.parse(localStorage.getItem(key) || "{}");
  } catch {
    return {};
  }
}

function savedPoint(saved, id) {
  const point = saved?.[id];
  if (!Array.isArray(point) || point.length !== 2) return null;
  if (!point.every((value) => Number.isFinite(value) && Math.abs(value) <= 1e6))
    return null;
  return { x: point[0], y: point[1] };
}

function arrange(places) {
  const columns = Math.ceil(Math.sqrt(places.length * 1.25));
  return new Map(
    places.map(({ id }, index) => {
      const line = Math.floor(index / columns);
      const column = index % columns;
      const count = Math.min(columns, places.length - line * columns);
      return [
        id,
        {
          x: (column - (count - 1) / 2) * 256,
          y: line * 206 + (column % 2) * 25,
        },
      ];
    }),
  );
}

// Keep existing personal positions when a new room occupies the same default slot.
function restorePositions(defaults, saved) {
  const result = new Map();
  for (const id of defaults.keys()) {
    const point = savedPoint(saved, id);
    if (point) result.set(id, point);
  }
  if (!result.size) return new Map(defaults);
  const available = (point) =>
    [...result.values()].every(
      (other) =>
        Math.abs(other.x - point.x) >= 210 ||
        Math.abs(other.y - point.y) >= 165,
    );
  const displaced = [];
  for (const [id, point] of defaults) {
    if (result.has(id)) continue;
    if (available(point)) result.set(id, point);
    else displaced.push(id);
  }
  for (const id of displaced) {
    const open = [...defaults.values()].find(available);
    const point = open ?? {
      x: 0,
      y: Math.max(...[...result.values()].map((p) => p.y)) + 206,
    };
    result.set(id, point);
  }
  return result;
}

function routePlace() {
  try {
    return decodeURIComponent(location.hash.slice("#place/".length));
  } catch {
    return "";
  }
}

function setupAttribution() {
  const details = byId("astral-pet-attribution");
  const content = byId("astral-attribution-content");
  let loaded = false;
  details.addEventListener("toggle", async () => {
    if (!details.open || loaded) return;
    loaded = true;
    content.textContent = "正在读取署名…";
    try {
      const response = await fetch("/home-space/pet-assets/catalog.json", {
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw Error();
      const { attribution } = await response.json();
      const list = element("ul");
      for (const [role, label] of [
        ["fish", "鱼"],
        ["cat", "猫"],
        ["dragon", "龙"],
      ]) {
        const credit = attribution.credits[role];
        if (credit) list.append(element("li", {}, label + " · " + credit));
      }
      const links = element("div", { class: "astral-attribution-links" });
      links.append(
        element("a", { href: attribution.source }, "素材来源"),
        element("a", { href: attribution.license }, "CC BY-NC-SA 4.0"),
      );
      content.replaceChildren(list, links);
    } catch {
      content.textContent = "暂时无法读取桌宠素材署名。";
      loaded = false;
    }
  });
}

async function openWorld() {
  const map = byId("astral-map"),
    plane = byId("astral-plane"),
    gate = byId("astral-gate"),
    worldPage = byId("astral-world"),
    placePage = byId("astral-place"),
    root = byId("astral-content");
  let snapshot,
    signature,
    module,
    places = new Map(),
    positions = new Map(),
    startPositions = new Map(),
    islands = new Map(),
    lines = [],
    layoutKey,
    camera = { x: 0, y: 0, scale: 1 },
    fitted = true,
    ready = false,
    ticket = 0,
    gesture,
    suppressClick = false,
    sceneCleanup,
    closeEditor,
    suspendedDesign;
  let roomComposer;

  function announce(text) {
    byId("astral-announcement").textContent = text;
  }

  function updateCamera() {
    plane.style.transform = `translate(${camera.x}px, ${camera.y}px) scale(${camera.scale})`;
  }

  function fit() {
    if (worldPage.hidden || !map.clientWidth || !map.clientHeight) return;
    const points = [...positions.values()];
    if (!points.length) return;
    const box = points.reduce(
      (bounds, { x, y }) => ({
        left: Math.min(bounds.left, x - 117),
        right: Math.max(bounds.right, x + 117),
        top: Math.min(bounds.top, y - 104),
        bottom: Math.max(bounds.bottom, y + 104),
      }),
      { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity },
    );
    const scale = Math.min(
      1.6,
      (map.clientWidth * 0.93) / (box.right - box.left),
      (map.clientHeight * 0.92) / (box.bottom - box.top),
    );
    camera = {
      x: map.clientWidth / 2 - ((box.left + box.right) / 2) * scale,
      y: map.clientHeight / 2 - ((box.top + box.bottom) / 2) * scale,
      scale,
    };
    fitted = true;
    updateCamera();
  }

  function zoom(factor, x = map.clientWidth / 2, y = map.clientHeight / 2) {
    if (!positions.size) return;
    const scale = Math.min(
      3,
      Math.max(Math.min(camera.scale, 0.12), camera.scale * factor),
    );
    const change = scale / camera.scale;
    camera = {
      x: x - (x - camera.x) * change,
      y: y - (y - camera.y) * change,
      scale,
    };
    fitted = false;
    updateCamera();
  }

  function renderCoordinates() {
    for (const [id, button] of islands) {
      const { x, y } = positions.get(id);
      button.style.left = `${x}px`;
      button.style.top = `${y}px`;
    }
    for (const { from, to, line } of lines) {
      const first = positions.get(from);
      const second = positions.get(to);
      line.setAttribute("x1", first.x);
      line.setAttribute("y1", first.y);
      line.setAttribute("x2", second.x);
      line.setAttribute("y2", second.y);
    }
  }

  function saveLayout() {
    try {
      const overrides = Object.create(null);
      for (const [id, { x, y }] of positions) {
        const start = startPositions.get(id);
        if (x !== start.x || y !== start.y) overrides[id] = [x, y];
      }
      localStorage.setItem(layoutKey, JSON.stringify(overrides));
      announce("已保存个人星图布局。");
    } catch {
      announce("浏览器无法保存布局，本次调整仍然有效。");
    }
  }

  function moveIsland(id, x, y) {
    positions.set(id, {
      x: Math.max(-1e6, Math.min(1e6, x)),
      y: Math.max(-1e6, Math.min(1e6, y)),
    });
    renderCoordinates();
  }

  function renderMap() {
    const routes = svg("svg");
    routes.setAttribute("class", "astral-routes");
    routes.setAttribute("aria-hidden", "true");
    lines = [];
    const drawn = new Set();
    for (const { from, to } of snapshot.edges) {
      if (from === to || !positions.has(from) || !positions.has(to)) continue;
      // A round trip shares one visible route while Gaia retains both directions.
      const pair = JSON.stringify([from, to].sort());
      if (drawn.has(pair)) continue;
      drawn.add(pair);
      const line = svg("line");
      routes.append(line);
      lines.push({ from, to, line });
    }
    plane.replaceChildren(routes);
    islands = new Map();
    const list = byId("astral-places");
    list.replaceChildren();
    const residents = panel("居民所在地");
    const directory = element("ul", { class: "astral-list" });
    for (const place of places.values()) {
      const parent = places.get(place.parentPlaceId);
      for (const resident of place.residents || [])
        row(
          directory,
          resident.name,
          placeHref(place.id),
          parent ? parent.name + " · " + place.name : place.name,
        );
      if (parent) continue;
      const island = element("button", {
        type: "button",
        class: "astral-island",
        "data-place-id": place.id,
      });
      const scene = module.renderAstralScene(place, { preview: true });
      scene.setAttribute("aria-hidden", "true");
      island.append(scene, element("span", {}, place.name));
      islands.set(place.id, island);
      plane.append(island);
      row(list, place.name, placeHref(place.id), kindLabels[place.kind]);
    }
    for (const area of places.values()) {
      const island = islands.get(area.parentPlaceId);
      if (!island) continue;
      const inset = module.renderAstralScene(area, { preview: true });
      inset.classList.add("astral-area-preview");
      inset.setAttribute("aria-hidden", "true");
      island.append(inset);
    }
    const residentArea = byId("astral-residents");
    residentArea.replaceChildren();
    if (directory.childElementCount) {
      residents.append(directory);
      residentArea.append(residents);
    }
    byId("astral-expand").hidden = ![...places.values()].some(
      (place) => place.canDesign === true,
    );
    byId("astral-world-summary").textContent = islands.size
      ? `${islands.size} 个地点 · ${lines.length} 条航路`
      : "世界暂时没有场所。";
    for (const selector of [
      "#astral-zoom-out",
      "#astral-zoom-in",
      "#astral-fit",
      "#astral-reset",
    ])
      document.querySelector(selector).disabled = !places.size;
    renderCoordinates();
  }

  async function openFacility(place, { action, facility }, trigger) {
    if (!placePage.contains(trigger)) return;
    const landmark = facilityLandmark(trigger);
    const route = routePlace();
    const worldId = snapshot?.worldId;
    const { openAstralFacility } = await import("./app.mjs");
    if (
      !ready ||
      closeEditor ||
      document.hidden ||
      routePlace() !== route ||
      snapshot?.worldId !== worldId
    )
      return;
    // A world poll can replace the scene while the facility module loads.
    trigger = placePage.querySelector(landmark);
    place = places.get(place.id);
    if (!trigger || !place) return;
    if (facility) {
      const facilityId = facility.id;
      facility = place.facilities?.find(({ id }) => id === facilityId);
      if (!facility) return;
    }
    const previousFocus = document.activeElement;
    const editor = openAstralFacility({
      place,
      action: action === "read-story" ? "library" : action,
      facility,
      preview(layout, overview) {
        const root = byId("astral-furniture-content");
        let stage = root.querySelector(".astral-furniture-preview");
        if (!stage) {
          stage = element("div", {
            class: "astral-stage astral-furniture-preview",
          });
          root.prepend(stage);
        }
        const descriptions = place.sceneObjects?.length
          ? place.sceneObjects.map(({ id, name }) => ({ id, name }))
          : undefined;
        stage.replaceChildren(
          module.renderAstralScene(
            {
              ...place,
              layout,
              sceneObjects: descriptions,
              residentIds: overview.residents.map(({ id }) => id),
            },
            { preview: true },
          ),
        );
      },
      async onClose({ message, modified }) {
        if (closeEditor !== editor) return;
        closeEditor = undefined;
        if (modified && !document.hidden) await refresh();
        if (routePlace() !== route || !ready) return;
        if (message) {
          const feedback = placePage.querySelector(
            "[data-astral-facility-feedback]",
          );
          if (feedback) feedback.textContent = message;
        }
        if (
          document.activeElement === document.body ||
          document.activeElement === previousFocus
        )
          (trigger.isConnected
            ? trigger
            : placePage.querySelector(landmark)
          )?.focus({ preventScroll: true });
      },
    });
    if (editor) closeEditor = editor;
  }

  function renderPlace(place) {
    placePage.dataset.placeId = place?.id || "";
    const header = element("header");
    const back = element(
      "a",
      { href: "#world", class: "astral-back" },
      "← 返回星图",
    );
    const title = element(
      "h1",
      { tabindex: "-1" },
      place?.name || "找不到地点",
    );
    header.append(back, title);
    placePage.replaceChildren(header);
    if (!place) return title;
    if (place.description) header.append(element("p", {}, place.description));
    const parent = places.get(place.parentPlaceId) ?? place;
    const areas = [...places.values()].filter(
      (area) => area.parentPlaceId === parent.id,
    );
    if (areas.length) {
      title.textContent = parent.name;
      const nav = element("nav", {
        class: "astral-areas",
        "aria-label": parent.name + "区域",
      });
      for (const area of [parent, ...areas]) {
        const link = element("a", { href: placeHref(area.id) }, area.name);
        if (area.id === place.id) link.setAttribute("aria-current", "page");
        nav.append(link);
      }
      header.append(nav);
    }

    const grid = element("div", { class: "astral-place-grid" });
    const stage = element("div", { class: "astral-stage" });
    const scene = module.renderAstralScene(place, {
      onActivate(action, detail) {
        const trigger = stage.querySelector(
          `[data-instance="${CSS.escape(detail?.id || "")}"]`,
        );
        if (localRoomActions.has(action)) {
          void openFacility(place, { action }, trigger);
          return;
        }
        if (action.startsWith("facility:") && place.kind !== "garden") {
          const facility = place.facilities?.find(
            ({ id }) => id === detail?.id,
          );
          if (facility)
            void openFacility(place, { action: "facility", facility }, trigger);
          return;
        }
        const owner = action.startsWith("room:") ? action.slice(5) : null;
        const destinationId =
          action === "back" ? snapshot.entryPlaceId : action;
        const destination = owner
          ? [...places.values()].find(
              (target) =>
                target.kind === "room" && target.ownerAgentId === owner,
            )
          : ["living", "study", "hall"].includes(destinationId)
            ? places.get(destinationId)
            : undefined;
        const href = destination
          ? placeHref(destination.id)
          : actionHref(place, action);
        if (href) {
          location.assign(href);
          return;
        }
        const message = "这个入口目前没有可用地点。";
        const feedback = placePage.querySelector(
          "[data-astral-facility-feedback]",
        );
        if (feedback) feedback.textContent = message;
        else announce(message);
      },
    });
    stage.append(scene);
    sceneCleanup = bindAstralPets(scene);
    const aside = element("aside", { class: "astral-place-aside" });
    if (place.door) {
      const section = panel("管理员门牌");
      const mode = {
        off: "关闭",
        welcome: "欢迎敲门",
        always: "随时欢迎",
        busy: "勿扰",
      }[place.door.mode];
      section.append(
        element(
          "p",
          {},
          [
            mode,
            place.door.online ? "桌面在线" : "桌面离线",
            place.door.pending ? `${place.door.pending} 位居民正在敲门` : "",
          ]
            .filter(Boolean)
            .join(" · "),
        ),
      );
      aside.append(section);
    }
    if (place.kind === "admin-room") {
      const chat = panel("桌边对话");
      const list = element("ul", { class: "astral-list" });
      for (const message of place.messages ?? []) {
        const actor = message.speaker.administrator
          ? "管理员"
          : (snapshot.places
              .flatMap((p) => p.residents)
              .find((r) => r.id === message.speaker.agentId)?.name ??
            message.speaker.agentId);
        const item = element("li", { "data-event": message.eventSeq });
        item.append(
          element("strong", {}, actor),
          element("p", {}, message.text),
        );
        list.append(item);
      }
      chat.append(list);
      if (place.door?.online) {
        const key = [snapshot.worldId, credential(), place.connectionId].join(
          "|",
        );
        if (roomComposer?.key !== key) {
          const form = element("form", { class: "astral-actions" });
          const input = element("textarea", {
            "aria-label": "管理员发言",
            maxlength: "1000",
            required: "",
            placeholder: "对屋里的居民说…",
          });
          const send = element("button", { type: "submit" }, "发言");
          const status = element("p", { role: "status" });
          let requestId;
          input.oninput = () => {
            requestId = undefined;
            status.textContent = "";
          };
          form.append(input, send, status);
          form.onsubmit = async (event) => {
            event.preventDefault();
            const text = input.value.trim();
            if (!text || send.disabled) return;
            send.disabled = input.disabled = true;
            requestId ??= crypto.randomUUID();
            try {
              const response = await fetch("/api/desktop-home/message", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-admin-token": credential(),
                },
                body: JSON.stringify({
                  requestId,
                  text,
                  connectionId: place.connectionId,
                }),
              });
              const result = await response.json();
              if (!response.ok || result.worldReceipt?.status !== "succeeded")
                throw Error();
              input.value = "";
              requestId = undefined;
              status.textContent = "已发表。";
              await refresh();
            } catch {
              status.textContent =
                "尚未确认发表。保留原文重试会查询同一笔发言。";
            } finally {
              send.disabled = input.disabled = false;
            }
          };
          roomComposer = { key, form };
        }
        chat.append(roomComposer.form);
      } else roomComposer = undefined;
      aside.append(chat);
    }
    const actions = placeActions(place);
    const canDesign = place.canDesign === true;
    if (actions.length || canDesign) {
      const facilities = panel("场所功能");
      const links = element("div", { class: "astral-actions" });
      for (const [label, target] of actions) {
        if (typeof target === "string") {
          links.append(
            element(
              "a",
              {
                href: target,
                ...(label === labels["write-story"] && {
                  "data-astral-facility": "write-story",
                }),
              },
              label,
            ),
          );
          continue;
        }
        const trigger = element(
          "button",
          {
            type: "button",
            "data-astral-facility": target.facility?.id || target.action,
          },
          label,
        );
        trigger.onclick = () => void openFacility(place, target, trigger);
        links.append(trigger);
      }
      facilities.append(
        element("p", {
          role: "status",
          class: "astral-facility-feedback",
          "data-astral-facility-feedback": "",
        }),
      );
      if (canDesign) {
        const design = element(
          "button",
          { type: "button", "data-astral-design-trigger": "" },
          "编辑星屿图纸",
        );
        const openDesign = async (draft) => {
          const { openAstralDesign } = await import("./astral-design.mjs");
          const token = credential();
          if (
            !token ||
            closeEditor ||
            document.hidden ||
            places.get(routePlace()) !== place
          )
            return;
          const worldId = snapshot.worldId;
          const editor = openAstralDesign({
            place,
            token,
            draft,
            loadLatest: async (signal) => {
              const response = await fetch(worldEndpoint, {
                headers: { "x-admin-token": token },
                cache: "no-store",
                signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
              });
              if (!response.ok || credential() !== token) throw Error();
              const data = await response.json();
              const latest =
                data.worldId === worldId &&
                data.places.find(
                  (entry) => entry.id === place.id && entry.canDesign,
                );
              if (!latest) throw Error();
              return latest;
            },
            onSaved: async (blueprint) => {
              await refresh();
              if (!ready || credential() !== token || routePlace() !== place.id)
                return;
              placePage
                .querySelector("[data-astral-design-trigger]")
                ?.focus({ preventScroll: true });
              announce(
                blueprint === null ? "已清除星屿图纸。" : "已保存星屿图纸。",
              );
            },
            onClose: (conflict) => {
              if (closeEditor !== editor) return;
              closeEditor = undefined;
              if (design.isConnected) {
                design.focus();
                if (conflict) void refresh();
              }
            },
          });
          closeEditor = editor;
        };
        design.onclick = () => void openDesign();
        if (suspendedDesign?.placeId === place.id) {
          const saved = suspendedDesign;
          suspendedDesign = undefined;
          if (
            saved.token === credential() &&
            saved.worldId === snapshot.worldId
          )
            void openDesign(saved.draft);
        }
        links.append(design);
      }
      facilities.append(links);
      aside.append(facilities);
    }
    if (place.residents?.length || place.kind === "admin-room") {
      const section = panel("当前在场");
      const list = element("ul", { class: "astral-list" });
      if (!place.residents.length) row(list, "屋内暂无居民");
      for (const resident of place.residents) {
        const id = resident.id || resident.agentId;
        row(
          list,
          resident.name,
          id ? "/?view=atlas&agentId=" + encodeURIComponent(id) : null,
        );
      }
      section.append(list);
      aside.append(section);
    }
    const plots = place.plots || [];
    if (plots.length) {
      const section = panel("花圃");
      const list = element("ul", { class: "astral-list" });
      for (const plot of plots)
        row(
          list,
          `第 ${plot.id} 块花圃`,
          actionHref(place, "plot:" + plot.id),
          plot.plant?.name || "空地",
        );
      section.append(list);
      aside.append(section);
    }
    // Areas keep their own routes. Gaia lists exits in the direction a resident can travel.
    const neighbors = new Set(
      snapshot.edges
        .filter(
          ({ from, to }) =>
            from === place.id &&
            to !== parent.id &&
            places.has(to) &&
            !places.get(to).parentPlaceId,
        )
        .map(({ to }) => to),
    );
    const routes = panel("相邻航路");
    if (neighbors.size) {
      const list = element("ul", { class: "astral-list" });
      for (const id of neighbors) row(list, places.get(id).name, placeHref(id));
      routes.append(list);
    } else
      routes.append(
        element("p", { class: "astral-empty" }, "此处暂时没有相邻航路。"),
      );
    aside.append(routes);
    grid.append(stage, aside);
    placePage.append(grid);
    return title;
  }

  function renderRoute(focus = false) {
    if (!ready || paperRoute()) return;
    if (focus) closeEditor?.();
    sceneCleanup?.();
    sceneCleanup = undefined;
    const close = location.hash.startsWith("#place/");
    gate.hidden = true;
    worldPage.hidden = close;
    placePage.hidden = !close;
    byId("astral-world-link").setAttribute(
      "aria-current",
      close ? "location" : "page",
    );
    const heading = close
      ? renderPlace(places.get(routePlace()))
      : byId("astral-world-title");
    if (!close && fitted) fit();
    const storyReturn =
      new URLSearchParams(location.search).get("focus") === "write-story";
    if (storyReturn && close && routePlace() === "study") {
      const desk =
        placePage.querySelector('[data-instance="desk"][role="button"]') ||
        placePage.querySelector('[data-astral-facility="write-story"]');
      if (desk) {
        history.replaceState(null, "", "/home-space/" + location.hash);
        desk.focus();
        return;
      }
    }
    if (focus) {
      window.scrollTo(0, 0);
      heading.focus({ preventScroll: true });
    }
  }

  function hideWorld(
    message,
    { login = false, retry = false, preserveDraft = false } = {},
  ) {
    if (preserveDraft) {
      const draft = closeEditor?.captureDraft?.();
      if (draft && draft.token === credential() && snapshot)
        suspendedDesign = {
          draft,
          worldId: snapshot.worldId,
          placeId: routePlace(),
          token: draft.token,
        };
    } else suspendedDesign = undefined;
    ticket++;
    if (gesture) {
      if (map.hasPointerCapture(gesture.pointer))
        map.releasePointerCapture(gesture.pointer);
      gesture = undefined;
    }
    delete map.dataset.dragging;
    ready = false;
    signature = undefined;
    snapshot = undefined;
    places.clear();
    positions.clear();
    startPositions.clear();
    islands.clear();
    lines = [];
    worldPage.hidden = true;
    placePage.hidden = true;
    sceneCleanup?.();
    sceneCleanup = undefined;
    closeEditor?.();
    closeEditor = undefined;
    plane.replaceChildren();
    for (const id of ["astral-place", "astral-places", "astral-residents"])
      byId(id).replaceChildren();
    gate.hidden = false;
    byId("astral-world-summary").textContent = "";
    byId("astral-announcement").textContent = "";
    byId("astral-status").textContent = message;
    byId("astral-login").hidden = !login;
    byId("astral-retry").hidden = !retry;
  }

  function credential() {
    try {
      return sessionStorage.getItem("qq-unified-token");
    } catch {
      return null;
    }
  }

  async function refresh() {
    const token = credential();
    if (!token) {
      hideWorld("请先在管理台登录。", { login: true });
      return;
    }
    const current = ++ticket;
    try {
      const response = await fetch(worldEndpoint, {
        headers: { "x-admin-token": token },
        cache: "no-store",
        signal: AbortSignal.timeout(8000),
      });
      if (current !== ticket || document.hidden) return;
      if ([401, 403].includes(response.status) || credential() !== token) {
        hideWorld("登录已失效或当前没有权限。", { login: true });
        return;
      }
      const value = await response.json();
      if (!response.ok) {
        hideWorld(
          value.error === "GAIA_ACTIVATION_REQUIRED"
            ? "Gaia 世界尚未启用。"
            : "暂时无法读取 Gaia 世界。",
          { retry: true, preserveDraft: true },
        );
        return;
      }
      const nextSignature = JSON.stringify(value);
      if (nextSignature === signature || gesture || closeEditor) return;
      module ??= await import("./astral-scene.mjs");
      if (current !== ticket || document.hidden || credential() !== token)
        return;
      const nextKey = "qq-agents:astral-layout:" + value.worldId;
      if (
        suspendedDesign &&
        (suspendedDesign.token !== token ||
          suspendedDesign.worldId !== value.worldId ||
          suspendedDesign.placeId !== routePlace() ||
          !value.places.some(
            (place) => place.id === suspendedDesign.placeId && place.canDesign,
          ))
      )
        suspendedDesign = undefined;
      if (nextKey !== layoutKey) fitted = true;
      layoutKey = nextKey;
      // Capture the active facility at redraw time, even if focus moved during the fetch.
      const landmark =
        snapshot?.worldId === value.worldId &&
        placePage.dataset.placeId === routePlace() &&
        placePage.contains(document.activeElement) &&
        facilityLandmark(document.activeElement);
      snapshot = value;
      places = new Map(value.places.map((place) => [place.id, place]));
      const saved = getStorage(layoutKey);
      startPositions = arrange(
        value.places.filter((place) => !places.has(place.parentPlaceId)),
      );
      positions = restorePositions(startPositions, saved);
      renderMap();
      ready = true;
      signature = nextSignature;
      renderRoute();
      if (landmark && document.activeElement === document.body)
        placePage.querySelector(landmark)?.focus({ preventScroll: true });
    } catch {
      if (current === ticket)
        hideWorld("读取世界时连接中断，请重试。", {
          retry: true,
          preserveDraft: true,
        });
    }
  }

  map.addEventListener("click", (event) => {
    const id = event.target.closest(".astral-island")?.dataset.placeId;
    if (id && (!suppressClick || event.detail === 0))
      location.hash = placeHref(id);
    suppressClick = false;
  });
  map.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || gesture || !positions.size) return;
    suppressClick = false;
    const island = event.target.closest(".astral-island");
    const id = island?.dataset.placeId;
    gesture = {
      pointer: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      start: id ? positions.get(id) : { x: camera.x, y: camera.y },
      id,
      island,
      moving: false,
    };
  });
  map.addEventListener("pointermove", (event) => {
    if (gesture?.pointer !== event.pointerId) return;
    const dx = event.clientX - gesture.x;
    const dy = event.clientY - gesture.y;
    if (!gesture.moving) {
      if (Math.hypot(dx, dy) < 5) return;
      gesture.moving = true;
      map.setPointerCapture(event.pointerId);
      map.dataset.dragging = "";
      if (gesture.island) gesture.island.dataset.moving = "";
    }
    if (gesture.id) {
      moveIsland(
        gesture.id,
        gesture.start.x + dx / camera.scale,
        gesture.start.y + dy / camera.scale,
      );
    } else {
      camera.x = gesture.start.x + dx;
      camera.y = gesture.start.y + dy;
      fitted = false;
      updateCamera();
    }
  });
  function endGesture(event) {
    if (gesture?.pointer !== event.pointerId) return;
    const { id, island, moving, start } = gesture;
    gesture = undefined;
    delete map.dataset.dragging;
    if (island) delete island.dataset.moving;
    if (!moving) return;
    suppressClick = true;
    if (id) {
      if (event.type === "pointerup") saveLayout();
      else moveIsland(id, start.x, start.y);
    }
  }
  for (const name of ["pointerup", "pointercancel", "lostpointercapture"])
    map.addEventListener(name, endGesture);
  map.addEventListener("pointerleave", (event) => {
    if (!gesture?.moving) endGesture(event);
  });
  map.addEventListener(
    "wheel",
    (event) => {
      if (!positions.size || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      const rect = map.getBoundingClientRect();
      zoom(
        Math.exp(Math.max(-90, Math.min(90, -event.deltaY)) * 0.003),
        event.clientX - rect.left,
        event.clientY - rect.top,
      );
    },
    { passive: false },
  );
  map.addEventListener("keydown", (event) => {
    if (!positions.size) return;
    const directions = {
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
    };
    const direction = directions[event.key];
    if (direction) {
      const [dx, dy] = direction;
      const id = event.target.dataset.placeId;
      event.preventDefault();
      if (id && event.shiftKey) {
        const { x, y } = positions.get(id);
        moveIsland(id, x + dx * 24, y + dy * 24);
        saveLayout();
      } else {
        camera.x -= dx * 50;
        camera.y -= dy * 50;
        fitted = false;
        updateCamera();
      }
    } else if (["+", "=", "-"].includes(event.key)) {
      event.preventDefault();
      zoom(event.key === "-" ? 1 / 1.25 : 1.25);
    } else if (event.key === "Home") {
      event.preventDefault();
      fit();
    }
  });
  map.addEventListener("focusin", (event) => {
    const point = positions.get(event.target.dataset.placeId);
    if (!point || !event.target.matches(":focus-visible")) return;
    const x = camera.x + point.x * camera.scale;
    const y = camera.y + point.y * camera.scale;
    if (
      x < 32 ||
      x > map.clientWidth - 32 ||
      y < 30 ||
      y > map.clientHeight - 30
    ) {
      camera.x += map.clientWidth / 2 - x;
      camera.y += map.clientHeight / 2 - y;
      fitted = false;
      updateCamera();
    }
  });
  byId("astral-fit").onclick = fit;
  byId("astral-zoom-in").onclick = () => zoom(1.25);
  byId("astral-zoom-out").onclick = () => zoom(1 / 1.25);
  byId("astral-reset").onclick = () => {
    positions = new Map(startPositions);
    renderCoordinates();
    saveLayout();
    fit();
  };
  const expand = byId("astral-expand");
  expand.onclick = async () => {
    const { openAstralTopology } = await import("./astral-topology.mjs");
    const token = credential();
    if (!token || closeEditor || !ready || worldPage.hidden) return;
    closeEditor = openAstralTopology({
      places: [...places.values()].filter(
        (place) => !places.has(place.parentPlaceId),
      ),
      edges: snapshot.edges,
      token,
      onSaved: async ({ action, placeId, name }) => {
        await refresh();
        fit();
        if (action === "create-island")
          islands.get(placeId)?.focus({ preventScroll: true });
        announce(
          action === "connect"
            ? "已新增双向航路。"
            : `已新增公共岛屿「${name}」。`,
        );
      },
      onClose: (saved) => {
        closeEditor = undefined;
        if (!worldPage.hidden) {
          expand.focus();
          if (!saved) void refresh();
        }
      },
    });
  };
  byId("astral-retry").onclick = () => void refresh();
  shell.querySelector(".astral-skip").onclick = (event) => {
    event.preventDefault();
    root.focus();
  };
  new ResizeObserver(() => {
    if (fitted) fit();
  }).observe(map);
  window.addEventListener("hashchange", (event) => {
    if (
      !paperRoute() &&
      closeEditor?.approveClose &&
      !closeEditor.approveClose()
    ) {
      history.replaceState(null, "", event.oldURL);
      return;
    }
    renderRoute(true);
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden)
      hideWorld("正在重新验证连接…", { preserveDraft: true });
    else void refresh();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) {
      hideWorld("正在重新验证连接…", { preserveDraft: true });
      void refresh();
    }
  });
  setInterval(() => {
    if (!document.hidden && ready) void refresh();
  }, 10000);
  await refresh();
}

if (initialPaper) {
  document.title = "纸页小窝";
  for (const style of document.querySelectorAll("[data-paper-style]"))
    style.media = "all";
  await import("./app.mjs");
} else {
  for (const style of document.querySelectorAll("[data-astral-shared]"))
    style.media = "all";
  setupAttribution();
  await openWorld();
}
