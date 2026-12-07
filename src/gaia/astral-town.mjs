// @ts-check
import { DAY, HOUR } from "./ecology-cultivated.mjs";
import { validateAstralTiles } from "../../public/home-space/astral-tiles.mjs";
import {
  astralBlueprintAt,
  astralWeather,
  marketPlace,
} from "./astral-npcs.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {import("./astral-npcs.mjs").PixelBlueprint} Board */

const seasonLength = 14 * DAY;
const seasons = [
  { id: "spring", label: "花信春", snack: "花蜜莓果酥" },
  { id: "summer", label: "潮汐夏", snack: "海盐莓果冻" },
  { id: "autumn", label: "暖炉秋", snack: "暖炉莓果派" },
  { id: "winter", label: "星光冬", snack: "星糖莓果饼" },
];

const growth = {
  flowers: {
    base: "old-elm",
    offset: [3, 2],
    count: 3,
    label: "淡蓝野花",
    note: "三次投喂，榆树开了淡蓝野花",
  },
  eave: {
    base: "tea-stall",
    offset: [-1, 1],
    count: 2,
    label: "檐角小灯",
    note: "两日茶聚，檐角亮起暖黄小灯",
  },
  basket: {
    base: "pastry-shop",
    offset: [3, 2],
    count: 2,
    label: "试吃篮",
    note: "熟客回访，柜边添了试吃篮",
  },
  beacon: {
    base: "pier",
    offset: [-2, 1],
    count: 2,
    label: "码头导航灯",
    note: "两次靠岸，码头点起导航灯",
  },
};
/** @typedef {keyof typeof growth} Growth */

export const astralTownSchema = `
CREATE TABLE IF NOT EXISTS astral_town_clock(
  id INTEGER PRIMARY KEY CHECK(id=1), next_season_ms INTEGER NOT NULL,
  weather_ms INTEGER, rain_cleared_ms INTEGER
);
CREATE TABLE IF NOT EXISTS world_growth(
  place_id TEXT NOT NULL REFERENCES places, kind TEXT NOT NULL, at_ms INTEGER NOT NULL,
  PRIMARY KEY(place_id,kind)
);
CREATE TABLE IF NOT EXISTS world_growth_evidence(
  place_id TEXT NOT NULL REFERENCES places, kind TEXT NOT NULL, cause INTEGER NOT NULL,
  event_seq INTEGER NOT NULL REFERENCES events,
  PRIMARY KEY(place_id,kind,cause)
);
CREATE TABLE IF NOT EXISTS astral_town_chronicle(
  seq INTEGER PRIMARY KEY, milestone TEXT NOT NULL UNIQUE, place_id TEXT REFERENCES places,
  day INTEGER NOT NULL, text TEXT NOT NULL CHECK(length(text)<=40)
);
`;

/** @param {Db} db */
export function seedAstralTownClock(db) {
  db.prepare(
    `INSERT OR IGNORE INTO astral_town_clock(id,next_season_ms)
    SELECT 1,logical_ms - logical_ms % ? + ? FROM world
    WHERE EXISTS (SELECT 1 FROM astral_market)`,
  ).run(seasonLength, seasonLength);
}

/** @param {number} at */
export function astralSeason(at) {
  return seasons[Math.floor(at / seasonLength) % seasons.length];
}

/** @param {number} at */
export const astralTide = (at) =>
  at % (12 * HOUR) < 6 * HOUR ? "low" : "high";

/** @param {string|undefined|null} weather */
export const astralRain = (weather) =>
  weather === "drizzle" || weather === "storm";

/** @param {Db} db @param {number} at */
export function astralWeatherKnown(db, at) {
  if (
    !townTable(db) ||
    !db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE name='ecology_garden_windows'",
      )
      .get()
  )
    return false;
  return Boolean(
    db
      .prepare(
        `
    SELECT 1 FROM astral_town_clock WHERE id=1 AND weather_ms=?
    UNION ALL SELECT 1 FROM ecology_garden_windows WHERE start_world<? AND end_world>=?
    LIMIT 1
  `,
      )
      .get(at, at, at),
  );
}

/** @param {Db} db @param {number} at @param {string|null} [weather] */
export function astralSky(db, at, weather = astralWeather(db)?.kind) {
  if (weather !== "sun" || !astralWeatherKnown(db, at)) return null;
  const day = Math.floor(at / DAY) + 1;
  const hour = (at % DAY) / HOUR;
  if (day % 4 === 3 && hour >= 6 && hour < 9) return "sea-fog";
  if (day % 7 === 0 && (hour >= 20 || hour < 6)) return "meteors";
  const cleared = db
    .prepare("SELECT rain_cleared_ms FROM astral_town_clock WHERE id=1")
    .get()?.rain_cleared_ms;
  return typeof cleared === "number" && at >= cleared && at < cleared + 2 * HOUR
    ? "after-rain"
    : null;
}

/** @param {Db} db @param {number} at @param {string|undefined} previous */
export function recordAstralWeather(db, at, previous) {
  const cleared = astralRain(previous) && astralWeather(db)?.kind === "sun";
  db.prepare(
    `UPDATE astral_town_clock
    SET weather_ms=?, rain_cleared_ms=CASE WHEN ? THEN ? ELSE rain_cleared_ms END WHERE id=1
  `,
  ).run(at, Number(cleared), at);
}

/** @param {Db} db */
function townTable(db) {
  return db
    .prepare("SELECT 1 FROM sqlite_schema WHERE name='astral_town_clock'")
    .get();
}

/** @param {Db} db @param {number} at @param {string} key @param {string|null} place @param {string} note */
function addPage(db, at, key, place, note) {
  const day = Math.floor(at / DAY) + 1;
  const atmosphere = astralSky(db, at);
  const mood =
    atmosphere === "sea-fog"
      ? "海雾晨"
      : atmosphere === "after-rain"
        ? "雨后晴光"
        : atmosphere === "meteors"
          ? "流星夜"
          : astralRain(astralWeather(db)?.kind) && astralWeatherKnown(db, at)
            ? "檐雨"
            : at % DAY >= 20 * HOUR || at % DAY < 6 * HOUR
              ? "星灯"
              : "海风";
  const prefix = "第 " + day + " 个潮汐日 · " + mood + "。";
  const text = Array.from(prefix + note)
    .slice(0, 40)
    .join("");
  db.prepare(
    "INSERT INTO astral_town_chronicle(milestone,place_id,day,text) VALUES(?,?,?,?)",
  ).run(key, place, day, text);
}

/** @param {{db:Db,now:number}} clock @param {string} id */
export function settleAstralSeason({ db, now }, id) {
  const due = Number(id);
  const next = (Math.floor(now / seasonLength) + 1) * seasonLength;
  db.prepare("UPDATE astral_town_clock SET next_season_ms=? WHERE id=1").run(
    next,
  );
  if (due === now)
    addPage(
      db,
      now,
      "season:" + due,
      null,
      "走过十四日，迎来" + astralSeason(now).label,
    );
}

/** @param {Db} db @param {{place?:string,before?:number,limit?:number}} [options] */
export function astralChronicle(db, { place, before, limit = 2 } = {}) {
  if (!townTable(db)) return [];
  return db
    .prepare(
      `
    SELECT seq,day,text FROM astral_town_chronicle
    WHERE seq<? AND (place_id IS NULL OR ? IS NULL OR place_id=?)
    ORDER BY seq DESC LIMIT ?
  `,
    )
    .all(before ?? Number.MAX_SAFE_INTEGER, place ?? null, place ?? null, limit)
    .map(({ seq, day, text }) => ({
      seq: Number(seq),
      day: Number(day),
      text: String(text),
    }));
}

/** @param {Board} board @param {Growth} kind */
function growthSlot(board, kind) {
  const { base, offset } = growth[kind];
  const source = board.objects.find(
    ({ id, ref }) => id === base && ref === base,
  );
  if (!source) return undefined;
  const at = [source.at[0] + offset[0], source.at[1] + offset[1]];
  const [x, y] = at;
  const same = (/** @type {number[]} */ cell) => cell[0] === x && cell[1] === y;
  if (
    board.base.legend[board.base.rows[y]?.[x]]?.terrain !== "land" ||
    board.anchors.some((anchor) => same(anchor.at)) ||
    board.objects.some((object) => {
      const definition = board.definitions.find(({ id }) => id === object.ref);
      return [
        ...(definition?.parts.map((part) => part.at) ?? []),
        ...(definition?.footprint ?? []),
      ].some(([dx, dy]) => same([object.at[0] + dx, object.at[1] + dy]));
    })
  )
    return undefined;
  // A slot must leave the full pushcart route and the foot routes usable.
  const marker = Symbol("world growth slot");
  const check = {
    ...board,
    definitions: [
      ...board.definitions,
      { id: marker, footprint: [[0, 0]], parts: [] },
    ],
    objects: [...board.objects, { id: marker, ref: marker, at }],
  };
  return validateAstralTiles(check).ok ? at : undefined;
}

/** @param {Db} db @param {string} place @param {Board|undefined} board */
export function astralGrowthView(db, place, board) {
  if (!board || !townTable(db)) return [];
  return db
    .prepare("SELECT kind FROM world_growth WHERE place_id=? ORDER BY kind")
    .all(place)
    .flatMap((row) => {
      const kind = /** @type {Growth} */ (row.kind);
      const at = growthSlot(board, kind);
      return at ? [{ kind, label: growth[kind].label, at }] : [];
    });
}

/** @param {Db} db @param {string} place @param {Growth} kind */
function growthCount(db, place, kind) {
  if (kind === "basket")
    return Number(
      db
        .prepare(
          `
      SELECT count(*) AS n FROM (
        SELECT owner FROM astral_npc_trades WHERE npc_id='pastry-chef' AND action IN ('buy','collect')
        GROUP BY owner HAVING count(DISTINCT at_ms - at_ms % ?) >= 2
      )
    `,
        )
        .get(DAY)?.n,
    );
  return Number(
    db
      .prepare(
        "SELECT count(*) AS n FROM world_growth_evidence WHERE place_id=? AND kind=?",
      )
      .get(place, kind)?.n,
  );
}

/** @param {Db} db @param {string} place @param {number} at @param {Growth} [candidate] */
export function settleAstralGrowth(db, place, at, candidate) {
  if (marketPlace(db) !== place) return;
  const board = astralBlueprintAt(db, place);
  if (!board) return;
  const grown = new Set(
    db
      .prepare("SELECT kind FROM world_growth WHERE place_id=?")
      .all(place)
      .map(({ kind }) => kind),
  );
  for (const kind of candidate
    ? [candidate]
    : /** @type {Growth[]} */ (Object.keys(growth))) {
    if (
      grown.has(kind) ||
      growthCount(db, place, kind) < growth[kind].count ||
      !growthSlot(board, kind)
    )
      continue;
    db.prepare("INSERT INTO world_growth VALUES(?,?,?)").run(place, kind, at);
    addPage(db, at, place + ":" + kind, place, growth[kind].note);
  }
}

/** @param {Db} db @param {string|undefined} place @param {Exclude<Growth,"basket">} kind @param {number} eventSeq @param {number} at */
export function recordAstralGrowth(db, place, kind, eventSeq, at) {
  if (!place || marketPlace(db) !== place) return;
  const count = growthCount(db, place, kind);
  if (count >= growth[kind].count) return;
  const cause = kind === "eave" ? Math.floor(at / DAY) : eventSeq;
  const added = db
    .prepare("INSERT OR IGNORE INTO world_growth_evidence VALUES(?,?,?,?)")
    .run(place, kind, cause, eventSeq);
  if (added.changes && count + 1 === growth[kind].count)
    settleAstralGrowth(db, place, at, kind);
}

/** @param {Db} db @param {string} place @param {string|undefined|null} owner @param {number} at */
export function astralSnack(db, place, owner, at) {
  const basket = astralGrowthView(db, place, astralBlueprintAt(db, place)).some(
    ({ kind }) => kind === "basket",
  );
  if (!basket) return undefined;
  const tasted =
    owner &&
    db
      .prepare(
        `
    SELECT 1 FROM astral_npc_trades WHERE npc_id='pastry-chef' AND owner=?
      AND action='taste' AND at_ms>=? LIMIT 1
  `,
      )
      .get(owner, at - (at % seasonLength));
  return { name: astralSeason(at).snack, available: !tasted };
}
