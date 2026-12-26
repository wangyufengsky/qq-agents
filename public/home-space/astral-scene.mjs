import { catalog } from "../home-preview/catalog.mjs";
import { resolveScene } from "../home-preview/scene.mjs";
import { createTemplate } from "../home-preview/templates.mjs";
import { palette as defaultPalette, library } from "./astral-art.mjs";
import {
  areaKind,
  areaFurniture,
  facilityDefinition,
  findArea,
  selectedRoomPalette,
  worldFloorPlacement,
  worldFurnitureElevation,
} from "./area-kinds.mjs";
import {
  astralGradientTokens,
  astralPatternSpecs,
  validateAstralBlueprint,
} from "./astral-blueprint.mjs";
import {
  astralWallPlane,
  projectAstralWall,
  renderAstralPattern,
} from "./astral-patterns.mjs";
import { resolveRoomBlueprint } from "./room-presets.mjs";
import { renderAstralResident } from "./astral-pet.mjs";
import { pixelHeight, pixelWidth } from "./astral-tiles.mjs";
import {
  renderAstralPixelScene,
  showAstralPixelBubble,
  updateAstralPixelActivity,
  updateAstralPixelResidents,
} from "./astral-pixel-scene.mjs";

export {
  astralPixelReady,
  bindAstralPixelScene,
} from "./astral-pixel-scene.mjs";

const svgNamespace = "http://www.w3.org/2000/svg";
let sceneNumber = 0;
const residenceUpdates = new WeakMap();
const sprites = new WeakMap();
const plotTints = { low: "#d1a361", saturated: "#75b0c5" };
const plotBadgeColors = {
  缺水: "#963e2d",
  可收成: "#385638",
  有便签: "#65517c",
};

export function updateAstralSceneResidents(scene, residents) {
  if (scene.classList.contains("astral-pixel-scene"))
    return updateAstralPixelResidents(scene, residents);
  residenceUpdates.get(scene)(residents);
}
export function updateAstralSceneActivity(scene, place) {
  if (scene.classList.contains("astral-pixel-scene"))
    updateAstralPixelActivity(scene, place);
  else scene.querySelector("[data-astral-npcs]")?.updateNpcs(place.npcs ?? []);
}
export function showAstralSceneBubble(
  scene,
  actorKey,
  text,
  kind = "npc",
  speaker,
) {
  if (scene?.classList.contains("astral-pixel-scene"))
    showAstralPixelBubble(scene, actorKey, text, kind, speaker);
}
const viewBox = "-175 -154 350 266";
const p = (values) => values.map((value) => Number(value.toFixed(2))).join(" ");
const project = ([u, v]) => [(u - v) * 24, (u + v - 6) * 11.6];

function svgElement(document) {
  return (tag, attributes = {}) => {
    const node = document.createElementNS(svgNamespace, tag);
    for (const [key, value] of Object.entries(attributes)) {
      if (value !== undefined) node.setAttribute(key, String(value));
    }
    return node;
  };
}

function paletteVariable(color) {
  return color.startsWith("$") ? `var(--astral-${color.slice(1)})` : color;
}

function partRenderer({
  element,
  prefix,
  defs,
  paint,
  shapes,
  sharedPart,
  custom,
}) {
  const compiled = new Set();
  function part(ref) {
    if (sharedPart && !custom.has(ref) && Object.hasOwn(library, ref))
      return sharedPart(ref);
    if (!compiled.has(ref)) {
      compiled.add(ref);
      const symbol = element("g", { id: prefix + ref });
      symbol.append(...shapes(ref).map(shape));
      defs.append(symbol);
    }
    return element("use", { href: "#" + prefix + ref });
  }
  function shape({ shape: type, ...s }) {
    let body;
    if (type === "use") body = part(s.ref);
    else if (type === "block") {
      const [w, d, h] = s.size;
      const [top, left, right] = s.faces.map(paint);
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
          element("polygon", { points: points.map(p).join(" "), ...color }),
        );
    } else {
      const attrs = paint(s.fill);
      if (s.stroke)
        Object.assign(attrs, {
          stroke: paint(s.stroke).fill,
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
  return part;
}

function sceneDefinitions(element, defs, prefix) {
  const clip = (surface, points) => {
    const id = prefix + "clip:" + surface;
    const node = element("clipPath", { id });
    node.append(element("polygon", { points: points.map(p).join(" ") }));
    defs.append(node);
    return `url(#${id})`;
  };
  const clips = Object.fromEntries(
    Object.entries(astralWallPlane).map(([surface, plane]) => [
      surface,
      clip(
        surface,
        [
          [0, 0],
          [1, 0],
          [1, 46],
          [0, 46],
        ].map((at) => projectAstralWall(plane, at)),
      ),
    ]),
  );
  // These vertices follow the top face of the room's deck artwork.
  clips.floor = clip("floor", [
    [0, -76.1],
    [149.6, -3],
    [0, 70.1],
    [-149.6, -3],
  ]);
  const gradientId = prefix + "gradient:window-light";
  const gradient = element("linearGradient", {
    id: gradientId,
    x1: "50%",
    y1: "0%",
    x2: "50%",
    y2: "100%",
  });
  gradient.append(
    element("stop", { offset: "0%", "stop-opacity": 0.72 }),
    element("stop", { offset: "100%", "stop-opacity": 0 }),
  );
  // The alpha ramp is shared. Each painted path still uses its room's colors.
  const maskId = prefix + "mask:window-light";
  const mask = element("mask", {
    id: maskId,
    maskContentUnits: "objectBoundingBox",
    "mask-type": "alpha",
  });
  mask.append(
    element("rect", { width: 1, height: 1, fill: `url(#${gradientId})` }),
  );
  defs.append(gradient, mask);
  return { clips, mask: `url(#${maskId})` };
}

function librarySprite(document, element) {
  if (!sprites.has(document)) {
    const svg = element("svg", {
      class: "astral-library",
      width: 0,
      height: 0,
      "aria-hidden": "true",
      focusable: "false",
    });
    const defs = element("defs");
    svg.append(defs);
    document.body.prepend(svg);
    const part = partRenderer({
      element,
      prefix: "astral-shared-",
      defs,
      paint: (color) => ({ fill: paletteVariable(color) }),
      shapes: (ref) => library[ref],
    });
    sprites.set(document, {
      part,
      ...sceneDefinitions(element, defs, "astral-shared-"),
    });
  }
  return sprites.get(document);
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
  const capacity = areaKind(type).route.layout?.residentsPerPage;
  const templates = capacity
    ? Array.from(
        { length: Math.max(1, Math.ceil(ids.length / capacity)) },
        (_, i) => createTemplate(type, ids.length, i + 1, ids),
      )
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

function sceneAppearance(place, area) {
  const saved =
    place.blueprint == null || place.blueprint.grid
      ? null
      : validateAstralBlueprint(place.blueprint);
  const blueprint = resolveRoomBlueprint(saved, area.presets?.[place.ownerArt]);
  const appearance = blueprint ? undefined : area.appearance?.(place.id);
  const selectedColors =
    area.route.ownedRoom && selectedRoomPalette(place.layout);
  const completeBlueprint = saved && saved.preset === undefined;
  const colors = {
    ...defaultPalette,
    ...area.palette(place),
    ...appearance?.colors,
    ...(completeBlueprint
      ? { ...selectedColors, ...blueprint.palette }
      : { ...blueprint?.palette, ...selectedColors }),
  };
  return { blueprint, appearance, colors };
}

export function renderAstralFurnitureThumbnail(
  place,
  id,
  asset,
  layout,
  document = globalThis.document,
) {
  const element = svgElement(document);
  const { kind } = place;
  const area = areaKind(kind);
  const [, , , base] = areaFurniture(kind, id, asset, 0, 1);
  const { blueprint, colors } = sceneAppearance({ ...place, layout }, area);
  const sprite = librarySprite(document, element);
  const root = element("svg", {
    class: "astral-furniture-thumbnail",
    viewBox: "-35 -51 70 60",
    "aria-hidden": "true",
  });
  for (const [name, color] of Object.entries(colors))
    root.style.setProperty("--astral-" + name, color);
  const ref = Object.hasOwn(blueprint?.skins ?? {}, id)
    ? blueprint.skins[id]
    : base;
  const custom = new Map(
    (blueprint?.definitions ?? []).map(({ id, parts }) => [id, parts]),
  );
  if (custom.has(ref)) {
    const defs = element("defs");
    const part = partRenderer({
      element,
      prefix: "astral-thumbnail-" + ++sceneNumber + "-",
      defs,
      custom,
      sharedPart: sprite.part,
      paint: (color) => ({ fill: paletteVariable(color) }),
      shapes: (id) => custom.get(id) ?? library[id],
    });
    root.append(defs, part(ref));
  } else root.append(sprite.part(ref));
  return root;
}

/** Render the audience-filtered read model. */
export function renderAstralScene(
  place,
  {
    document = globalThis.document,
    preview = false,
    shared = false,
    gardenArt,
    onActivate,
    pixelPhase,
    pixelScale,
  } = {},
) {
  const pixel = place.blueprint?.grid
    ? renderAstralPixelScene(place, validateAstralBlueprint(place.blueprint), {
        document,
        preview,
        onActivate,
        pixelPhase,
        pixelScale,
      })
    : undefined;
  if (pixel && !place.facilities?.length) return pixel;
  const element = svgElement(document);
  const root = element("svg");
  root.setAttribute(
    "class",
    pixel ? "astral-pixel-facilities" : "astral-scene",
  );
  root.setAttribute(
    "viewBox",
    pixel ? `0 0 ${pixelWidth} ${pixelHeight}` : viewBox,
  );
  root.setAttribute(
    "role",
    preview ? "presentation" : onActivate ? "group" : "img",
  );
  if (preview) root.setAttribute("aria-hidden", "true");
  const kind = place.kind ?? place.id;
  const area = areaKind(kind);
  const titleText = findArea(kind) ? (place.name ?? area.label) : area.label;
  if (!preview) root.setAttribute("aria-label", titleText);
  const { blueprint, appearance, colors } = sceneAppearance(place, area);
  // Scene exports retain their own definitions and concrete palette values.
  const paletteColor = shared
    ? paletteVariable
    : (color) => (color.startsWith("$") ? colors[color.slice(1)] : color);
  if (shared) {
    for (const [name, color] of Object.entries(colors))
      root.style.setProperty("--astral-" + name, color);
  }
  const custom = new Map(
    (blueprint?.definitions ?? []).map(({ id, parts }) => [id, parts]),
  );
  const defs = element("defs");
  if (!shared || custom.size > 0) root.append(defs);
  const prefix = "astral-" + ++sceneNumber + "-";
  const sprite = shared ? librarySprite(document, element) : undefined;
  const definitions = sprite ?? sceneDefinitions(element, defs, prefix);
  const hasGradient = (color) =>
    astralGradientTokens.has(color) && !Object.hasOwn(colors, color.slice(1));
  const gradientStart = (color) =>
    paletteColor(color === "$glow-warm" ? "$gold" : "$glass");
  function patternPaint(color) {
    return hasGradient(color)
      ? { fill: gradientStart(color), mask: definitions.mask }
      : { fill: paletteColor(color) };
  }
  const customGradients = new Map();
  function shapePaint(color) {
    if (!hasGradient(color)) return { fill: paletteColor(color) };
    // Authored v1 art uses a two-color paint server, even when room decals share an alpha mask.
    if (!customGradients.has(color)) {
      const id = prefix + "gradient:" + color.slice(1);
      const gradient = element("linearGradient", {
        id,
        x1: "50%",
        y1: "0%",
        x2: "50%",
        y2: "100%",
      });
      gradient.append(
        element("stop", {
          offset: "0%",
          "stop-color": gradientStart(color),
          "stop-opacity": 0.72,
        }),
        element("stop", {
          offset: "100%",
          "stop-color": paletteColor("$paper"),
          "stop-opacity": 0,
        }),
      );
      defs.append(gradient);
      customGradients.set(color, `url(#${id})`);
    }
    return { fill: customGradients.get(color) };
  }
  const fill = (color) => paletteColor(color);
  const part = partRenderer({
    element,
    prefix,
    defs,
    paint: shapePaint,
    shapes: (ref) => custom.get(ref) ?? library[ref],
    sharedPart: sprite?.part,
    custom,
  });
  const title = element("title");
  title.textContent = titleText;
  root.prepend(title);
  if (!pixel)
    root.append(part(blueprint?.base ?? appearance?.surface ?? area.surface));
  const layers = [];
  const anchors = new Map(
    (blueprint?.anchors ?? []).map((anchor) => [anchor.slot, anchor]),
  );
  function makeLayer(
    {
      id,
      name,
      tagline,
      nameplateBody,
      at,
      screenAt,
      surface,
      scale = 1,
      flip = false,
      floor = false,
      onFloorPlane = false,
      elevation = 0,
      order = 0,
      attributes = {},
      action,
    },
    ...parts
  ) {
    const wall = astralWallPlane[surface];
    const [x, y] =
      screenAt ?? (wall ? projectAstralWall(wall, at) : project(at));
    const along = flip ? -scale : scale;
    const transform = wall
      ? `matrix(${[
          wall.direction * along,
          (wall.rise / wall.span) * along,
          0,
          scale,
          x,
          y,
        ]
          .map((value) => Number(value.toFixed(5)))
          .join(" ")})`
      : onFloorPlane
        ? `matrix(${0.88 * along} ${0.43 * along} ${-0.88 * scale} ${0.43 * scale} ${p([x, y])})`
        : `translate(${p([x, y - elevation])}) scale(${along} ${scale})`;
    const node = element("g", {
      "data-instance": id,
      ...attributes,
      transform,
    });
    if ((name || tagline) && !preview) {
      const label = element("title", {
        "data-astral-tagline": tagline ? "" : undefined,
        "data-astral-nameplate": nameplateBody ? "" : undefined,
      });
      label.textContent = nameplateBody || name;
      node.append(label);
    }
    node.append(...parts.filter(Boolean));
    if (!preview && onActivate && action) {
      node.setAttribute("role", "button");
      node.setAttribute("tabindex", "0");
      node.setAttribute(
        "aria-label",
        tagline ? name + " · " + tagline : name || action,
      );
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
  if (pixel) {
    addFacilities();
    root.append(...layers.map(({ group }) => group));
    pixel.append(root);
    return pixel;
  }
  const wallGroups = new Map();
  function drawOnWall(surface, group) {
    if (!wallGroups.has(surface)) {
      const wall = element("g", { "clip-path": definitions.clips[surface] });
      wallGroups.set(surface, wall);
      root.append(wall);
    }
    wallGroups.get(surface).append(group);
  }
  function addPart(object, ...details) {
    const { ref, surface, params } = object;
    const wall = astralWallPlane[surface];
    const pattern = Object.hasOwn(astralPatternSpecs, ref) && !custom.has(ref);
    const { floor, onFloorPlane } = worldFloorPlacement(
      ref,
      object.layer,
      pattern,
      Boolean(wall),
    );
    const layer = makeLayer(
      {
        ...object,
        floor,
        onFloorPlane,
        attributes: { "data-ref": ref, "data-surface": surface },
      },
      pattern
        ? renderAstralPattern(
            element,
            patternPaint,
            ref,
            params,
            !wall,
            onFloorPlane,
          )
        : part(ref),
      ...details,
    );
    if (wall) drawOnWall(surface, layer.group);
    else {
      if (onFloorPlane) {
        const clipped = element("g", { "clip-path": definitions.clips.floor });
        clipped.append(layer.group);
        layer.group = clipped;
      }
      layers.push(layer);
    }
  }
  for (const object of blueprint?.objects ??
    appearance?.decorations ??
    area.decorations.base)
    addPart(object);
  for (const object of area.decorations.always) addPart(object);
  const actualFurniture = furniture(place);
  const hallIds = actualFurniture
    .map(({ instanceId, id }) => instanceId ?? id)
    .filter((id) => id.startsWith("door-"))
    .map((id) => id.slice(5));
  const { ownerName, roomNameplates } = place;
  for (const object of actualFurniture) {
    if (object.hidden) continue;
    const id = object.instanceId ?? object.id;
    const style = areaFurniture(
      kind,
      id,
      object.asset,
      hallIds.indexOf(id.slice(5)),
      hallIds.length,
    );
    if (!style) continue;
    const [u, v, scale, baseRef, action] = style;
    const ref =
      blueprint?.skins && Object.hasOwn(blueprint.skins, id)
        ? blueprint.skins[id]
        : baseRef;
    const dx = object.x - object.base.x;
    const dy = object.y - object.base.y;
    const ratio = object.w / object.base.w;
    const hallOwnerId =
      id.startsWith("door-") || id.startsWith("sign-")
        ? id.slice(5)
        : undefined;
    const hallOwner =
      roomNameplates &&
      hallOwnerId &&
      Object.hasOwn(roomNameplates, hallOwnerId)
        ? roomNameplates[hallOwnerId]
        : undefined;
    const roomNameplate = area.decorations.tagline && id === "nameplate";
    const hallNameplate = hallOwner && id.startsWith("sign-");
    const tagline = roomNameplate
      ? place.roomTagline
      : hallNameplate
        ? hallOwner.tagline
        : undefined;
    const nameplateBody =
      tagline ||
      (roomNameplate ? ownerName : hallNameplate ? hallOwner.name : undefined);
    let nameplateText;
    // Shared previews can outlive a publication revision.
    if (nameplateBody && !(preview && shared)) {
      nameplateText = element("text", {
        x: 0,
        y: 7,
        "text-anchor": "middle",
        fill: fill("$ink"),
        "font-size": 3.6,
        "font-family": "sans-serif",
        textLength: Array.from(nameplateBody).length > 5 ? 17 : undefined,
        lengthAdjust: "spacingAndGlyphs",
        transform: object.flip ? "scale(-1 1) skewY(-24)" : "skewY(24)",
      });
      nameplateText.textContent = nameplateBody;
    }
    addPart(
      {
        id,
        ref,
        action,
        scale: scale * ratio,
        elevation: worldFurnitureElevation(id, baseRef),
        flip: object.flip,
        tagline,
        nameplateBody,
        name:
          hallOwner?.name ?? object.name ?? catalog[object.asset]?.name ?? id,
        at: [u + dx * 0.06 + dy * 0.035, v - dx * 0.06 + dy * 0.035],
        order: object.z,
      },
      nameplateText,
    );
  }

  if (area.panels.plots) {
    const plots = place.plots ?? place.garden?.plots ?? [];
    const columns = Math.ceil(Math.sqrt(plots.length));
    const rows = Math.ceil(plots.length / columns);
    const step = Math.min(1.17, 2.34 / Math.max(1, columns - 1, rows - 1));
    for (const [index, plot] of plots.entries()) {
      const id = plot.id;
      const plant = plot.plant;
      const slot = "plot." + id;
      const anchor = anchors.get(slot);
      const cropId = plant?.cropId;
      const art = plant && gardenArt?.gardenPlantArt(plant);
      const parts = [part(anchor?.ref ?? "bed-soil")];
      if (plant) {
        const tint = plotTints[plant.soil];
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
        else if (art) {
          const { size } = art;
          parts.push(
            element("image", {
              href: gardenArt.gardenArtUrl(art.file),
              x: -size / 2,
              y: 1 - size,
              width: size,
              height: size,
            }),
          );
        } else parts.push(part("sprout"));
      }
      if (plot.sheltered) parts.push(part("field-shelter"));
      const description = art
        ? [art.label.name, art.label.stage, art.label.moisture]
        : [plant?.name ?? "空地"];
      if (!preview && gardenArt) {
        const badges = [
          gardenArt.gardenPlotStatus(plant),
          plot.hasNote && "有便签",
        ].filter((label) => Object.hasOwn(plotBadgeColors, label));
        description.push(
          ...badges.filter((label) => !description.includes(label)),
        );
        for (const [index, label] of badges.entries()) {
          const x = 10;
          const y = -10 - index * 8;
          const badge = element("g", {
            "data-plot-badge": label,
            "aria-hidden": "true",
          });
          const width = label.length * 4.5 + 4;
          badge.append(
            element("rect", {
              x: x - width / 2,
              y: y - 5,
              width,
              height: 7,
              rx: 2,
              fill: plotBadgeColors[label],
            }),
          );
          const text = element("text", {
            x,
            y,
            fill: "#fff",
            "text-anchor": "middle",
            "font-size": 4.5,
          });
          text.textContent = label;
          badge.append(text);
          parts.push(badge);
        }
      }
      placeNode(
        {
          id: slot,
          action: "plot:" + id,
          at: anchor?.at ?? [
            2.79 + ((index % columns) - (columns - 1) / 2) * step,
            2.85 + (Math.floor(index / columns) - (rows - 1) / 2) * step,
          ],
          scale: anchor ? 1 : step / 1.17,
          name: `第 ${id} 块地 · ${description.filter(Boolean).join(" · ")}`,
          attributes: {
            "data-plot": id,
            "data-crop": cropId,
            "data-stage": plant ? plant.stage : "empty",
            "data-soil": plant?.soil,
            "data-sheltered": plot.sheltered ? "true" : undefined,
          },
        },
        ...parts,
      );
    }
  }

  function addFacilities() {
    for (const [index, facility] of (place.facilities ?? []).entries()) {
      const type = facility.kind ?? facility.id;
      const facilityStyle = facilityDefinition(type, facility.id);
      const key = facilityStyle.kind;
      const anchor =
        anchors.get("facility." + facility.id) ??
        anchors.get("facility." + type) ??
        anchors.get("facility." + key);
      const skin =
        blueprint?.skins && Object.hasOwn(blueprint.skins, type)
          ? blueprint.skins[type]
          : undefined;
      const ref = anchor?.ref ?? skin ?? facilityStyle.ref;
      const at = anchor?.at ??
        facility.at ??
        facilityStyle.at ?? [
          1 + (index % 4) * 1.35,
          5.2 - (Math.floor(index / 4) % 3) * 1.45,
        ];
      placeNode(
        {
          id: facility.id,
          action: "facility:" + key,
          name: facility.label ?? facility.name ?? facilityStyle.label,
          at,
          ...(pixel && {
            screenAt: [24 + (index % 7) * 42, 181 - Math.floor(index / 7) * 29],
            scale: 0.55,
          }),
          attributes: { "data-facility": type },
        },
        part(ref),
      );
    }
  }
  addFacilities();
  function residentLayers(residents, previous = new Map()) {
    const additional = residents.length - area.residentSlots.length;
    const columns = Math.ceil(Math.sqrt(Math.max(1, additional)));
    const rows = Math.ceil(additional / columns);
    return new Map(
      residents.map((resident, index) => {
        const slot = "visitor." + (index + 1);
        const at = resident.at ??
          anchors.get(slot)?.at ??
          area.residentSlots[index] ?? [
            0.85 +
              ((((index - area.residentSlots.length) % columns) + 0.5) /
                columns) *
                4.5,
            4.55 +
              ((Math.floor((index - area.residentSlots.length) / columns) +
                0.5) /
                rows) *
                1.0,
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
  if (kind === "garden" && !pixel) {
    const group = element("g", { "data-astral-npcs": "" });
    group.updateNpcs = (npcs) =>
      group.replaceChildren(
        ...npcs.map((npc, i) => {
          const [x, y] = project([4.9, 2.9 + i * 0.65]);
          const node = element("g", {
            transform: "translate(" + x + " " + y + ")",
            ...(onActivate &&
              !preview && {
                role: "button",
                tabindex: "0",
                "aria-label": npc.label,
              }),
          });
          const title = element("title");
          title.textContent = npc.label;
          node.append(title);
          for (const { x, y, color } of npc.pixels ?? [])
            node.append(
              element("rect", {
                x: x - 8,
                y: y - 20,
                width: 1,
                height: 1,
                fill: color,
              }),
            );
          if (onActivate && !preview) {
            node.append(
              element("rect", {
                x: -12,
                y: -22,
                width: 24,
                height: 24,
                fill: "transparent",
              }),
            );
            node.onclick = () => onActivate("npc:" + npc.id);
            node.onkeydown = (event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                node.onclick();
              }
            };
          }
          return node;
        }),
      );
    group.updateNpcs(place.npcs ?? []);
    root.append(group);
  }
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
