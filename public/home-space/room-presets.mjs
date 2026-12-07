// @ts-check
/** @typedef {[number, number]} Point */
/** @typedef {"wall-left"|"wall-right"} Wall */
/** @typedef {{id:string,name:string,ref:string,at:Point,surface?:Wall|"floor",layer?:"floor",params?:{width:number,height:number,count:number,color:string,accent:string},scale?:number}} ObjectPlacement */
/** @typedef {{version:number,base:string,palette:Record<string,string>,definitions:{id:string,parts:object[]}[],objects:ObjectPlacement[],anchors:{slot:string,at:Point,ref?:string}[],skins?:Record<string,string>}} VectorRoomBlueprint */
/** @typedef {VectorRoomBlueprint | import("./astral-tiles.mjs").PixelRoomBlueprint} RoomBlueprint */

/** @param {string} id @param {string} name @param {string} ref @param {Point} at @param {Partial<ObjectPlacement>} [options] @returns {ObjectPlacement} */
function item(id, name, ref, at, options) {
  return { id, name, ref, at, ...options };
}

/** @param {string} id @param {string} name @param {string} ref @param {Wall} surface @param {Point} at @param {number} width @param {number} height @param {number} count @param {string} color @param {string} accent */
function wallPattern(
  id,
  name,
  ref,
  surface,
  at,
  width,
  height,
  count,
  color,
  accent,
) {
  return item(id, name, ref, at, {
    surface,
    params: { width, height, count, color, accent },
  });
}

/** @param {string} id @param {string} name @param {string} ref @param {Point} at @param {number} width @param {number} height @param {number} count @param {string} color @param {string} accent */
function floorPattern(id, name, ref, at, width, height, count, color, accent) {
  return item(id, name, ref, at, {
    surface: "floor",
    layer: "floor",
    params: { width, height, count, color, accent },
  });
}

const walls = /** @type {const} */ (["wall-left", "wall-right"]);

/** @param {string} id @param {string} name @param {string} ref @param {number} height @param {number} count @param {(side:Wall) => [string,string]} colors @param {number} [top] */
function bothWalls(id, name, ref, height, count, colors, top = 46) {
  return walls.map((side, index) =>
    wallPattern(
      id + "-" + (index + 1),
      name,
      ref,
      side,
      [0, top],
      index === 0 ? 149 : 148,
      height,
      count,
      ...colors(side),
    ),
  );
}

/** @param {string} id @param {string} name @param {string} ref @param {Wall} surface @param {Point} at */
function hanging(id, name, ref, surface, at) {
  return item(id, name, ref, at, { surface });
}

/** @param {string} name @param {string} ref @param {Wall} surface @param {number[]} tops @param {number} height @param {number} count @param {string} color @param {string[]} accents */
function wallBands(name, ref, surface, tops, height, count, color, accents) {
  return tops.map((top, index) =>
    wallPattern(
      ref + "-" + surface + "-" + index,
      name,
      ref,
      surface,
      [0, top],
      surface === "wall-left" ? 149 : 148,
      height,
      count,
      color,
      accents[index % accents.length],
    ),
  );
}

const frame = walls.map((side, index) =>
  hanging(
    "frame-" + (index + 1),
    "墙体横梁与立柱",
    "theme-room-frame",
    side,
    [0, 46],
  ),
);

/** @type {VectorRoomBlueprint} */
const tide = {
  version: 1,
  base: "room-shell",
  palette: {
    paper: "#dcebe6",
    wall: "#c6dfde",
    fabric: "#2f7189",
    tile: "#1f4f66",
    roof: "#3f8aa0",
    wood: "#b59878",
    honey: "#e7d5b0",
    timber: "#6c5a4b",
    glass: "#a8dfe4",
    gold: "#f2c879",
    rose: "#ec9a8c",
    sage: "#7fb59a",
    leaf: "#3f8a72",
    light: "#cfe8c4",
    ink: "#24323d",
    ripple: "#ebe1c6",
  },
  definitions: [],
  anchors: [],
  objects: [
    ...bothWalls("wall", "海玻璃墙面", "wallpaper-stripes", 46, 1, (side) => {
      const color = side === "wall-left" ? "$paper" : "$wall";
      return [color, color];
    }),
    ...bothWalls(
      "wainscot",
      "深海护墙",
      "wainscot",
      14,
      12,
      () => ["$tile", "$tile"],
      14,
    ),
    ...walls.map((side, index) =>
      hanging("wave-" + index, "浪花与潮线", "theme-tide-wave", side, [0, 14]),
    ),
    ...walls.map((side, index) =>
      hanging(
        "bubbles-" + index,
        "细气泡",
        "theme-tide-bubbles",
        side,
        [0, 45],
      ),
    ),
    ...frame,
    ...bothWalls(
      "rope",
      "绳纹线脚",
      "rope-molding",
      4,
      24,
      () => ["$honey", "$wood"],
      44,
    ),
    hanging(
      "net",
      "渔网、海星与贝壳",
      "theme-tide-net",
      "wall-left",
      [0.31, 41],
    ),
    hanging(
      "porthole",
      "黄铜舷窗",
      "theme-tide-porthole",
      "wall-left",
      [0.745, 27],
    ),
    hanging("chart", "潮汐图卷轴", "theme-tide-chart", "wall-right", [0.4, 38]),
    hanging(
      "floats",
      "玻璃浮球",
      "theme-tide-floats",
      "wall-right",
      [0.02, 43],
    ),
    floorPattern(
      "caustics",
      "浅滩焦散",
      "floor-caustics",
      [4.05, 2.55],
      74,
      48,
      9,
      "$ripple",
      "$honey",
    ),
    floorPattern(
      "window-glow",
      "海水窗光",
      "window-light",
      [4.85, 1.22],
      44,
      30,
      4,
      "$glow-cool",
      "$glass",
    ),
    item("sand-mat", "沙色地垫", "theme-tide-sand", [1.77, 4.95], {
      layer: "floor",
    }),
    item("tank", "潮汐缸", "theme-tide-tank", [0.7, 5.6]),
    item("lighthouse", "灯塔落地灯", "theme-tide-lighthouse", [5.7, 1.45]),
    item("coral", "珊瑚盆景", "theme-tide-coral", [2.05, 0.35], { scale: 0.9 }),
    item("pouf", "浪花坐墩", "theme-tide-pouf", [2.35, 5.0]),
    item("anchor", "旧船锚", "theme-tide-anchor", [0.45, 2.25]),
  ],
};

/** @type {VectorRoomBlueprint} */
const sun = {
  version: 1,
  base: "room-shell",
  palette: {
    paper: "#fff7ea",
    wall: "#f2d3c4",
    fabric: "#d4867c",
    tile: "#ab655d",
    roof: "#e0a091",
    wood: "#c8965f",
    honey: "#efcf98",
    timber: "#8a5c40",
    gold: "#f3c56b",
    rose: "#e8918c",
    glass: "#c7e6df",
    sage: "#a8c79a",
    leaf: "#6f9c74",
    light: "#f6e7a6",
    ink: "#5a3a33",
    stripe: "#f8e3d6",
    butter: "#f8de8c",
    "soft-rose": "#eeb5aa",
    "soft-gold": "#f3d993",
  },
  definitions: [],
  anchors: [],
  objects: [
    ...wallBands(
      "细色波点",
      "wallpaper-dots",
      "wall-left",
      [46, 37.75, 29.5, 21.25],
      8.25,
      16,
      "$paper",
      ["$soft-rose", "$soft-gold", "$soft-rose", "$soft-gold"],
    ),
    wallPattern(
      "stripes",
      "蜜桃条纹",
      "wallpaper-stripes",
      "wall-right",
      [0, 46],
      148,
      46,
      12,
      "$wall",
      "$stripe",
    ),
    ...bothWalls(
      "wainscot",
      "奶油色护墙板",
      "wainscot",
      15,
      24,
      () => ["$paper", "$stripe"],
      15,
    ),
    ...walls.map((side, index) =>
      hanging(
        "chair-rail-" + index,
        "窄木压条",
        "theme-chair-rail",
        side,
        [0, 15],
      ),
    ),
    ...frame,
    ...walls.flatMap((side, index) =>
      [0.025, 0.355, 0.685].map((start, span) =>
        wallPattern(
          "flags-" + index + "-" + span,
          "缤纷彩旗",
          "bunting",
          side,
          [start, 43],
          46,
          10,
          5,
          "$rose",
          "$butter",
        ),
      ),
    ),
    hanging("clock", "猫脸挂钟", "theme-sun-clock", "wall-left", [0.73, 26]),
    hanging(
      "portraits",
      "鱼和爪印的小画",
      "theme-sun-pictures",
      "wall-left",
      [0.36, 27],
    ),
    floorPattern(
      "sunbeam",
      "午后窗光",
      "window-light",
      [4.72, 1.15],
      48,
      31,
      3,
      "$glow-warm",
      "$light",
    ),
    floorPattern(
      "sunbeam-near",
      "浅色近窗光",
      "window-light",
      [5.08, 1.32],
      35,
      22,
      3,
      "$glow-warm",
      "$paper",
    ),
    item("paw-trail", "地板猫爪印", "theme-sun-prints", [1.95, 3.72], {
      layer: "floor",
    }),
    item("play-mat", "拼色游戏垫", "theme-sun-mat", [1.9, 5.02], {
      layer: "floor",
    }),
    item("cat-tree", "猫爬架", "theme-sun-cat-tree", [0.8, 5.72]),
    item("basket", "藤编猫窝", "theme-sun-basket", [2.08, 5.16]),
    item("yarn", "两团毛线", "theme-sun-yarn", [2.9, 4.65], { layer: "floor" }),
    item("bowls", "猫咪食水碗", "theme-sun-bowls", [0.45, 2.3], {
      layer: "floor",
    }),
    item("window-seat", "晒太阳窗台", "theme-sun-window-seat", [5.15, 0.55]),
    item("grass", "一盆猫草", "theme-sun-grass", [2.05, 0.35]),
  ],
};

/** @type {VectorRoomBlueprint} */
const star = {
  version: 1,
  base: "room-shell",
  palette: {
    paper: "#d9d1e5",
    wall: "#c4b8d9",
    fabric: "#5b4d8c",
    tile: "#3a3266",
    roof: "#6d60a6",
    wood: "#8f6b56",
    honey: "#dcb978",
    timber: "#4f3b36",
    gold: "#f2c55e",
    glass: "#bccaf0",
    rose: "#cf8099",
    sage: "#8fb3a0",
    leaf: "#4f8a78",
    light: "#e6e2a8",
    ink: "#2b2740",
    night: "#2d2952",
    dusk: "#4a3f7c",
    starlight: "#fff4c8",
  },
  definitions: [],
  anchors: [],
  objects: [
    ...walls.flatMap((side) =>
      wallBands(
        "细星点的夜空",
        "wall-stars",
        side,
        [46, 37, 28, 19],
        9,
        19,
        "$night",
        ["$starlight", "$glass"],
      ),
    ),
    ...bothWalls(
      "dusk",
      "暮紫色带",
      "wallpaper-stripes",
      6,
      1,
      () => ["$dusk", "$dusk"],
      22,
    ),
    ...bothWalls(
      "wainscot",
      "暗木护墙",
      "wainscot",
      17,
      8,
      () => ["$timber", "$timber"],
      17,
    ),
    ...walls.map((side, index) =>
      hanging(
        "panels-" + index,
        "暗木矩形嵌板",
        "theme-star-panels",
        side,
        [0, 17],
      ),
    ),
    ...bothWalls(
      "brass-rail",
      "黄铜压条",
      "rope-molding",
      4,
      16,
      () => ["$gold", "$gold"],
      19,
    ),
    ...frame,
    hanging("dipper", "北斗星图", "theme-star-dipper", "wall-left", [0.12, 39]),
    hanging(
      "constellation",
      "右墙星座",
      "theme-star-constellation",
      "wall-right",
      [0.08, 36],
    ),
    hanging(
      "crescent",
      "一弯月亮",
      "theme-star-crescent",
      "wall-left",
      [0.43, 35],
    ),
    hanging(
      "lanterns",
      "三盏纸灯",
      "theme-star-lanterns",
      "wall-left",
      [0.73, 45],
    ),
    hanging(
      "scroll",
      "游龙卷轴",
      "theme-star-scroll",
      "wall-right",
      [0.46, 31],
    ),
    floorPattern(
      "moonlight",
      "冷色窗光",
      "window-light",
      [4.8, 1.22],
      50,
      32,
      4,
      "$glow-cool",
      "$glass",
    ),
    item("medallion", "黄铜星图环毯", "theme-star-medallion", [3.45, 3.85], {
      layer: "floor",
    }),
    item("hoard", "金币与宝藏", "theme-star-hoard", [1, 5.25]),
    item("crystals", "紫晶簇", "theme-star-crystals", [5.65, 1.5]),
    item("orrery", "黄铜星仪", "theme-star-orrery", [2.05, 0.4]),
    item("candles", "三支蜡烛", "theme-star-candles", [0.5, 2.25]),
    item("scrolls", "卷轴瓶", "theme-star-urn", [2.55, 5.55]),
  ],
};

export const roomPresets = Object.freeze({
  tide: { title: "潮汐观测室", blueprint: tide },
  sun: { title: "日光猫阁", blueprint: sun },
  star: { title: "星穹宝库", blueprint: star },
});

/** @template T @param {T[]} base @param {T[]|undefined} changes @param {(value:T)=>string} key */
function replaceByKey(base, changes, key) {
  const entries = new Map(base.map((value) => [key(value), value]));
  for (const value of changes ?? []) entries.set(key(value), value);
  return Array.from(entries.values());
}

/** @typedef {keyof typeof roomPresets} RoomPresetId */
/** @param {any} blueprint @param {RoomPresetId} [defaultPreset] */
export function resolveRoomBlueprint(blueprint, defaultPreset) {
  if (blueprint == null)
    return defaultPreset ? roomPresets[defaultPreset].blueprint : blueprint;
  if (blueprint.preset === undefined) return blueprint;
  const { preset, ...overrides } = blueprint;
  const base = roomPresets[/** @type {RoomPresetId} */ (preset)].blueprint;
  return {
    ...base,
    ...overrides,
    palette: { ...base.palette, ...overrides.palette },
    skins: { ...base.skins, ...overrides.skins },
    definitions: replaceByKey(
      base.definitions,
      overrides.definitions,
      (part) => part.id,
    ),
    objects: replaceByKey(
      base.objects,
      overrides.objects,
      (object) => object.id,
    ),
    anchors: replaceByKey(
      base.anchors,
      overrides.anchors,
      (anchor) => anchor.slot,
    ),
  };
}
