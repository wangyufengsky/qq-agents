export const tileSize = 16;
export const tileColumns = 20;
export const tileRows = 12;
export const pixelWidth = tileColumns * tileSize;
export const pixelHeight = tileRows * tileSize;
export const pixelSymbols = "0123456789abcdefghijklmnopqrstuv";
export const astralContentIdPattern = /^[a-z][a-z0-9_-]{0,47}$/;
export const astralTerrainSymbolPattern = /^[a-z0-9~.,#=]$/;

export const astralAnchorKinds = /** @type {const} */ ([
  "entry",
  "pier",
  "door",
  "counter",
  "garden_exit",
  "point",
]);
/**
 * @typedef {{version:1,grid:{unit:"tile",size:16},
 * base:{legend:Record<string,{ref:string,terrain:"land"|"road"|"water"}>,rows:string[]},
 * palette:{id:string,hex:string}[], tiles:{id:string,frames:string[][],nightFrames?:string[][],frameMs?:number}[],
 * definitions:{id:string,label?:string,parts:{shape:"tile",ref:string,at:[number,number],layer?:"ground"|"standing"|"overhead"}[],
 * footprint?:[number,number][],placement?:"pier",lights?:{at:[number,number],radius:number,kind:"warm"|"star"}[]}[],
 * objects:{id:string,ref:string,at:[number,number],name?:string}[],
 * anchors:{id:string,at:[number,number],kind:(typeof astralAnchorKinds)[number],label?:string,required?:boolean}[],
 * access:{entry:string,cart?:{from:string,to:string,ref:string}}}} PixelRoomBlueprint
 */
const terrainKinds = ["land", "road", "water"];
const pointKey = ([x, y]) => x + "," + y;
const offset = ([x, y], [dx, dy]) => [x + dx, y + dy];
const inside = ([x, y]) => x >= 0 && y >= 0 && x < tileColumns && y < tileRows;
const isId = (value) =>
  typeof value === "string" && astralContentIdPattern.test(value);
const hasLabel = (value) =>
  typeof value === "string" && value.trim() && value.length <= 60;
const integer = (value, low, high) =>
  Number.isInteger(value) && value >= low && value <= high;
const point = (value) =>
  Array.isArray(value) &&
  value.length === 2 &&
  [...value].every((n) => integer(n, -tileColumns, tileColumns));
const framesValid = (frames, symbols) =>
  Array.isArray(frames) &&
  integer(frames.length, 1, 8) &&
  [...frames].every(
    (frame) =>
      Array.isArray(frame) &&
      frame.length === tileSize &&
      [...frame].every(
        (row) =>
          typeof row === "string" &&
          row.length === tileSize &&
          [...row].every((pixel) => symbols.includes(pixel)),
      ),
  );

function requireField(valid, field) {
  if (!valid) throw Error("像素图纸 · " + field + " 无效");
}

function fields(object, keys, field) {
  requireField(
    object &&
      typeof object === "object" &&
      !Array.isArray(object) &&
      Object.keys(object).every((key) => keys.includes(key)),
    field,
  );
}

function entriesById(entries, limit, field) {
  requireField(Array.isArray(entries) && entries.length <= limit, field);
  const ids = new Set();
  for (const entry of entries) {
    requireField(isId(entry?.id) && !ids.has(entry.id), field + ".id");
    ids.add(entry.id);
  }
  return ids;
}

export function validatePixelCatalog({ palette, tiles, definitions }) {
  requireField(
    Array.isArray(palette) &&
      integer(palette.length, 1, pixelSymbols.length) &&
      [...palette].every((color) => color && /^#[a-f\d]{6}$/i.test(color.hex)),
    "palette",
  );
  entriesById(palette, pixelSymbols.length, "palette");
  for (const color of palette) fields(color, ["id", "hex"], "palette");
  const symbols = "." + pixelSymbols.slice(0, palette.length);
  const tileIds = entriesById(tiles, Infinity, "tiles");
  for (const tile of tiles) {
    fields(tile, ["id", "frames", "nightFrames", "frameMs"], "tiles");
    requireField(framesValid(tile.frames, symbols), "tiles.frames");
    if (tile.nightFrames !== undefined)
      requireField(framesValid(tile.nightFrames, symbols), "tiles.nightFrames");
    if (tile.frameMs !== undefined)
      requireField(integer(tile.frameMs, 100, 5000), "tiles.frameMs");
  }
  const refs = entriesById(definitions, Infinity, "definitions");
  for (const prefab of definitions) {
    fields(
      prefab,
      ["id", "label", "parts", "footprint", "placement", "lights"],
      "definitions",
    );
    requireField(
      prefab.label === undefined || hasLabel(prefab.label),
      "definitions.label",
    );
    requireField(
      prefab.placement === undefined || prefab.placement === "pier",
      "definitions.placement",
    );
    if (prefab.footprint !== undefined) {
      const cells = prefab.footprint;
      requireField(
        Array.isArray(cells) &&
          cells.length <= 120 &&
          [...cells].every(point) &&
          new Set(cells.map(pointKey)).size === cells.length,
        "definitions.footprint",
      );
    }
    requireField(
      Array.isArray(prefab.parts) && integer(prefab.parts.length, 1, 120),
      "definitions.parts",
    );
    for (const part of prefab.parts) {
      fields(part, ["shape", "ref", "at", "layer"], "tile");
      requireField(
        part.shape === "tile" &&
          tileIds.has(part.ref) &&
          point(part.at) &&
          (part.layer === undefined ||
            ["ground", "standing", "overhead"].includes(part.layer)),
        "tile",
      );
    }
    if (prefab.lights !== undefined) {
      requireField(
        Array.isArray(prefab.lights) && prefab.lights.length <= 6,
        "definitions.lights",
      );
      for (const light of prefab.lights) {
        fields(light, ["at", "radius", "kind"], "definitions.lights");
        requireField(
          Array.isArray(light.at) &&
            light.at.length === 2 &&
            [...light.at].every((n) => integer(n, -64, 128)) &&
            integer(light.radius, 1, 48) &&
            ["warm", "star"].includes(light.kind),
          "definitions.lights",
        );
      }
    }
    if (prefab.placement === "pier") {
      // Every walkable deck cell must have a visible ground tile over the water.
      const deck = new Set(
        prefab.parts
          .filter(({ layer }) => layer === "ground")
          .map(({ at }) => pointKey(at)),
      );
      requireField(
        prefab.footprint?.length &&
          prefab.footprint.every((at) => deck.has(pointKey(at))),
        "definitions.footprint",
      );
    }
  }
  return { tileIds, refs };
}

export function validatePixelBlueprint(blueprint, requiredAnchors = []) {
  fields(
    blueprint,
    [
      "version",
      "grid",
      "base",
      "palette",
      "tiles",
      "definitions",
      "objects",
      "anchors",
      "access",
    ],
    "图纸",
  );
  const { grid, base, objects, anchors, access, definitions } = blueprint;
  fields(grid, ["unit", "size"], "grid");
  requireField(
    blueprint.version === 1 && grid.unit === "tile" && grid.size === tileSize,
    "grid",
  );
  requireField(blueprint.tiles?.length <= 100, "tiles");
  requireField(definitions?.length <= 60, "definitions");
  const { tileIds, refs } = validatePixelCatalog(blueprint);
  fields(base, ["legend", "rows"], "base");
  requireField(
    base.legend &&
      typeof base.legend === "object" &&
      !Array.isArray(base.legend),
    "base.legend",
  );
  for (const [symbol, tile] of Object.entries(base.legend)) {
    fields(tile, ["ref", "terrain"], "base.legend");
    requireField(
      astralTerrainSymbolPattern.test(symbol) &&
        tileIds.has(tile.ref) &&
        terrainKinds.includes(tile.terrain),
      "base.legend",
    );
  }
  requireField(
    Array.isArray(base.rows) &&
      base.rows.length === tileRows &&
      [...base.rows].every(
        (row) =>
          typeof row === "string" &&
          row.length === tileColumns &&
          [...row].every((symbol) => Object.hasOwn(base.legend, symbol)),
      ),
    "base.rows",
  );
  entriesById(objects, 120, "objects");
  for (const object of objects) {
    fields(object, ["id", "ref", "at", "name"], "objects");
    requireField(
      refs.has(object.ref) &&
        point(object.at) &&
        (object.name === undefined || hasLabel(object.name)),
      "objects",
    );
  }
  const anchorIds = entriesById(anchors, 120, "anchors");
  const missing = requiredAnchors.find((id) => !anchorIds.has(id));
  if (missing) throw new AstralRouteAnchorError(missing, "missing");
  for (const anchor of anchors) {
    fields(anchor, ["id", "kind", "at", "label", "required"], "anchors");
    requireField(
      astralAnchorKinds.includes(anchor.kind) &&
        point(anchor.at) &&
        inside(anchor.at) &&
        (anchor.label === undefined || hasLabel(anchor.label)) &&
        (anchor.required === undefined || typeof anchor.required === "boolean"),
      "anchors",
    );
  }
  fields(access, ["entry", "cart"], "access");
  requireField(
    anchors.some(({ id, kind }) => id === access.entry && kind === "entry"),
    "access.entry",
  );
  if (access.cart !== undefined) {
    fields(access.cart, ["from", "to", "ref"], "access.cart");
    const cart = definitions.find(({ id }) => id === access.cart.ref);
    requireField(
      access.cart.from !== access.cart.to &&
        anchorIds.has(access.cart.from) &&
        anchorIds.has(access.cart.to) &&
        cart?.placement === undefined &&
        cart?.footprint?.some((cell) => pointKey(cell) === "0,0"),
      "access.cart",
    );
  }
  const required = new Set(requiredAnchors);
  const layout = validateAstralTiles(blueprint, required);
  const unreachable = layout.blocked.find(
    ({ id, reason }) => reason === "unreachable" && required.has(id),
  );
  if (unreachable)
    throw new AstralRouteAnchorError(unreachable.id, "unreachable", layout);
  if (!layout.ok) throw new AstralTileLayoutError(layout);
  return blueprint;
}

export class AstralTileLayoutError extends Error {
  constructor(layout) {
    super(layout.suggest.join(" "));
    this.layout = layout;
  }
}

export class AstralRouteAnchorError extends Error {
  constructor(anchorId, reason, layout = undefined) {
    super("HOME_SCENE_INVALID");
    this.anchorId = anchorId;
    this.reason = reason;
    this.layout = layout;
  }
}

// Search origins of the complete footprint. A turn cannot slip a corner
// through a blocked cell because every step must fit the entire footprint.
function reachable(start, walkable, footprint) {
  const fits = (at) =>
    footprint.every((cell) => walkable.has(pointKey(offset(at, cell))));
  const seen = new Map();
  if (!fits(start)) return seen;
  const queue = [start];
  seen.set(pointKey(start), null);
  for (const at of queue) {
    for (const direction of [
      [0, -1],
      [1, 0],
      [0, 1],
      [-1, 0],
    ]) {
      const next = offset(at, direction);
      const key = pointKey(next);
      if (seen.has(key) || !fits(next)) continue;
      seen.set(key, at);
      queue.push(next);
    }
  }
  return seen;
}

export function pixelWalkable(blueprint, block = () => {}) {
  const { base, definitions, objects } = blueprint;
  const terrain = (x, y) => base.legend[base.rows[y][x]].terrain;
  const walkable = new Set();
  for (let y = 0; y < tileRows; y++)
    for (let x = 0; x < tileColumns; x++)
      if (terrain(x, y) !== "water") walkable.add(pointKey([x, y]));

  const occupied = new Set();
  const prefabs = new Map(definitions.map((prefab) => [prefab.id, prefab]));
  for (const object of objects) {
    const { placement, footprint = [], parts } = prefabs.get(object.ref);
    for (const cell of parts.map(({ at }) => at)) {
      const at = offset(object.at, cell);
      if (!inside(at))
        block("outside", object.id, at, "将越界的图元移入场景。");
    }
    for (const cell of footprint) {
      const at = offset(object.at, cell);
      const key = pointKey(at);
      if (!inside(at))
        block("outside", object.id, at, "将越界的占地移入场景。");
      else if (occupied.has(key))
        block("overlap", object.id, at, "移开重叠的占地。");
      else {
        occupied.add(key);
        const ground = terrain(...at);
        if (placement === "pier") walkable.add(key);
        else {
          walkable.delete(key);
          if (ground !== "land")
            block(ground, object.id, at, "将建筑和摆件的占地移离道路和水面。");
        }
      }
    }
  }
  return walkable;
}

export function pixelPath(walkable, start, end) {
  const seen = reachable(start, walkable, [[0, 0]]);
  if (!seen.has(pointKey(end))) return undefined;
  const path = [];
  for (let at = end; at; at = seen.get(pointKey(at))) path.push(at);
  return path.reverse();
}

export function validateAstralTiles(blueprint, requiredAnchors = new Set()) {
  const blocked = [];
  const cells = new Map();
  const suggestions = new Set();
  if (!blueprint.grid)
    return { ok: true, blocked, blockedCells: [], suggest: [] };
  const { definitions, anchors, access } = blueprint;

  function block(reason, id, at, suggestion) {
    blocked.push({ reason, id, at });
    cells.set(pointKey(at), at);
    suggestions.add(suggestion);
  }

  const walkable = pixelWalkable(blueprint, block);
  const prefabs = new Map(definitions.map((prefab) => [prefab.id, prefab]));
  const byId = new Map(anchors.map((anchor) => [anchor.id, anchor]));
  const onFoot = reachable(byId.get(access.entry).at, walkable, [[0, 0]]);
  for (const { id, at, required } of anchors) {
    if (
      (id === access.entry || required !== false || requiredAnchors.has(id)) &&
      !onFoot.has(pointKey(at))
    )
      block("unreachable", id, at, "留出从场景入口通往标记位置的步行路线。");
  }
  if (access.cart) {
    const { ref, from, to } = access.cart;
    const start = byId.get(from).at;
    const end = byId.get(to).at;
    const { footprint } = prefabs.get(ref);
    if (!reachable(start, walkable, footprint).has(pointKey(end))) {
      block("cart", to, end, "拓宽推车路线并留出两端的完整停靠空间。");
      const walkingRoute = reachable(start, walkable, [[0, 0]]);
      for (
        let origin = end;
        origin;
        origin = walkingRoute.get(pointKey(origin))
      )
        for (const cell of footprint) {
          const at = offset(origin, cell);
          if (!walkable.has(pointKey(at))) cells.set(pointKey(at), at);
        }
    }
  }
  return {
    ok: blocked.length === 0,
    blocked,
    blockedCells: [...cells.values()],
    suggest: [...suggestions],
  };
}
