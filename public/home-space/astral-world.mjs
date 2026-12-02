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
  hall: "公共走廊",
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

function paperHref(place, action) {
  let route = place.kind;
  if (route === "room") {
    if (!place.ownerAgentId) return null;
    route += "/" + encodeURIComponent(place.ownerAgentId);
  } else if (!["living", "hall", "study"].includes(route)) return null;
  return "/home-space/" + (action ? "?open=" + action : "") + "#" + route;
}

function placeActions(place) {
  const actions = new Map();
  if (place.kind === "garden") {
    actions.set("打开花园", "/?view=garden");
    for (const facility of place.facilities || []) {
      const type = facility.kind || facility.id;
      const label = facility.label || facility.name;
      if (label) actions.set(label, facilityHref(type));
    }
  }
  const legacy = paperHref(place);
  if (legacy) {
    actions.set("打开纸页场景", legacy);
    if (place.kind !== "study")
      actions.set("布置空间", paperHref(place, "edit"));
  }
  const keys =
    {
      living: ["board", "guide"],
      study: ["read-story", "write-story"],
      room: ["intro", "works", "gifts", "letters"],
    }[place.kind] || [];
  for (const key of keys) actions.set(labels[key], actionHref(place, key));
  return actions;
}

function facilityHref(type) {
  if (type === "warehouse") return "/?view=garden&facility=warehouse";
  if (["craft", "crafting", "craft-table", "craft-facility"].includes(type))
    return "/?view=garden&facility=craft";
  return "/?view=garden&facility=facilities";
}

function actionHref(place, action) {
  if (action.startsWith("plot:") && /^\d+$/.test(action.slice(5)))
    return "/?view=garden&plot=" + action.slice(5);
  if (action.startsWith("facility:")) return facilityHref(action.slice(9));
  if (action.startsWith("resident:"))
    return "/?view=atlas&agentId=" + encodeURIComponent(action.slice(9));
  switch (action) {
    case "living":
    case "study":
    case "hall":
    case "back":
      return "/home-space/#" + (action === "back" ? "hall" : action);
    case "garden":
      return "/?view=garden";
    case "read-story":
      return "/home-space/stories/?shelf=library";
    case "write-story":
      return "/home-space/stories/";
    default:
      return Object.hasOwn(labels, action) ? paperHref(place, action) : null;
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
      if (from === to || !places.has(from) || !places.has(to)) continue;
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
      for (const resident of place.residents || [])
        row(directory, resident.name, placeHref(place.id), place.name);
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
    byId("astral-world-summary").textContent = places.size
      ? `${places.size} 个地点 · ${lines.length} 条航路`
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

  function renderPlace(place) {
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

    const grid = element("div", { class: "astral-place-grid" });
    const stage = element("div", { class: "astral-stage" });
    const scene = module.renderAstralScene(place, {
      onActivate(action) {
        const owner = action.startsWith("room:") ? action.slice(5) : null;
        const destinationKind = action === "back" ? "hall" : action;
        const destination = [...places.values()].find((target) =>
          owner
            ? target.kind === "room" && target.ownerAgentId === owner
            : target.kind === destinationKind,
        );
        const href = destination
          ? placeHref(destination.id)
          : actionHref(place, action);
        if (href) location.assign(href);
      },
    });
    stage.append(scene);
    sceneCleanup = bindAstralPets(scene);
    const aside = element("aside", { class: "astral-place-aside" });
    const actions = placeActions(place);
    const canDesign = place.canDesign === true;
    if (actions.size || canDesign) {
      const facilities = panel("场所功能");
      const links = element("div", { class: "astral-actions" });
      for (const [label, href] of actions)
        links.append(element("a", { href }, label));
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
    if (place.residents?.length) {
      const section = panel("当前在场");
      const list = element("ul", { class: "astral-list" });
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
    const neighbors = new Set();
    for (const edge of lines) {
      if (edge.from === place.id) neighbors.add(edge.to);
      if (edge.to === place.id) neighbors.add(edge.from);
    }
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
      snapshot = value;
      places = new Map(value.places.map((place) => [place.id, place]));
      const saved = getStorage(layoutKey);
      startPositions = arrange([...places.values()]);
      positions = new Map(
        [...startPositions].map(([id, point]) => [
          id,
          savedPoint(saved, id) || point,
        ]),
      );
      renderMap();
      ready = true;
      signature = nextSignature;
      renderRoute();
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
      places: [...places.values()],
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
  setupAttribution();
  await openWorld();
}
