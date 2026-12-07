// @ts-check
import { z } from "zod";
import {
  AstralTileLayoutError,
  astralContentIdPattern,
  pixelSymbols,
  tileColumns,
  tileRows,
} from "../../public/home-space/astral-tiles.mjs";
import { DAY } from "./ecology-cultivated.mjs";
import { loadAstralContent } from "./astral-content.mjs";
import { astralTilePoint } from "./astral-tile-point.mjs";
import { worldRequestIdPattern } from "./request-id.mjs";
import {
  signPalette,
  validSignRow,
} from "../../public/home-space/astral-sign-art.mjs";

export const astralDecorations = {
  "sea-bench": "朝海长椅",
  "warm-lamp": "暖光路灯",
  "wood-sign": "手写木牌",
  "star-planter": "星光花箱",
};
export const adminDiyFlag = "flag:admin.public";

/** @param {string} ref */
export function astralDecorationKind(ref) {
  const kind = ref.startsWith("diy-") && ref.slice(4);
  return kind && Object.hasOwn(astralDecorations, kind) ? kind : undefined;
}

const kind = z.enum(
  /** @type {Array<keyof typeof astralDecorations>} */ (
    Object.keys(astralDecorations)
  ),
);
const location = z.union([astralTilePoint, z.enum(["sea", "path"])]);
const common = {
  action: z.literal("astral.diy"),
  requestId: z.string().regex(worldRequestIdPattern),
  expectedRevision: z
    .number()
    .int()
    .min(1)
    .max(Number.MAX_SAFE_INTEGER - 1),
  dryRun: z.boolean().optional(),
};
const target = z.string().regex(astralContentIdPattern);
const slot = z.union([
  z.string().regex(/^shop\.sign:[a-z][a-z0-9_-]{0,47}$/),
  z.string().regex(/^flag:[a-z][a-z0-9_-]{0,63}$/),
  z.literal(adminDiyFlag),
]);
const row = z.string().refine(validSignRow);
export const astralDiyCommand = z.discriminatedUnion("operation", [
  z.strictObject({
    ...common,
    operation: z.literal("place"),
    kind,
    at: location,
  }),
  z.strictObject({
    ...common,
    operation: z.literal("move"),
    target,
    at: location,
  }),
  z.strictObject({ ...common, operation: z.literal("remove"), target }),
  z.strictObject({
    ...common,
    operation: z.literal("paint"),
    slot,
    pixels: z.array(row).length(8).nullable(),
  }),
  z.strictObject({
    ...common,
    operation: z.literal("write"),
    target,
    text: z
      .string()
      .trim()
      .max(72)
      .refine(
        (body) => [...body].length <= 36 && !/[\p{Cc}\p{Cf}]/u.test(body),
      ),
  }),
]);

/** @typedef {z.infer<typeof astralDiyCommand>} DiyCommand */
/** @typedef {[number, number]} Point */
/** @typedef {{id:string,name:string,flag:string,admin?:true}} Author */
/** @typedef {{text:string,author:Author,updatedAt:number,expiresAt?:number}} Note */
/** @typedef {{pixels?:string[],author:Author,updatedAt:number,pin?:string,owner?:string,notes?:Note[]}} Drawing */
/** @typedef {import("../../public/home-space/astral-tiles.mjs").PixelRoomBlueprint & {diy?:Record<string,Drawing>}} DiyBlueprint */
/** @typedef {{id:string,anchor:string,at:number[],label:string}} Shop */

/** @type {ReturnType<typeof loadAstralContent>|undefined} */
let content;

/** @param {DiyBlueprint} board @param {keyof typeof astralDecorations} type */
function installPrefab(board, type) {
  const { prefabs, tiles, palette } = (content ??= loadAstralContent());
  const prefab = prefabs.get(type);
  if (!prefab) throw Error("GAIA_RULE_STATE_INVALID");
  const ids = new Set(prefab.parts.map(({ ref }) => ref));
  for (const tile of tiles.filter(({ id }) => ids.has(id))) {
    const convert = (/** @type {string[][]} */ frames) =>
      frames.map((frame) =>
        frame.map((line) =>
          [...line]
            .map((symbol) => {
              if (symbol === ".") return symbol;
              const position = pixelSymbols.indexOf(symbol);
              const color = palette[position];
              let index = board.palette.findIndex(({ id }) => id === color.id);
              if (index < 0)
                index = board.palette.findIndex(({ hex }) => hex === color.hex);
              if (index < 0 && board.palette[position]) index = position;
              if (index < 0 && board.palette.length < pixelSymbols.length) {
                index = board.palette.length;
                board.palette.push(color);
              }
              if (index < 0) throw Error("HOME_SCENE_INVALID");
              return pixelSymbols[index];
            })
            .join(""),
        ),
      );
    const next = {
      ...tile,
      frames: convert(tile.frames),
      ...(tile.nightFrames && { nightFrames: convert(tile.nightFrames) }),
    };
    board.tiles = board.tiles.filter(({ id }) => id !== tile.id);
    board.tiles.push(next);
  }
  const id = "diy-" + type;
  board.definitions = board.definitions.filter(
    (definition) => definition.id !== id,
  );
  // The static content loader validates prefab footprints and light shapes.
  board.definitions.push({
    .../** @type {DiyBlueprint["definitions"][number]} */ (prefab),
    id,
  });
}

/** @param {DiyBlueprint} board */
function flagPins(board) {
  return board.objects.filter(
    ({ ref }) => ref === "sign-paw" || ref === "sign-star-moon",
  );
}

/** @param {DiyBlueprint} board @param {Shop[]} shops @param {string} [flag]
 * @returns {{id:string,label:string,at:number[],pin?:string}[]} */
function surfaces(board, shops, flag) {
  const pins = new Map(flagPins(board).map(({ id, at }) => [id, at]));
  const flags = Object.entries(board.diy ?? {}).flatMap(([id, { pin }]) => {
    if (!pin || !pins.has(pin)) return [];
    const at = pins.get(pin);
    pins.delete(pin);
    return at ? [{ id, label: "个人小旗", at, pin }] : [];
  });
  if (flag && !flags.some(({ id }) => id === flag)) {
    const next = pins.entries().next().value;
    if (next)
      flags.push({ id: flag, label: "个人小旗", pin: next[0], at: next[1] });
  }
  return [
    ...shops.map(({ anchor, label, at }) => ({
      id: "shop.sign:" + anchor,
      label,
      at,
    })),
    ...flags,
    ...board.objects.flatMap(({ id, ref, at }) =>
      ref === "diy-wood-sign" && id.startsWith("diy-")
        ? [{ id, label: astralDecorations["wood-sign"], at }]
        : [],
    ),
    ...board.anchors
      .filter(({ id }) => id === "tea-stall")
      .map(({ id, at }) => ({
        id,
        label: "茶摊黑板",
        at,
      })),
  ];
}

/** @param {DiyBlueprint} board @param {Shop[]} shops */
export function retainAstralDiy(board, shops) {
  const keys = new Set(surfaces(board, shops).map(({ id }) => id));
  const { diy, ...geometry } = board;
  const retained = Object.entries(diy ?? {}).filter(([key]) => keys.has(key));
  return retained.length
    ? { ...geometry, diy: Object.fromEntries(retained) }
    : geometry;
}

/** @param {DiyBlueprint} board @param {Shop[]} shops @param {number} clock
 * @param {number[]|"admin"} [near] @param {string} [flag]
 * @param {ReturnType<typeof import("./astral-npc-life.mjs").npcNews>} [news] */
export function astralDiyAppearance(board, shops, clock, near, flag, news) {
  return surfaces(board, shops, flag).map(({ id, label, at }) => {
    const entry = board.diy?.[id];
    const readable =
      near === "admin" ||
      (near && Math.abs(near[0] - at[0]) + Math.abs(near[1] - at[1]) <= 2);
    const notes = readable
      ? entry?.notes?.filter(({ expiresAt }) => !expiresAt || expiresAt > clock)
      : undefined;
    return {
      id,
      label,
      at,
      ...(entry?.pixels && { pixels: entry.pixels }),
      ...(id === "tea-stall" && readable && news?.length && { news }),
      ...(readable &&
        entry?.pixels && {
          author: entry.author.name,
          updatedAt: entry.updatedAt,
        }),
      ...(notes?.length && {
        text: notes[0].text,
        author: notes[0].author.name,
        updatedAt: notes[0].updatedAt,
        ...(id === "tea-stall" && {
          notes: notes.map(({ text, author, updatedAt }) => ({
            text,
            author: author.name,
            updatedAt,
          })),
        }),
      }),
    };
  });
}

/** @param {DiyBlueprint} board @param {Point} at @param {number} width */
function facesSea(board, [x, y], width) {
  if (x + width > tileColumns || y + 1 >= tileRows) return false;
  return Array.from({ length: width }, (_, i) => x + i).every((column) =>
    board.base.rows
      .slice(y + 1, y + 3)
      .some((line) => board.base.legend[line[column]].terrain === "water"),
  );
}

/** @param {DiyBlueprint} board @param {Point} at */
function nearRoad(board, [x, y]) {
  return [
    [x, y - 1],
    [x + 1, y],
    [x, y + 1],
    [x - 1, y],
  ].some(
    ([col, row]) =>
      board.base.legend[board.base.rows[row]?.[col]]?.terrain === "road",
  );
}

/** @param {DiyBlueprint} current @param {DiyCommand} command @param {Author} author
 * @param {Shop[]} shops @param {number} clock @param {string} id @param {(board:DiyBlueprint)=>void} validate */
export function applyAstralDiy(
  current,
  command,
  author,
  shops,
  clock,
  id,
  validate,
) {
  const board = structuredClone(current);
  const diy = (board.diy ??= {});
  if (command.operation === "paint" || command.operation === "write") {
    const key = command.operation === "paint" ? command.slot : command.target;
    const surface = surfaces(board, shops, author.flag).find(
      (entry) => entry.id === key,
    );
    if (!surface) {
      if (
        command.operation === "paint" &&
        key === author.flag &&
        flagPins(board).length
      )
        throw Error("GAIA_ASTRAL_FLAG_SLOTS_FULL");
      throw Error("GAIA_TARGET_UNAVAILABLE");
    }
    if (command.operation === "paint") {
      if (
        key.startsWith("flag:") &&
        !author.admin &&
        (key !== author.flag || (diy[key] && diy[key].owner !== author.id))
      )
        throw Error("HOME_WRITE_DENIED");
      const { pixels } = command;
      const palette = signPalette(board.palette);
      if (
        pixels?.some((line) =>
          [...line].some(
            (symbol) => symbol !== "." && !Object.hasOwn(palette, symbol),
          ),
        )
      )
        throw Error("HOME_SCENE_INVALID");
      if (pixels)
        diy[key] = {
          pixels,
          author,
          updatedAt: clock,
          ...(surface.pin && {
            pin: surface.pin,
            owner: diy[key]?.owner ?? author.id,
          }),
        };
      else delete diy[key];
    } else {
      const notes =
        key === "tea-stall"
          ? (diy[key]?.notes ?? []).filter(
              ({ author: previous, expiresAt }) =>
                previous.id !== author.id &&
                (expiresAt ?? 0) > clock &&
                (command.text || !author.admin),
            )
          : [];
      if (command.text)
        notes.unshift({
          text: command.text,
          author,
          updatedAt: clock,
          ...(key === "tea-stall" && { expiresAt: clock + 2 * DAY }),
        });
      if (notes.length)
        diy[key] = { author, updatedAt: clock, notes: notes.slice(0, 5) };
      else delete diy[key];
    }
    validate(board);
    return { board, target: key };
  }
  const object =
    command.operation === "place"
      ? { id, ref: "diy-" + command.kind, at: /** @type {Point} */ ([0, 0]) }
      : board.objects.find(
          ({ id }) => id === command.target && id.startsWith("diy-"),
        );
  if (!object || !astralDecorationKind(object.ref))
    throw Error("GAIA_TARGET_UNAVAILABLE");
  if (command.operation === "remove") {
    board.objects = board.objects.filter(({ id }) => id !== object.id);
    delete diy[object.id];
    validate(board);
    return { board, target: object.id };
  }
  if (command.operation === "place") {
    installPrefab(board, command.kind);
    board.objects.push(object);
  }
  const bench = object.ref === "diy-sea-bench";
  const candidates = [];
  if (Array.isArray(command.at)) {
    object.at = command.at;
    validate(board);
    if (bench && !facesSea(board, command.at, 2)) {
      throw Error("HOME_SCENE_INVALID", {
        cause: new AstralTileLayoutError({
          ok: false,
          blocked: [{ reason: "facing", id: object.id, at: command.at }],
          blockedCells: [command.at],
          suggest: [
            "长椅需要面朝南边海面。试用 at: sea 查找可以放置的海边格。",
          ],
        }),
      });
    }
    return { board, target: object.id, at: object.at };
  }
  for (let y = tileRows - 1; y >= 0 && candidates.length < 6; y--)
    for (let x = 0; x < tileColumns && candidates.length < 6; x++) {
      const at = /** @type {Point} */ ([x, y]);
      if (board.base.legend[board.base.rows[y][x]].terrain !== "land") continue;
      if (
        (bench || command.at === "sea") &&
        !facesSea(board, at, bench ? 2 : 1)
      )
        continue;
      if (command.at === "path" && !nearRoad(board, at)) continue;
      object.at = at;
      try {
        validate(board);
        candidates.push(at);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "HOME_SCENE_INVALID")
          throw error;
      }
    }
  if (!candidates.length)
    throw Error("HOME_SCENE_INVALID", {
      cause: new AstralTileLayoutError({
        ok: false,
        blocked: [],
        blockedCells: [],
        suggest: [
          "附近没有符合占地和通路要求的空格。请换一个位置或先移动摆件。",
        ],
      }),
    });
  object.at = candidates[0];
  return { board, target: object.id, at: object.at, candidates };
}
