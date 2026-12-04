import { bindAstralPets } from "./astral-pet.mjs";
import { areaAction, areaKind, facilityDefinition } from "./area-kinds.mjs";
import {
  createProjectionPoll,
  homeRequestSignal,
  projectionAccessDenied,
} from "./projection-poll.mjs";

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

let changeWorldRoute;
window.addEventListener("hashchange", (event) => {
  if (initialPaper !== paperRoute()) location.reload();
  else changeWorldRoute?.(event);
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

function updateRows(list, entries, render) {
  const active = document.activeElement;
  const old = new Map(
    Array.from(list.children, (item) => [item.dataset.key, item]),
  );
  const next = entries.map((entry) => {
    const item = old.get(entry.key);
    old.delete(entry.key);
    return render(entry, item);
  });
  for (const item of old.values()) item.remove();
  let cursor = list.firstElementChild;
  for (const item of next) {
    if (item === cursor) cursor = cursor.nextElementSibling;
    else list.insertBefore(item, cursor);
  }
  if (document.activeElement !== active && list.contains(active))
    active.focus({ preventScroll: true });
}

function updateResidentRows(list, entries) {
  updateRows(list, entries, ({ key, name, href, suffix }, previous) => {
    const item = previous ?? element("li", { "data-key": key });
    if (!previous) {
      const link = element("a");
      link.append(document.createTextNode(name));
      if (suffix) link.append(element("small", {}, suffix));
      item.append(link);
    }
    const link = item.firstElementChild;
    if (link.firstChild.nodeValue !== name) link.firstChild.nodeValue = name;
    if (link.getAttribute("href") !== href) link.setAttribute("href", href);
    if (suffix && link.lastElementChild.textContent !== suffix)
      link.lastElementChild.textContent = suffix;
    return item;
  });
}

function topologyOf(value) {
  return JSON.stringify([
    value.worldId,
    value.places.map((place) => [
      place.id,
      place.kind,
      place.parentPlaceId,
      place.name,
      place.mapSlot,
      place.canDesign,
      place.ownerArt,
      place.blueprintRevision,
      place.layoutRevision,
    ]),
    value.edges,
  ]);
}

const worldEndpoint = "/api/gaia/astral-world";
const gardenStyles = ["/garden-art/art.css"];
const placeHref = (id) => "#place/" + encodeURIComponent(id);
function placeActions(place) {
  const area = areaKind(place.kind);
  const actions = area.actions.map((action) => [
    action === "edit" ? area.openParams.editLabel : areaAction(action).label,
    { action, href: actionHref(place, action) },
  ]);
  const facilities = place.facilities.flatMap((facility) => {
    const label = facility.label ?? facility.name;
    if (!label) return [];
    const type = facility.kind ?? facility.id;
    return [
      [
        label,
        {
          action: "facility",
          facility,
          href: actionHref(place, "facility:" + type),
        },
      ],
    ];
  });
  return area.openParams.facility === "garden"
    ? [...actions, ...facilities]
    : [...facilities, ...actions];
}

function facilityLandmark(node) {
  if (node.dataset.instance)
    return `[data-instance="${CSS.escape(node.dataset.instance)}"]`;
  if (node.dataset.astralFacility)
    return `[data-astral-facility="${CSS.escape(node.dataset.astralFacility)}"]`;
}

function placeLandmark(node) {
  const landmark = facilityLandmark(node);
  if (landmark) return landmark;
  if (node.matches("[data-astral-design-trigger]"))
    return "[data-astral-design-trigger]";
  if (node.matches("h1")) return "h1";
  if (node.matches("a[href]"))
    return `a[href="${CSS.escape(node.getAttribute("href"))}"]`;
}

function gardenHref(place) {
  return (
    areaAction("garden").href +
    "&gardenId=" +
    encodeURIComponent(place.gardenId)
  );
}

function actionHref(place, action) {
  const area = areaKind(place.kind);
  if (area.openParams.facility === "garden" && action.startsWith("facility:"))
    return (
      gardenHref(place) +
      "&facility=" +
      facilityDefinition(action.slice(9)).gardenView
    );
  if (action.startsWith("resident:"))
    return "/?view=atlas&agentId=" + encodeURIComponent(action.slice(9));
  return action === "garden" ? gardenHref(place) : areaAction(action)?.href;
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

function spiralPoint(slot) {
  if (!slot) return { x: 0, y: 0 };
  const ring = Math.ceil((Math.sqrt(slot + 1) - 1) / 2);
  const side = ring * 2;
  const offset = slot - (side - 1) ** 2;
  const step = offset % side;
  const [x, y] = [
    [ring, 1 - ring + step],
    [ring - 1 - step, ring],
    [-ring, ring - 1 - step],
    [1 - ring + step, -ring],
  ][Math.floor(offset / side)];
  return { x: x * 256, y: y * 206 };
}

function arrange(places) {
  return new Map(
    places.map(({ id, mapSlot }) => {
      let seed = 0;
      for (const char of id) seed = Math.imul(seed, 31) + char.codePointAt(0);
      return [id, spiralPoint(mapSlot ?? 18 + ((seed >>> 0) % 40))];
    }),
  );
}

// Personal positions and existing islands take priority over new default slots.
function restorePositions(defaults, saved, previous) {
  const result = new Map();
  for (const id of defaults.keys()) {
    const point = previous?.get(id) ?? savedPoint(saved, id);
    if (point) result.set(id, point);
  }
  const available = (point) =>
    [...result.values()].every(
      (other) =>
        Math.abs(other.x - point.x) >= 210 ||
        Math.abs(other.y - point.y) >= 165,
    );
  for (const [id, point] of defaults) {
    if (result.has(id)) continue;
    if (available(point)) {
      result.set(id, point);
      continue;
    }
    let slot = 0;
    while (!available(spiralPoint(slot))) slot++;
    result.set(id, spiralPoint(slot));
  }
  return result;
}

function newBadge() {
  return element("small", { class: "astral-new", "aria-hidden": "true" }, "新");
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
    status = byId("astral-status"),
    worldPage = byId("astral-world"),
    placePage = byId("astral-place"),
    root = byId("astral-content");
  const facilityFeedback = element("p", {
    role: "status",
    class: "astral-facility-feedback",
    "data-astral-facility-feedback": "",
  });
  const worldResidents = panel("居民所在地");
  const worldResidentList = element("ul", { class: "astral-list" });
  worldResidents.append(worldResidentList);
  worldResidents.hidden = true;
  byId("astral-residents").append(worldResidents);
  let snapshot,
    topology,
    pendingWorld,
    residentDirectory,
    residentNames = new Map(),
    placeView,
    module,
    gardenArt,
    places = new Map(),
    positions = new Map(),
    startPositions = new Map(),
    islands = new Map(),
    previews = new Map(),
    connectedLines = new Map(),
    layoutKey,
    camera = { x: 0, y: 0, scale: 1 },
    fitted = true,
    ready = false,
    activeToken,
    gesture,
    lastTap,
    frame = 0,
    pendingPointer,
    wheels = [],
    suppressClick = false,
    sceneCleanup,
    closeEditor;
  let roomComposer;
  const newIslands = new Set();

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

  function scaleCamera(factor, x, y) {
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
  }

  function zoom(factor) {
    if (!positions.size) return;
    scaleCamera(factor, map.clientWidth / 2, map.clientHeight / 2);
    updateCamera();
  }

  function renderPosition(id) {
    const { x, y } = positions.get(id);
    const button = islands.get(id);
    button.style.left = `${x}px`;
    button.style.top = `${y}px`;
  }

  function renderRouteEndpoints(id) {
    const { x, y } = positions.get(id);
    for (const { line, endpoint } of connectedLines.get(id)) {
      line.setAttribute("x" + endpoint, x);
      line.setAttribute("y" + endpoint, y);
    }
  }

  function renderCoordinates() {
    for (const id of islands.keys()) {
      renderPosition(id);
      renderRouteEndpoints(id);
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

  function moveIsland(id, x, y, dragOrigin) {
    const point = {
      x: Math.max(-1e6, Math.min(1e6, x)),
      y: Math.max(-1e6, Math.min(1e6, y)),
    };
    positions.set(id, point);
    if (dragOrigin)
      islands.get(id).style.transform =
        `translate(${point.x - dragOrigin.x}px, ${point.y - dragOrigin.y}px) translate(-50%, -50%)`;
    else renderPosition(id);
    renderRouteEndpoints(id);
  }

  function touchCenter(touches) {
    const [first, second] = touches.values();
    return {
      x: (first.x + second.x) / 2,
      y: (first.y + second.y) / 2,
      span: Math.hypot(first.x - second.x, first.y - second.y),
    };
  }

  function paintInteraction() {
    frame = 0;
    let cameraMoved = false;
    if (gesture?.touches?.size === 2) {
      const previous = gesture.center;
      const center = touchCenter(gesture.touches);
      const { left, top } = map.getBoundingClientRect();
      if (center.span && previous.span)
        scaleCamera(
          center.span / previous.span,
          previous.x - left,
          previous.y - top,
        );
      camera.x += center.x - previous.x;
      camera.y += center.y - previous.y;
      gesture.center = center;
      fitted = false;
      cameraMoved = true;
    }
    if (pendingPointer) {
      const { dx, dy } = pendingPointer;
      pendingPointer = undefined;
      const { id, start } = gesture;
      if (id) {
        moveIsland(
          id,
          start.x + dx / camera.scale,
          start.y + dy / camera.scale,
          start,
        );
      } else {
        camera.x = start.x + dx;
        camera.y = start.y + dy;
        fitted = false;
        cameraMoved = true;
      }
    }
    if (wheels.length) {
      const rect = map.getBoundingClientRect();
      for (const { factor, x, y } of wheels)
        scaleCamera(factor, x - rect.left, y - rect.top);
      wheels = [];
      cameraMoved = true;
    }
    if (cameraMoved) updateCamera();
  }

  function queueInteraction() {
    if (!frame) frame = requestAnimationFrame(paintInteraction);
  }

  function renderMap() {
    const routes = svg("svg");
    routes.setAttribute("class", "astral-routes");
    routes.setAttribute("aria-hidden", "true");
    connectedLines = new Map([...positions.keys()].map((id) => [id, []]));
    const drawn = new Set();
    for (const { from, to } of snapshot.edges) {
      if (from === to || !positions.has(from) || !positions.has(to)) continue;
      // A round trip shares one visible route while Gaia retains both directions.
      const pair = JSON.stringify([from, to].sort());
      if (drawn.has(pair)) continue;
      drawn.add(pair);
      const line = svg("line");
      routes.append(line);
      connectedLines.get(from).push({ line, endpoint: 1 });
      connectedLines.get(to).push({ line, endpoint: 2 });
    }
    plane.replaceChildren(routes);
    islands = new Map();
    const list = byId("astral-places");
    list.replaceChildren();
    previews = new Map();
    for (const place of places.values()) {
      if (places.has(place.parentPlaceId)) continue;
      const island = element("button", {
        type: "button",
        class: "astral-island",
        "data-place-id": place.id,
      });
      const name = element("span", {}, place.name);
      if (newIslands.has(place.id)) name.append(newBadge());
      island.append(previewScene(place), name);
      islands.set(place.id, island);
      plane.append(island);
      const entry = row(
        list,
        place.name,
        placeHref(place.id),
        areaKind(place.kind).label,
      );
      if (newIslands.has(place.id))
        entry.querySelector("small").append(newBadge());
    }
    for (const area of places.values()) {
      const island = islands.get(area.parentPlaceId);
      if (island) island.append(previewScene(area));
    }
    byId("astral-expand").hidden =
      islands.size > 0 &&
      ![...places.values()].some((place) => place.canDesign);
    byId("astral-world-summary").textContent = islands.size
      ? `${islands.size} 个地点 · ${drawn.size} 条航路`
      : "世界暂时没有场所。可在地点目录打开扩建世界。扩建需要一座已有的公共岛屿。";
    for (const selector of [
      "#astral-zoom-out",
      "#astral-zoom-in",
      "#astral-fit",
      "#astral-reset",
    ])
      document.querySelector(selector).disabled = !places.size;
    renderCoordinates();
  }

  function previewScene(place) {
    const scene = module.renderAstralScene(place, {
      preview: true,
      shared: true,
    });
    if (places.has(place.parentPlaceId))
      scene.classList.add("astral-area-preview");
    previews.set(place.id, scene);
    return scene;
  }

  function updateMapActivity(previous) {
    const entries = [];
    const counts = new Map([...islands.keys()].map((id) => [id, 0]));
    for (const place of places.values()) {
      const parent = places.get(place.parentPlaceId);
      const mapId = parent ? parent.id : place.id;
      counts.set(mapId, counts.get(mapId) + place.residents.length);
      for (const { id, name } of place.residents)
        entries.push({
          key: id,
          name,
          href: placeHref(place.id),
          suffix: parent ? parent.name + " · " + place.name : place.name,
        });
      if (!previous) continue;
      const prior = previous.get(place.id);
      const scene = previews.get(place.id);
      if (
        JSON.stringify([place.plots, place.facilities]) !==
        JSON.stringify([prior.plots, prior.facilities])
      )
        scene.replaceWith(previewScene(place));
      else if (
        JSON.stringify(place.residents) !== JSON.stringify(prior.residents)
      )
        module.updateAstralSceneResidents(scene, place.residents);
    }
    for (const [id, island] of islands) {
      const { name, kind } = places.get(id);
      const type = areaKind(kind).label;
      const heading = name === type ? name : `${name}，${type}`;
      const label = `${heading}，${counts.get(id)} 位居民`;
      if (island.getAttribute("aria-label") !== label)
        island.setAttribute("aria-label", label);
    }
    const signature = JSON.stringify(entries);
    if (signature === residentDirectory) return;
    residentDirectory = signature;
    residentNames = new Map(entries.map(({ key, name }) => [key, name]));
    updateResidentRows(worldResidentList, entries);
    worldResidents.hidden = !entries.length;
  }

  async function openFacility(place, { action, facility }, trigger) {
    if (!placePage.contains(trigger)) return;
    const landmark = facilityLandmark(trigger);
    const route = routePlace();
    const worldId = snapshot.worldId;
    const active = () =>
      ready && routePlace() === route && snapshot.worldId === worldId;
    const retry = () =>
      openFacility(
        place,
        { action, facility },
        placePage.querySelector(landmark),
      );
    const plot = action.startsWith("plot:");
    const loaded = await globalThis.loadOptionalModule(
      new URL(plot ? "./astral-garden.mjs" : "./app.mjs", import.meta.url),
      {
        status: facilityFeedback,
        message: plot ? "暂时无法打开花圃。" : "暂时无法打开场所功能。",
        ...(plot && { styles: gardenStyles }),
        retry,
        active,
      },
    );
    if (!loaded || closeEditor || document.hidden) return;
    const token = credential();
    if (token !== activeToken) return hideAccess();
    // A world poll can replace the scene while the facility module loads.
    trigger = placePage.querySelector(landmark);
    place = places.get(place.id);
    if (!trigger || !place) return;
    if (facility) {
      const facilityId = facility.id;
      facility = place.facilities.find(({ id }) => id === facilityId);
      if (!facility) return;
    }
    const previousFocus = document.activeElement;
    let editor;
    const onClose = async ({ message, modified } = {}) => {
      if (closeEditor !== editor) return;
      closeEditor = undefined;
      if (modified && !document.hidden) await refresh();
      if (routePlace() !== route || !ready) return;
      if (message) facilityFeedback.textContent = message;
      if (
        document.activeElement === document.body ||
        document.activeElement === previousFocus
      )
        (trigger.isConnected
          ? trigger
          : placePage.querySelector(landmark)
        )?.focus({ preventScroll: true });
    };
    if (plot) {
      editor = loaded.openAstralGardenPlot({
        place,
        plotId: Number(action.slice(5)),
        token,
        onInvalid: hideAccess,
        onChanged: refresh,
        onClose,
      });
      closeEditor = editor;
      return;
    }
    editor = loaded.openAstralFacility({
      place,
      action: areaAction(action)?.panel ?? action,
      facility,
      projection,
      onInvalid: hideAccess,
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
            { preview: true, shared: true },
          ),
        );
      },
      onClose,
    });
    if (editor) closeEditor = editor;
  }

  function createRoomComposer(connectionId) {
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
            connectionId,
          }),
        });
        if (projectionAccessDenied(response)) return hideAccess();
        const result = await response.json();
        if (!response.ok || result.worldReceipt?.status !== "succeeded")
          throw Error();
        input.value = "";
        requestId = undefined;
        status.textContent = "已发表。";
        await refresh();
      } catch {
        status.textContent = "尚未确认发表。保留原文重试会查询同一笔发言。";
      } finally {
        send.disabled = input.disabled = false;
      }
    };
    return form;
  }

  function placeNavigation(place) {
    const parent = places.get(place.parentPlaceId) ?? place;
    const areas = [...places.values()].filter(
      (area) => area.parentPlaceId === parent.id,
    );
    const neighbors = [
      ...new Set(
        snapshot.edges
          .filter(
            ({ from, to }) =>
              from === place.id &&
              to !== parent.id &&
              places.has(to) &&
              !places.get(to).parentPlaceId,
          )
          .map(({ to }) => to),
      ),
    ].map((id) => places.get(id));
    return { parent, areas, neighbors };
  }

  function updatePlaceActivity(place) {
    const subtitle = [
      place.description,
      { offline: "房主离线", paused: "房主已暂停" }[place.ownerStatus],
    ]
      .filter(Boolean)
      .join(" · ");
    if (placeView.subtitle.textContent !== subtitle)
      placeView.subtitle.textContent = subtitle;
    placeView.subtitle.hidden = !subtitle;
    const residents = JSON.stringify(place.residents);
    if (residents !== placeView.residents) {
      const { scene, attendees, residentList, nobody } = placeView;
      const oldPets = scene.querySelector("[data-astral-pet]");
      module.updateAstralSceneResidents(scene, place.residents);
      const newPets = scene.querySelector("[data-astral-pet]");
      if (Boolean(oldPets) !== Boolean(newPets)) {
        sceneCleanup?.();
        sceneCleanup = newPets ? bindAstralPets(scene) : undefined;
      }
      updateResidentRows(
        residentList,
        place.residents.map(({ id, name }) => ({
          key: id,
          name,
          href: "/?view=atlas&agentId=" + encodeURIComponent(id),
        })),
      );
      attendees.hidden = !place.residents.length && !placeView.chat;
      nobody.hidden = Boolean(place.residents.length);
      placeView.residents = residents;
    }

    const { door, messages, connectionId } = place;
    placeView.door.hidden = !door;
    if (door) {
      const mode = {
        off: "关闭",
        welcome: "欢迎敲门",
        always: "随时欢迎",
        busy: "勿扰",
      };
      const label = [
        mode[door.mode],
        door.online ? "桌面在线" : "桌面离线",
        door.pending ? `${door.pending} 位居民正在敲门` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      if (placeView.sign.textContent !== label)
        placeView.sign.textContent = label;
    }
    const { chat, messagesList } = placeView;
    if (!chat) return;
    const entries = (messages ?? []).map((message) => ({
      key: String(message.eventSeq),
      author: message.speaker.administrator
        ? "管理员"
        : (residentNames.get(message.speaker.agentId) ??
          message.speaker.agentId),
      text: message.text,
    }));
    const signature = JSON.stringify(entries);
    if (signature !== placeView.messages) {
      updateRows(messagesList, entries, ({ key, author, text }, previous) => {
        if (previous) {
          if (previous.firstElementChild.textContent !== author)
            previous.firstElementChild.textContent = author;
          if (previous.lastElementChild.textContent !== text)
            previous.lastElementChild.textContent = text;
          return previous;
        }
        const item = element("li", { "data-key": key, "data-event": key });
        item.append(element("strong", {}, author), element("p", {}, text));
        return item;
      });
      placeView.messages = signature;
    }
    const key =
      door?.online &&
      JSON.stringify([snapshot.worldId, activeToken, connectionId]);
    if (roomComposer && roomComposer.key !== key) {
      roomComposer.form.remove();
      roomComposer = undefined;
    }
    if (key) {
      roomComposer ??= { key, form: createRoomComposer(connectionId) };
      if (roomComposer.form.parentNode !== chat) chat.append(roomComposer.form);
    }
  }

  function renderPlace(place, navigation) {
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
    const subtitle = element("p", { class: "astral-place-subtitle" });
    header.append(subtitle);
    const { parent, areas, neighbors } = navigation;
    const area = areaKind(place.kind);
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
      shared: true,
      gardenArt,
      onActivate(action, detail) {
        const trigger = stage.querySelector(
          `[data-instance="${CSS.escape(detail?.id || "")}"]`,
        );
        if (action.startsWith("plot:") || areaAction(action)?.local) {
          void openFacility(place, { action }, trigger);
          return;
        }
        if (
          action.startsWith("facility:") &&
          area.openParams.facility === "local"
        ) {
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
                areaKind(target.kind).route.ownedRoom &&
                target.ownerAgentId === owner,
            )
          : areaKind(places.get(destinationId)?.kind).route.worldDestination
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
    const aside = element("aside", { class: "astral-place-aside" });
    const door = panel("管理员门牌");
    const sign = element("p");
    door.append(sign);
    aside.append(door);
    const attendees = panel("当前在场");
    const nobody = element("p", {}, "屋内暂无居民");
    const residentList = element("ul", { class: "astral-list" });
    attendees.append(nobody, residentList);
    placeView = {
      scene,
      subtitle,
      door,
      sign,
      attendees,
      nobody,
      residentList,
    };
    if (area.panels.roomChat) {
      const chat = panel("桌边对话");
      const messagesList = element("ul", { class: "astral-list" });
      chat.append(messagesList);
      aside.append(chat);
      Object.assign(placeView, { chat, messagesList });
    }
    const actions = placeActions(place);
    const canDesign = place.canDesign === true;
    if (actions.length || canDesign) {
      const facilities = panel("场所功能");
      const links = element("div", { class: "astral-actions" });
      for (const [label, target] of actions) {
        if (target.href) {
          links.append(
            element(
              "a",
              {
                href: target.href,
                "data-astral-facility": target.action,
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
      facilities.append(facilityFeedback);
      if (canDesign) {
        const design = element(
          "button",
          { type: "button", "data-astral-design-trigger": "" },
          "编辑星屿图纸",
        );
        const worldId = snapshot.worldId;
        const openDesign = async () => {
          const active = () =>
            ready &&
            snapshot.worldId === worldId &&
            routePlace() === place.id &&
            places.get(place.id).canDesign;
          const loaded = await globalThis.loadOptionalModule(
            new URL("./astral-design.mjs", import.meta.url),
            {
              status: facilityFeedback,
              message: "暂时无法打开星屿图纸。",
              retry: openDesign,
              active,
            },
          );
          if (!loaded || closeEditor || document.hidden) return;
          const token = credential();
          if (token !== activeToken) return hideAccess();
          const editor = loaded.openAstralDesign({
            place: places.get(place.id),
            gardenArt,
            token,
            onInvalid: hideAccess,
            loadLatest: async (signal) => {
              const response = await fetch(worldEndpoint, {
                headers: { "x-admin-token": token },
                cache: "no-store",
                signal: homeRequestSignal(signal),
              });
              if (projectionAccessDenied(response) || credential() !== token)
                hideAccess();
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
              if (routePlace() === place.id) {
                placePage
                  .querySelector("[data-astral-design-trigger]")
                  ?.focus();
                if (conflict) void refresh();
              }
            },
          });
          closeEditor = editor;
        };
        design.onclick = () => void openDesign();
        links.append(design);
      }
      facilities.append(links);
      aside.append(facilities);
    }
    aside.append(attendees);
    if (area.panels.plots && place.plots.length) {
      const section = panel("花圃");
      const list = element("ul", { class: "astral-list" });
      for (const plot of place.plots) {
        const label = plot.plant && gardenArt?.gardenPlantArt(plot.plant).label;
        const action = "plot:" + plot.id;
        const button = element(
          "button",
          { type: "button", "data-astral-facility": action },
          `第 ${plot.id} 块花圃`,
        );
        const summary = label
          ? [label.name, label.stage, label.moisture]
              .filter(Boolean)
              .join(" · ")
          : plot.plant
            ? "正在读取作物信息…"
            : "空地";
        button.append(element("small", {}, summary));
        button.onclick = () => void openFacility(place, { action }, button);
        const item = element("li");
        item.append(button);
        list.append(item);
      }
      section.append(list);
      aside.append(section);
    }
    const routes = panel("相邻航路");
    if (neighbors.length) {
      const list = element("ul", { class: "astral-list" });
      for (const { id, name } of neighbors) row(list, name, placeHref(id));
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

  async function loadGardenArt(placeId, worldId) {
    const loaded = await globalThis.loadOptionalModule("/garden-art/art.js", {
      styles: gardenStyles,
      status: facilityFeedback,
      message: "暂时无法加载作物画面。",
      retry: () => loadGardenArt(placeId, worldId),
      active: () =>
        ready && routePlace() === placeId && snapshot.worldId === worldId,
    });
    if (!loaded) return;
    if (credential() !== activeToken) return hideAccess();
    gardenArt = loaded;
    renderRoute();
  }

  function renderRoute(focus = false) {
    if (!ready || paperRoute()) return;
    if (focus) {
      closeEditor?.();
      facilityFeedback.replaceChildren();
    }
    const close = location.hash.startsWith("#place/");
    const enteringMap = worldPage.hidden && !close;
    const enteringPlace =
      placePage.hidden || placePage.dataset.placeId !== routePlace();
    gate.hidden = true;
    worldPage.hidden = close;
    placePage.hidden = !close;
    byId("astral-world-link").setAttribute(
      "aria-current",
      close ? "location" : "page",
    );

    let heading = byId("astral-world-title");
    if (close) {
      const place = places.get(routePlace());
      if (!place) {
        sceneCleanup?.();
        sceneCleanup = undefined;
        placeView = undefined;
        heading = renderPlace();
      } else {
        const navigation = placeNavigation(place);
        const garden = areaKind(place.kind).panels.plots;
        const {
          residents,
          messages,
          door,
          connectionId,
          ownerStatus,
          ...layout
        } = place;
        const structure = JSON.stringify([
          layout,
          garden && Boolean(gardenArt),
          navigation.parent.name,
          navigation.areas.map(({ id, name }) => [id, name]),
          navigation.neighbors.map(({ id, name }) => [id, name]),
        ]);
        if (structure !== placeView?.structure) {
          const landmark =
            placePage.dataset.placeId === place.id &&
            placePage.contains(document.activeElement) &&
            placeLandmark(document.activeElement);
          sceneCleanup?.();
          sceneCleanup = undefined;
          heading = renderPlace(place, navigation);
          placeView.structure = structure;
          if (placeView.scene.querySelector("[data-astral-pet]"))
            sceneCleanup = bindAstralPets(placeView.scene);
          if (landmark && document.activeElement === document.body)
            placePage.querySelector(landmark)?.focus({ preventScroll: true });
        } else heading = placePage.querySelector("h1");
        updatePlaceActivity(place);
        if (enteringPlace && garden && !gardenArt)
          void loadGardenArt(place.id, snapshot.worldId);
      }
    } else {
      sceneCleanup?.();
      sceneCleanup = undefined;
      if (placeView) placePage.replaceChildren();
      placeView = undefined;
      if (enteringMap && fitted) fit();
    }

    const storyReturn =
      new URLSearchParams(location.search).get("focus") === "write-story";
    if (
      storyReturn &&
      close &&
      areaKind(places.get(routePlace())?.kind).actions.includes("write-story")
    ) {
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

  function hideWorld(message, { login = false, retry = false } = {}) {
    roomComposer = undefined;
    activeToken = undefined;
    newIslands.clear();
    cancelAnimationFrame(frame);
    frame = 0;
    pendingPointer = undefined;
    wheels = [];
    const pointers = gesture?.touches?.keys() ?? [gesture?.pointer];
    gesture = undefined;
    lastTap = undefined;
    for (const pointer of pointers)
      if (pointer !== undefined && map.hasPointerCapture(pointer))
        map.releasePointerCapture(pointer);
    delete map.dataset.dragging;
    ready = false;
    pendingWorld = undefined;
    topology = undefined;
    residentDirectory = undefined;
    residentNames.clear();
    placeView = undefined;
    snapshot = undefined;
    places.clear();
    positions.clear();
    startPositions.clear();
    islands.clear();
    previews.clear();
    connectedLines.clear();
    worldPage.hidden = true;
    placePage.hidden = true;
    sceneCleanup?.();
    sceneCleanup = undefined;
    closeEditor?.();
    closeEditor = undefined;
    plane.replaceChildren();
    facilityFeedback.replaceChildren();
    byId("astral-topology-status").replaceChildren();
    byId("astral-scene-status").replaceChildren();
    for (const id of ["astral-place", "astral-places"])
      byId(id).replaceChildren();
    worldResidentList.replaceChildren();
    worldResidents.hidden = true;
    gate.hidden = false;
    byId("astral-world-summary").textContent = "";
    byId("astral-announcement").textContent = "";
    gate.removeAttribute("aria-busy");
    status.textContent = message;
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

  function hideAccess() {
    projection.invalidate("登录已失效或当前没有权限。", { login: true });
  }

  const projection = createProjectionPoll({
    root: shell,
    clear: hideWorld,
    read: readWorld,
  });
  const { refresh } = projection;

  async function readWorld(signal) {
    const token = credential();
    if (!token) {
      projection.invalidate("请先在管理台登录。", { login: true });
      return;
    }
    if (activeToken && activeToken !== token) {
      hideAccess();
      return;
    }
    if (!ready) {
      gate.setAttribute("aria-busy", "true");
      byId("astral-retry").hidden = true;
      byId("astral-login").hidden = true;
      status.textContent = "正在读取世界…";
    }
    const result = await projection.fetch(worldEndpoint, {
      headers: { "x-admin-token": token },
      signal: homeRequestSignal(signal),
    });
    const { response } = result;
    if (projectionAccessDenied(response) || credential() !== token) {
      hideAccess();
      return;
    }
    if (signal.aborted) return;
    if (!response.ok && response.status !== 304) {
      const error = await response.json();
      if (error.error === "GAIA_ACTIVATION_REQUIRED") {
        projection.invalidate("Gaia 世界尚未启用。", { retry: true });
        return;
      }
      throw Error("ASTRAL_WORLD_UNAVAILABLE");
    }
    const { paperProjection, ...value } = result.value;
    const current = places.get(routePlace());
    const next = value.places.find(({ id }) => id === routePlace());
    if (
      (snapshot && snapshot.worldId !== value.worldId) ||
      (current && (!next || current.ownerAgentId !== next.ownerAgentId))
    ) {
      projection.invalidate("星屿世界已更新，请重新读取。", { retry: true });
      return;
    }
    if (!module) {
      module = await globalThis.loadOptionalModule(
        new URL("./astral-scene.mjs", import.meta.url),
        {
          status: byId("astral-scene-status"),
          message: "暂时无法加载星屿画面。",
          retry: refresh,
          active: () => !signal.aborted,
        },
      );
      if (!module && !signal.aborted) {
        gate.removeAttribute("aria-busy");
        status.textContent = "";
      }
    }
    if (!module || signal.aborted) return;
    activeToken = token;
    projection.renew();
    if (response.status !== 304) {
      if (gesture) pendingWorld = value;
      else applyWorld(value);
    }
    await projection.accept(result);
  }

  function applyWorld(value) {
    const { scrollX, scrollY } = window;
    const before = places;
    const initial = !snapshot;
    const nextTopology = topologyOf(value);
    snapshot = value;
    places = new Map(value.places.map((place) => [place.id, place]));
    if (nextTopology !== topology) {
      const nextKey = "qq-agents:astral-layout:" + value.worldId;
      const added = initial
        ? []
        : value.places.filter(
            ({ id, kind }) => kind === "island" && !before.has(id),
          );
      for (const { id } of added) newIslands.add(id);
      if (nextKey !== layoutKey || initial) fitted = true;
      else if (added.length && !worldPage.hidden) fitted = false;
      layoutKey = nextKey;
      topology = nextTopology;
      startPositions = arrange(
        value.places.filter((place) => !places.has(place.parentPlaceId)),
      );
      positions = restorePositions(
        startPositions,
        getStorage(layoutKey),
        initial ? undefined : positions,
      );
      const active = document.activeElement;
      const islandId = plane.contains(active) && active.dataset.placeId;
      const directory = byId("astral-places");
      const href = directory.contains(active) && active.getAttribute("href");
      renderMap();
      updateMapActivity();
      if (added.length)
        announce(
          "新增公共星屿：" + added.map(({ name }) => name).join("、") + "。",
        );
      if (!worldPage.hidden && fitted) fit();
      if (islandId) islands.get(islandId)?.focus({ preventScroll: true });
      if (href)
        directory
          .querySelector(`[href="${CSS.escape(href)}"]`)
          ?.focus({ preventScroll: true });
    } else updateMapActivity(before);
    ready = true;
    gate.removeAttribute("aria-busy");
    renderRoute();
    if (scrollX !== window.scrollX || scrollY !== window.scrollY)
      window.scrollTo(scrollX, scrollY);
  }

  map.addEventListener("click", (event) => {
    const id = event.target.closest(".astral-island")?.dataset.placeId;
    if (id && (!suppressClick || event.detail === 0))
      location.hash = placeHref(id);
    suppressClick = false;
  });
  function flushInteraction() {
    if (!frame) return;
    cancelAnimationFrame(frame);
    paintInteraction();
  }

  function finishDrag({ id, island, moving, start }, save) {
    if (!moving || !id) return;
    island.style.removeProperty("transform");
    delete island.dataset.moving;
    if (save) {
      renderPosition(id);
      saveLayout();
    } else moveIsland(id, start.x, start.y);
  }

  map.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !positions.size) return;
    const { pointerId, pointerType, clientX: x, clientY: y } = event;
    if (gesture) {
      if (pointerType !== "touch" || gesture.pointerType !== "touch") return;
      flushInteraction();
      finishDrag(gesture, false);
      const touches = new Map([
        [gesture.pointer, gesture.latest],
        [pointerId, { x, y }],
      ]);
      lastTap = undefined;
      gesture = { touches, center: touchCenter(touches) };
      for (const pointer of touches.keys()) map.setPointerCapture(pointer);
      map.dataset.dragging = "map";
      return;
    }
    suppressClick = false;
    const island = event.target.closest(".astral-island");
    const id = island?.dataset.placeId;
    gesture = {
      pointer: pointerId,
      pointerType,
      x,
      y,
      latest: { x, y },
      start: id ? positions.get(id) : { x: camera.x, y: camera.y },
      id,
      island,
      moving: false,
    };
  });
  map.addEventListener("pointermove", (event) => {
    const x = event.clientX;
    const y = event.clientY;
    if (gesture?.touches?.has(event.pointerId)) {
      gesture.touches.set(event.pointerId, { x, y });
      if (gesture.touches.size === 2) queueInteraction();
      return;
    }
    if (gesture?.pointer !== event.pointerId) return;
    gesture.latest = { x, y };
    const dx = x - gesture.x;
    const dy = y - gesture.y;
    if (!gesture.moving) {
      if (Math.hypot(dx, dy) < 5) return;
      gesture.moving = true;
      lastTap = undefined;
      map.setPointerCapture(event.pointerId);
      map.dataset.dragging = gesture.island ? "island" : "map";
      if (gesture.island) gesture.island.dataset.moving = "";
    }
    pendingPointer = { dx, dy };
    queueInteraction();
  });

  function zoomOnDoubleTap(event) {
    const { pointerType, clientX: x, clientY: y, timeStamp } = event;
    if (
      lastTap?.pointerType === pointerType &&
      timeStamp - lastTap.timeStamp < 350 &&
      Math.hypot(x - lastTap.x, y - lastTap.y) < 28
    ) {
      const { left, top } = map.getBoundingClientRect();
      scaleCamera(1.5, x - left, y - top);
      updateCamera();
      lastTap = undefined;
    } else lastTap = { pointerType, x, y, timeStamp };
  }

  function endGesture(event) {
    if (event.type === "lostpointercapture" && event.target !== map) return;
    const tapped = event.type === "pointerup";
    if (gesture?.touches?.has(event.pointerId)) {
      flushInteraction();
      gesture.touches.delete(event.pointerId);
      if (gesture.touches.size) return;
      suppressClick = true;
    } else {
      if (gesture?.pointer !== event.pointerId) return;
      flushInteraction();
      finishDrag(gesture, tapped);
      suppressClick = gesture.moving;
      if (!gesture.moving && !gesture.island && tapped) zoomOnDoubleTap(event);
    }
    gesture = undefined;
    delete map.dataset.dragging;
    if (pendingWorld) {
      const latest = pendingWorld;
      pendingWorld = undefined;
      applyWorld(latest);
    }
  }
  for (const name of ["pointerup", "pointercancel", "lostpointercapture"])
    map.addEventListener(name, endGesture);
  map.addEventListener("pointerleave", (event) => {
    if (event.pointerType !== "touch" && !gesture?.moving) endGesture(event);
  });
  map.addEventListener(
    "wheel",
    (event) => {
      if (!positions.size || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      wheels.push({
        factor: Math.exp(Math.max(-90, Math.min(90, -event.deltaY)) * 0.003),
        x: event.clientX,
        y: event.clientY,
      });
      queueInteraction();
    },
    { passive: false },
  );
  function moveIslandFocus(id, dx, dy) {
    const origin = positions.get(id);
    let nearest;
    let distance = Infinity;
    for (const [other, point] of positions) {
      const x = point.x - origin.x;
      const y = point.y - origin.y;
      if (x * dx + y * dy <= 0) continue;
      const score = Math.hypot(x, y) + Math.abs(x * dy - y * dx);
      if (score < distance) {
        distance = score;
        nearest = islands.get(other);
      }
    }
    nearest?.focus({ preventScroll: true });
  }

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
      } else if (id) {
        moveIslandFocus(id, dx, dy);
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
  byId("astral-map-help").textContent =
    "拖动空白处平移，拖动岛屿重新摆放。双指捏合或双击空白处缩放。方向键可平移，聚焦岛屿后可切换岛屿，按住 Shift 可摆放。";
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
  async function openExpansion() {
    const loaded = await globalThis.loadOptionalModule(
      new URL("./astral-topology.mjs", import.meta.url),
      {
        status: byId("astral-topology-status"),
        message: "暂时无法打开扩建面板。",
        retry: openExpansion,
        active: () => ready && !worldPage.hidden,
      },
    );
    if (!loaded || closeEditor || document.hidden) return;
    const token = credential();
    if (token !== activeToken) return hideAccess();
    closeEditor = loaded.openAstralTopology({
      places: [...places.values()].filter(
        (place) => !places.has(place.parentPlaceId),
      ),
      edges: snapshot.edges,
      token,
      onInvalid: hideAccess,
      onSaved: async ({ action }) => {
        await refresh();
        if (action === "connect") announce("已新增双向航路。");
      },
      onClose: (saved) => {
        closeEditor = undefined;
        if (!worldPage.hidden) {
          expand.focus();
          if (!saved) void refresh();
        }
      },
    });
  }
  expand.onclick = openExpansion;
  byId("astral-retry").onclick = () => void refresh();
  shell.querySelector(".astral-skip").onclick = (event) => {
    event.preventDefault();
    root.focus();
  };
  new ResizeObserver(() => {
    if (fitted) fit();
  }).observe(map);
  changeWorldRoute = (event) => {
    if (closeEditor?.approveClose && !closeEditor.approveClose()) {
      history.replaceState(null, "", event.oldURL);
      return;
    }
    renderRoute(true);
  };
  await refresh();
}

if (initialPaper) {
  document.title = "纸页小窝";
  for (const style of document.querySelectorAll("[data-paper-style]"))
    style.media = "all";
  const status = byId("gate").querySelector("p");
  const loadPaper = () =>
    globalThis.loadOptionalModule(new URL("./app.mjs", import.meta.url), {
      status,
      message: "暂时无法打开纸页小窝。",
      retry: loadPaper,
    });
  await loadPaper();
} else {
  for (const style of document.querySelectorAll("[data-astral-shared]"))
    style.media = "all";
  setupAttribution();
  await openWorld();
}
