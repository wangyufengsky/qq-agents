// Theme objects are drawn in local coordinates and use the shared Astral palette.
const ellipse = (x, y, rx, ry, fill, extra) => ({
  shape: "ellipse",
  xy: [x, y],
  rx,
  ry,
  fill,
  ...extra,
});
const path = (d, fill, stroke, weight, extra) => ({
  shape: "path",
  d,
  fill,
  ...(stroke && { stroke, weight }),
  ...extra,
});
const line = (points, stroke, weight = 1) =>
  path(
    points.map(([x, y], i) => [i ? "L" : "M", x, y]),
    "none",
    stroke,
    weight,
  );
const polygon = (points, fill, stroke, weight = 0.7) =>
  path(
    points.map(([x, y], i) => [i ? "L" : "M", x, y]).concat([["Z"]]),
    fill,
    stroke,
    weight,
  );
const box = (x, y, w, d, h, top, left, right) => ({
  shape: "block",
  xy: [x, y],
  size: [w, d, h],
  faces: [top, left, right],
});
const rect = (x, y, w, h, fill, stroke, weight) =>
  polygon(
    [
      [x, y],
      [x + w, y],
      [x + w, y + h],
      [x, y + h],
    ],
    fill,
    stroke,
    weight,
  );
const curve = (d, stroke, weight = 1, extra) =>
  path(d, "none", stroke, weight, extra);

function wave(width, y, count, amplitude) {
  const step = width / count;
  return [
    ["M", 0, y],
    ...Array.from({ length: count }, (_, i) => [
      "Q",
      (i + 0.5) * step,
      y - amplitude * (i % 2 ? -1 : 1),
      (i + 1) * step,
      y,
    ]),
  ];
}

function star(x, y, radius, fill) {
  return polygon(
    Array.from({ length: 8 }, (_, index) => {
      const angle = (index * Math.PI) / 4;
      const length = radius * (index % 2 ? 0.24 : 1);
      return [x + Math.cos(angle) * length, y + Math.sin(angle) * length];
    }),
    fill,
  );
}

function fish(x, y, fill) {
  return [
    ellipse(x, y, 3.6, 1.55, fill),
    polygon(
      [
        [x - 2.4, y],
        [x - 5.5, y - 1.7],
        [x - 5.2, y + 1.8],
      ],
      fill,
    ),
    ellipse(x + 1.9, y - 0.25, 0.32, 0.32, "$ink"),
  ];
}

function constellation(points) {
  return [
    line(points, "$gold", 0.48),
    ...points.map(([x, y], i) =>
      i % 3 === 0
        ? star(x, y, 1.48, "$light")
        : ellipse(x, y, 0.62, 0.62, "$light"),
    ),
  ];
}

const tideCrest = wave(148, 0, 26, 4.4);
const framedPaper = (x) => [
  rect(x, -5, 10, 10, "$wood"),
  rect(x + 0.9, -4.1, 8.2, 8.2, "$paper"),
];

export const themeArt = {
  "theme-room-frame": [
    line(
      [
        [0, 45],
        [0, 0],
        [148, 0],
        [148, 45],
      ],
      "$timber",
      2.7,
    ),
    line(
      [
        [0, 45],
        [148, 45],
      ],
      "$timber",
      1.6,
    ),
  ],
  "theme-tide-wave": [
    path([...tideCrest, ["L", 148, 3], ["L", 0, 3], ["Z"]], "$tile"),
    curve(
      tideCrest.map(([command, ...points]) => [
        command,
        ...points.map((n, i) => (i % 2 ? n - 0.8 : n)),
      ]),
      "$paper",
      1.4,
    ),
    curve(wave(148, -11, 11, 3.5), "$glass", 0.7, { opacity: 0.68 }),
    curve(wave(148, -20, 9, 3.1), "$glass", 0.7, { opacity: 0.58 }),
  ],
  "theme-tide-bubbles": Array.from({ length: 21 }, (_, i) => {
    const x = 6 + ((i * 37) % 137);
    const y = 3 + ((i * 11) % 25);
    const radius = 0.64 + (i % 4) * 0.28;
    return ellipse(x, y, radius, radius * 1.12, "none", {
      stroke: "#f3fbf7",
      weight: 0.44,
      opacity: 0.91,
    });
  }),
  "theme-tide-porthole": [
    ellipse(0, 0, 10.5, 11.3, "$gold", { stroke: "$timber", weight: 0.7 }),
    ellipse(0, 0, 8.2, 8.9, "$tile"),
    ellipse(0, 0, 7.35, 8.05, "$glass"),
    ellipse(0.1, 3.1, 5.9, 3.7, "$fabric", { opacity: 0.48 }),
    ...fish(0, 0, "$rose"),
    line(
      [
        [-4.7, -5.6],
        [-2.2, -6.5],
      ],
      "$paper",
      1.25,
    ),
    ...Array.from({ length: 8 }, (_, i) =>
      ellipse(
        9.4 * Math.cos((i * Math.PI) / 4),
        10.1 * Math.sin((i * Math.PI) / 4),
        0.58,
        0.58,
        "$timber",
      ),
    ),
  ],
  "theme-tide-net": [
    ...Array.from({ length: 6 }, (_, i) =>
      line(
        [
          [i * 5, 0],
          [i * 4.4 + 2, 22],
        ],
        "$honey",
        0.45,
      ),
    ),
    ...Array.from({ length: 6 }, (_, i) =>
      line(
        [
          [1, i * 4.1],
          [25, i * 4.1 + 1],
        ],
        "$honey",
        0.45,
      ),
    ),
    line(
      [
        [-2, -0.5],
        [27, 0.1],
      ],
      "$timber",
      1.1,
    ),
    star(8, 11, 4.0, "$rose"),
    ellipse(17.2, 17, 2.1, 3.2, "$paper", { stroke: "$rose", weight: 0.65 }),
  ],
  "theme-tide-chart": [
    rect(0, 0, 23, 18.5, "$honey", "$timber"),
    line(
      [
        [-1, -0.2],
        [24, -0.2],
      ],
      "$timber",
      1.3,
    ),
    line(
      [
        [-1, 18.9],
        [24, 18.9],
      ],
      "$timber",
      1.3,
    ),
    ...Array.from({ length: 4 }, (_, i) =>
      curve(wave(19, 4 + i * 3.4, 6, 1.8), i === 0 ? "$rose" : "$fabric", 0.7, {
        xy: [2, 0],
      }),
    ),
    ellipse(19.5, 4.2, 1.3, 1.1, "$rose"),
  ],
  "theme-tide-floats": [
    curve(
      [
        ["M", 0, 0],
        ["Q", 13, 11, 26, 0],
      ],
      "$honey",
      0.68,
    ),
    ...[
      [5.7, 6.6, "$glass"],
      [13, 9.1, "$rose"],
      [21, 6.9, "$glass"],
    ].flatMap(([x, y, color]) => [
      ellipse(x, y, 2.4, 3.0, color, { stroke: "$honey", weight: 0.45 }),
      ellipse(x - 0.8, y - 1.1, 0.5, 0.65, "$paper"),
    ]),
  ],
  "theme-tide-sand": [
    path(
      [
        ["M", -32, 3],
        ["C", -32, -7, -9, -14, 13, -12],
        ["C", 34, -11, 36, -2, 25, 8],
        ["C", 9, 17, -24, 15, -32, 3],
        ["Z"],
      ],
      "$gold",
      undefined,
      undefined,
      { opacity: 0.3 },
    ),
    ellipse(0, 1, 30, 12, "$honey", { opacity: 0.38 }),
    star(-11, -3, 3.3, "$rose"),
    ellipse(0, -1.9, 1.25, 2.5, "$paper", { stroke: "$rose", weight: 0.55 }),
    ellipse(7.6, 1.9, 1.55, 0.8, "$glass", { stroke: "$paper", weight: 0.6 }),
  ],
  "theme-tide-tank": [
    box(0, 0, 29, 26, 10, "$honey", "$wood", "$timber"),
    polygon(
      [
        [-24, -34],
        [0, -23],
        [24, -34],
        [24, -11],
        [0, 0],
        [-24, -11],
      ],
      "$glass",
      "$paper",
      0.8,
    ),
    polygon(
      [
        [-23, -24],
        [0, -14],
        [23, -24],
        [23, -12],
        [0, -2],
        [-23, -12],
      ],
      "$paper",
      "$glass",
      0.55,
    ),
    polygon(
      [
        [-22, -12.5],
        [0, -23],
        [22, -12.5],
        [0, -3],
      ],
      "$honey",
    ),
    path(
      [
        ["M", -23, -24],
        ["L", 0, -14],
        ["L", 23, -24],
        ["L", 23, -12],
        ["L", 0, -2],
        ["L", -23, -12],
        ["Z"],
      ],
      "$glass",
      undefined,
      undefined,
      { opacity: 0.44 },
    ),
    curve(
      [
        ["M", -15, -12],
        ["Q", -18, -22, -11, -23],
        ["Q", -9, -24, -11, -11],
      ],
      "$leaf",
      1.4,
    ),
    curve(
      [
        ["M", 12, -12],
        ["Q", 7, -19, 11, -24],
        ["Q", 17, -22, 16, -14],
      ],
      "$sage",
      1.4,
    ),
    ...fish(1.7, -16, "$rose"),
    ...fish(-8.1, -22, "$gold"),
    polygon(
      [
        [-24, -34],
        [0, -45],
        [24, -34],
        [0, -23],
      ],
      "$glass",
      "$paper",
      0.7,
    ),
    box(0, -32, 29, 27, 2, "$wood", "$timber", "$timber"),
    line(
      [
        [-18, -29],
        [-18, -15],
      ],
      "$paper",
      0.8,
    ),
  ],
  "theme-tide-lighthouse": [
    box(0, 0, 14, 12, 3, "$glass", "$tile", "$fabric"),
    ...[
      [13, "$rose"],
      [22, "$paper"],
      [31, "$rose"],
      [39, "$paper"],
    ].map(([y, wall]) => box(0, -(y - 9), 10, 9, 7, "$honey", wall, wall)),
    ellipse(0, -38, 8.7, 7.2, "$gold", { opacity: 0.22 }),
    box(0, -32, 11, 9, 4, "$timber", "$wood", "$timber"),
    box(0, -34, 6, 6, 4, "$light", "$gold", "$honey"),
    polygon(
      [
        [-6.5, -36.3],
        [0, -44],
        [6.5, -36.3],
      ],
      "$tile",
    ),
    ellipse(0, -44, 0.72, 0.82, "$gold"),
  ],
  "theme-tide-coral": [
    box(0, 0, 12, 11, 6, "$honey", "$glass", "$fabric"),
    curve(
      [
        ["M", 0, -4],
        ["Q", -10, -13, -4, -19],
        ["L", -4, -10],
      ],
      "$rose",
      1.9,
    ),
    curve(
      [
        ["M", 1, -6],
        ["Q", 7, -16, 3, -23],
        ["Q", -1, -23, 1, -15],
      ],
      "$rose",
      1.8,
    ),
    curve(
      [
        ["M", 0, -8],
        ["Q", 10, -13, 7, -19],
      ],
      "$rose",
      1.7,
    ),
  ],
  "theme-tide-pouf": [
    ellipse(0, 0, 12.5, 5.2, "$tile"),
    ellipse(0, -3.5, 12, 5.0, "$glass"),
    curve(
      [
        ["M", -10.5, -3.3],
        ["Q", -5.5, -7, 0, -3.6],
        ["Q", 5.5, -0.4, 10.2, -3.7],
      ],
      "$paper",
      0.9,
    ),
    ellipse(0, -4, 1.1, 0.68, "$tile"),
  ],
  "theme-tide-anchor": [
    ellipse(0, 0.1, 8.2, 3.5, "$timber", { opacity: 0.22 }),
    curve(
      [
        ["M", 1.4, -24],
        ["L", -1, -3],
        ["Q", -7, -3, -9, -9],
        ["M", -1, -3],
        ["Q", 5.5, -2.1, 8, -8],
      ],
      "$ink",
      2.2,
    ),
    line(
      [
        [-4.5, -17.5],
        [5.2, -17.5],
      ],
      "$ink",
      1.9,
    ),
    ellipse(1.6, -25.5, 2.2, 2.2, "none", { stroke: "$ink", weight: 1.6 }),
    polygon(
      [
        [-9, -10],
        [-10.8, -6.8],
        [-7, -7.6],
      ],
      "$ink",
    ),
    polygon(
      [
        [8, -9],
        [7.1, -6],
        [11, -7.5],
      ],
      "$ink",
    ),
    curve(wave(12, -2, 5, 1.6), "$honey", 1.05, { xy: [-3, 2] }),
  ],
  "theme-chair-rail": [
    line(
      [
        [0, 0],
        [148, 0],
      ],
      "$wood",
      1.25,
    ),
  ],
  "theme-sun-prints": Array.from({ length: 6 }, (_, i) => {
    const x = (i % 2) * 3 - i * 3.6;
    const y = -i * 3.4;
    const pigment = { opacity: 0.52 };
    return [
      ellipse(x, y, 1.48, 0.8, "$wood", pigment),
      ...[-1.15, 0, 1.15].map((toe, n) =>
        ellipse(
          x + toe,
          y - 1.25 - (n % 2) * 0.26,
          0.37,
          0.28,
          "$wood",
          pigment,
        ),
      ),
    ];
  }).flat(),
  "theme-sun-clock": [
    polygon(
      [
        [-6, -1],
        [-5, -9],
        [-1.8, -5.2],
        [2, -5.5],
        [5.4, -8],
        [6, -1],
      ],
      "$timber",
    ),
    ellipse(0, 0, 6.1, 6, "$timber"),
    ellipse(0, 0, 5.0, 4.85, "$paper"),
    line(
      [
        [0, -3],
        [0, 0],
        [2.7, 0.5],
      ],
      "$ink",
      0.8,
    ),
    ellipse(-2, -1, 0.48, 0.6, "$ink"),
    ellipse(2, -1, 0.48, 0.6, "$ink"),
    curve(
      [
        ["M", 0, 5.2],
        ["Q", -2.5, 8, 0.6, 11],
      ],
      "$timber",
      0.75,
    ),
  ],
  "theme-sun-pictures": [
    ...framedPaper(-11),
    ...fish(-6.3, 0.2, "$rose"),
    ...framedPaper(3),
    ellipse(8, 0.9, 1.9, 1.1, "$rose"),
    ...[-2, -0.65, 0.65, 2].map((x, i) =>
      ellipse(8 + x, -0.5 - (i % 3 ? 0.3 : 0), 0.5, 0.68, "$rose"),
    ),
  ],
  "theme-sun-mat": [
    polygon(
      [
        [-7, -11],
        [21, 0],
        [-4, 11],
        [-32, 0],
      ],
      "$paper",
      "$honey",
    ),
    ...[
      [0, "$rose"],
      [6, "$light"],
      [13, "$sage"],
    ].map(([offset, color]) =>
      polygon(
        [
          [-29 + offset, 0],
          [-8 + offset, -9.2],
          [-4 + offset, -7.7],
          [-25 + offset, 1.5],
        ],
        color,
      ),
    ),
  ],
  "theme-sun-cat-tree": [
    box(0, 0, 22, 22, 4, "$rose", "$wood", "$fabric"),
    box(-1.2, -2.5, 5.5, 5.5, 31, "$honey", "$wood", "$honey"),
    ...Array.from({ length: 6 }, (_, i) =>
      line(
        [
          [-5.5, -7 - i * 3.1],
          [0.9, -4.5 - i * 3.1],
        ],
        "$timber",
        0.4,
      ),
    ),
    box(3.4, -12.5, 16, 14, 3, "$rose", "$fabric", "$wood"),
    curve(
      [
        ["M", 5.8, -15],
        ["L", 7.2, -4.5],
      ],
      "$timber",
      0.65,
    ),
    ellipse(7.2, -4.1, 1.65, 1.65, "$rose"),
    box(-2, -27, 16, 15, 8, "$paper", "$rose", "$fabric"),
    ellipse(-2, -35.3, 7.0, 3.3, "$light"),
    ellipse(4.5, -27.4, 2.6, 2.2, "$timber"),
  ],
  "theme-sun-basket": [
    ellipse(0, 0, 13.0, 6.0, "$wood"),
    ellipse(0, -3.1, 12.1, 5.3, "$honey", { stroke: "$gold", weight: 0.8 }),
    ellipse(0, -3.1, 8.5, 3.9, "$paper"),
    ellipse(4.0, -4.4, 3.6, 2.0, "$rose"),
    ...Array.from({ length: 10 }, (_, i) => {
      const a = (i * Math.PI) / 5;
      return line(
        [
          [11.2 * Math.cos(a), -3 + 4.9 * Math.sin(a)],
          [12.7 * Math.cos(a), -1.5 + 5.1 * Math.sin(a)],
        ],
        "$wood",
        0.65,
      );
    }),
  ],
  "theme-sun-yarn": [
    curve(
      [
        ["M", 2, 0],
        ["Q", 8.8, -4.3, 12.4, 2.2],
      ],
      "$fabric",
      0.85,
    ),
    ellipse(-3.7, 0, 5.0, 4.1, "$rose"),
    ellipse(4.5, 1.3, 4.0, 3.6, "$sage"),
    ...[-2, 0, 1.8].flatMap((offset) => [
      curve(
        [
          ["M", -7.9, offset],
          ["Q", -3.5, offset - 3.1, 0.9, offset],
        ],
        "$fabric",
        0.53,
      ),
      curve(
        [
          ["M", 1.1, offset + 1],
          ["Q", 4.2, offset - 1.4, 7.2, offset + 1.1],
        ],
        "$leaf",
        0.44,
      ),
    ]),
  ],
  "theme-sun-bowls": [
    ellipse(0, 0, 13, 4.8, "$sage"),
    ellipse(-5, -1.2, 4.8, 2.8, "$paper"),
    ellipse(5.3, -1.2, 4.8, 2.8, "$paper"),
    ellipse(5.3, -1.6, 3.5, 1.7, "$glass"),
    ellipse(-5, -1.6, 3.5, 1.7, "$timber"),
    ...[-6.8, -5.1, -3.5].map((x) => ellipse(x, -1.9, 0.63, 0.5, "$honey")),
  ],
  "theme-sun-window-seat": [
    box(0, 0, 28, 12, 7, "$honey", "$wood", "$timber"),
    box(0, -6, 28, 12, 2.3, "$rose", "$fabric", "$wood"),
    ellipse(-8, -9.1, 4.2, 3.0, "$light"),
    ellipse(0.2, -9.2, 4.3, 2.9, "$sage"),
    ellipse(7.5, -8.8, 3.4, 2.4, "$paper"),
  ],
  "theme-sun-grass": [
    box(0, 0, 11, 11, 6, "$honey", "$rose", "$fabric"),
    ...Array.from({ length: 7 }, (_, i) => {
      const x = i * 1.2 - 3.5;
      return curve(
        [
          ["M", x, -5],
          ["Q", x + 1.5, -12, x + (i % 2 ? 2.8 : -1.2), -15 - 2 * (i % 3)],
        ],
        i % 2 ? "$leaf" : "$sage",
        0.95,
      );
    }),
  ],
  "theme-star-panels": Array.from({ length: 8 }, (_, i) =>
    rect(2 + i * 18.5, 3.2, 14.5, 10.6, "$timber", "$wood", 0.6),
  ),
  "theme-star-dipper": constellation([
    [0, 0],
    [9, -2],
    [18, -1],
    [25, 2],
    [27, 7],
    [36, 7],
    [38, 3],
  ]),
  "theme-star-constellation": constellation([
    [0, 0],
    [9, -4],
    [18.5, -2.4],
    [28, -5.2],
    [38, -1.7],
    [44, 2.8],
  ]),
  "theme-star-crescent": [
    path(
      [
        ["M", -2.2, -5.8],
        ["Q", 4.8, -7.4, 5.7, -0.8],
        ["Q", 5.8, 5.9, -2.7, 6.2],
        ["Q", 1.7, 2.5, 1.65, -1.25],
        ["Q", 1.4, -4.2, -2.2, -5.8],
        ["Z"],
      ],
      "$light",
    ),
  ],
  "theme-star-lanterns": [
    [0, 7],
    [15, 11],
    [29, 6],
  ].flatMap(([x, y]) => [
    line(
      [
        [x, 0],
        [x, y],
      ],
      "$gold",
      0.56,
    ),
    ellipse(x, y + 3.4, 3.65, 4.65, "$gold", { opacity: 0.18 }),
    ellipse(x, y + 3.2, 2.8, 3.72, "$rose"),
    line(
      [
        [x - 1.5, y + 0.55],
        [x + 1.5, y + 0.55],
      ],
      "$gold",
      0.95,
    ),
    line(
      [
        [x - 1.5, y + 5.9],
        [x + 1.5, y + 5.9],
      ],
      "$gold",
      0.95,
    ),
    line(
      [
        [x, y + 6.7],
        [x, y + 8.4],
      ],
      "$rose",
      0.65,
    ),
  ]),
  "theme-star-scroll": [
    line(
      [
        [-7, -10.6],
        [0, -14.5],
        [7, -10.6],
      ],
      "$gold",
      0.52,
    ),
    rect(-7.2, -10.7, 14.4, 21.4, "$honey", "$timber", 0.7),
    rect(-6.4, -9.8, 12.8, 19.1, "$paper"),
    line(
      [
        [-8.1, -10.9],
        [8.1, -10.9],
      ],
      "$timber",
      1.3,
    ),
    line(
      [
        [-8.1, 10.9],
        [8.1, 10.9],
      ],
      "$timber",
      1.3,
    ),
    curve(
      [
        ["M", -4, 6.3],
        ["C", 4.2, 5.8, -3.2, 1.2, -0.6, -2.7],
        ["Q", 4.9, -3.9, 2.9, -7.4],
      ],
      "$rose",
      1.2,
    ),
    ellipse(1.8, -7.1, 1.25, 0.75, "$rose"),
    ellipse(0.4, -0.35, 0.7, 0.65, "$gold"),
  ],
  "theme-star-medallion": [
    ellipse(0, 0, 59, 28, "$tile", { opacity: 0.42 }),
    ...[58, 51, 39].map((radius, i) =>
      ellipse(0, 0, radius, radius * 0.475, "none", {
        stroke: "$gold",
        weight: i === 0 ? 0.9 : 0.5,
        opacity: i === 2 ? 0.64 : 0.93,
      }),
    ),
    ...Array.from({ length: 24 }, (_, i) => {
      const a = (i * Math.PI) / 12,
        x = Math.cos(a),
        y = Math.sin(a) * 0.475;
      const r = i % 2 === 0 ? 53 : 55;
      return line(
        [
          [r * x, r * y],
          [58 * x, 58 * y],
        ],
        "$gold",
        0.43,
      );
    }),
    ...Array.from({ length: 8 }, (_, i) => {
      const a = (i * Math.PI) / 4 + 0.2;
      return star(45 * Math.cos(a), 21.5 * Math.sin(a), 2.4, "$light");
    }),
  ],
  "theme-star-hoard": [
    ellipse(0, 2.5, 17.5, 8.5, "$timber", { opacity: 0.25 }),
    box(5, -1, 17, 12, 6, "$honey", "$timber", "$wood"),
    polygon(
      [
        [-4, -6],
        [-4, -13],
        [1, -18],
        [14, -12],
        [16, -7],
      ],
      "$timber",
      "$gold",
      0.85,
    ),
    polygon(
      [
        [1.1, -9],
        [7, -14],
        [14, -8],
        [5, -4],
      ],
      "$gold",
    ),
    polygon(
      [
        [3, -12],
        [6.2, -13.7],
        [9.6, -12.0],
        [6.3, -9.6],
      ],
      "$sage",
    ),
    polygon(
      [
        [7.1, -11.2],
        [10.8, -13],
        [14.5, -10.8],
        [11, -8.2],
      ],
      "$fabric",
    ),
    polygon(
      [
        [-14, -2],
        [-13, -11],
        [-10.6, -6],
        [-7.5, -11.8],
        [-4.7, -6.5],
        [-2.6, -10.4],
        [-2.2, -2],
      ],
      "$gold",
      "$timber",
      0.55,
    ),
    ...[
      [-15, 3],
      [-10, 5],
      [-5.2, 1.9],
      [-1.4, 7],
      [6, 3.7],
      [13.5, 3],
      [-11.3, -0.7],
    ].flatMap(([x, y]) => [
      ellipse(x, y + 0.45, 2.0, 0.95, "$wood"),
      ellipse(x, y, 1.9, 0.85, "$gold"),
    ]),
  ],
  "theme-star-crystals": [
    ellipse(0, 1, 12.5, 5.0, "$timber", { opacity: 0.2 }),
    ...[
      [-6, 14],
      [0, 24],
      [5.6, 17],
      [9.0, 8],
    ].flatMap(([x, height]) => {
      const points = [
        [x - 3.2, 0],
        [x - 3.1, -height + 5.6],
        [x, -height],
        [x + 3, -height + 5],
        [x + 3, 0],
      ];
      return [
        polygon(points, "$fabric", "$fabric", 0.4),
        { ...polygon(points, "$paper"), opacity: 0.47 },
        {
          ...polygon(
            [
              [x, -height],
              [x + 3, -height + 5],
              [x + 3, 0],
              [x, -1],
            ],
            "$paper",
          ),
          opacity: 0.56,
        },
      ];
    }),
  ],
  "theme-star-orrery": [
    box(0, 0, 10, 8, 2.4, "$honey", "$wood", "$timber"),
    line(
      [
        [0, -2.3],
        [0, -16.5],
      ],
      "$gold",
      2.0,
    ),
    ellipse(0, -22, 10.8, 6.8, "none", {
      stroke: "$gold",
      weight: 0.8,
      rotate: 34,
    }),
    ellipse(0, -22, 10.8, 6.8, "none", {
      stroke: "$gold",
      weight: 0.8,
      rotate: -31,
    }),
    ellipse(0, -22, 11.4, 2.9, "none", { stroke: "$honey", weight: 0.8 }),
    ellipse(0, -22, 3.4, 3.15, "$rose"),
    ellipse(-7.2, -16.3, 1.35, 1.35, "$fabric"),
    ellipse(9.4, -22.6, 1.42, 1.42, "$sage"),
  ],
  "theme-star-candles": [
    [-5, 0, 11],
    [0, 1, 15],
    [5, -1, 9],
  ].flatMap(([x, y, h]) => [
    ellipse(x, y - h - 2.5, 5, 5.4, "$gold", { opacity: 0.18 }),
    box(x, y, 3.45, 3.55, h, "$paper", "$honey", "$paper"),
    ellipse(x, y - h - 2.1, 0.78, 1.42, "$rose"),
    ellipse(x + 0.12, y - h - 1.75, 0.4, 0.85, "$light"),
  ]),
  "theme-star-urn": [
    ellipse(0, 1, 7.0, 3.4, "$tile", { stroke: "$gold", weight: 0.6 }),
    path(
      [
        ["M", -6.1, -0.7],
        ["Q", -7.2, -6.4, -4.7, -11.5],
        ["L", 4.8, -11.5],
        ["Q", 7.3, -6.4, 6.3, -0.8],
        ["Q", 0, 2.5, -6.1, -0.7],
        ["Z"],
      ],
      "$tile",
      "$gold",
      0.65,
    ),
    ellipse(0, -11.5, 4.7, 2.05, "$fabric", { stroke: "$gold", weight: 0.6 }),
    ...[-3, -0.7, 2.35].flatMap((x, i) => [
      line(
        [
          [x, -10.8],
          [x - 0.8, -16.7 - 4 * (i % 2)],
        ],
        "$paper",
        1.5,
      ),
      ellipse(x - 0.8, -16.6 - 4 * (i % 2), 1.12, 0.84, "$honey"),
    ]),
    line(
      [
        [-3.6, -5.1],
        [3.9, -5.1],
      ],
      "$gold",
      0.55,
    ),
  ],
};
