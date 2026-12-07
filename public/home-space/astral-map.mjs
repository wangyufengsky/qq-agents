import { astralHref } from "./home-router.mjs";
import { areaKind } from "./area-kinds.mjs";
import {
  macroGardenPlots,
  macroPreviewPlace,
  mapRoute,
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
      place.facilities,
    ]),
    value.edges,
  ]);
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

  let topology, residentDirectory, dayPhase;
  let islands = new Map();
  let previews = new Map();
  let connectedLines = new Map();
  const newIslands = new Set();

  function renderMap({ world, places, scene }, mapPlaces) {
    const routes = svg("svg");
    routes.setAttribute("class", "astral-routes");
    routes.setAttribute("aria-hidden", "true");
    connectedLines = new Map(mapPlaces.map(({ id }) => [id, []]));
    const publicIds = new Set(
      mapPlaces.filter(({ canDesign }) => canDesign).map(({ id }) => id),
    );
    const drawn = new Set();
    for (const { from, to, route } of world.edges) {
      if (from === to || !publicIds.has(from) || !publicIds.has(to)) continue;
      // A round trip shares one visible route while Gaia retains both directions.
      const pair = JSON.stringify([from, to].sort());
      if (drawn.has(pair)) continue;
      drawn.add(pair);
      const { kind, ferry, openWhen } = mapRoute(route);
      const group = svg("g");
      group.dataset.routeKind = kind;
      const line = svg("line");
      group.append(line);
      let boat;
      if (ferry) {
        boat = svg("g");
        boat.dataset.ferry = "";
        const hull = svg("path");
        hull.setAttribute("d", "M-8 3h16l-3 4H-5z");
        hull.setAttribute("fill", "#bd895b");
        const sail = svg("path");
        sail.setAttribute(
          "d",
          "M0 -9v11h-8v-2h2v-2h2v-2h2v-3zM2 -5v7h5v-2H5v-2H3v-3z",
        );
        sail.setAttribute("fill", "#f2deae");
        boat.append(hull, sail);
        if (openWhen) {
          const marker = svg("text");
          marker.setAttribute("x", "10");
          marker.setAttribute("y", "-4");
          marker.textContent = openWhen === "day" ? "☀" : "☾";
          boat.append(marker);
        }
        group.append(boat);
      }
      routes.append(group);
      const drawnRoute = { line, boat, points: [null, null] };
      connectedLines.get(from).push({ drawnRoute, endpoint: 1 });
      connectedLines.get(to).push({ drawnRoute, endpoint: 2 });
    }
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

      island.append(previewScene(scene, place, false), name);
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
    if (nextTopology === topology) {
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
          JSON.stringify(place.growth) !== JSON.stringify(old?.growth)
        )
          current.scene.updateAstralSceneActivity(
            scene,
            macroPreviewPlace(place, dayPhase),
          );
      }
      updateMapActivity(current);
      return;
    }
    const added = previous
      ? world.places.filter(
          ({ id, kind }) => kind === "island" && !previous.has(id),
        )
      : [];
    newIslands.clear();
    for (const { id } of added) newIslands.add(id);
    topology = nextTopology;
    const mapPlaces = world.places.filter(
      (place) => !places.has(place.parentPlaceId),
    );
    const active = document.activeElement;
    const islandId = plane.contains(active) && active.dataset.placeId;
    const href = directory.contains(active) && active.getAttribute("href");

    renderMap(current, mapPlaces);
    camera.setLayout(world.worldId, mapPlaces, {
      initial: !previous,
      added: added.length,
    });
    updateMapActivity(current);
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
    for (const { drawnRoute, endpoint } of connectedLines.get(id)) {
      const { boat, line, points } = drawnRoute;
      line.setAttribute("x" + endpoint, point.x);
      line.setAttribute("y" + endpoint, point.y);
      points[endpoint - 1] = point;
      const [a, b] = points;
      if (boat && a && b)
        boat.setAttribute(
          "transform",
          `translate(${(a.x + b.x) / 2} ${(a.y + b.y) / 2})`,
        );
    }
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
    plane.replaceChildren();
    directory.replaceChildren();
    byId("astral-topology-status").replaceChildren();
    byId("astral-world-summary").textContent = "";
    worldResidentList.replaceChildren();
    worldResidents.hidden = true;
  }

  const expand = byId("astral-expand");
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
