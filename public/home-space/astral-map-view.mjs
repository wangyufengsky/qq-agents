import { tileSize } from "./astral-tiles.mjs";

export function mapRoute(route) {
  const kind = route?.kind ?? "legacy";
  return {
    kind,
    ferry: kind === "sea-route" && route.requiresBoat,
    ...(route?.openWhen &&
      (kind === "sea-route" || route.openWhen === "low-tide") && {
        openWhen: route.openWhen,
      }),
  };
}

const compass = {
  n: [0, -1],
  ne: [0.707, -0.707],
  e: [1, 0],
  se: [0.707, 0.707],
  s: [0, 1],
  sw: [-0.707, 0.707],
  w: [-1, 0],
  nw: [-0.707, -0.707],
};

export function reverseRouteMatches(route = {}, reverse = {}) {
  return (
    ["kind", "openWhen", "travelSeconds", "requiresBoat"].every(
      (key) => route[key] === reverse[key],
    ) &&
    route.fromAnchorId === reverse.toAnchorId &&
    route.toAnchorId === reverse.fromAnchorId &&
    route.fromPort === reverse.toPort &&
    route.toPort === reverse.fromPort
  );
}

export function pixelThumbnail(board) {
  if (!board?.grid) return undefined;
  const { rows, legend } = board.base;
  const pier = new Set();
  for (const {
    ref,
    at: [x, y],
  } of board.objects) {
    const prefab = board.definitions.find(({ id }) => ref === id);
    if (prefab?.placement === "pier")
      for (const {
        at: [dx, dy],
      } of prefab.parts)
        pier.add(`${x + dx},${y + dy}`);
  }
  let left = Infinity;
  let right = 0;
  let top = Infinity;
  let bottom = 0;
  const outline = [];
  for (const [y, row] of rows.entries()) {
    let start = -1;
    for (let x = 0; x <= row.length; x++) {
      const terrain = legend[row[x]];
      const coast =
        terrain &&
        (terrain.terrain !== "water" ||
          terrain.ref === "shore" ||
          pier.has(`${x},${y}`));
      if (coast && start < 0) start = x;
      if (coast || start < 0) continue;
      left = Math.min(left, start);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y + 1);
      outline.push(
        `M${start * tileSize} ${y * tileSize}h${(x - start) * tileSize}v${tileSize}H${start * tileSize}Z`,
      );
      start = -1;
    }
  }
  const scale = Math.min(
    206 / ((right - left) * tileSize),
    132 / ((bottom - top) * tileSize),
  );
  const dx = (-(left + right) * tileSize * scale) / 2;
  const dy = -12 - ((top + bottom) * tileSize * scale) / 2;
  return {
    clip: `path("${outline.join(" ")}")`,
    dx,
    dy,
    scale,
    point(at) {
      return {
        x: dx + (at[0] + 0.5) * tileSize * scale,
        y: dy + (at[1] + 0.5) * tileSize * scale,
      };
    },
    anchors: new Map(board.anchors.map(({ id, at }) => [id, at])),
    entry: board.access.entry,
  };
}

export function chartCurve(a, b, from, to, route = {}, locked) {
  const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const heading = [(b.x - a.x) / length, (b.y - a.y) / length];
  const endpoint = (center, thumbnail, id, port, fallback, tile) => {
    const at = tile ?? thumbnail?.anchors.get(id ?? thumbnail.entry);
    const offset = at && thumbnail?.point(at);
    const radius = offset && Math.hypot(offset.x, offset.y);
    const vector =
      compass[port] ??
      (radius > 25 ? [offset.x / radius, offset.y / radius] : fallback);
    return {
      x: center.x + (offset?.x ?? vector[0] * 65),
      y: center.y + (offset?.y ?? vector[1] * 47),
      vector,
    };
  };
  const start = endpoint(
    a,
    from,
    route.fromAnchorId,
    route.fromPort,
    heading,
    locked?.takeoff,
  );
  const end = endpoint(
    b,
    to,
    route.toAnchorId,
    route.toPort,
    heading.map((value) => -value),
    locked?.landing,
  );
  const bend = Math.min(100, length * 0.3);
  return `M${start.x} ${start.y} C${start.x + bend * start.vector[0]} ${start.y + bend * start.vector[1]},${end.x + bend * end.vector[0]} ${end.y + bend * end.vector[1]},${end.x} ${end.y}`;
}

export function macroGardenPlots(plots) {
  return plots?.map(({ id, sheltered, plant }) => ({
    id,
    sheltered,
    plant: plant && {
      cropId: plant.cropId,
      stage: plant.stage,
      soil: plant.soil,
    },
  }));
}

export function macroPreviewPlace(place, dayPhase) {
  // Keep the scene geometry from the authorized projection and omit live detail.
  const {
    kind,
    name,
    id,
    mapSlot,
    sceneObjects,
    facilities,
    layout,
    ownerAgentId,
    ownerArt,
    ownerName,
    marketActive,
    blueprint,
    growth,
    season,
    tide,
    sky,
    weather,
    litWindows,
  } = place;
  return {
    kind,
    name,
    id,
    dayPhase,
    mapSlot,
    sceneObjects,
    facilities,
    layout,
    ownerAgentId,
    ownerArt,
    ownerName,
    marketActive,
    ...(blueprint?.grid && {
      growth: growth?.map(({ kind, at }) => ({ kind, at })),
      season: season && { id: season.id },
      tide,
      sky,
      weather,
      litWindows,
    }),
    ...(kind === "garden" && { plots: macroGardenPlots(place.plots) }),
    ...(blueprint && {
      blueprint: {
        version: blueprint.version,
        ...(blueprint.base !== undefined && { base: blueprint.base }),
        palette: blueprint.palette,
        objects: blueprint.objects?.map(({ name, ...shape }) =>
          blueprint.grid ? shape : { ...shape, name: "摆件" },
        ),
        definitions: blueprint.definitions?.map(({ label, ...shape }) => shape),
        anchors: blueprint.anchors?.map(({ label, ...anchor }) => anchor),
        ...(blueprint.preset && { preset: blueprint.preset }),
        ...(blueprint.skins && { skins: blueprint.skins }),
        ...(blueprint.grid && {
          grid: blueprint.grid,
          tiles: blueprint.tiles,
          access: blueprint.access,
        }),
      },
    }),
  };
}
