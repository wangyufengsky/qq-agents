import { tileColumns, tileRows } from "./astral-tiles.mjs";

export function markAstralTiles(scene, cells = [], kind = "blocked", hint) {
  scene.querySelector(`.astral-tile-overlay[data-kind="${kind}"]`)?.remove();
  const overlay = scene.ownerDocument.createElement("div");
  overlay.className = "astral-tile-overlay";
  overlay.dataset.kind = kind;
  overlay.setAttribute("aria-hidden", "true");
  for (const [x, y] of cells) {
    if (x < 0 || y < 0 || x >= tileColumns || y >= tileRows) continue;
    const tile = scene.ownerDocument.createElement("span");
    tile.dataset.cell = `${x},${y}`;
    tile.style.left = `${(x / tileColumns) * 100}%`;
    tile.style.top = `${(y / tileRows) * 100}%`;
    overlay.append(tile);
  }
  if (hint && overlay.firstChild) overlay.firstChild.textContent = hint;
  if (overlay.childElementCount) scene.append(overlay);
}
