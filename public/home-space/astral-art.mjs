// Isometric drawing primitives and terrain from the Astral Resident Studio prototype.
import { themeArt } from "./astral-theme-art.mjs";
const palette = {
  grass: "#94ad73",
  moss: "#65865e",
  soil: "#76503e",
  stone: "#a89781",
  cliff: "#6e6870",
  shade: "#454651",
  wood: "#a77c53",
  timber: "#684b40",
  honey: "#ddbb7d",
  roof: "#617e76",
  tile: "#425f63",
  leaf: "#477963",
  sage: "#88a667",
  light: "#d5db96",
  rose: "#d68786",
  gold: "#ecc77c",
  glass: "#a3d3ca",
  fabric: "#527f88",
  paper: "#eee3c8",
  wall: "#d5c5a6",
  ink: "#353b42",
};
const library = Object.create(null);
const el = (x, y, rx, ry, fill, extra = {}) => ({
  shape: "ellipse",
  xy: [x, y],
  rx,
  ry,
  fill,
  ...extra,
});
const path = (d, fill, stroke, weight = 1) => ({
  shape: "path",
  d,
  fill,
  ...(stroke ? { stroke, weight } : {}),
});
const poly = (pts, fill, stroke) =>
  path(
    pts.map(([x, y], i) => [i ? "L" : "M", x, y]).concat([["Z"]]),
    fill,
    stroke,
    0.7,
  );
const line = (pts, c, w = 1) =>
  path(
    pts.map(([x, y], i) => [i ? "L" : "M", x, y]),
    "none",
    c,
    w,
  );
const b = (x, y, w, d, h, ...faces) => ({
  shape: "block",
  xy: [x, y],
  size: [w, d, h],
  faces,
});
const use = (ref, x = 0, y = 0, scale = 1, rotate = 0) => ({
  shape: "use",
  ref,
  xy: [x, y],
  scale,
  rotate,
});
const curve = (d, c, w) => path(d, "none", c, w);
const wood = (x, y, w, d, h) => b(x, y, w, d, h, "$honey", "$wood", "$timber");
function seed(i) {
  let s = i;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
function plank(x1, y1, x2, y2, w, c) {
  return line(
    [
      [x1, y1],
      [x2, y2],
    ],
    c,
    w,
  );
}
function blossom(x, y, color, r = 1) {
  return [...Array(5)]
    .map((_, i) => {
      let a = i * Math.PI * 0.4;
      return el(
        x + Math.cos(a) * r,
        y + Math.sin(a) * r,
        r * 0.88,
        r * 0.8,
        color,
      );
    })
    .concat(el(x, y, r * 0.6, r * 0.6, "$gold"));
}
function sprig(x, y, h) {
  return [
    curve(
      [
        ["M", x, y],
        ["Q", x - 2, y - h * 0.55, x + 1, y - h],
      ],
      "$leaf",
      1.1,
    ),
    ...[0.27, 0.52, 0.75].flatMap((t, i) => [
      el(x - 2, y - h * t, 3.3, 1.35, i % 2 ? "$leaf" : "$sage", {
        rotate: 27,
      }),
      el(x + 2.1, y - h * t - 2, 3.4, 1.5, "$light", { rotate: -30 }),
    ]),
  ];
}
library["island-rock"] = (() => {
  const rnd = seed(32),
    o = [],
    pts = [
      [-153, 0],
      [-124, 16],
      [-98, 29],
      [-70, 40],
      [-43, 55],
      [-19, 63],
      [0, 70],
      [33, 56],
      [68, 42],
      [100, 28],
      [126, 15],
      [153, 0],
    ];
  const bottom = pts.map(([x, y], i) => [
    x * 0.9,
    y + 12 + (i === 0 || i === pts.length - 1 ? 0 : rnd() * 19),
  ]);
  for (let i = 0; i < pts.length - 1; i++) {
    let a = pts[i],
      c = pts[i + 1],
      d = bottom[i + 1],
      e = bottom[i],
      cut = [(a[0] + c[0]) * 0.5, (a[1] + c[1]) * 0.5 + 5 + rnd() * 7];
    o.push(
      poly([a, c, d, e], ["$cliff", "$stone", "#857b79", "#786d70"][i % 4]),
      poly([a, cut, e], i < 6 ? "#9d8a77" : "#615f68"),
      poly([cut, d, e], i % 2 ? "#7a7174" : "#695f65"),
    );
    for (let k = 0; k < 2; k++) {
      let x = a[0] + (c[0] - a[0]) * 0.35 + k * 3,
        y = a[1] + k + 3;
      o.push(plank(x, y, x - 2, y + 4 + rnd() * 6, 0.65, "#c3ae94"));
    }
  }
  return o;
})();
library["meadow"] = (() => {
  const rnd = seed(73),
    o = [
      use("island-rock"),
      poly(
        [
          [-154, 0],
          [-3, -75],
          [153, 0],
          [1, 73],
        ],
        "$moss",
      ),
      poly(
        [
          [-152, -2],
          [-1, -76],
          [151, -2],
          [1, 68],
        ],
        "$grass",
      ),
    ];
  for (let i = 0; i < 290; i++) {
    let u = rnd(),
      v = rnd(),
      x = (u - v) * 148,
      y = (u + v - 1) * 71 - 1;
    let color = ["$moss", "$light", "#93a370", "#c3c48f"][i % 4];
    o.push(
      el(x, y, 1 + rnd() * 1.8, 0.45 + rnd() * 0.55, color, { opacity: 0.66 }),
    );
    if (i % 4 === 0) o.push(plank(x, y, x + 1.3, y - 1.8, 0.65, color));
  }
  for (let i = 0; i < 58; i++) {
    let t = rnd(),
      x = (i % 2 ? 1 : -1) * t * 148,
      y = (1 - t) * 67 - 3 + rnd() * 3;
    o.push(plank(x, y, x - 1.2, y + 3 + rnd() * 4, 1.05, "$moss"));
    if (i % 5 === 0) o.push(...blossom(x, y - 1, "$paper", 0.7));
  }
  return o;
})();
library["deck"] = (() => {
  let o = [
    use("island-rock"),
    b(0, 2, 170, 170, 5, "$honey", "$wood", "$timber"),
  ];
  for (let i = 1; i < 21; i++) {
    let t = i / 21;
    o.push(
      line(
        [
          [-149 + 149 * t, -3 - 73 * t],
          [149 * t, 70 - 73 * t],
        ],
        "$wood",
        0.65,
      ),
    );
    for (let j = 0; j < 3; j++) {
      let f = (j + (i % 2 ? 0.32 : 0.65)) / 3;
      o.push(
        plank(
          -149 + 149 * t + 149 * f,
          -3 - 73 * t + 73 * f,
          -149 + 149 * t + 149 * f + 5,
          -3 - 73 * t + 73 * f - 2.4,
          0.58,
          "$wood",
        ),
      );
    }
  }
  return o;
})();
function fence(x, y, dir) {
  let o = [];
  for (const h of [5, 11])
    o.push(
      plank(x, y - h, x + dir * 134, y - 62 - h, 2, "$wood"),
      plank(x, y - h - 1, x + dir * 134, y - 63 - h, 0.65, "$honey"),
    );
  for (let i = 0; i < 7; i++) {
    let dx = dir * i * 22,
      dy = -i * 10.2;
    o.push(wood(x + dx, y + dy, 2.6, 2.6, 15));
  }
  return o;
}
library["field-island"] = [
  use("meadow"),
  ...fence(-137, -3, 1),
  ...fence(138, -3, -1),
];
function cottage(glass = false, windows = true) {
  let o = [use("deck")],
    a = [-149, -2],
    c = [0, -75],
    e = [148, -2],
    wall = glass ? 66 : 46;
  const wallpanel = (p, q, fill) =>
    poly([p, q, [q[0], q[1] - wall], [p[0], p[1] - wall]], fill);
  o.push(
    wallpanel(a, c, glass ? "#9abfbd" : "$paper"),
    wallpanel(c, e, glass ? "#b2d2c7" : "$wall"),
  );
  for (let side of [-1, 1]) {
    let start = [0, -75],
      end = [side * 147, -3];
    for (let i = 0; i < 7; i++) {
      let t = i / 6,
        x = end[0] * t,
        y = start[1] + 72 * t;
      o.push(
        plank(x, y, x, y - wall, glass ? 2 : 2.7, glass ? "$tile" : "$wood"),
      );
    }
    for (let k of [0, 1])
      o.push(
        plank(
          0,
          -75 - wall * k,
          side * 148,
          -3 - wall * k,
          3,
          glass ? "$tile" : "$timber",
        ),
      );
    if (glass) {
      o.push(
        plank(0, -75 - wall * 0.43, side * 148, -3 - wall * 0.43, 1.5, "$roof"),
      );
      for (let j = 0; j < 5; j++) {
        let x = side * (9 + j * 25),
          y = -74 + (9 + j * 25) * 0.48;
        o.push(plank(x, y - 10, x + side * 6, y - 27, 1, "#d7e9d9"));
      }
    } else {
      for (let k = 1; k < 4; k++)
        o.push(plank(0, -75 - k * 3, side * 148, -3 - k * 3, 1, "$wood"));
      if (!windows) continue;
      const wx = side * 68,
        wy = -42;
      o.push(
        poly(
          [
            [wx - 22, wy - side * 10 - 13],
            [wx + 22, wy + side * 10 - 13],
            [wx + 22, wy + side * 10 - 39],
            [wx - 22, wy - side * 10 - 39],
          ],
          "$glass",
          "$timber",
        ),
        plank(wx, wy - 13, wx, wy - 39, 1.5, "$timber"),
        plank(
          wx - 22,
          wy - side * 10 - 25,
          wx + 22,
          wy + side * 10 - 25,
          1.3,
          "$timber",
        ),
      );
    }
  }
  if (glass) {
    o.push(
      plank(-149, -68, -10, -145, 3, "$roof"),
      plank(-10, -145, 148, -68, 3, "$roof"),
      plank(-10, -145, 0, -141, 3, "$tile"),
    );
  }
  return o;
}
library["cottage"] = cottage(false);
library["glasshouse"] = cottage(true);
library["room-shell"] = cottage(false, false);
library["bed-soil"] = [
  b(0, 0, 17, 17, 3, "$wood", "$timber", "$soil"),
  b(0, -2.6, 15.2, 15.2, 0.6, "$soil", "$wood", "$soil"),
  ...Array.from({ length: 5 }, (_, i) =>
    line(
      [
        [-11 + i * 2.3, -2 - i * 1.1],
        [i * 2.3, 3.2 - i * 1.1],
      ],
      "#a27b58",
      0.63,
    ),
  ),
];
library["sprout"] = [...sprig(-2, 0, 7), ...sprig(2, 1, 8)];
library["mint"] = [...sprig(-4, 0, 9), ...sprig(3, 1, 12), ...sprig(0, -1, 15)];
library["rose-bush"] = [
  ...sprig(-3, 1, 13),
  ...sprig(3, 1, 16),
  ...blossom(-4, -12, "$rose", 2.5),
  ...blossom(4, -15, "#df9d9a", 2.8),
  ...blossom(0, -7, "#d48484", 1.7),
];
library["sunflower"] = [
  ...sprig(-3, 1, 16),
  ...sprig(4, 2, 13),
  ...blossom(-3, -16, "#dfaa46", 3.6),
  el(-3, -16, 2.2, 2.2, "#86643e"),
  ...blossom(4, -11, "$gold", 2.7),
  el(4, -11, 1.7, 1.7, "$wood"),
];
library["berry"] = [
  ...sprig(-3, 0, 10),
  ...sprig(1, 1, 11),
  ...sprig(5, -1, 8),
  el(3, -4, 2.6, 3.2, "#c97668"),
  el(-3, -4.5, 2.1, 2.8, "#db8a79"),
];
library["tree"] = (() => {
  const rnd = seed(325),
    o = [
      el(2, 1, 13, 4.2, "#53755e", { opacity: 0.37 }),
      wood(0, 1, 3.5, 3.8, 22),
      curve(
        [
          ["M", 0, -6],
          ["Q", -1, -15, -9, -20],
        ],
        "$timber",
        1.8,
      ),
      plank(0, -12, 8, -23, 1.6, "$wood"),
    ];
  function crown(cx, cy, rx, ry, fill) {
    const rim = [];
    for (let i = 0; i < 19; i++) {
      let a = (i * 2 * Math.PI) / 18,
        j = 0.89 + rnd() * 0.16;
      rim.push([cx + rx * j * Math.cos(a), cy + ry * j * Math.sin(a)]);
    }
    const d = [["M", ...rim[0]]];
    for (let i = 1; i < rim.length; i++) {
      let m = ((i - 0.5) * Math.PI) / 9;
      d.push([
        "Q",
        cx + rx * 1.08 * Math.cos(m),
        cy + ry * 1.08 * Math.sin(m),
        ...rim[i],
      ]);
    }
    d.push(["Z"]);
    return path(d, fill);
  }
  o.push(
    crown(0, -22, 14, 12, "$leaf"),
    crown(-6, -27, 11, 11, "$moss"),
    crown(6, -25, 10, 10, "$sage"),
    crown(0, -34, 10, 9, "$sage"),
    crown(-5, -35, 7.3, 6, "#b1be80"),
  );
  for (let i = 0; i < 94; i++) {
    const a = rnd() * Math.PI * 2,
      r = Math.sqrt(rnd()),
      x = Math.cos(a) * r * 13,
      y = -27 + Math.sin(a) * r * 14;
    const color = (
      x + y + 27 < 0
        ? ["$light", "#a5b57b", "$sage"]
        : ["#70966c", "$leaf", "#92ab77"]
    )[i % 3];
    o.push(
      el(x, y, 0.6 + rnd() * 1.35, 0.48 + rnd() * 0.37, color, {
        rotate: rnd() * 62 - 31,
      }),
    );
  }
  return o;
})();
library["warehouse"] = [
  wood(0, 0, 23, 19, 20),
  poly(
    [
      [-22, -19],
      [0, -34],
      [23, -21],
      [2, -8],
    ],
    "$roof",
  ),
  poly(
    [
      [-22, -19],
      [-14, -31],
      [4, -39],
      [0, -34],
    ],
    "$tile",
  ),
  poly(
    [
      [-14, -31],
      [4, -39],
      [23, -28],
      [23, -21],
      [0, -34],
    ],
    "$roof",
  ),
  ...Array.from({ length: 8 }, (_, i) =>
    plank(
      -14 + i * 2.4,
      -30 - i * 0.91,
      4 + i * 2.4,
      -20 - i * 0.91,
      0.6,
      "#95aaa0",
    ),
  ),
  poly(
    [
      [2, -8],
      [10, -12],
      [10, -3],
      [2, 1],
    ],
    "$timber",
  ),
  plank(1, -9, 11, -14, 1.4, "$honey"),
  wood(-12, 0, 7, 6, 5),
  wood(-5, 3, 5, 5, 4),
];
library["warehouse"].push(
  ...Array.from({ length: 5 }, (_, i) =>
    plank(-16, -13 + i * 2.15, -1, -6 + i * 2.15, 0.5, "$wood"),
  ),
  poly(
    [
      [-15, -15],
      [-8, -12],
      [-8, -6],
      [-15, -9],
    ],
    "$glass",
    "$timber",
  ),
  plank(-11, -13, -11, -7, 0.7, "$timber"),
  plank(-15, -12, -8, -9, 0.7, "$timber"),
  plank(4, -7, 4, 0.1, 0.6, "$wood"),
  plank(7, -9, 7, -1, 0.6, "$wood"),
  el(8, -5, 0.8, 0.75, "$gold"),
  plank(-21, -18, 2, -7, 2, "$timber"),
  plank(2, -7, 24, -19, 1.7, "$wood"),
  ...Array.from({ length: 7 }, (_, i) =>
    plank(
      -10 + i * 3,
      -26 - i * 0.1,
      -4 + i * 3,
      -23 - i * 0.1,
      0.6,
      "#9ca798",
    ),
  ),
);
library["workbench"] = [
  ...[
    [0, 4],
    [-13, -1],
    [13, -1],
    [0, -7],
  ].map(([x, y]) => wood(x, y, 2.5, 2.5, 9)),
  wood(0, -8, 20, 12, 2.2),
  wood(-2, -11, 5, 4, 1.5),
  el(6, -13, 2, 1, "$paper"),
  plank(5, -13, 5, -17, 1, "$timber"),
];
library["birdbath"] = [
  b(0, 0, 8, 8, 2, "$stone", "$cliff", "$shade"),
  b(0, -1, 3.6, 3.6, 9, "$stone", "$cliff", "$shade"),
  el(0, -10, 9, 4.2, "$cliff"),
  el(0, -12, 9.5, 4, "$stone"),
  el(0, -12, 7.2, 2.6, "$glass"),
  el(2, -12, 2.3, 0.45, "$paper"),
];
library["floor-bed"] = [
  wood(0, 1, 25, 37, 4),
  b(0, -3, 24, 35, 3, "$paper", "$honey", "$wood"),
  b(4, -4, 23, 23, 3, "$fabric", "$tile", "$roof"),
  b(-9, -9, 18, 8, 2, "$paper", "$honey", "$wood"),
  ...Array.from({ length: 7 }, (_, i) =>
    el(-5 + (i % 4) * 4, -6 + Math.floor(i / 4) * 3, 1, 0.6, "$gold"),
  ),
];
library["bookcase"] = [
  wood(0, 0, 25, 7, 31),
  ...[-6, -15, -24].flatMap((y, k) => [
    poly(
      [
        [-13, y - 5],
        [8, y + 5],
        [8, y + 10],
        [-13, y],
      ],
      "$timber",
    ),
    ...Array.from({ length: 8 }, (_, j) => {
      let x = -12 + j * 2.65;
      return plank(
        x,
        y + j * 1.24 - 4,
        x,
        y + j * 1.24 - 0.3,
        1.8,
        ["$fabric", "$rose", "$honey", "$sage"][(j + k) % 4],
      );
    }),
  ]),
];
library["bookcase"].push(
  plank(-14, -36, 8, -25, 1.4, "$honey"),
  plank(8, -26, 8, 3, 1.5, "$wood"),
);
library["writing-desk"] = [
  use("workbench", 0, 0, 1.6),
  poly(
    [
      [-9, -16],
      [-4, -19],
      [2, -16],
      [-4, -13],
    ],
    "$paper",
  ),
  plank(-6, -16, -3, -17, 0.5, "$wood"),
  b(8, -14, 3, 3, 1, "$gold", "$timber", "$wood"),
  plank(8, -15, 8, -23, 1.3, "$timber"),
  el(8, -22, 4, 1.5, "$honey"),
  poly(
    [
      [4, -23],
      [6, -28],
      [10, -28],
      [12, -23],
    ],
    "$gold",
  ),
];
library["round-rug"] = [
  el(0, 0, 20, 10, "$fabric"),
  el(0, 0, 17.2, 8.4, "none", { stroke: "$honey", weight: 0.8 }),
  ...Array.from({ length: 9 }, (_, i) =>
    el(((i % 3) - 1) * 5, (Math.floor(i / 3) - 1) * 2.5, 0.75, 0.45, "$paper"),
  ),
];
library["round-rug"].push(
  el(0, 0, 15.8, 7.7, "none", { stroke: "$honey", weight: 0.42 }),
  ...Array.from({ length: 24 }, (_, i) => {
    const a = (i * Math.PI) / 12,
      x = 18.9 * Math.cos(a),
      y = 9.2 * Math.sin(a);
    return line(
      [
        [x, y],
        [x * 1.13, y * 1.13],
      ],
      "$paper",
      0.55,
    );
  }),
);
library["herb-pot"] = [
  b(0, 0, 6, 6, 6, "$soil", "$wood", "$timber"),
  use("mint", 0, -5, 0.9),
];
for (const k of ["cottage", "glasshouse"]) {
  const wall = library[k];
  for (const side of [-1, 1])
    for (let j = 0; j < 3; j++) {
      const cx = side * (30 + j * 38),
        cy = -80 + (30 + j * 38) * 0.49 + (k === "glasshouse" ? -55 : -35);
      wall.push(
        curve(
          [
            ["M", cx - 10, cy - 5],
            ["Q", cx - 4, cy + 10, cx + 5, cy + 9],
            ["Q", cx + 9, cy + 9, cx + 14, cy + 15],
          ],
          "$leaf",
          0.8,
        ),
      );
      for (let i = 0; i < 9; i++) {
        let tx = cx - 10 + i * 2.8,
          ty = cy - 5 + Math.sin(((i / 8) * Math.PI) / 2) * 17;
        wall.push(
          el(tx, ty, 1.6, 1, i % 3 ? "$sage" : "$light", {
            rotate: i % 2 ? 28 : -30,
          }),
        );
      }
    }
}
const meadow = library["field-island"],
  wild = seed(408);
for (let i = 0; i < 55; i++) {
  let along = wild() * 126,
    side = i % 2 ? 1 : -1,
    x = side * (140 - along),
    y = -4 - along * 0.46 + wild() * 4;
  meadow.push(plank(x, y, x + 1, y - 2 - wild() * 3, 0.75, "$leaf"));
  if (i % 4 === 0)
    meadow.push(...blossom(x, y - 3, i % 3 ? "$paper" : "$gold", 0.75));
}
for (let i = 0; i < 7; i++) {
  const x = -95 + i * 6.2,
    y = -15 + i * 3.3;
  meadow.push(
    el(x, y, 3.8, 1.6, "#b4ad8d"),
    plank(x - 2, y - 0.35, x + 1, y - 0.85, 0.55, "#d4cba4"),
  );
}

{
  const box = (xy, size, faces) => ({ shape: "block", xy, size, faces });
  const oval = (xy, rx, ry, fill, extra = {}) => ({
    shape: "ellipse",
    xy,
    rx,
    ry,
    fill,
    ...extra,
  });
  const path = (d, fill, stroke, weight = 0.85) => ({
    shape: "path",
    d,
    fill,
    ...(stroke ? { stroke, weight } : {}),
  });
  const line = (a, b, stroke, weight = 1) =>
    path(
      [
        ["M", ...a],
        ["L", ...b],
      ],
      "none",
      stroke,
      weight,
    );
  const ref = (id, x = 0, y = 0, scale = 1) => ({
    shape: "use",
    ref: id,
    xy: [x, y],
    scale,
  });
  const wood = ["$honey", "$wood", "$timber"],
    blue = ["$fabric", "$tile", "$roof"];
  const parts = {
    "low-sofa": [
      box([0, 0], [24, 13, 4], wood),
      box([0, -4], [24, 13, 4], blue),
      box([-6, -9], [24, 3, 10], blue),
      box([9, -3], [3, 12, 8], blue),
      box([-10, -6], [3, 12, 8], blue),
      oval([-4, -12], 3, 3.5, "$gold"),
      oval([2, -9], 3, 2.7, "$rose"),
    ],
    "tea-tray": [
      box([0, 0], [17, 13, 5], wood),
      oval([0, -6], 5, 2.4, "$tile"),
      oval([0, -8], 2.5, 2.3, "$glass"),
      oval([3, -8], 1.25, 0.8, "$honey"),
      oval([-5, -7], 1.6, 1, "$paper"),
    ],
    "letter-board": [
      box([-8, 0], [2, 2, 23], wood),
      box([8, 0], [2, 2, 18], wood),
      path(
        [
          ["M", -12, -25],
          ["L", 12, -18],
          ["L", 12, -5],
          ["L", -12, -12],
          ["Z"],
        ],
        "$wood",
        "$timber",
        1.3,
      ),
      ...[-7, -2, 4].map((x, i) =>
        path(
          [
            ["M", x, -20 + i],
            ["L", x + 4, -19 + i],
            ["L", x + 4, -14 + i],
            ["L", x, -15 + i],
            ["Z"],
          ],
          i % 2 ? "$gold" : "$paper",
        ),
      ),
      line([-12, -25], [12, -18], "$honey", 2),
    ],
    "star-gate": [
      box([-11, 0], [5, 5, 3], wood),
      box([11, 0], [5, 5, 3], wood),
      path(
        [
          ["M", -11, 0],
          ["L", -11, -21],
          ["Q", -11, -35, 0, -37],
          ["Q", 11, -35, 11, -21],
          ["L", 11, 0],
        ],
        "none",
        "$timber",
        3.2,
      ),
      path(
        [
          ["M", -11, -21],
          ["Q", 0, -48, 11, -21],
        ],
        "none",
        "$gold",
        1.4,
      ),
      line([0, -36], [0, -29], "$honey", 0.7),
      oval([0, -28], 2, 2, "$gold"),
    ],
    "writing-easel": [
      line([-7, 1], [1, -24], "$wood", 2.2),
      line([1, -24], [9, 1], "$timber", 2.2),
      line([0, -20], [-1, 3], "$honey", 1.6),
      path(
        [["M", -7, -24], ["L", 7, -22], ["L", 7, -10], ["L", -8, -12], ["Z"]],
        "$paper",
        "$wood",
      ),
      path(
        [
          ["M", -4, -14],
          ["Q", -4, -21, 3, -21],
          ["Q", 4, -15, -4, -14],
        ],
        "$sage",
        "$leaf",
      ),
      line([-8, -11], [8, -9], "$honey", 2.1),
    ],
    "pattern-table": [
      ref("workbench", 0, 0, 1.6),
      path(
        [["M", -11, -18], ["L", -3, -22], ["L", 10, -16], ["L", 3, -12], ["Z"]],
        "$paper",
      ),
      box([5, -18], [4, 4, 2], wood),
      line([-7, -17], [-2, -19], "$ink", 0.7),
    ],
    "rose-vase": [
      oval([0, -1], 3, 1.3, "$tile"),
      path(
        [
          ["M", -2, 0],
          ["Q", -5, -3, -2, -7],
          ["L", -2, -10],
          ["L", 1, -10],
          ["Q", 1, -7, 3, -4],
          ["Q", 4, 0, -2, 0],
          ["Z"],
        ],
        "$glass",
        "$roof",
        0.5,
      ),
      line([0, -8], [1, -17], "$leaf", 1),
      oval([3, -13], 2, 1, "$sage", { rotate: -27 }),
      oval([1, -18], 3.3, 2.8, "$rose"),
      oval([0, -18], 1.6, 1.4, "$paper"),
    ],
    "planter-box": [
      box([0, 0], [15, 8, 5], wood),
      ref("mint", -4, -6, 0.8),
      ref("rose-bush", 4, -4, 0.66),
    ],
    "star-chart": [
      box([0, 0], [4, 4, 3], wood),
      line([0, 0], [0, -21], "$timber", 2),
      oval([0, -21], 7.8, 7.8, "$fabric", { stroke: "$honey", weight: 1 }),
      line([-4, -17], [1, -25], "$paper", 0.6),
      line([1, -25], [4, -20], "$paper", 0.6),
      ...[
        [1, -25],
        [-4, -17],
        [4, -20],
        [-3, -22],
      ].map(([x, y]) => oval([x, y], 0.8, 0.8, "$gold")),
    ],
    "hall-deck": [
      ref("deck"),
      ...[-0.85, -0.45, 0, 0.45, 0.85].map((t) =>
        box([t * 125, -58 + Math.abs(t) * 59], [5, 5, 10], wood),
      ),
      line([-108, -19], [0, -68], "$wood", 2),
      line([0, -68], [108, -19], "$wood", 2),
    ],
  };
  Object.assign(library, parts);
}
Object.assign(library, {
  nameplate: [
    poly(
      [
        [-10, -2],
        [10, 7],
        [10, 14],
        [-10, 5],
      ],
      "$paper",
      "$timber",
    ),
    plank(-6, 3, 6, 8, 0.8, "$wood"),
  ],
  "paper-book": [
    poly(
      [
        [-9, -2],
        [2, -7],
        [10, -2],
        [-1, 3],
      ],
      "$paper",
      "$timber",
    ),
    plank(1, -6, -1, 2, 0.8, "$honey"),
    plank(3, -3, 7, -1, 0.45, "$wood"),
  ],
  "study-writing-desk": [
    use("light-desk", 0, 0, 1.12),
    poly(
      [
        [-12, -10],
        [6, -5],
        [6, 0],
        [-12, -5],
      ],
      "$wood",
      "$timber",
    ),
    el(-5, -5, 1.05, 0.75, "$gold"),
    use("paper-book", 5, -13, 0.65),
    el(10, -13, 1.4, 1.1, "$ink"),
    plank(11, -13, 14, -19, 0.7, "$gold"),
  ],
  "study-library": [
    use("bookcase", 0, 0, 1.05),
    use("bookcase", 22, 9, 0.93),
    use("paper-book", 9, 5, 0.58),
  ],
  "standing-lamp": [
    el(0, 0, 6, 2.6, "$wood"),
    plank(0, 0, 0, -22, 2, "$timber"),
    poly(
      [
        [-6, -20],
        [-4, -29],
        [4, -29],
        [7, -20],
      ],
      "$gold",
      "$wood",
    ),
    el(0, -20, 5, 0.8, "$paper"),
  ],
  "desk-lamp": [
    el(0, 0, 4, 1.6, "$wood"),
    plank(0, 0, 0, -8, 1.2, "$timber"),
    poly(
      [
        [-5, -7],
        [-3, -13],
        [3, -13],
        [5, -7],
      ],
      "$gold",
      "$wood",
    ),
  ],
  "wood-window": [
    poly(
      [
        [-17, -22],
        [17, -5],
        [17, 11],
        [-17, -6],
      ],
      "$glass",
      "$timber",
    ),
    plank(0, -13, 0, 3, 1.4, "$timber"),
    plank(-17, -14, 17, 3, 1.4, "$timber"),
    plank(-18, -6, 18, 12, 2.2, "$honey"),
  ],
  "wood-curtains": [
    poly(
      [
        [-17, -24],
        [-10, -21],
        [-13, -12],
        [-10, -2],
        [-17, -5],
      ],
      "$fabric",
      "$timber",
    ),
    poly(
      [
        [10, -11],
        [18, -7],
        [18, 12],
        [10, 8],
        [13, 0],
      ],
      "$fabric",
      "$timber",
    ),
  ],
  "short-curtains": [
    poly(
      [
        [-17, -24],
        [18, -7],
        [18, -1],
        [-17, -18],
      ],
      "$fabric",
      "$timber",
    ),
    plank(-17, -23, 18, -6, 1, "$gold"),
  ],
  "wall-print": [
    poly(
      [
        [-10, -14],
        [10, -5],
        [10, 8],
        [-10, -1],
      ],
      "$paper",
      "$timber",
    ),
    poly(
      [
        [-8, -2],
        [-3, -7],
        [0, -2],
        [4, -2],
        [8, 5],
      ],
      "$sage",
    ),
    el(-4, -8, 1.3, 1.4, "$gold"),
  ],
  envelope: [
    poly(
      [
        [-10, -7],
        [10, 3],
        [10, 13],
        [-10, 3],
      ],
      "$paper",
      "$wood",
    ),
    line(
      [
        [-10, -7],
        [0, 5],
        [10, 3],
      ],
      "$wood",
      0.65,
    ),
    el(0, 5, 1.4, 1.45, "$rose"),
  ],
  "light-desk": [
    wood(-11, 0, 2, 2, 12),
    wood(11, 0, 2, 2, 12),
    wood(-1, 5, 2, 2, 12),
    wood(0, -11, 20, 12, 2.2),
  ],
  "open-shelf": [
    wood(-11, 0, 2, 6, 19),
    wood(9, 0, 2, 6, 18),
    wood(0, -14, 21, 7, 2),
    wood(0, -6, 21, 7, 2),
    use("paper-book", 5, -15, 0.48),
  ],
  "tall-plant": [
    b(0, 0, 7, 7, 8, "$soil", "$wood", "$timber"),
    use("mint", 0, -6, 1.45),
  ],
  "wood-bench": [
    wood(-11, 0, 3, 5, 7),
    wood(11, 0, 3, 5, 7),
    wood(0, -6, 26, 9, 2.4),
    plank(-10, -6, -10, -14, 1.6, "$timber"),
    plank(12, -6, 12, -14, 1.6, "$timber"),
    plank(-10, -14, 12, -14, 3, "$wood"),
  ],
  "field-shelter": [
    path(
      [
        ["M", -11, 3],
        ["L", -11, -8],
        ["Q", -9, -24, 0, -23],
        ["Q", 9, -24, 11, -8],
        ["L", 11, 3],
        ["Z"],
      ],
      "$glass",
      "$tile",
      0.8,
    ),
    plank(-9, -8, 9, -8, 0.65, "$paper"),
  ].map((part) => ({ ...part, opacity: 0.34 })),
  "market-stall": [
    use("workbench", 0, 0, 1.14),
    plank(-13, -7, -13, -25, 1.7, "$timber"),
    plank(11, -7, 11, -24, 1.7, "$timber"),
    poly(
      [
        [-16, -26],
        [8, -29],
        [15, -19],
        [-11, -17],
      ],
      "$rose",
      "$wood",
    ),
    plank(-5, -27, 0, -18, 2.6, "$paper"),
    plank(3, -28, 9, -18, 2.6, "$paper"),
  ],
  "wind-chime": [
    wood(0, 0, 5, 5, 3),
    plank(0, -3, 0, -29, 2, "$timber"),
    path(
      [
        ["M", 0, -29],
        ["Q", 9, -35, 14, -26],
      ],
      "none",
      "$timber",
      1.5,
    ),
    plank(10, -26, 18, -22, 1.4, "$honey"),
    ...[10, 13.5, 17].flatMap((x, index) => [
      plank(x, -26 + index * 1.5, x, -14 + index * 0.5, 0.6, "$wood"),
      plank(x, -19 + index, x, -14 + index * 0.5, 1.4, "$gold"),
    ]),
    el(13.5, -13.4, 1.8, 1.3, "$glass"),
  ],
  "drying-rack": [
    wood(-13, 2, 2.4, 2.4, 24),
    wood(12, 2, 2.4, 2.4, 24),
    plank(-14, -20, 12, -20, 2.2, "$wood"),
    ...[-8, 0, 8].flatMap((x, index) => [
      plank(x, -20, x - 2, -7, 0.85, "$leaf"),
      el(x - 2, -9, 2.7, 4.5, ["$rose", "$paper", "$gold"][index], {
        rotate: 18,
      }),
      el(x + 1, -11, 2.5, 2.5, "$sage"),
    ]),
  ],
  "world-prop": [
    wood(0, 0, 13, 11, 8),
    poly(
      [
        [-7, -10],
        [1, -14],
        [8, -10],
        [0, -6],
      ],
      "$sage",
      "$leaf",
    ),
  ],
});

Object.assign(library, themeArt, {
  hammock: [
    plank(-21, -18, -21, 1, 2.2, "$timber"),
    plank(21, -18, 21, 1, 2.2, "$timber"),
    path(
      [["M", -20, -14], ["Q", 0, 1, 20, -14], ["Q", 0, 13, -20, -14], ["Z"]],
      "$fabric",
      "$timber",
      1,
    ),
    curve(
      [
        ["M", -20, -13],
        ["Q", 0, 7, 20, -13],
      ],
      "$paper",
      1.2,
    ),
  ],
});

const astralNewPartIds = new Set(["hammock", ...Object.keys(themeArt)]);
export { palette, library, astralNewPartIds };
