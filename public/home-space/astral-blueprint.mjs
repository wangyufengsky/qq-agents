import {
  palette as basePalette,
  library,
  astralNewPartIds,
} from "./astral-art.mjs";
import { areaKind, facilitySkinKinds } from "./area-kinds.mjs";
import { roomPresets, resolveRoomBlueprint } from "./room-presets.mjs";
import {
  AstralRouteAnchorError,
  validatePixelBlueprint,
} from "./astral-tiles.mjs";

export const astralGradientTokens = new Set(["$glow-warm", "$glow-cool"]);
export const astralPatternSpecs = Object.freeze({
  "wallpaper-stripes": {
    width: 140,
    height: 45,
    count: 9,
    color: "$paper",
    accent: "$wall",
  },
  "wallpaper-dots": {
    width: 140,
    height: 45,
    count: 16,
    color: "$wall",
    accent: "$paper",
  },
  "wall-stars": {
    width: 140,
    height: 45,
    count: 18,
    color: "$gold",
    accent: "$light",
  },
  wainscot: {
    width: 140,
    height: 16,
    count: 7,
    color: "$wood",
    accent: "$timber",
  },
  bunting: {
    width: 112,
    height: 12,
    count: 7,
    color: "$rose",
    accent: "$gold",
  },
  "window-light": {
    width: 48,
    height: 28,
    count: 3,
    color: "$glow-warm",
    accent: "$paper",
  },
  "floor-caustics": {
    width: 82,
    height: 42,
    count: 7,
    color: "$glass",
    accent: "$light",
  },
  "rope-molding": {
    width: 136,
    height: 6,
    count: 18,
    color: "$honey",
    accent: "$timber",
  },
});

const astralBlueprintByteLimit = 64_000;

export function checkAstralBlueprintSize(json) {
  if (
    json.length > astralBlueprintByteLimit ||
    new TextEncoder().encode(json).length > astralBlueprintByteLimit
  )
    throw Error("图纸压缩为 JSON 后最多 64,000 字节（UTF-8）。");
}

const own = (o, k) => Object.hasOwn(o, k),
  plain = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const idOK = (x) =>
  typeof x === "string" &&
  /^[a-z][a-z0-9_-]{0,47}$/.test(x) &&
  !["constructor", "prototype"].includes(x);
const number = (x, min, max) => Number.isFinite(x) && x >= min && x <= max;
function need(test, path, message) {
  if (!test) throw Error(path + " · " + message);
}
function fields(o, allowed, p) {
  need(plain(o), p, "需要对象");
  for (const k of Object.keys(o))
    need(allowed.includes(k), p + "." + k, "未定义的字段");
}
function vec(a, n, min, max, p) {
  need(
    Array.isArray(a) &&
      a.length === n &&
      Array.from(a).every((x) => number(x, min, max)),
    p,
    "坐标或尺寸超出范围",
  );
}
function signature(p) {
  need(
    typeof p === "string" && /^#[\da-f]{6}$/i.test(p),
    "palette",
    "请用六位十六进制色值",
  );
}
const types = {
  ellipse: ["rx", "ry", "fill", "stroke", "weight"],
  path: ["d", "fill", "stroke", "weight"],
  block: ["size", "faces"],
  use: ["ref"],
};
const arities = { M: 2, L: 2, Q: 4, C: 6, Z: 0 };
const sceneCollections = {
  definitions: { key: "id", max: 60 },
  objects: { key: "id", max: 120 },
  anchors: { key: "slot", max: 120 },
};
function presetOverrides(input) {
  need(
    typeof input.preset === "string" && own(roomPresets, input.preset),
    "preset",
    "请选择 tide、sun 或 star 房间主题",
  );
  for (const name of ["palette", "skins"])
    if (input[name] !== undefined) need(plain(input[name]), name, "需要对象");
  for (const [name, { key, max }] of Object.entries(sceneCollections)) {
    if (input[name] === undefined) continue;
    const entries = input[name];
    need(
      Array.isArray(entries) && entries.length <= max,
      name,
      "数组太长或格式无效",
    );
    const seen = new Set();
    for (const entry of entries) {
      need(
        plain(entry) && typeof entry[key] === "string",
        name,
        "无效的预设覆盖项",
      );
      need(!seen.has(entry[key]), name + "." + key, "重复的预设覆盖项");
      seen.add(entry[key]);
    }
  }
  return resolveRoomBlueprint(input);
}

/** @param {string} kind @param {{furnitureIds?:string[],cropIds?:string[],facilityKinds?:string[]}} [options] */
export function astralSkinKeys(
  kind,
  { furnitureIds = [], cropIds = [], facilityKinds = [] } = {},
) {
  const paper = areaKind(kind).furniture.paper;
  return new Set([
    ...facilitySkinKinds,
    ...(paper ? paper().objects.map(({ id }) => id) : []),
    ...furnitureIds,
    ...cropIds,
    ...facilityKinds,
  ]);
}

/** @param {any} input @param {{allowPreset?:boolean,allowGrid?:boolean,skinKeys?:Set<string>,requiredAnchors?:string[]}} [options] */
export function validateAstralBlueprint(
  input,
  {
    allowPreset = true,
    allowGrid = true,
    skinKeys = undefined,
    requiredAnchors = [],
  } = {},
) {
  if (input?.grid !== undefined) {
    need(allowGrid, "grid", "像素图纸仅用于公共星屿");
    return validatePixelBlueprint(input, requiredAnchors);
  }
  if (requiredAnchors.length)
    throw new AstralRouteAnchorError(requiredAnchors[0], "missing");
  fields(
    input,
    [
      "version",
      "base",
      "palette",
      "definitions",
      "objects",
      "anchors",
      "skins",
      "preset",
    ],
    "图纸",
  );
  need(input.version === 1, "version", "本工坊图纸需要 version 1");
  need(allowPreset || input.preset === undefined, "preset", "仅房间使用主题");
  const doc = input.preset === undefined ? input : presetOverrides(input);
  need(
    plain(doc.palette) && Object.keys(doc.palette).length <= 64,
    "palette",
    "色板最多 64 色",
  );
  for (const [k, v] of Object.entries(doc.palette)) {
    need(idOK(k), "palette", "色名无效");
    signature(v);
  }
  const palette = { ...basePalette, ...doc.palette };
  const refs = new Map(Object.entries(library)),
    custom = new Set();
  const palettePaint = (v) =>
    typeof v === "string" && v[0] === "$" && own(palette, v.slice(1));
  function color(v, p, gradient = false) {
    need(
      v === "none" ||
        (typeof v === "string" && /^#[a-f\d]{6}$/i.test(v)) ||
        palettePaint(v) ||
        (gradient && astralGradientTokens.has(v)),
      p,
      "未知颜色",
    );
  }
  function patternCost(o, spec, p) {
    const { params = {} } = o;
    fields(params, ["width", "height", "count", "color", "accent"], p);
    const { width, height, count, color, accent } = { ...spec, ...params };
    need(number(width, 4, 160), p + ".width", "宽度范围为 4～160");
    need(number(height, 4, 100), p + ".height", "高度范围为 4～100");
    need(
      Number.isInteger(count) && number(count, 1, 24),
      p + ".count",
      "需要 1～24 的整数",
    );
    for (const [name, value] of Object.entries({ color, accent }))
      need(
        palettePaint(value) ||
          (o.ref === "window-light" && astralGradientTokens.has(value)),
        p + "." + name,
        "需要当前色板的颜色引用，window-light 可用预置渐变",
      );
    return count + 3;
  }
  function shape(s, p) {
    need(plain(s) && own(types, s.shape), p, "未知图元");
    fields(
      s,
      ["shape", "xy", "rotate", "scale", "opacity", ...types[s.shape]],
      p,
    );
    if (s.xy !== undefined) vec(s.xy, 2, -500, 500, p + ".xy");
    for (const [k, min, max] of [
      ["rotate", -360, 360],
      ["scale", 0.04, 10],
      ["opacity", 0, 1],
      ["weight", 0.1, 12],
    ])
      if (s[k] !== undefined)
        need(number(s[k], min, max), p + "." + k, "超出范围");
    if (s.shape === "use") {
      need(idOK(s.ref), p + ".ref", "无效部件名");
      return;
    }
    if (s.shape === "block") {
      vec(s.size, 3, 0.1, 400, p + ".size");
      need(
        Array.isArray(s.faces) && s.faces.length === 3,
        p + ".faces",
        "需要顶、左、右三面颜色",
      );
      s.faces.forEach((v) => color(v, p, true));
      return;
    }
    color(s.fill, p + ".fill", true);
    if (s.stroke !== undefined) color(s.stroke, p + ".stroke");
    if (s.shape === "ellipse") {
      need(number(s.rx, 0.1, 400) && number(s.ry, 0.1, 400), p, "椭圆半径无效");
      return;
    }
    need(
      Array.isArray(s.d) &&
        s.d.length > 0 &&
        s.d.length <= 128 &&
        s.d[0]?.[0] === "M",
      p + ".d",
      "需要以 M 起笔的路径数组",
    );
    s.d.forEach((c) =>
      need(
        Array.isArray(c) &&
          own(arities, c[0]) &&
          c.length === arities[c[0]] + 1 &&
          c.slice(1).every((x) => number(x, -600, 600)),
        p + ".d",
        "需要有效的 M、L、Q、C 或 Z 命令",
      ),
    );
  }
  need(
    Array.isArray(doc.definitions) && doc.definitions.length <= 60,
    "definitions",
    "最多 60 个自定义部件",
  );
  doc.definitions.forEach((d, i) => {
    const p = "definitions[" + i + "]";
    fields(d, ["id", "parts"], p);
    need(
      idOK(d.id) &&
        !custom.has(d.id) &&
        (!refs.has(d.id) || astralNewPartIds.has(d.id)),
      p + ".id",
      "部件名无效或重复",
    );
    need(
      Array.isArray(d.parts) && d.parts.length > 0 && d.parts.length <= 240,
      p + ".parts",
      "每个部件需 1 至 240 个图元",
    );
    d.parts.forEach((s, j) => shape(s, p + ".parts[" + j + "]"));
    refs.set(d.id, d.parts);
    custom.add(d.id);
  });
  const cost = new Map(),
    height = new Map();
  function size(k, stack = []) {
    need(refs.has(k), "ref", "找不到部件 " + k);
    need(
      !stack.includes(k) && stack.length <= 12,
      "ref",
      "部件存在循环引用或嵌套过深",
    );
    if (cost.has(k)) {
      need(stack.length + height.get(k) <= 13, "ref", "嵌套过深");
      return cost.get(k);
    }
    let n = 0,
      h = 1;
    for (const s of refs.get(k)) {
      if (s.shape === "use") {
        n += size(s.ref, [...stack, k]);
        h = Math.max(h, 1 + height.get(s.ref));
      } else n++;
      need(n <= 7000, "ref", "单个部件过于复杂");
    }
    cost.set(k, n);
    height.set(k, h);
    return n;
  }
  for (const k of custom) size(k);
  need(idOK(doc.base), "base", "需要地台部件名");
  let total = size(doc.base);
  const used = new Set();
  need(
    Array.isArray(doc.objects) && doc.objects.length <= 120,
    "objects",
    "最多 120 个摆件",
  );
  doc.objects.forEach((o, i) => {
    const p = "objects[" + i + "]";
    fields(
      o,
      [
        "id",
        "name",
        "ref",
        "at",
        "scale",
        "flip",
        "layer",
        "surface",
        "params",
      ],
      p,
    );
    if (o.layer !== undefined)
      need(
        ["floor", "standing"].includes(o.layer),
        p + ".layer",
        "需要 floor 或 standing",
      );
    need(idOK(o.id) && !used.has(o.id), p + ".id", "摆件 ID 无效或重复");
    used.add(o.id);
    need(
      typeof o.name === "string" && o.name.trim() && o.name.length <= 48,
      p + ".name",
      "需要名字",
    );
    if (o.surface !== undefined)
      need(
        ["floor", "wall-left", "wall-right"].includes(o.surface),
        p + ".surface",
        "未知摆放表面",
      );
    if (o.surface === "wall-left" || o.surface === "wall-right")
      need(
        Array.isArray(o.at) &&
          o.at.length === 2 &&
          number(o.at[0], 0, 1) &&
          number(o.at[1], 0, 46),
        p + ".at",
        "墙沿坐标 t 须在 0～1，高度 h 须在 0～46",
      );
    else vec(o.at, 2, -1, 7, p + ".at");
    need(idOK(o.ref), p + ".ref", "无效引用");
    // Custom v1 drawings can already use these names for their own parts.
    const pattern = refs.has(o.ref) ? undefined : astralPatternSpecs[o.ref];
    if (pattern) total += patternCost(o, pattern, p + ".params");
    else {
      need(o.params === undefined, p + ".params", "仅内置纹样支持参数");
      total += size(o.ref);
    }
    if (o.scale !== undefined)
      need(number(o.scale, 0.1, 3), p + ".scale", "缩放范围为 0.1～3");
    if (o.flip !== undefined)
      need(typeof o.flip === "boolean", p + ".flip", "需要布尔值");
  });
  if (doc.skins !== undefined) {
    need(plain(doc.skins), "skins", "需要外观映射对象");
    for (const [k, v] of Object.entries(doc.skins)) {
      need(idOK(k) && idOK(v), "skins." + k, "需要本地世界已有的种类及部件名");
      need(
        skinKeys === undefined || skinKeys.has(k),
        "skins." + k,
        "未知的家具 ID、作物 ID 或设施种类",
      );
      total += size(v);
    }
  }
  const sockets = new Set();
  need(
    Array.isArray(doc.anchors) && doc.anchors.length <= 120,
    "anchors",
    "最多 120 个位置",
  );
  doc.anchors.forEach((a, i) => {
    const p = "anchors[" + i + "]";
    fields(a, ["slot", "at", "ref"], p);
    need(
      typeof a.slot === "string" &&
        /^(plot\.[1-9][0-9]?|visitor\.[1-9][0-9]{0,2}|facility\.[a-z][a-z0-9_-]{0,47})$/.test(
          a.slot,
        ) &&
        !sockets.has(a.slot),
      p + ".slot",
      "重复或未知的位置",
    );
    sockets.add(a.slot);
    vec(a.at, 2, -1, 7, p + ".at");
    if (a.ref !== undefined) {
      need(
        !a.slot.startsWith("visitor.") && idOK(a.ref),
        p + ".ref",
        "无效位置外观",
      );
      total += size(a.ref);
    }
  });
  need(total <= 18000, "图纸", "展开后的图元过多");
  return input;
}

const patternNames = Object.keys(astralPatternSpecs);
const presetNames = Object.keys(roomPresets);
const roomSkinIds = areaKind("room")
  .furniture.paper()
  .objects.map(({ id }) => id);
export const astralRoomDesignInput =
  "房间星屿 v1 图纸对象。可用墙面 surface、内置纹样 params、固定渐变、skins 或 preset。null 清除自定义，按房主形象恢复默认主题（若有）。先用 room_scene_read({designGuide:true}) 获取完整字段、限制和例子。";

export const astralDesignGuide = Object.freeze({
  version: 1,
  documentation: "docs/ASTRAL-DESIGN.md",
  fields: {
    version:
      "固定为 1。旧图纸继续使用 base、palette、definitions、objects、anchors，可附 skins。房间可以用 preset 及选填覆盖简写。压缩为 JSON 后最多 64,000 字节（UTF-8）。",
    base: "地台引用，常用 room-shell、cottage、glasshouse、hall-deck、field-island、meadow。",
    palette:
      "至多 64 项，以小写色名映射六位十六进制色值。在图元中写 $色名来引用色板。",
    definitions:
      "至多 60 个自定义部件，每个 1 至 240 个图元。可引用已有部件，禁止循环。",
    objects:
      "至多 120 件视觉摆件。每件含 id、name、ref、at，可加 scale、flip、layer、surface。内置纹样可附 params。原家具仍按布局显示。",
    anchors:
      "至多 120 个位置。给已存在的 plot.1–plot.99、visitor.1–visitor.999、facility.<kind> 定坐标。地块和设施可用 ref 选择外观。",
    skins:
      "可选。按房间家具 id、作物 cropId 或实际设施 kind 选本地图元外观。家具仍保留已有入口与动作；居民继续用桌宠形象。",
    coordinates:
      "surface 省略或为 floor 时用 at:[u,v]，轴沿菱形两边，各 -1 至 7，3,3 附近为中央。wall-left 或 wall-right 用 at:[t,h]，t 从内角（0）往外缘（1），h 从地面（0）到墙顶（46）。图元 xy 是局部坐标，x 向右、y 向下。",
    params:
      "仅内置纹样允许可选 params。width 为 4～160、height 为 4～100、count 为 1～24 的整数；color 与 accent 引用 $色板名，window-light 也可用固定渐变。省略参数沿用纹样默认值。",
    gradients:
      "内置 $glow-warm、$glow-cool 可用于图元填色和 window-light。旧图纸声明了同名色板色时仍使用该颜色。不可传入 SVG、url() 或自定义渐变。",
    preset:
      "仅房间使用 tide、sun 或 star。用 version:1 与 preset 选择完整预设，可加覆盖：palette/skins 按键，definitions/objects 按 id，anchors 按 slot。预设摆件可用相同 id 替换或用新 id 新增，不能删除；旧显式图纸若省略 preset 仍使用原图；清除自定义后按角色形象恢复默认主题（若有）。",
    primitives:
      "ellipse: rx/ry/fill，path: d/fill（绝对 M/L/Q/C/Z），block: size=[宽,深,高]/faces=[顶,左,右]，use: ref。共用可选 xy/rotate/scale/opacity；ellipse/path 可加 stroke/weight。",
    renderingLimits:
      "引用深度最多 13 层。每部件展开至多 7000 个图元，整张图纸展开计数至多 18000。",
  },
  parts: [...Object.keys(library), ...patternNames],
  colors: Object.keys(basePalette),
  gradients: [...astralGradientTokens],
  presets: presetNames,
  presetTitles: Object.fromEntries(
    Object.entries(roomPresets).map(([id, { title }]) => [id, title]),
  ),
  roomFurniture: roomSkinIds,
  patterns: astralPatternSpecs,
  wallExample: {
    id: "wall-picture",
    name: "挂画",
    ref: "wall-print",
    surface: "wall-left",
    at: [0.5, 30],
  },
  example: {
    version: 1,
    base: "room-shell",
    palette: { amber: "#dcc38f" },
    definitions: [
      {
        id: "amber-mat",
        parts: [
          {
            shape: "ellipse",
            rx: 15,
            ry: 7,
            fill: "$amber",
            stroke: "$wood",
            weight: 0.8,
          },
          {
            shape: "path",
            d: [["M", -5, 0], ["L", 0, -3], ["L", 5, 0], ["L", 0, 3], ["Z"]],
            fill: "$paper",
          },
        ],
      },
    ],
    objects: [
      {
        id: "amber-mat",
        name: "暖黄小地毯",
        ref: "amber-mat",
        at: [4.2, 4.2],
        layer: "floor",
      },
    ],
    anchors: [],
  },
});
