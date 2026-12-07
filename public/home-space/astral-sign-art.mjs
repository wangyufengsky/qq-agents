import { pixelSymbols } from "./astral-tiles.mjs";

const signColors = "06qifsetuhbdv";
const signInk = "." + signColors;

export function validSignRow(row) {
  return row.length === 8 && [...row].every((pixel) => signInk.includes(pixel));
}

export function signPalette(palette) {
  return Object.fromEntries(
    [...signColors].flatMap((symbol) => {
      const color = palette[pixelSymbols.indexOf(symbol)];
      return color ? [[symbol, color.hex]] : [];
    }),
  );
}

export function composeSignTile(baseFrame, rows, palette) {
  if (!rows) return baseFrame;
  const wood = signBackground(palette);
  return baseFrame.map((line, index) =>
    index < 4 || index > 11
      ? line
      : line.slice(0, 4) +
        [...rows[index - 4]]
          .map((pixel) =>
            pixel === "." || !palette[pixelSymbols.indexOf(pixel)]
              ? wood
              : pixel,
          )
          .join("") +
        line.slice(12),
  );
}

function signBackground(palette) {
  return palette[pixelSymbols.indexOf("6")] ? "6" : "0";
}

export function paintedSignFrame(rows, palette) {
  const wood = signBackground(palette);
  const edge = palette[pixelSymbols.indexOf("q")] ? "q" : wood;
  const band = ".." + edge.repeat(12) + "..";
  const middle = ".." + edge + wood.repeat(10) + edge + "..";
  const air = ".".repeat(16);
  return composeSignTile(
    [air, air, band, ...Array(10).fill(middle), band, air, air],
    rows,
    palette,
  );
}
