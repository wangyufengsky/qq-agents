import { pixelSymbols } from "./astral-tiles.mjs";

export const signColors = {
  6: "wood",
  q: "wood-dark",
  i: "paper",
  f: "gold",
  s: "amber",
  e: "rose",
  t: "star-blue",
  u: "star-glow",
  h: "fabric",
  0: "grass",
  b: "leaf",
  d: "light",
  v: "ink-dark",
};

const signInk = "." + Object.keys(signColors).join("");

export function validSignRow(row) {
  return row.length === 8 && [...row].every((pixel) => signInk.includes(pixel));
}

export function signPalette(palette) {
  const byId = new Map(palette.map(({ id, hex }) => [id, hex]));
  return Object.fromEntries(
    Object.entries(signColors).flatMap(([symbol, id]) =>
      byId.has(id) ? [[symbol, byId.get(id)]] : [],
    ),
  );
}

export function composeSignTile(baseFrame, rows, palette) {
  if (!rows) return baseFrame;
  const symbols = Object.fromEntries(
    Object.entries(signColors).map(([symbol, id]) => [
      symbol,
      pixelSymbols[palette.findIndex((color) => color.id === id)],
    ]),
  );
  return baseFrame.map((line, index) =>
    index < 4 || index > 11
      ? line
      : line.slice(0, 4) +
        [...rows[index - 4]]
          .map((pixel) => symbols[pixel === "." ? "6" : pixel] ?? ".")
          .join("") +
        line.slice(12),
  );
}

export function paintedSignFrame(rows, palette) {
  const wood = pixelSymbols[palette.findIndex(({ id }) => id === "wood")];
  const edge =
    pixelSymbols[palette.findIndex(({ id }) => id === "wood-dark")] ?? wood;
  const band = ".." + edge.repeat(12) + "..";
  const middle = ".." + edge + wood.repeat(10) + edge + "..";
  const air = ".".repeat(16);
  return composeSignTile(
    [air, air, band, ...Array(10).fill(middle), band, air, air],
    rows,
    palette,
  );
}
