import { astralHref } from "./home-router.mjs";
import { areaKind } from "./area-kinds.mjs";
import {
  macroGardenPlots,
  macroPreviewPlace,
  mapRoute,
  chartCurve,
  pixelThumbnail,
  reverseRouteMatches,
} from "./astral-map-view.mjs";

export const byId = (id) => document.getElementById(id);
export const placeHref = (id) => astralHref(id);

export function element(tag, attributes = {}, text) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes))
    node.setAttribute(key, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

const svg = (tag) =>
  document.createElementNS("http://www.w3.org/2000/svg", tag);

export function panel(title) {
  const section = element("section");
  section.append(element("h2", {}, title));
  return section;
}

export function row(list, label, href, suffix) {
  const item = element("li");
  const content = href
    ? element("a", { href }, label)
    : element("span", {}, label);
  if (suffix) content.append(element("small", {}, suffix));
  item.append(content);
  list.append(item);
  return content;
}

export function updateRows(list, entries, render) {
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

export function updateResidentRows(list, entries) {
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
    value.marketId,
    value.townExpansion,
    value.postOffice,
    value.archipelagoExpansion,
    value.places.map((place) => [
      place.id,
      place.kind,
      place.parentPlaceId,
      place.name,
      place.mapSlot,
      place.canDesign,
      place.ownerArt,
      Boolean(place.blueprint?.grid),
      place.blueprintRevision,
      place.layoutRevision,
      place.facilities,
    ]),
    value.edges,
  ]);
}

function placeView(place) {
  if (place.kind !== "island") return "home";
  if (place.blueprint?.grid) return "town";
}

function newBadge() {
  return element("small", { class: "astral-new", "aria-hidden": "true" }, "新");
}

export function createAstralMap({ worldPage, data, editorSlot, announce }) {
  const plane = byId("astral-plane");
  const directory = byId("astral-places");
  const worldResidents = panel("居民所在地");
  const worldResidentList = element("ul", { class: "astral-list" });
  worldResidents.append(worldResidentList);
  worldResidents.hidden = true;
  byId("astral-residents").append(worldResidents);

  let topology, view, residentDirectory, dayPhase;
  let islands = new Map();
  let previews = new Map();
  let connectedLines = new Map();
  let thumbnails = new Map();
  let coordinates = new Map();
  let travelLayer;
  let travelFrame = 0;
  let travelTime;
  let markers = [];
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");

  const newIslands = new Set();

  function renderMap({ world, places, scene }, mapPlaces) {
    const routes = svg("svg");
    routes.setAttribute("class", "astral-routes");
    routes.setAttribute("aria-hidden", "true");
    connectedLines = new Map(mapPlaces.map(({ id }) => [id, []]));
    const publicIds = new Set(
      mapPlaces.filter(({ canDesign }) => canDesign).map(({ id }) => id),
    );
    const backdrop = svg("g");
    const regions = [];
    if (view !== "town") {
      const aura = svg("ellipse");
      aura.setAttribute("class", "astral-home-aura");
      aura.setAttribute("cx", "-24");
      aura.setAttribute("cy", "-14");
      aura.setAttribute("rx", "350");
      aura.setAttribute("ry", "236");
      backdrop.append(aura);
      regions.push(["家园星环", -300, -241]);
    }
    if (places.has(world.marketId)) regions.push(["潮汐生活带", 359, -183]);
    if (places.has(world.townExpansion?.reef)) regions.push(["外海", 497, 219]);
    if (
      Object.values(world.archipelagoExpansion ?? {}).some(
        (id) => typeof id === "string" && places.has(id),
      )
    )
      regions.push(["风屿远湾", 1070, -280]);
    for (const [title, x, y] of regions) {
      const text = svg("text");
      text.setAttribute("class", "astral-region");
      text.setAttribute("x", x);
      text.setAttribute("y", y);
      text.textContent = title;
      backdrop.append(text);
    }
    routes.append(backdrop);
    const edgeKey = (from, to) => JSON.stringify([from, to]);
    const edges = new Map(
      world.edges.map(({ from, to, route }) => [edgeKey(from, to), route]),
    );
    const drawn = new Set();
    cancelAnimationFrame(travelFrame);
    markers = [];
    coordinates = new Map();
    thumbnails = new Map(
      mapPlaces.map(({ id, blueprint }) => [id, pixelThumbnail(blueprint)]),
    );
    for (const { from, to, route } of world.edges) {
      const key = edgeKey(from, to);
      if (
        from === to ||
        !publicIds.has(from) ||
        !publicIds.has(to) ||
        drawn.has(key)
      )
        continue;
      const reverse = edgeKey(to, from);
      const paired =
        edges.has(reverse) && reverseRouteMatches(route, edges.get(reverse));
      const { kind, openWhen } = mapRoute(route);
      const group = svg("g");
      Object.assign(group.dataset, { routeKind: kind, from, to });
      if (paired) group.dataset.twoWay = "";
      if (openWhen) group.dataset.openWhen = openWhen;
      const line = svg("path");
      line.classList.add("astral-route");
      group.append(line);
      if (!paired) {
        const arrow = svg("circle");
        arrow.setAttribute("r", "2");
        arrow.classList.add("astral-route-terminal");
        group.append(arrow);
      }
      routes.append(group);
      const drawnRoute = { line, from, to, route };
      connectedLines.get(from).push(drawnRoute);
      connectedLines.get(to).push(drawnRoute);
      drawn.add(key);
      if (paired) drawn.add(reverse);
    }
    travelLayer = svg("g");
    routes.append(travelLayer);
    plane.replaceChildren(routes);
    islands = new Map();
    directory.replaceChildren();
    previews = new Map();
    for (const place of mapPlaces) {
      const island = element("button", {
        type: "button",
        class: "astral-island",
        "data-place-id": place.id,
      });
      const name = element("span", {}, place.name);

      const thumbnail = previewScene(scene, place, false);
      const frame = thumbnails.get(place.id);
      if (frame) {
        island.classList.add("astral-pixel-island");
        const coast = element("div", { class: "astral-coast" });
        const ledge = element("div", { class: "astral-island-ledge" });
        for (const part of [ledge, thumbnail]) {
          part.style.clipPath = frame.clip;
          part.style.left = 111 + frame.dx + "px";
          part.style.top = 94.5 + frame.dy + "px";
          part.style.setProperty("--thumbnail-scale", frame.scale);
        }
        coast.append(ledge, thumbnail);
        if (place.id === world.postOffice) {
          const tower = place.blueprint.objects.find(
            ({ id }) => id === "lighthouse",
          );
          if (tower) {
            const light = element("div", { class: "astral-lighthouse-beam" });
            const point = frame.point(tower.at);
            light.style.left = 111 + point.x + "px";
            light.style.top = 94.5 + point.y + "px";
            coast.append(light);
          }
        }
        island.append(coast, name);
      } else island.append(thumbnail, name);

      islands.set(place.id, island);
      plane.append(island);
      const entry = row(
        directory,
        place.name,
        placeHref(place.id),
        areaKind(place.kind).label,
      );
      if (newIslands.has(place.id)) {
        const badges = [newBadge(), newBadge()];
        name.append(badges[0]);
        entry.querySelector("small").append(badges[1]);
        const dismiss = () => {
          newIslands.delete(place.id);
          for (const badge of badges) badge.remove();
        };
        island.addEventListener("focus", dismiss, { once: true });
        entry.addEventListener("focus", dismiss, { once: true });
      }
    }
    for (const area of places.values()) {
      const island = islands.get(area.parentPlaceId);
      if (island) island.append(previewScene(scene, area, true));
    }
    const canDesign = world.places.some((place) => place.canDesign);
    byId("astral-expand").hidden = world.places.length > 0 && !canDesign;
    byId("astral-workshop-open").hidden = !canDesign;
    byId("astral-world-summary").textContent = islands.size
      ? `${islands.size} 个地点 · ${routes.querySelectorAll(".astral-route").length} 条航路`
      : view === "all"
        ? "世界暂时没有场所。可在地点目录打开扩建世界。扩建需要一座已有的公共岛屿。"
        : "这个视角暂时没有场所。";
    for (const id of ["astral-zoom-out", "astral-zoom-in"])
      byId(id).disabled = !mapPlaces.length;
  }

  function previewScene(renderer, place, child) {
    const scene = renderer.renderAstralScene(
      macroPreviewPlace(place, dayPhase),
      {
        preview: true,
        shared: true,
      },
    );
    if (child) scene.classList.add("astral-area-preview");
    previews.set(place.id, scene);
    return scene;
  }

  function updateMapActivity({ places }) {
    const entries = [];
    const counts = new Map([...islands.keys()].map((id) => [id, 0]));
    for (const id of previews.keys()) {
      const place = places.get(id);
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
    }
    for (const [id, island] of islands) {
      const place = places.get(id);
      const { name, kind } = place;
      const type = areaKind(kind).label;
      const heading = name === type ? name : `${name}，${type}`;
      const label = `${heading}，${counts.get(id)} 位居民`;
      if (island.getAttribute("aria-label") !== label)
        island.setAttribute("aria-label", label);
      const latestNpc = place.npcDialogues?.at(-1);
      const whisperData = latestNpc
        ? {
            kind: latestNpc.kind === "npc-talk" ? "npc" : "ambient",
            text:
              (latestNpc.npcLabel ? latestNpc.npcLabel + "：" : "") +
              (latestNpc.reply || latestNpc.momentText || ""),
          }
        : place.chatSummary?.preview
          ? {
              kind: "resident",
              text: place.chatSummary.preview,
            }
          : null;
      let whisper = island.querySelector(".astral-island-whisper");
      if (whisperData?.text) {
        if (!whisper) {
          whisper = element("div", {
            class: "astral-island-whisper",
            "aria-hidden": "true",
          });
          island.append(whisper);
        }
        whisper.dataset.whisperKind = whisperData.kind;
        if (whisper.textContent !== whisperData.text)
          whisper.textContent = whisperData.text;
      } else if (whisper) whisper.remove();
    }
    const signature = JSON.stringify(entries);
    if (signature === residentDirectory) return;
    residentDirectory = signature;
    updateResidentRows(worldResidentList, entries);
    worldResidents.hidden = !entries.length;
  }

  function update(current, previous, camera) {
    const { world, places } = current;
    const phase = world.atmosphere?.dayPhase;
    const phaseChanged = phase !== dayPhase;
    dayPhase = phase;
    if (phaseChanged) plane.closest(".astral-map-panel").dataset.phase = phase;
    const nextTopology = topologyOf(world);
    const nextView = camera.worldView(world.worldId);
    if (nextTopology === topology && nextView === view) {
      const garden = places.get("garden");
      const gardenScene = previews.get("garden");
      if (
        gardenScene &&
        JSON.stringify(macroGardenPlots(garden.plots)) !==
          JSON.stringify(macroGardenPlots(previous?.get("garden")?.plots))
      ) {
        gardenScene.replaceWith(
          previewScene(current.scene, garden, Boolean(garden.parentPlaceId)),
        );
      }
      for (const [id, scene] of previews) {
        if (!scene.classList.contains("astral-pixel-scene")) continue;
        const place = places.get(id);
        const old = previous?.get(id);
        if (
          phaseChanged ||
          place.tide !== old?.tide ||
          place.sky !== old?.sky ||
          place.season?.id !== old?.season?.id ||
          place.weather !== old?.weather ||
          JSON.stringify(place.growth) !== JSON.stringify(old?.growth) ||
          JSON.stringify(place.litWindows) !== JSON.stringify(old?.litWindows)
        )
          current.scene.updateAstralSceneActivity(
            scene,
            macroPreviewPlace(place, dayPhase),
          );
      }
      updateMapActivity(current);
      updateTravel(world);
      return;
    }
    const added =
      previous && nextTopology !== topology
        ? world.places.filter(
            ({ id, kind }) => kind === "island" && !previous.has(id),
          )
        : [];
    if (nextTopology !== topology) newIslands.clear();
    for (const { id } of added) newIslands.add(id);
    topology = nextTopology;
    view = nextView;
    const mapPlaces = world.places.filter(
      (place) => !places.has(place.parentPlaceId),
    );
    const chartPlaces = mapPlaces.filter(
      (place) => view === "all" || placeView(place) === view,
    );
    const visibleIslands = new Set(chartPlaces.map(({ id }) => id));
    const visiblePlaces = new Map(
      world.places
        .filter(({ id, parentPlaceId }) =>
          visibleIslands.has(places.has(parentPlaceId) ? parentPlaceId : id),
        )
        .map((place) => [place.id, place]),
    );
    const active = document.activeElement;
    const islandId = plane.contains(active) && active.dataset.placeId;
    const href = directory.contains(active) && active.getAttribute("href");

    renderMap({ ...current, places: visiblePlaces }, chartPlaces);
    camera.setLayout(mapPlaces, visibleIslands, {
      marketId: world.marketId,
      town: { ...world.townExpansion, post: world.postOffice },
      archipelago: world.archipelagoExpansion,
    });
    updateMapActivity(current);
    updateTravel(world);
    if (added.length)
      announce(
        "新增公共星屿：" + added.map(({ name }) => name).join("、") + "。",
      );
    camera.fitIfFitted();
    if (islandId) focusIsland(islandId);
    if (href)
      directory
        .querySelector(`[href="${CSS.escape(href)}"]`)
        ?.focus({ preventScroll: true });
  }

  function paintIsland(id, point, dragOrigin) {
    const button = islands.get(id);
    if (dragOrigin)
      button.style.transform = `translate(${point.x - dragOrigin.x}px, ${point.y - dragOrigin.y}px) translate(-50%, -50%)`;
    else {
      button.style.left = `${point.x}px`;
      button.style.top = `${point.y}px`;
    }
    coordinates.set(id, point);
    for (const { line, from, to, route } of connectedLines.get(id)) {
      const a = coordinates.get(from);
      const b = coordinates.get(to);
      if (!a || !b) continue;
      line.setAttribute(
        "d",
        chartCurve(a, b, thumbnails.get(from), thumbnails.get(to), route),
      );
      const terminal = line.nextElementSibling;
      if (terminal) {
        const { x, y } = line.getPointAtLength(line.getTotalLength());
        terminal.setAttribute("cx", x);
        terminal.setAttribute("cy", y);
      }
    }
    for (const marker of markers)
      if (marker.trip.from === id || marker.trip.to === id)
        positionTrip(marker);
  }

  function positionTrip(marker) {
    const { trip, path } = marker;
    if (trip.outside) {
      const center = coordinates.get(trip.from);
      const frame = thumbnails.get(trip.from);
      const at = frame?.anchors.get("post-pier");
      if (!center || !at) return;
      const offset = frame.point(at);
      const x = center.x + offset.x,
        y = center.y + offset.y;
      path.setAttribute(
        "d",
        `M${x - 110} ${y + 72} Q${x - 45} ${y + 28},${x} ${y}`,
      );
      marker.length = path.getTotalLength();
      paintTrip(marker);
      return;
    }
    const from = coordinates.get(trip.from);
    const to = coordinates.get(trip.to);
    if (!from || !to) return;
    path.setAttribute(
      "d",
      chartCurve(
        from,
        to,
        thumbnails.get(trip.from),
        thumbnails.get(trip.to),
        trip.edge,
        trip,
      ),
    );
    marker.length = path.getTotalLength();
    paintTrip(marker);
  }

  function paintTrip({ trip, path, marker, length }) {
    const progress =
      trip.outside && trip.direction === "docked"
        ? 1
        : Math.min(
            1,
            Math.max(0, (travelTime - trip.start) / (trip.end - trip.start)),
          );
    const position =
      trip.outside && trip.direction === "outbound" ? 1 - progress : progress;
    const { x, y } = path.getPointAtLength(position * length);
    if (trip.outside && trip.direction === "outbound")
      marker.style.opacity = String(1 - 0.8 * progress);
    marker.setAttribute("transform", `translate(${x} ${y})`);
  }

  function updateTravel(world) {
    cancelAnimationFrame(travelFrame);
    travelFrame = 0;
    travelLayer.replaceChildren();
    travelTime = world.atmosphere?.logicalMs;
    travelLayer.parentElement.dataset.ferryOpen = String(
      world.atmosphere?.nightFerryOpen,
    );
    travelLayer.parentElement.dataset.tide = world.atmosphere?.tide ?? "";
    plane.parentElement.dataset.season = world.atmosphere?.season?.id ?? "";
    plane.dataset.lighthouse = String(
      world.atmosphere?.dayPhase === "night" ||
        world.atmosphere?.dayPhase === "dusk" ||
        world.atmosphere?.sky === "sea-fog",
    );
    const transits = [...(world.transits ?? [])];
    if (world.outsideFerry && world.postOffice)
      transits.push({
        ...world.outsideFerry,
        id: "outside-ferry",
        from: world.postOffice,
        outside: true,
        edge: { requiresBoat: true },
      });
    markers = transits.flatMap((trip) => {
      if (
        !coordinates.has(trip.from) ||
        (!trip.outside && !coordinates.has(trip.to))
      )
        return [];
      const path = svg("path");
      path.setAttribute("fill", "none");
      const marker = svg("g");
      marker.dataset.transit = trip.id;
      if (trip.edge?.requiresBoat) {
        marker.dataset.ferry = "";
        const hull = svg("path");
        hull.setAttribute("d", "M-7 3h14l-3 4h-8z");
        const sail = svg("path");
        sail.setAttribute("d", "M0 -10v12h-7z M2 -6v8h5z");
        marker.append(hull, sail);
      } else {
        const star = svg("circle");
        star.setAttribute("r", "3.5");
        marker.append(star);
      }
      travelLayer.append(path, marker);
      const item = { trip, path, marker, length: 0 };
      positionTrip(item);
      return [item];
    });
    if (!markers.length) return;
    const sampled = performance.now();
    function paint(now) {
      if (!travelLayer.isConnected || document.hidden) return;
      const age =
        reduceMotion.matches || !world.atmosphere.clockMoving
          ? 0
          : Math.min(10_000, now - sampled);
      travelTime = world.atmosphere.logicalMs + age;
      for (const marker of markers) paintTrip(marker);
      if (age < 10_000 && !reduceMotion.matches && world.atmosphere.clockMoving)
        travelFrame = requestAnimationFrame(paint);
    }
    paint(sampled);
  }
  function focusIsland(id) {
    islands.get(id)?.focus({ preventScroll: true });
  }

  function clear() {
    newIslands.clear();
    topology = undefined;
    dayPhase = undefined;
    residentDirectory = undefined;
    islands.clear();
    previews.clear();
    connectedLines.clear();
    coordinates.clear();
    markers = [];
    cancelAnimationFrame(travelFrame);
    plane.replaceChildren();
    directory.replaceChildren();
    workshop.hidden = true;
    byId("astral-topology-status").replaceChildren();
    byId("astral-world-summary").textContent = "";
    worldResidentList.replaceChildren();
    worldResidents.hidden = true;
  }

  const expand = byId("astral-expand");
  const workshop = byId("astral-workshop-open");
  workshop.onclick = async () => {
    const loaded = await globalThis.loadOptionalModule(
      new URL("./astral-workshop.mjs", import.meta.url),
      {
        status: byId("astral-topology-status"),
        message: "暂时无法打开造物台。",
        active: () => data.current && !worldPage.hidden && !workshop.hidden,
      },
    );
    if (
      !loaded ||
      editorSlot.close ||
      document.hidden ||
      worldPage.hidden ||
      workshop.hidden
    )
      return;
    const token = data.authorizedToken();
    if (!token) return;
    editorSlot.close = loaded.openAstralWorkshop({
      token,
      onInvalid: data.hideAccess,
      onClose: () => {
        editorSlot.release();
        if (!worldPage.hidden && !workshop.hidden) workshop.focus();
      },
    });
  };
  async function openExpansion() {
    const loaded = await globalThis.loadOptionalModule(
      new URL("./astral-topology.mjs", import.meta.url),
      {
        status: byId("astral-topology-status"),
        message: "暂时无法打开扩建面板。",
        active: () => data.current && !worldPage.hidden,
      },
    );
    if (!loaded || editorSlot.close || document.hidden) return;
    const token = data.authorizedToken();
    if (!token) return;
    const { world, places } = data.current;
    editorSlot.close = loaded.openAstralTopology({
      places: [...places.values()].filter(
        (place) => !places.has(place.parentPlaceId),
      ),
      edges: world.edges,
      token,
      onInvalid: data.hideAccess,
      onSaved: async ({ action, placeId, blueprintTemplateId }) => {
        await data.refresh({ afterWrite: true });
        if (action === "connect") announce("已新增双向航路。");
        if (action === "install-town") announce("星灯宿街和夜航观星礁已开放。");
        if (action === "install-post") announce("流光灯塔邮局已开放。");
        if (action === "install-archipelago") announce("风屿五岛已开放。");
        if (
          blueprintTemplateId &&
          !worldPage.hidden &&
          !editorSlot.close &&
          data.current?.token === token &&
          data.current.world.worldId === world.worldId &&
          data.current.places.has(placeId)
        )
          location.hash = placeHref(placeId).split("#")[1];
      },
      onClose: (saved) => {
        editorSlot.close = undefined;
        if (!worldPage.hidden) {
          expand.focus();
          if (!saved) void data.refresh();
        }
      },
    });
  }
  expand.onclick = openExpansion;

  return {
    update,
    clear,
    paintIsland,
    focusIsland,
  };
}
