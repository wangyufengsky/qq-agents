import { palette as basePalette, library } from "./astral-art.mjs";

export const astralBlueprintByteLimit = 64_000;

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
export function validateAstralBlueprint(doc) {
  fields(
    doc,
    [
      "version",
      "base",
      "palette",
      "definitions",
      "objects",
      "anchors",
      "skins",
    ],
    "图纸",
  );
  need(doc.version === 1, "version", "本工坊图纸需要 version 1");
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
  function color(v, p) {
    need(
      v === "none" ||
        (typeof v === "string" &&
          (/^#[a-f\d]{6}$/i.test(v) ||
            (v[0] === "$" && own(palette, v.slice(1))))),
      p,
      "未知颜色",
    );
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
      s.faces.forEach((v) => color(v, p));
      return;
    }
    color(s.fill, p + ".fill");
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
    need(idOK(d.id) && !refs.has(d.id), p + ".id", "部件名无效或重复");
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
    fields(o, ["id", "name", "ref", "at", "scale", "flip", "layer"], p);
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
    vec(o.at, 2, -1, 7, p + ".at");
    need(idOK(o.ref), p + ".ref", "无效引用");
    total += size(o.ref);
    if (o.scale !== undefined)
      need(number(o.scale, 0.1, 3), p + ".scale", "缩放范围为 0.1～3");
    if (o.flip !== undefined)
      need(typeof o.flip === "boolean", p + ".flip", "需要布尔值");
  });
  if (doc.skins !== undefined) {
    need(plain(doc.skins), "skins", "需要外观映射对象");
    for (const [k, v] of Object.entries(doc.skins)) {
      need(idOK(k) && idOK(v), "skins." + k, "需要本地世界已有的种类及部件名");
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
        /^(plot\.[1-9]|visitor\.[1-9][0-9]{0,2}|facility\.[a-z][a-z0-9_-]{0,47})$/.test(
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
  return doc;
}

export const astralDesignGuide = Object.freeze({
  version: 1,
  documentation: "docs/ASTRAL-DESIGN.md",
  fields: {
    version:
      "固定为 1。完整图纸包含 base、palette、definitions、objects、anchors，可附 skins。压缩为 JSON 后最多 64,000 字节（UTF-8）。",
    base: "地台引用，常用 room-shell、cottage、glasshouse、hall-deck、field-island、meadow。",
    palette:
      "至多 64 项，以小写色名映射六位十六进制色值。在图元中写 $色名来引用色板。",
    definitions:
      "至多 60 个自定义部件，每个 1 至 240 个图元。可引用已有部件，禁止循环。",
    objects:
      "至多 120 件视觉摆件。每件含 id、name、ref、at，可加 scale、flip、layer。原家具仍按布局显示。",
    anchors:
      "至多 120 个位置。给已存在的 plot.1–plot.9、visitor.1–visitor.999、facility.<kind> 定坐标。地块和设施可用 ref 选择外观。",
    skins:
      "可选。按作物 cropId 或实际设施 kind 替换其图元外观。居民用桌宠形象。",
    coordinates:
      "at 是 [u,v]，轴沿菱形两边，范围各 -1 至 7。靠近 3,3 为场中央。图元 xy 是局部屏幕坐标，x 向右、y 向下。",
    primitives:
      "ellipse: rx/ry/fill，path: d/fill（绝对 M/L/Q/C/Z），block: size=[宽,深,高]/faces=[顶,左,右]，use: ref。共用可选 xy/rotate/scale/opacity；ellipse/path 可加 stroke/weight。",
    renderingLimits:
      "引用深度最多 13 层。每部件展开至多 7000 个图元，整张图纸展开计数至多 18000。",
  },
  parts: Object.keys(library),
  colors: Object.keys(basePalette),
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
