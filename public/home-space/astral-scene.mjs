import { gardenArtUrl, gardenPlantArt } from "../garden-art/art.js";
import { catalog } from "../home-preview/catalog.mjs";
import { resolveScene } from "../home-preview/scene.mjs";
import { createTemplate } from "../home-preview/templates.mjs";
import { palette as defaultPalette, library } from "./astral-art.mjs";
import { validateAstralBlueprint } from "./astral-blueprint.mjs";
import { renderAstralResident } from "./astral-pet.mjs";

const svgNamespace = "http://www.w3.org/2000/svg";
let sceneNumber = 0;
const residenceUpdates = new WeakMap();
const plotTints = { low: "#d1a361", saturated: "#75b0c5" };

export function updateAstralSceneResidents(scene, residents) {
  residenceUpdates.get(scene)(residents);
}
const viewBox = "-175 -154 350 266";
const interiors = new Set([
  "living",
  "room",
  "study",
  "workshop",
  "admin-room",
]);
const roomPalettes = {
  blue: { fabric: "#627f98", paper: "#e0e6dc" },
  rose: { fabric: "#aa7677", paper: "#eee0ce" },
};
const ownerPalettes = {
  fish: { fabric: "#567c93", paper: "#e5e6db", wall: "#becdc7" },
  cat: { fabric: "#ae797b", paper: "#f1e3cf", wall: "#dfbaad" },
  dragon: { fabric: "#777391", paper: "#e8e1db", wall: "#c7b9bc" },
};
const gardenDecorations = [
  { id: "canopy", ref: "tree", at: [0.45, 3.65], scale: 1.16 },
  { id: "sapling", ref: "tree", at: [0.1, 0.2], scale: 1.05 },
];
const islandSurfaces = ["meadow", "deck", "hall-deck", "field-island"];
const islandPalettes = [
  { grass: "#99ba8d", moss: "#4f8d83", wood: "#a88862", leaf: "#4b887a" },
  { grass: "#b09ab9", moss: "#87728f", wood: "#8b7699", leaf: "#776582" },
  { grass: "#c9ac7b", moss: "#ad8258", wood: "#bc8862", leaf: "#ad6857" },
  { grass: "#89afb3", moss: "#5a7c96", wood: "#789199", leaf: "#498e91" },
  { grass: "#b8bc87", moss: "#817a55", wood: "#a29362", leaf: "#8a984a" },
];
const islandDecor = [
  "tree",
  "planter-box",
  "star-chart",
  "wood-bench",
  "birdbath",
  "rose-bush",
];

function islandStyle(id) {
  let seed = 2166136261;
  for (const char of id) seed = Math.imul(seed ^ char.codePointAt(0), 16777619);
  seed >>>= 0;
  return {
    surface: islandSurfaces[seed % islandSurfaces.length],
    colors: islandPalettes[(seed >>> 3) % islandPalettes.length],
    decorations: [
      {
        id: "island-landmark",
        ref: islandDecor[(seed >>> 8) % islandDecor.length],
        at: [1.1 + ((seed >>> 14) % 23) / 20, 1.95],
        scale: 1.22,
      },
      {
        id: "island-accent",
        ref: islandDecor[(seed >>> 21) % islandDecor.length],
        at: [4.4, 3.25 + ((seed >>> 27) % 21) / 20],
        scale: 0.94,
      },
    ],
  };
}
const roomFurniture = {
  living: {
    door: [5.1, 0.5, 1.05, "star-gate", "hall"],
    nameplate: [5.1, 0.5, 0.55, "nameplate"],
    board: [1.35, 0.4, 1.45, "letter-board", "board"],
    sofa: [0.95, 3.4, 1.55, "low-sofa"],
    table: [2.9, 3.75, 1.25, "tea-tray"],
    guide: [2.95, 3.75, 0.74, "paper-book", "guide"],
    plant: [5.1, 2.85, 1.15, "planter-box"],
    lamp: [0.85, 4.6, 0.92, "standing-lamp"],
    window: [2.95, 0, 1.25, "wood-window"],
    rug: [2.9, 3.65, 1.9, "round-rug"],
  },
  room: {
    door: [0.5, 3.4, 1.2, "star-gate", "back"],
    nameplate: [0.5, 3.4, 0.6, "nameplate"],
    shelf: [0.95, 1.0, 1.29, "bookcase", "works"],
    desk: [3.2, 1.15, 1.4, "workbench"],
    card: [3.3, 1.15, 1.0, "paper-book", "intro"],
    lamp: [3.04, 1.25, 0.76, "desk-lamp"],
    art: [1.5, 0, 0.7, "wall-print"],
    envelope: [3.95, 0.1, 0.64, "envelope", "letters"],
    window: [5.0, 0, 1.4, "wood-window"],
    curtains: [5.0, 0, 1.4, "wood-curtains"],
    bed: [4.7, 2.6, 1.3, "floor-bed"],
    plant: [5.15, 3.9, 1.05, "herb-pot"],
    rug: [3.5, 3.9, 1.55, "round-rug"],
  },
  study: {
    nameplate: [2.5, 0, 0.72, "nameplate"],
    window: [1.1, 0, 1.3, "wood-window"],
    curtains: [1.1, 0, 1.3, "wood-curtains"],
    desk: [1.55, 2.55, 1.5, "study-writing-desk", "write-story"],
    lamp: [1.25, 2.55, 0.8, "desk-lamp"],
    manuscript: [1.7, 2.55, 0.84, "paper-book"],
    shelf: [4.05, 0.9, 1.25, "study-library", "read-story"],
    rug: [3.3, 3.35, 1.58, "round-rug"],
  },
};
const facilityArt = {
  warehouse: "warehouse",
  craft: "pattern-table",
  crafting: "pattern-table",
  "craft-table": "pattern-table",
  "craft-facility": "pattern-table",
  workbench: "workbench",
  table: "pattern-table",
  bench: "wood-bench",
  bath: "birdbath",
  birdbath: "birdbath",
  bird_bath: "birdbath",
  weather_chime: "wind-chime",
  drying_rack: "drying-rack",
  market: "market-stall",
  merchant: "market-stall",
  memento: "rose-vase",
  "bulletin-board": "letter-board",
  board: "letter-board",
};
const facilityAnchors = {
  warehouse: [0.65, 1.94],
  craft: [3.51, 0.56],
  bath: [5.6, 1.65],
  weather_chime: [4.65, 0.55],
  drying_rack: [1.64, 5.42],
  "society:bench:garden": [5.25, 5.45],
};
const gardenResidents = [
  [5.8, 3.1],
  [3.1, 5.8],
];
const roomResidents = [
  [2.75, 3.32],
  [4.1, 3.7],
];
const finite = (value, fallback) => (Number.isFinite(value) ? value : fallback);
const p = (values) => values.map((value) => Number(value.toFixed(2))).join(" ");
const project = ([u, v]) => [(u - v) * 24, (u + v - 6) * 11.6];

function sceneFactory(document, prefix, colors, defs, libraryEntries) {
  const compiled = new Set();
  function element(tag, attributes = {}) {
    const node = document.createElementNS(svgNamespace, tag);
    for (const [key, value] of Object.entries(attributes)) {
      if (value !== undefined) node.setAttribute(key, String(value));
    }
    return node;
  }
  const fill = (color) =>
    color.startsWith("$") ? colors[color.slice(1)] : color;
  function part(ref) {
    if (!compiled.has(ref)) {
      compiled.add(ref);
      const symbol = element("g", { id: prefix + ref });
      symbol.append(...libraryEntries.get(ref).map(shape));
      defs.append(symbol);
    }
    return element("use", { href: "#" + prefix + ref });
  }
  function shape({ shape: type, ...s }) {
    let body;
    if (type === "use") body = part(s.ref);
    else if (type === "block") {
      const [w, d, h] = s.size;
      const [top, left, right] = s.faces.map(fill);
      const q = (u, v, z) => [(u - v) * 0.88, (u + v) * 0.43 - z];
      const a = q(-w / 2, -d / 2, h);
      const b = q(w / 2, -d / 2, h);
      const c = q(w / 2, d / 2, h);
      const e = q(-w / 2, d / 2, h);
      const b0 = q(w / 2, -d / 2, 0);
      const c0 = q(w / 2, d / 2, 0);
      const e0 = q(-w / 2, d / 2, 0);
      body = element("g");
      for (const [points, color] of [
        [[e, c, c0, e0], left],
        [[b, c, c0, b0], right],
        [[a, b, c, e], top],
      ])
        body.append(
          element("polygon", { points: points.map(p).join(" "), fill: color }),
        );
    } else {
      const attrs = { fill: fill(s.fill) };
      if (s.stroke)
        Object.assign(attrs, {
          stroke: fill(s.stroke),
          "stroke-width": s.weight ?? 1,
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
        });
      body =
        type === "ellipse"
          ? element("ellipse", { ...attrs, rx: s.rx, ry: s.ry })
          : element("path", {
              ...attrs,
              d: s.d.map((step) => step.join(" ")).join(" "),
            });
    }
    if (!s.xy && !s.rotate && !s.scale && s.opacity === undefined) return body;
    const group = element("g", {
      transform: `translate(${p(s.xy ?? [0, 0])}) rotate(${s.rotate ?? 0}) scale(${s.scale ?? 1})`,
      opacity: s.opacity,
    });
    group.append(body);
    return group;
  }
  return { element, part };
}

function furniture(place) {
  if (
    !place.layout ||
    place.sceneObjects?.every(
      (object) => Number.isFinite(object.x) && object.base,
    )
  )
    return place.sceneObjects ?? [];
  const type = place.layout.sceneId;
  const ids = place.residentIds ?? [];
  const templates =
    type === "hall"
      ? ids.length
        ? Array.from({ length: Math.ceil(ids.length / 3) }, (_, i) =>
            createTemplate("hall", ids.length, i + 1, ids),
          )
        : [createTemplate("hall", 0)]
      : [createTemplate(type)];
  const objects = templates.flatMap((template) =>
    resolveScene(place.layout, template, catalog),
  );
  const descriptions = new Map(
    (place.sceneObjects ?? []).map((object) => [
      object.instanceId ?? object.id,
      object,
    ]),
  );
  return [
    ...new Map(
      objects.map((object) => [
        object.id,
        {
          ...object,
          name: descriptions.get(object.id)?.name,
        },
      ]),
    ).values(),
  ];
}

function furnitureStyle(kind, id, asset, hallIndex, hallCount) {
  const styles = Object.hasOwn(roomFurniture, kind)
    ? roomFurniture[kind]
    : null;
  const fixed = styles && Object.hasOwn(styles, id) ? styles[id] : undefined;
  if (fixed) {
    const variants = {
      "desk-simple": "light-desk",
      "shelf-wide": "open-shelf",
      "plant-tall": "tall-plant",
      "curtains-short": "short-curtains",
    };
    return [
      fixed[0],
      fixed[1],
      fixed[2],
      variants[asset] ?? fixed[3],
      fixed[4],
    ];
  }
  if (kind !== "hall") return undefined;
  if (id === "plant")
    return [
      0.6,
      4.0,
      1.05,
      asset === "plant-tall" ? "tall-plant" : "planter-box",
    ];
  if (id.startsWith("door-") || id.startsWith("sign-")) {
    const t = hallCount > 1 ? hallIndex / (hallCount - 1) : 0.5;
    const [u, v] =
      t < 0.5 ? [0.55, 4.8 - 8.5 * t] : [0.55 + 8.5 * (t - 0.5), 0.55];
    const door = id.startsWith("door-");
    const scale = Math.min(1.12, 5 / Math.max(1, hallCount));
    return [
      u,
      v,
      door ? scale : scale * 0.56,
      door ? "star-gate" : "nameplate",
      "room:" + id.slice(5),
    ];
  }
}

/** Render the audience-filtered read model as an SVG document element. */
export function renderAstralScene(
  place,
  { document = globalThis.document, preview = false, onActivate } = {},
) {
  const root = document.createElementNS(svgNamespace, "svg");
  root.setAttribute("class", "astral-scene");
  root.setAttribute("viewBox", viewBox);
  root.setAttribute(
    "role",
    preview ? "presentation" : onActivate ? "group" : "img",
  );
  if (preview) root.setAttribute("aria-hidden", "true");
  const kind = place.kind ?? place.id;
  const titleText = place.name ?? place.label ?? "";
  if (!preview) root.setAttribute("aria-label", titleText);
  const blueprint =
    place.blueprint == null ? null : validateAstralBlueprint(place.blueprint);
  const island = kind === "island" && !blueprint ? islandStyle(place.id) : null;
  const palette = {
    ...defaultPalette,
    fabric: kind === "living" ? "#778d6d" : "#8a9876",
    ...(kind === "room" ? ownerPalettes[place.ownerArt] : null),
    ...(kind === "study" && {
      fabric: "#7d6787",
      wall: "#cfc1ba",
      paper: "#f2dfb6",
    }),
    ...roomPalettes[place.layout?.palette],
    ...island?.colors,
    ...blueprint?.palette,
  };
  const entries = new Map([
    ...Object.entries(library),
    ...(blueprint?.definitions ?? []).map(({ id, parts }) => [id, parts]),
  ]);
  const defs = document.createElementNS(svgNamespace, "defs");
  root.append(defs);
  const { element, part } = sceneFactory(
    document,
    "astral-" + ++sceneNumber + "-",
    palette,
    defs,
    entries,
  );
  const title = element("title");
  title.textContent = titleText;
  root.prepend(title);
  const surface =
    blueprint?.base ??
    island?.surface ??
    (kind === "garden"
      ? "field-island"
      : kind === "hall"
        ? "hall-deck"
        : interiors.has(kind)
          ? "room-shell"
          : "meadow");
  root.append(part(surface));
  const layers = [];
  const anchors = new Map(
    (blueprint?.anchors ?? []).map((anchor) => [anchor.slot, anchor]),
  );
  function makeLayer(
    {
      id,
      name,
      at,
      scale = 1,
      flip = false,
      floor = false,
      elevation = 0,
      order = 0,
      attributes = {},
      action,
    },
    ...parts
  ) {
    const [x, y] = project(at);
    const node = element("g", {
      "data-instance": id,
      ...attributes,
      transform: `translate(${p([x, y - elevation])}) scale(${flip ? -scale : scale} ${scale})`,
    });
    if (name && !preview) {
      const label = element("title");
      label.textContent = name;
      node.append(label);
    }
    node.append(...parts.filter(Boolean));
    if (!preview && onActivate && action) {
      node.setAttribute("role", "button");
      node.setAttribute("tabindex", "0");
      node.setAttribute("aria-label", name || action);
      node.addEventListener("click", () => onActivate(action, { id, name }));
      node.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onActivate(action, { id, name });
        }
      });
    }
    return { group: node, floor: Number(!floor), depth: y + order * 0.5 };
  }
  const placeNode = (...args) => layers.push(makeLayer(...args));
  const addPart = (object, ...details) =>
    placeNode(
      {
        ...object,
        floor: object.layer === "floor" || object.ref === "round-rug",
        attributes: { "data-ref": object.ref },
      },
      part(object.ref),
      ...details,
    );
  if (blueprint) blueprint.objects.forEach(addPart);
  else if (island) island.decorations.forEach(addPart);
  else if (kind === "garden" || (!interiors.has(kind) && kind !== "hall"))
    gardenDecorations.forEach(addPart);

  if (kind === "study")
    addPart({
      id: "living-entry",
      name: "回公共客厅",
      ref: "star-gate",
      at: [5.25, 3.65],
      scale: 0.9,
      action: "living",
    });
  const actualFurniture = furniture(place);
  const hallIds = actualFurniture
    .map(({ instanceId, id }) => instanceId ?? id)
    .filter((id) => id.startsWith("door-"))
    .map((id) => id.slice(5));
  for (const object of actualFurniture) {
    if (object.hidden) continue;
    const id = object.instanceId ?? object.id;
    const style = furnitureStyle(
      kind,
      id,
      object.asset,
      hallIds.indexOf(id.slice(5)),
      hallIds.length,
    );
    if (!style) continue;
    const [u, v, scale, ref, action] = style;
    const dx =
      finite(object.x, 0) - finite(object.base?.x, finite(object.x, 0));
    const dy =
      finite(object.y, 0) - finite(object.base?.y, finite(object.y, 0));
    const ratio =
      object.base?.w > 0 ? finite(object.w, object.base.w) / object.base.w : 1;
    const elevation =
      id === "nameplate" || id.startsWith("sign-")
        ? 27
        : ["card", "guide", "lamp", "manuscript"].includes(id) &&
            ref !== "standing-lamp"
          ? 14
          : ["window", "curtains", "art", "envelope"].includes(id)
            ? 17
            : 0;
    let nameplateText;
    if (kind === "room" && id === "nameplate" && place.roomTagline) {
      nameplateText = element("text", {
        x: 0,
        y: 7,
        "text-anchor": "middle",
        fill: palette.ink,
        "font-size": 3.6,
        "font-family": "sans-serif",
        textLength: Array.from(place.roomTagline).length > 5 ? 17 : undefined,
        lengthAdjust: "spacingAndGlyphs",
        transform: object.flip ? "scale(-1 1) skewY(-24)" : "skewY(24)",
      });
      nameplateText.textContent = place.roomTagline;
    }
    addPart(
      {
        id,
        ref,
        action,
        scale: scale * ratio,
        elevation,
        flip: object.flip,
        name: object.name ?? catalog[object.asset]?.name ?? id,
        at: [u + dx * 0.06 + dy * 0.035, v - dx * 0.06 + dy * 0.035],
        order: finite(object.z, 0),
      },
      nameplateText,
    );
  }

  if (kind === "garden") {
    const plots = place.plots ?? place.garden?.plots ?? [];
    const plotById = new Map(plots.map((plot) => [Number(plot.id), plot]));
    for (let i = 0; i < 9; i++) {
      const id = i + 1;
      const plot = plotById.get(id);
      const plant = plot?.plant;
      const slot = "plot." + id;
      const anchor = anchors.get(slot);
      const cropId = plant?.cropId;
      const art = plant && gardenPlantArt(plant);
      const parts = [part(anchor?.ref ?? "bed-soil")];
      if (art) {
        const tint = plotTints[art.soil];
        if (tint && !anchor?.ref)
          parts.push(
            element("ellipse", {
              cx: 0,
              cy: -5,
              rx: 8,
              ry: 3,
              fill: tint,
              "fill-opacity": 0.48,
            }),
          );
        const skin =
          blueprint?.skins && Object.hasOwn(blueprint.skins, cropId)
            ? blueprint.skins[cropId]
            : undefined;
        if (skin) parts.push(part(skin));
        else {
          const { size } = art;
          parts.push(
            element("image", {
              href: gardenArtUrl(art.file),
              x: -size / 2,
              y: 1 - size,
              width: size,
              height: size,
            }),
          );
        }
      }
      if (plot?.sheltered) parts.push(part("field-shelter"));
      const description = art
        ? [art.label.name, art.label.stage, art.label.moisture]
            .filter(Boolean)
            .join(" · ")
        : plot
          ? "空地"
          : "暂无记录";
      placeNode(
        {
          id: slot,
          action: plot ? "plot:" + id : undefined,
          at: anchor?.at ?? [
            1.62 + (i % 3) * 1.17,
            1.68 + Math.floor(i / 3) * 1.17,
          ],
          name: `第 ${id} 块地 · ${description}`,
          attributes: {
            "data-plot": id,
            "data-crop": cropId,
            "data-stage": plant ? plant.stage : plot ? "empty" : "unavailable",
            "data-soil": art?.soil,
            "data-sheltered": plot?.sheltered ? "true" : undefined,
          },
        },
        ...parts,
      );
    }
  }

  const facilities = place.facilities ?? [];
  for (const [index, facility] of facilities.entries()) {
    const type = facility.kind ?? facility.id;
    const key =
      type === "crafting" || type === "craft-table" || type === "craft-facility"
        ? "craft"
        : type === "birdbath" || type === "bird_bath"
          ? "bath"
          : type;
    const anchor =
      anchors.get("facility." + facility.id) ??
      anchors.get("facility." + type) ??
      anchors.get("facility." + key);
    const skin =
      blueprint?.skins && Object.hasOwn(blueprint.skins, type)
        ? blueprint.skins[type]
        : undefined;
    const ref =
      anchor?.ref ??
      skin ??
      (Object.hasOwn(facilityArt, type) ? facilityArt[type] : "world-prop");
    const at = anchor?.at ??
      facility.at ??
      facilityAnchors[facility.id] ??
      facilityAnchors[key] ?? [
        1 + (index % 4) * 1.35,
        5.2 - (Math.floor(index / 4) % 3) * 1.45,
      ];
    placeNode(
      {
        id: facility.id,
        action: "facility:" + key,
        name: facility.label ?? facility.name ?? type,
        at,
        attributes: { "data-facility": type },
      },
      part(ref),
    );
  }
  function residentLayers(residents, previous = new Map()) {
    return new Map(
      residents.map((resident, index) => {
        const slot = "visitor." + (index + 1);
        const at = resident.at ??
          anchors.get(slot)?.at ??
          (kind === "garden" ? gardenResidents : roomResidents)[index] ?? [
            1.0 + ((index - 2) % 4) * 1.4,
            5.5 - (Math.floor((index - 2) / 4) % 3) * 1.4,
          ];
        const signature = JSON.stringify([resident.name, resident.art]);
        const position = at.join(",");
        const previousLayer = previous.get(resident.id);
        if (previousLayer?.signature === signature) {
          if (previousLayer.slot !== slot)
            previousLayer.group.setAttribute("data-instance", slot);
          if (previousLayer.position !== position) {
            const [x, y] = project(at);
            previousLayer.group.setAttribute(
              "transform",
              `translate(${p([x, y])}) scale(1 1)`,
            );
            previousLayer.depth = y;
          }
          return [resident.id, { ...previousLayer, slot, position }];
        }
        const layer = makeLayer(
          {
            id: slot,
            action: resident.id ? "resident:" + resident.id : undefined,
            name: resident.name,
            at,
            attributes: { "data-resident-id": resident.id },
          },
          renderAstralResident(resident, { document, preview }),
        );
        return [
          resident.id,
          { ...layer, resident: true, slot, position, signature },
        ];
      }),
    );
  }

  function ordered(residents) {
    return [...layers, ...residents.values()].sort(
      (a, b) => a.floor - b.floor || a.depth - b.depth,
    );
  }

  let people = residentLayers(place.residents ?? []);
  root.append(...ordered(people).map(({ group }) => group));
  residenceUpdates.set(root, (residents) => {
    const focused = document.activeElement;
    const next = residentLayers(residents, people);
    for (const [id, { group }] of people) {
      if (next.get(id)?.group !== group) group.remove();
    }
    people = next;
    let before = null;
    for (const { group, resident } of ordered(people).reverse()) {
      if (
        resident &&
        (group.parentNode !== root || group.nextSibling !== before)
      )
        root.insertBefore(group, before);
      before = group;
    }
    if (focused !== document.activeElement && root.contains(focused))
      focused.focus({ preventScroll: true });
  });
  return root;
}
