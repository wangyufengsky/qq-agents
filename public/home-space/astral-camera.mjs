import { byId, placeHref } from "./astral-map.mjs";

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

function arrange(places, marketId, town, archipelago) {
  const fixed = new Map([
    ["living", [0, 0]],
    ["hall", [0, 0]],
    ["garden", [250, 24]],
    ["study", [159, -177]],
    ["admin-room", [-130, 227]],
    ["porch", [136, 225]],
    [marketId, [506, 20]],
    [town?.street, [699, -166]],
    [town?.reef, [678, 226]],
    [town?.post, [960, 78]],
    [archipelago?.hotspring, [706, -360]],
    [archipelago?.windmill, [968, -210]],
    [archipelago?.kiln, [1228, -96]],
    [archipelago?.bookshop, [1224, 152]],
    [archipelago?.cove, [946, 294]],
  ]);
  const rooms = [
    [-299, -86],
    [-349, 101],
    [-62, -235],
  ];
  let expansion = 0;
  const ordered = [...places].sort(
    (left, right) =>
      Number(left.kind === "island") - Number(right.kind === "island") ||
      (left.mapSlot ?? Infinity) - (right.mapSlot ?? Infinity),
  );
  return new Map(
    ordered.map(({ id, kind, blueprint, mapSlot }) => {
      const point =
        fixed.get(id) ??
        (kind === "room"
          ? rooms.shift()
          : kind === "island" && blueprint?.grid
            ? [
                940 + (expansion % 2) * 238,
                -155 + Math.floor(expansion++ / 2) * 181,
              ]
            : undefined);
      if (point) return [id, { x: point[0], y: point[1] }];
      let seed = 0;
      for (const char of id) seed = Math.imul(seed, 31) + char.codePointAt(0);
      return [id, spiralPoint(mapSlot ?? 18 + ((seed >>> 0) % 40))];
    }),
  );
}

// Personal positions and existing islands take priority over new default slots.
function restorePositions(defaults, manual = new Map()) {
  const result = new Map();
  for (const id of defaults.keys()) {
    const point = manual.get(id);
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

export function createAstralCamera({
  worldPage,
  announce,
  paintIsland,
  focusIsland,
  onSettled,
  onViewChange,
}) {
  const map = byId("astral-map");
  const plane = byId("astral-plane");
  let positions = new Map();
  let startPositions = new Map();
  let manual = new Map();
  let layoutKey;
  let view = "all";
  let cameraAnimation;
  let camera = { x: 0, y: 0, scale: 1 };
  let fitted = true;
  let gesture, lastTap, pendingPointer;
  let frame = 0;
  let wheels = [];
  let suppressClick = false;
  const views = [...document.querySelectorAll(".astral-views button")];
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");

  function stopCameraMotion() {
    if (!cameraAnimation) return;
    const matrix = new DOMMatrixReadOnly(getComputedStyle(plane).transform);
    cameraAnimation.cancel();
    cameraAnimation = undefined;
    camera = { x: matrix.e, y: matrix.f, scale: matrix.a };
    updateCamera();
  }

  function updateCamera() {
    plane.style.transform = `translate(${camera.x}px, ${camera.y}px) scale(${camera.scale})`;
  }

  function fit(animate = false) {
    if (worldPage.hidden || !map.clientWidth || !map.clientHeight) return;
    stopCameraMotion();
    const before = plane.style.transform;
    if (!positions.size) return;
    const box = [...positions.values()].reduce(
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
    if (animate && !reduceMotion.matches && before) {
      const motion = plane.animate(
        [{ transform: before }, { transform: plane.style.transform }],
        { duration: 320, easing: "cubic-bezier(.22,.75,.26,1)" },
      );
      cameraAnimation = motion;
      motion.onfinish = () => {
        if (cameraAnimation === motion) cameraAnimation = undefined;
      };
    }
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
    stopCameraMotion();
    scaleCamera(factor, map.clientWidth / 2, map.clientHeight / 2);
    updateCamera();
  }

  function renderCoordinates() {
    for (const [id, point] of positions) paintIsland(id, point);
  }

  function worldView(worldId) {
    const nextKey = "qq-agents:astral-layout:" + worldId;
    if (nextKey !== layoutKey) {
      fitted = true;
      const savedView = getStorage(nextKey + ":view");
      view = savedView === "home" || savedView === "town" ? savedView : "all";
      manual = new Map();
      const saved = getStorage(nextKey);
      for (const id of Object.keys(saved ?? {})) {
        const point = savedPoint(saved, id);
        if (point) manual.set(id, point);
      }
      layoutKey = nextKey;
    }
    return view;
  }

  function setLayout(
    mapPlaces,
    visibleIslands,
    { marketId, town, archipelago },
  ) {
    startPositions = restorePositions(
      arrange(mapPlaces, marketId, town, archipelago),
    );
    const arranged = restorePositions(startPositions, manual);
    positions = new Map([...arranged].filter(([id]) => visibleIslands.has(id)));
    // An empty region needs a new fit when it next receives an island.
    if (!positions.size) fitted = true;
    for (const button of views) {
      button.setAttribute("aria-pressed", String(button.dataset.view === view));
      button.disabled = !mapPlaces.length;
    }
    byId("astral-reset").disabled = !mapPlaces.length;
    renderCoordinates();
  }

  function fitIfFitted() {
    if (fitted) fit();
  }

  function saveLayout() {
    try {
      const overrides = Object.create(null);
      for (const [id, { x, y }] of manual) overrides[id] = [x, y];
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
    paintIsland(id, point, dragOrigin);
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

  map.addEventListener("click", (event) => {
    const id = event.target.closest(".astral-island")?.dataset.placeId;
    if (id && (!suppressClick || event.detail === 0))
      location.assign(placeHref(id));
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
      fitted = false;
      manual.set(id, positions.get(id));
      paintIsland(id, positions.get(id));
      saveLayout();
    } else moveIsland(id, start.x, start.y);
  }

  map.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !positions.size) return;
    stopCameraMotion();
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
    onSettled();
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
      stopCameraMotion();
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
        nearest = other;
      }
    }
    if (nearest) focusIsland(nearest);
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
        stopCameraMotion();
        fitted = false;
        const { x, y } = positions.get(id);
        moveIsland(id, x + dx * 24, y + dy * 24);
        manual.set(id, positions.get(id));
        saveLayout();
      } else if (id) {
        moveIslandFocus(id, dx, dy);
      } else {
        stopCameraMotion();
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
  function selectView(value) {
    if (gesture) return;
    if (value !== view) {
      view = value;
      try {
        localStorage.setItem(layoutKey + ":view", JSON.stringify(view));
      } catch {
        // Keep the view usable when browser storage is unavailable.
      }
      fitted = false;
      onViewChange();
    }
    fit(true);
  }
  for (const button of views)
    button.onclick = () => selectView(button.dataset.view);
  byId("astral-zoom-in").onclick = () => zoom(1.25);
  byId("astral-zoom-out").onclick = () => zoom(1 / 1.25);
  byId("astral-reset").onclick = () => {
    if (gesture) return;
    manual.clear();
    positions = new Map(
      [...startPositions].filter(([id]) => positions.has(id)),
    );
    if (view === "all") renderCoordinates();
    saveLayout();
    selectView("all");
  };

  new ResizeObserver(fitIfFitted).observe(map);

  function clear() {
    stopCameraMotion();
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
    layoutKey = undefined;
    positions.clear();
    startPositions.clear();
  }

  return {
    clear,
    worldView,
    setLayout,
    fitIfFitted,
    get gesturing() {
      return Boolean(gesture);
    },
  };
}
