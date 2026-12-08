import {
  pixelPath,
  pixelWalkable,
  tileColumns,
  tileRows,
  tileSize,
} from "./astral-tiles.mjs";

export const workshopBrushes = [
  [",", "草地"],
  [".", "沙岸"],
  ["#", "石路"],
  ["w", "木栈板"],
  ["~", "海水"],
];
const terrain = {
  ",": { ref: "grass", terrain: "land" },
  ".": { ref: "sand", terrain: "land" },
  "#": { ref: "cobble", terrain: "road" },
  w: { ref: "pier-planks", terrain: "road" },
  "~": { ref: "sea", terrain: "water" },
  s: { ref: "shore", terrain: "water" },
  "=": { ref: "sea", terrain: "water" },
};
export const workshopStation = "workshop-station";

export function emptyWorkshopDraft() {
  const coast = "~" + ".".repeat(tileColumns - 2) + "~";
  const sea = "~".repeat(tileColumns);
  return {
    version: 1,
    rows: [
      sea,
      coast,
      ...Array.from(
        { length: tileRows - 4 },
        () => "~." + ",".repeat(tileColumns - 4) + ".~",
      ),
      coast,
      sea,
    ],
    objects: [],
    anchors: [
      { id: "entry", kind: "entry", at: [9, 10], label: "海岛入口" },
      { id: workshopStation, kind: "point", at: [9, 4], label: "街坊站位点" },
    ],
    access: { entry: "entry" },
  };
}

export function copyWorkshopDraft(blueprint) {
  const {
    version,
    base: { rows },
    objects,
    anchors,
    access,
  } = blueprint;
  const draft = structuredClone({ version, rows, objects, anchors, access });
  if (!draft.anchors.some(({ id }) => id === workshopStation)) {
    const entry = anchors.find(({ id }) => id === access.entry);
    const walkable = pixelWalkable(blueprint);
    const station = [...walkable]
      .map((cell) => cell.split(",").map(Number))
      .find((at) => pixelPath(walkable, entry.at, at)?.length > 1);
    draft.anchors.push({
      id: workshopStation,
      kind: "point",
      at: station ?? entry.at,
      label: "街坊站位点",
    });
  }
  return draft;
}

export function workshopBlueprint(draft, catalog) {
  const { version, rows, objects, anchors, access } = draft;
  const symbols = [...new Set(rows.join(""))].sort();
  const refs = new Set(objects.map(({ ref }) => ref));
  if (access.cart) refs.add(access.cart.ref);
  if (
    symbols.some((symbol) => !Object.hasOwn(terrain, symbol)) ||
    [...refs].some((ref) => !catalog.prefabs.some(({ id }) => id === ref))
  )
    throw Error("请选择内置地形和摆件。");
  const legend = Object.fromEntries(
    symbols.map((symbol) => [symbol, terrain[symbol]]),
  );
  const definitions = catalog.prefabs.filter(({ id }) => refs.has(id));
  const tileRefs = new Set([
    ...Object.values(legend).map(({ ref }) => ref),
    ...definitions.flatMap(({ parts }) => parts.map(({ ref }) => ref)),
  ]);
  return {
    version,
    grid: { unit: "tile", size: tileSize },
    base: { rows, legend },
    palette: catalog.palette,
    tiles: catalog.tiles.filter(({ id }) => tileRefs.has(id)),
    definitions,
    objects,
    anchors,
    access,
  };
}
