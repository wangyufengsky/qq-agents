// @ts-check
// Presentation and destination policy shared by the paper and Astral views.
// Server authorization still owns which places and objects a viewer receives.
/** @typedef {[u:number,v:number]} Point */
/** @typedef {Record<string,string>} Palette */
/** @typedef {{layout?:{palette?:string,paletteSelected?:true}}} PaletteSource */
/** @typedef {{name:string,tagline?:string}} ResidentLabel */
/** @typedef {{boardEnabled:boolean,residents:ResidentLabel[]}} PaperOverview */
/** @typedef {import("../home-preview/scene.mjs").Anchor} PaperAnchor */
/** @typedef {{id:string,asset:string,base:PaperAnchor,phone:PaperAnchor|null,z:number,zone:string}} PaperPiece */
/** @typedef {{objects:PaperPiece[],parents:Record<string,string>,hotspots?:Record<string,string>}} PaperLayout */
/** @typedef {[u:number,v:number,scale:number,ref:string]} WorldPlacement */
/** @typedef {[...WorldPlacement,action?:string]} WorldFurniture */
/** @typedef {{id:string,ref:string,at:Point,scale:number,name?:string,action?:string}} Decoration */
/** @typedef {{surface:string,colors:Palette,decorations:Decoration[]}} IslandAppearance */
/**
 * @typedef {Object} Furniture
 * @property {(count:number,page:number) => PaperLayout} [paper]
 * @property {Record<string,WorldPlacement>} [world]
 * @property {Record<string,string>} [actions]
 * @property {(id:string,asset:string,index:number,count:number) => WorldFurniture|undefined} [dynamic]
 */
/**
 * @typedef {Object} PaperRoute
 * @property {string} [path]
 * @property {string} bookmark
 * @property {string} folio
 * @property {number} order
 * @property {string} [title]
 * @property {string} chapter
 * @property {[label:string,action:string]} corner
 * @property {[label:string,action:string]} [back]
 * @property {string[]} actions
 * @property {string[]} [openActions]
 * @property {string[]} [focus]
 * @property {number} [residentsPerPage]
 * @property {Record<string,string>} [hotspotOverrides]
 * @property {(piece:Pick<PaperPiece,"id"|"base">) => number} [phoneY]
 * @property {(overview:PaperOverview) => string} subtitle
 */
/**
 * @typedef {Object} AreaKind
 * @property {string} label
 * @property {string} surface
 * @property {(place:PaletteSource) => Palette} palette
 * @property {Furniture} furniture
 * @property {string[]} actions
 * @property {Point[]} residentSlots
 * @property {{plots?:boolean,roomChat?:boolean}} panels
 * @property {{facility:"local"|"garden",sceneType:string,editLabel?:string}} openParams
 * @property {{paper?:PaperRoute,worldDestination?:boolean,ownedRoom?:boolean}} route
 * @property {{base:Decoration[],always:Decoration[],tagline?:boolean,paper?:{nameplate?:(owner:ResidentLabel|undefined)=>string,residentDoors?:boolean}}} decorations
 * @property {(id:string) => IslandAppearance} [appearance]
 * @property {Record<string,import("./room-presets.mjs").RoomPresetId>} [presets]
 */

const storyPath = "/home-space/stories/";
const gardenPath = "/?view=garden";
const hallPageSize = 3;

/** @type {Record<string, {label?:string,paperLabel?:string,local?:boolean,panel?:string,href?:string,paperHref?:string,title?:string,shelfLabel?:string}>} */
export const areaActions = {
  living: { paperLabel: "返回客厅" },
  study: { paperLabel: "去书房" },
  hall: { paperLabel: "去房间走廊" },
  back: { paperLabel: "返回走廊" },
  garden: { label: "打开花园", href: gardenPath },
  board: {
    label: "打开留言板",
    paperLabel: "打开留言板",
    local: true,
    title: "客厅留言板",
  },
  guide: {
    label: "打开参观小册",
    paperLabel: "翻开参观小册",
    local: true,
    title: "参观小册",
  },
  intro: {
    label: "查看介绍卡",
    paperLabel: "查看介绍卡",
    local: true,
    title: "介绍卡",
  },
  works: {
    label: "查看作品",
    paperLabel: "查看作品展示",
    local: true,
    title: "作品展示",
    shelfLabel: "作品",
  },
  gifts: {
    label: "查看礼物",
    local: true,
    title: "礼物展示",
    shelfLabel: "礼物",
  },
  letters: { label: "查看信件", paperLabel: "查看往来信件", local: true },
  "read-story": {
    label: "阅读故事",
    paperLabel: "读书",
    local: true,
    panel: "library",
    paperHref: storyPath + "?shelf=library",
  },
  "write-story": {
    label: "写故事",
    paperLabel: "写书",
    href: storyPath,
    paperHref: storyPath,
  },
  habitat: { title: "居民所在地" },
  social: { title: "往来管理" },
  desktop: { title: "桌面小窝设置" },
  library: { title: "故事书架" },
  edit: { local: true },
};

/** @param {string} id */
export function areaAction(id) {
  return Object.hasOwn(areaActions, id) ? areaActions[id] : undefined;
}

/** @type {Record<string,{label?:string,ref?:string,at?:Point,gardenView?:string}>} */
const facilityCatalog = {
  warehouse: {
    label: "公共仓库",
    ref: "warehouse",
    at: [0.65, 1.94],
    gardenView: "warehouse",
  },
  craft: {
    label: "手作台",
    ref: "pattern-table",
    at: [3.51, 0.56],
    gardenView: "craft",
  },
  workbench: { ref: "workbench" },
  table: { label: "公共桌", ref: "pattern-table" },
  bench: { label: "长椅", ref: "wood-bench" },
  bath: { ref: "birdbath", at: [5.6, 1.65] },
  weather_chime: { ref: "wind-chime", at: [4.65, 0.55] },
  drying_rack: { ref: "drying-rack", at: [1.64, 5.42] },
  "society:bench:garden": { at: [5.25, 5.45] },
  market: { ref: "market-stall" },
  merchant: { ref: "market-stall" },
  memento: { ref: "rose-vase" },
  "bulletin-board": { ref: "letter-board" },
  board: { ref: "letter-board" },
};
const facilityAliases = new Map([
  ["crafting", "craft"],
  ["craft-table", "craft"],
  ["craft-facility", "craft"],
  ["birdbath", "bath"],
  ["bird_bath", "bath"],
]);

export const facilitySkinKinds = [
  ...Object.keys(facilityCatalog).filter((id) => !id.includes(":")),
  ...facilityAliases.keys(),
];

/** @param {string} type @param {string} [id] */
export function facilityDefinition(type, id) {
  const kind = facilityAliases.get(type) ?? type;
  const configured = Object.hasOwn(facilityCatalog, kind)
    ? facilityCatalog[kind]
    : {};
  const placement =
    id && Object.hasOwn(facilityCatalog, id) ? facilityCatalog[id] : {};
  return {
    kind,
    label: type,
    ref: "world-prop",
    gardenView: "facilities",
    ...configured,
    at: placement.at ?? configured.at,
  };
}

/** @type {Record<string,Palette>} */
const roomPalettes = {
  cream: { fabric: "#8a9876", paper: "#eee3c8", wall: "#d5c5a6" },
  blue: { fabric: "#627f98", paper: "#e0e6dc", wall: "#afc7d6" },
  rose: { fabric: "#aa7677", paper: "#eee0ce", wall: "#dfbaad" },
};

/** @param {PaletteSource["layout"]} layout */
export function selectedRoomPalette(layout) {
  if (
    !layout?.palette ||
    (!layout.paletteSelected && layout.palette === "cream")
  )
    return undefined;
  return roomPalettes[layout.palette];
}
/** @type {Decoration[]} */
const gardenDecorations = [
  { id: "canopy", ref: "tree", at: [0.45, 3.65], scale: 1.16 },
  { id: "sapling", ref: "tree", at: [0.1, 0.2], scale: 1.05 },
];
const islandSurfaces = ["meadow", "deck", "hall-deck", "field-island"];
/** @type {Palette[]} */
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

/** @param {string} id @returns {IslandAppearance} */
function islandStyle(id) {
  let seed = 2166136261;
  for (const char of id) {
    // Strings yielded by the iterator always contain a code point.
    const point = /** @type {number} */ (char.codePointAt(0));
    seed = Math.imul(seed ^ point, 16777619);
  }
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
const furnitureActions = {
  living: { door: "hall", board: "board", guide: "guide" },
  room: { door: "back", card: "intro", shelf: "works", envelope: "letters" },
  study: { desk: "write-story", shelf: "read-story" },
};
/** @type {Record<string,Record<string,WorldPlacement>>} */
const worldFurniture = {
  living: {
    door: [5.1, 0.5, 1.05, "star-gate"],
    nameplate: [5.1, 0.5, 0.55, "nameplate"],
    board: [1.35, 0.4, 1.45, "letter-board"],
    sofa: [0.95, 3.4, 1.55, "low-sofa"],
    table: [2.9, 3.75, 1.25, "tea-tray"],
    guide: [2.95, 3.75, 0.74, "paper-book"],
    plant: [5.1, 2.85, 1.15, "planter-box"],
    lamp: [0.85, 4.6, 0.92, "standing-lamp"],
    window: [2.95, 0, 1.25, "wood-window"],
    rug: [2.9, 3.65, 1.9, "round-rug"],
  },
  room: {
    door: [0.5, 3.4, 1.2, "star-gate"],
    nameplate: [0.5, 3.4, 0.6, "nameplate"],
    shelf: [0.95, 1.0, 1.29, "bookcase"],
    desk: [3.2, 1.15, 1.4, "workbench"],
    card: [3.3, 1.15, 1.0, "paper-book"],
    lamp: [3.04, 1.25, 0.76, "desk-lamp"],
    art: [1.5, 0, 0.7, "wall-print"],
    envelope: [3.95, 0.1, 0.64, "envelope"],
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
    desk: [1.55, 2.55, 1.5, "study-writing-desk"],
    lamp: [1.25, 2.55, 0.8, "desk-lamp"],
    manuscript: [1.7, 2.55, 0.84, "paper-book"],
    shelf: [4.05, 0.9, 1.25, "study-library"],
    rug: [3.3, 3.35, 1.58, "round-rug"],
  },
};
/**
 * @param {string} id @param {string} asset
 * @param {number} x @param {number} y @param {number} w
 * @param {number} [z] @param {[x:number,y:number,w:number]|null} [phone] @param {string} [zone]
 * @returns {PaperPiece}
 */
function item(id, asset, x, y, w, z = 3, phone = null, zone = "main") {
  return {
    id,
    asset,
    base: { x, y, w },
    phone: phone ? { x: phone[0], y: phone[1], w: phone[2] } : null,
    z,
    zone,
  };
}
function roomPaper() {
  return {
    objects: [
      item("door", "door", 16, 82, 19, 3, [20, 82, 25]),
      item("nameplate", "nameplate", 16, 43, 10, 5, [20, 47, 16]),
      item("shelf", "shelf", 32, 82, 12, 3, [44, 82, 18]),
      item("desk", "desk", 51, 82, 24, 3, [73, 82, 39]),
      item("card", "card", 55, 61, 10, 6, [78, 61, 16]),
      item("lamp", "lamp", 44, 61, 8, 5, [62, 61, 12]),
      item("art", "wall-art", 48, 39, 15, 2, [45, 31, 20]),
      item("envelope", "envelope", 63, 49, 10, 4, [61, 48, 14]),
      item("window", "window", 81, 44, 19, 2, [77, 35, 29]),
      item("curtains", "curtains", 81, 46, 24, 3, [77, 37, 35]),
      item("bed", "bed", 80, 82, 31, 4, [61, 82, 61], "nook"),
      item("plant", "plant", 65, 82, 7, 5, [19, 82, 16], "nook"),
      item("rug", "rug", 55, 94, 39, 1, [53, 94, 62], "nook"),
    ],
    parents: {
      card: "desk",
      lamp: "desk",
      curtains: "window",
      nameplate: "door",
    },
  };
}

function studyPaper() {
  return {
    objects: [
      item("nameplate", "nameplate", 50, 21, 17, 2, [50, 19, 25]),
      item("window", "window", 28, 43, 20, 1, [27, 48, 28]),
      item("curtains", "curtains", 28, 45, 26, 2, [27, 50, 34]),
      item("desk", "desk", 28, 86, 36, 3, [28, 84, 38]),
      item("lamp", "lamp", 17, 60, 10, 5, [17, 69, 12]),
      item("manuscript", "guide", 33, 61, 14, 5, [34, 69, 16]),
      item("shelf", "study-bookcase", 73, 86, 33, 3, [73, 84, 38]),
      item("rug", "rug", 50, 95, 36, 1, [50, 93, 36]),
    ],
    parents: { manuscript: "desk", lamp: "desk", curtains: "window" },
  };
}

function livingPaper() {
  return {
    objects: [
      item("door", "door", 83, 82, 19, 3, [79, 82, 27]),
      item("nameplate", "nameplate", 83, 43, 11, 5, [79, 47, 18]),
      item("board", "noticeboard", 32, 44, 31, 3, [34, 39, 45]),
      item("sofa", "sofa", 29, 82, 34, 3, [30, 82, 43]),
      item("table", "coffee-table", 54, 87, 23, 5, [53, 87, 33]),
      item("guide", "guide", 55, 78, 10, 6, [53, 79, 17]),
      item("plant", "plant-tall", 65, 81, 9, 3, [59, 82, 11]),
      item("lamp", "floor-lamp", 11, 81, 10, 2, [12, 82, 10]),
      item("window", "window", 60, 36, 15, 2, [68, 27, 22]),
      item("rug", "rug", 42, 94, 49, 1, [42, 94, 66]),
    ],
    parents: { guide: "table", nameplate: "door" },
  };
}

/** @param {number} count @param {number} page @returns {PaperLayout} */
function hallPaper(count, page) {
  const start = (page - 1) * hallPageSize,
    n = Math.min(hallPageSize, Math.max(0, count - start));
  const xs = n === 1 ? [50] : n === 2 ? [31, 70] : [22, 51, 80];
  const objects = [];
  /** @type {Record<string,string>} */
  const hotspots = {};
  for (let i = 0; i < n; i++) {
    const r = start + i + 1;
    objects.push(
      item(`door-${r}`, "door", xs[i], 79, n === 1 ? 21 : 19, 3, [50, 79, 24]),
    );
    objects.push(
      item(
        `sign-${r}`,
        "nameplate",
        xs[i],
        41,
        n === 1 ? 13 : 12,
        5,
        [50, 41, 18],
      ),
    );
    hotspots[`door-${r}`] = `room:${r}`;
    hotspots[`sign-${r}`] = `room:${r}`;
  }
  if (n) objects.push(item("plant", "plant", 9, 82, 7, 3, [16, 82, 10]));
  return { objects, hotspots, parents: {} };
}
/** @param {string} id @param {string} asset @param {number} hallIndex @param {number} hallCount @returns {WorldFurniture|undefined} */
function hallFurniture(id, asset, hallIndex, hallCount) {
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

/** @type {Point[]} */
const roomResidents = [
  [2.75, 3.32],
  [4.1, 3.7],
];
/** @type {Point[]} */
const gardenResidents = [
  [5.8, 3.1],
  [3.1, 5.8],
];

/** @param {PaletteSource} place @param {Palette} defaults */
function paperPalette(place, defaults) {
  const selected = selectedRoomPalette(place.layout);
  return selected
    ? { ...defaults, paper: selected.paper, fabric: selected.fabric }
    : defaults;
}
/** @param {PaletteSource} place */
function roomPalette(place) {
  return paperPalette(place, { fabric: roomPalettes.cream.fabric });
}
/** @param {PaletteSource} place */
function livingPalette(place) {
  return paperPalette(place, { fabric: "#778d6d" });
}
/** @param {PaletteSource} place */
function studyPalette(place) {
  return paperPalette(place, {
    fabric: "#7d6787",
    wall: "#cfc1ba",
    paper: "#f2dfb6",
  });
}

// Tall paper pages keep the attached pieces aligned with the base furniture.
/** @param {Pick<PaperPiece,"id"|"base">} object */
const hallPhoneY = (object) =>
  object.id.startsWith("sign-") ? 64 : object.base.y;
/** @type {Record<string, number>} */
const attachedRoomPaperY = { lamp: 71, card: 71, nameplate: 64 };
/** @param {Pick<PaperPiece,"id"|"base">} object */
const roomPhoneY = (object) => attachedRoomPaperY[object.id] ?? object.base.y;

const deskNameplate = () => "书房";
/** @param {ResidentLabel|undefined} owner */
const ownerNameplate = (owner) => owner?.tagline || owner?.name || "房间";
/** @type {Decoration} */
const livingEntry = {
  id: "living-entry",
  name: "回公共客厅",
  ref: "star-gate",
  at: [5.25, 3.65],
  scale: 0.9,
  action: "living",
};
/** @param {PaperOverview} overview */
const sharedSubtitle = ({ boardEnabled }) =>
  boardEnabled
    ? "翻翻留言，再去走廊逛一逛。"
    : "留言板对角色暂未开放；管理员仍可浏览和管理。";

/** @type {AreaKind} */
const defaults = {
  label: "未知区域",
  surface: "meadow",
  palette: roomPalette,
  furniture: {},
  actions: [],
  residentSlots: roomResidents,
  panels: {},
  openParams: { facility: "local", sceneType: "study" },
  route: {},
  decorations: { base: gardenDecorations, always: [] },
};
const interiorDecorations = { base: [], always: [] };

/** @type {Record<string, AreaKind>} */
export const areaKinds = {
  living: {
    ...defaults,
    label: "公共客厅",
    surface: "room-shell",
    palette: livingPalette,
    furniture: {
      paper: livingPaper,
      world: worldFurniture.living,
      actions: furnitureActions.living,
    },
    actions: ["edit", "board", "guide"],
    openParams: {
      ...defaults.openParams,
      sceneType: "living",
      editLabel: "布置空间",
    },
    route: {
      worldDestination: true,
      paper: {
        path: "living",
        bookmark: "living",
        folio: "01",
        order: 0,
        title: "客厅",
        chapter: "第 一 页",
        corner: ["去书房", "study"],
        actions: ["board", "guide", "study"],
        openActions: ["board", "guide"],
        hotspotOverrides: { door: "study" },
        subtitle: sharedSubtitle,
      },
    },
    decorations: {
      ...interiorDecorations,
      paper: { nameplate: deskNameplate },
    },
  },
  study: {
    ...defaults,
    label: "公共书房",
    surface: "room-shell",
    palette: studyPalette,
    furniture: {
      paper: studyPaper,
      world: worldFurniture.study,
      actions: furnitureActions.study,
    },
    actions: ["read-story", "write-story", "edit"],
    openParams: { ...defaults.openParams, editLabel: "布置空间" },
    route: {
      worldDestination: true,
      paper: {
        path: "study",
        bookmark: "study",
        folio: "02",
        order: 1,
        title: "书房",
        chapter: "第 二 页",
        corner: ["去走廊", "hall"],
        back: ["← 客厅", "living"],
        actions: ["write-story", "read-story", "living", "hall"],
        focus: ["desk", "shelf"],
        subtitle: sharedSubtitle,
      },
    },
    decorations: {
      ...interiorDecorations,
      always: [livingEntry],
      paper: { nameplate: deskNameplate },
    },
  },
  hall: {
    ...defaults,
    label: "门廊",
    surface: "hall-deck",
    furniture: { paper: hallPaper, dynamic: hallFurniture },
    actions: ["edit"],
    openParams: {
      ...defaults.openParams,
      sceneType: "hall",
      editLabel: "布置空间",
    },
    route: {
      worldDestination: true,
      paper: {
        path: "hall/1",
        bookmark: "hall",
        folio: "03",
        order: 2,
        phoneY: hallPhoneY,
        title: "走廊",
        chapter: "第 三 页",
        corner: ["回书房", "study"],
        back: ["← 书房", "study"],
        actions: ["study"],
        residentsPerPage: hallPageSize,
        subtitle: ({ residents }) =>
          `${residents.length} 位居民 · 离线也保留房间`,
      },
    },
    decorations: { ...interiorDecorations, paper: { residentDoors: true } },
  },
  room: {
    ...defaults,
    label: "居民房间",
    surface: "room-shell",
    palette: () => ({ fabric: roomPalettes.cream.fabric }),
    presets: { fish: "tide", cat: "sun", dragon: "star" },
    furniture: {
      paper: roomPaper,
      world: worldFurniture.room,
      actions: furnitureActions.room,
    },
    actions: ["edit", "intro", "works", "gifts", "letters"],
    openParams: {
      ...defaults.openParams,
      sceneType: "room",
      editLabel: "查看布置",
    },
    route: {
      ownedRoom: true,
      paper: {
        bookmark: "hall",
        folio: "04",
        order: 3,
        phoneY: roomPhoneY,
        chapter: "第 四 页",
        corner: ["回走廊", "back"],
        back: ["← 走廊", "back"],
        actions: ["back", "living", "intro", "works", "letters"],
        openActions: ["intro", "works", "gifts", "letters"],
        subtitle: () =>
          "房间由主人格布置，介绍和作品只展示主人格明确发布的文字。",
      },
    },
    decorations: {
      ...interiorDecorations,
      tagline: true,
      paper: { nameplate: ownerNameplate },
    },
  },
  garden: {
    ...defaults,
    label: "公共花园",
    surface: "field-island",
    actions: ["garden"],
    residentSlots: gardenResidents,
    panels: { plots: true },
    openParams: { ...defaults.openParams, facility: "garden" },
  },
  island: {
    ...defaults,
    label: "公共星屿",
    appearance: islandStyle,
  },
  workshop: {
    ...defaults,
    label: "工坊",
    surface: "room-shell",
    decorations: interiorDecorations,
  },
  "admin-room": {
    ...defaults,
    label: "桌面小窝",
    surface: "room-shell",
    panels: { roomChat: true },
    decorations: interiorDecorations,
  },
};

/** @type {Set<string>} */
const warnedKinds = new Set();

/** @param {string} kind */
export function findArea(kind) {
  return Object.hasOwn(areaKinds, kind) ? areaKinds[kind] : undefined;
}

/** @param {string} kind */
export function areaKind(kind) {
  const area = findArea(kind);
  if (area) return area;
  if (!warnedKinds.has(kind)) {
    warnedKinds.add(kind);
    console.warn("未知区域类型", kind);
  }
  return defaults;
}

// The standalone study predates database-backed paper pages. Keep its
// packaged preview as the only exception to checking a real place.
/** @param {string} kind */
export function usesPackagedPaperScene(kind) {
  return kind === "study";
}

/** @type {Record<string,string>} */
const worldVariants = {
  "desk-simple": "light-desk",
  "shelf-wide": "open-shelf",
  "plant-tall": "tall-plant",
  "curtains-short": "short-curtains",
};

/** @param {string} kind @param {string} id @param {string} asset @param {number} hallIndex @param {number} hallCount @returns {WorldFurniture|undefined} */
export function areaFurniture(kind, id, asset, hallIndex, hallCount) {
  const { world, dynamic, actions } = areaKind(kind).furniture;
  const fixed = world && Object.hasOwn(world, id) ? world[id] : undefined;
  if (fixed) {
    const [u, v, scale, ref] = fixed;
    return [u, v, scale, worldVariants[asset] ?? ref, actions?.[id]];
  }
  return dynamic?.(id, asset, hallIndex, hallCount);
}

/** @type {Record<string, number>} */
const furnitureElevation = {
  nameplate: 27,
  card: 14,
  guide: 14,
  lamp: 14,
  manuscript: 14,
  window: 17,
  curtains: 17,
  art: 17,
  envelope: 17,
};

/** @param {string} id @param {string} ref */
export function worldFurnitureElevation(id, ref) {
  if (id.startsWith("sign-")) return furnitureElevation.nameplate;
  return ref === "standing-lamp" ? 0 : (furnitureElevation[id] ?? 0);
}

/** @param {string} ref @param {string|undefined} layer @param {boolean} pattern @param {boolean} wall */
export function worldFloorPlacement(ref, layer, pattern, wall) {
  const lightPattern =
    pattern &&
    layer !== "standing" &&
    (ref === "window-light" || ref === "floor-caustics");
  return {
    floor: layer === "floor" || ref === "round-rug" || lightPattern,
    onFloorPlane: !wall && lightPattern,
  };
}
