// @ts-check
import { DAY, HOUR } from "./ecology-cultivated.mjs";
import { marketPlace, astralBlueprintAt } from "./astral-npcs.mjs";
import {
  addPage,
  astralSeason,
  astralSeasonLength,
  astralSnack,
} from "./astral-town.mjs";
import {
  archipelagoExpansion,
  postExpansion,
  townExpansion,
} from "./astral-topology-store.mjs";
import { awardAstralSouvenir } from "./property-items.mjs";

/** @typedef {import('node:sqlite').DatabaseSync} Db */

const gatheringPhotosTable = `
CREATE TABLE IF NOT EXISTS astral_gathering_photos(
  capture_seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
  owner TEXT NOT NULL, generation TEXT NOT NULL, media_id TEXT NOT NULL,
  place_id TEXT NOT NULL REFERENCES places, cycle INTEGER NOT NULL, at_ms INTEGER NOT NULL,
  members TEXT NOT NULL CHECK(json_valid(members)), published INTEGER NOT NULL DEFAULT 0
);`;

export const astralSeasonalSchema = `
CREATE TABLE IF NOT EXISTS astral_seasonal_start(
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS astral_wish_completions(
  wish TEXT PRIMARY KEY, cause TEXT NOT NULL UNIQUE, author TEXT NOT NULL
);
${gatheringPhotosTable}
`;

/** @param {Db} db */
export function migrateAstralGatheringPhotos(db) {
  if (
    !db
      .prepare(
        `SELECT 1 FROM pragma_table_info('astral_gathering_photos')
      WHERE name='capture_seq'`,
      )
      .get()
  ) {
    // Remove the old media uniqueness constraint while retaining capture IDs and visibility.
    db.exec(`ALTER TABLE astral_gathering_photos RENAME TO astral_gathering_photos_previous;
      ${gatheringPhotosTable}
      INSERT INTO astral_gathering_photos
        (capture_seq,id,owner,generation,media_id,place_id,cycle,at_ms,members,published)
      SELECT rowid,id,owner,generation,media_id,place_id,cycle,at_ms,members,published
      FROM astral_gathering_photos_previous;
      DROP TABLE astral_gathering_photos_previous;`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS astral_gathering_public_order
    ON astral_gathering_photos(at_ms DESC,capture_seq DESC) WHERE published=1;`);
}

/** @param {Db} db @param {number} at */
export function seedAstralSeasonal(db, at) {
  db.prepare(
    `INSERT OR IGNORE INTO astral_seasonal_start
    SELECT 1,? WHERE EXISTS (SELECT 1 FROM astral_market)`,
  ).run(at);
}

/** @param {Db} db */
function enabledAt(db) {
  if (
    !db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name='astral_seasonal_start'")
      .get()
  )
    return;
  const value = db
    .prepare("SELECT at_ms FROM astral_seasonal_start")
    .get()?.at_ms;
  return typeof value === "number" ? value : undefined;
}

const wishes = /** @type {const} */ ([
  {
    kind: "snack",
    text: "潮声绕过暖炉，篮里有刚出炉的季节点心，路过来尝一份吧。",
    souvenir: "seasonal-snack-box",
    anchor: "pastry-shop",
    label: "点心铺",
  },
  {
    kind: "post",
    text: "今晚茶凉故事少，谁新写了短篇，借来折进漂流瓶吧。",
    souvenir: "ocean-postcard-clip",
    anchor: "bottle-shore",
    label: "漂流邮局",
  },
  {
    kind: "sign",
    text: "街角还空着一小块木牌位，想看看大家手绘的新图样。",
    souvenir: "traveler-pin",
    anchor: "handoff",
    label: "星灯宿街",
  },
  {
    kind: "tide",
    text: "退潮后的浅滩挺安静，顺路来看看小鸟和晚潮吧。",
    souvenir: "sea-blue-shell",
    anchor: "shallow",
    label: "浅滩",
  },
]);

const archipelagoWishes = /** @type {const} */ ([
  {
    kind: "spring",
    text: "雾林汤池的水刚换暖，过来泡汤听会儿泉声吧。",
    souvenir: "yuzu-bath-charm",
    anchor: "spring-pool",
    label: "雾林温泉屿",
  },
  {
    kind: "book",
    text: "旧书船晾着刚补好的页子，顺路来翻一枚今日书签吧。",
    souvenir: "driftwood-bookmark",
    anchor: "book-counter",
    label: "听潮旧书坞",
  },
  {
    kind: "cove",
    text: "退潮露出了礁石石阶，去秘湾海螺亭听一声晚潮吧。",
    souvenir: "sea-glass-chime",
    anchor: "conch-gazebo",
    label: "潮隙秘湾",
  },
]);

/** @typedef {typeof wishes[number] | typeof archipelagoWishes[number]} WishEntry */

/** @param {Db} db @param {number} at */
function activeWishes(db, at) {
  const enabled = enabledAt(db);
  if (enabled === undefined) return [];
  const market = marketPlace(db);
  if (!market) return [];
  const post = postExpansion(db)?.place;
  const street = townExpansion(db)?.street;
  const archipelago = archipelagoExpansion(db);
  /** @type {readonly WishEntry[]} */
  const expandedPool = [...wishes, ...archipelagoWishes];
  return [0, 2].flatMap((offset, slot) => {
    // Stagger two three-day slots so each expires two days before its own renewal.
    const elapsed = at - enabled - offset * DAY;
    if (elapsed < 0 || elapsed % (5 * DAY) >= 3 * DAY) return [];
    const cycle = Math.floor(elapsed / (5 * DAY));
    const slotStart = enabled + offset * DAY + cycle * 5 * DAY;
    // Keep already-started slots on the base pool so installing archipelago
    // never reinterprets an existing wish ID or completion record.
    const useArchipelago = Boolean(
      archipelago &&
      (archipelago.installed <= enabled || slotStart > archipelago.installed),
    );
    const pool = useArchipelago ? expandedPool : wishes;
    const wish = pool[(cycle * 2 + slot) % pool.length];
    const target =
      wish.kind === "snack"
        ? astralSnack(db, market, null, at) && market
        : wish.kind === "spring"
          ? archipelago?.hotspring
          : wish.kind === "book"
            ? archipelago?.bookshop
            : wish.kind === "cove"
              ? archipelago?.cove
              : { post, sign: street, tide: market }[wish.kind];
    if (!target) return [];
    const id = `wish:${cycle}:${slot}`;
    const board =
      wish.kind === "post"
        ? post
        : wish.kind === "spring" || wish.kind === "book" || wish.kind === "cove"
          ? target
          : market;
    return [{ ...wish, id, target, board }];
  });
}

/** @param {Db} db @param {number} at @param {string} [board] */
export function astralWishes(db, at, board) {
  return activeWishes(db, at).flatMap(
    ({ id, text, target, anchor, label, board: place }) => {
      if (
        (board && place !== board) ||
        db.prepare("SELECT 1 FROM astral_wish_completions WHERE wish=?").get(id)
      )
        return [];
      return [{ text, target, anchor, label, board: place }];
    },
  );
}

/** @param {Db} db @param {{kind:WishEntry['kind'], agentId:string|null|undefined, place:string, at:number, cause:string, note:string}} action */
export function fulfillAstralWish(
  db,
  { kind, agentId, place, at, cause, note },
) {
  if (!agentId) return;
  if (!db.isTransaction || Array.from(note).length > 20)
    throw Error("GAIA_RULE_STATE_INVALID");
  const wish = activeWishes(db, at).find(
    (wish) => wish.kind === kind && wish.target === place,
  );
  if (!wish) return;
  const resident = db
    .prepare(
      `SELECT h.generation FROM avatars a
    JOIN habitat_residents h ON h.agent_id=a.agent_id AND h.generation=a.generation
    JOIN entities e ON e.id=a.entity_id
    WHERE h.active=1 AND a.resident_active=1 AND a.agent_id=? AND e.place_id=?`,
    )
    .get(agentId, place);
  if (!resident) return;
  const result = db
    .prepare("INSERT OR IGNORE INTO astral_wish_completions VALUES(?,?,?)")
    .run(wish.id, cause, agentId);
  if (!result.changes) return;
  awardAstralSouvenir(
    db,
    {
      kind: "agent",
      id: agentId,
      generation: String(resident.generation),
      name: agentId,
    },
    wish.souvenir,
  );
  addPage(db, at, wish.id, place, note);
}

const gatherings = {
  spring: {
    label: "花信春茶会",
    anchor: "tea-stall",
    hosts: ["tea-host", "seed-keeper"],
  },
  summer: {
    label: "潮汐夏萤火夜",
    anchor: "shallow",
    hosts: ["tea-host", "seed-keeper"],
  },
  autumn: {
    label: "暖炉秋点心夜",
    anchor: "pastry-shop",
    hosts: ["tea-host", "pastry-chef"],
  },
  winter: {
    label: "星光冬灯塔夜",
    anchor: "lighthouse",
    hosts: ["tea-host", "post-keeper"],
  },
};

const archipelagoGatheringHosts = {
  spring: ["meadow-farmer", "spring-keeper"],
  summer: ["glass-artisan", "book-mender"],
  autumn: ["spring-keeper", "meadow-farmer"],
  winter: ["book-mender", "shell-elder"],
};

/** @param {Db} db @param {number} at */
export function astralGatheringWindow(db, at) {
  const cycle = Math.floor(at / astralSeasonLength);
  const boundary = cycle * astralSeasonLength;
  const start = boundary + 18 * HOUR;
  const end = boundary + 22 * HOUR;
  if (at >= end) return;
  const enabled = enabledAt(db);
  if (enabled === undefined || boundary <= enabled) return;
  const season = astralSeason(at);
  const gathering = gatherings[season.id];
  const place =
    season.id === "winter" ? postExpansion(db)?.place : marketPlace(db);
  if (!place) return;
  const cell = astralBlueprintAt(db, place)?.anchors.find(
    ({ id }) => id === gathering.anchor,
  )?.at;
  if (!cell) return;
  const hosts = archipelagoExpansion(db)
    ? [...gathering.hosts, ...archipelagoGatheringHosts[season.id]]
    : gathering.hosts;
  return {
    ...gathering,
    hosts,
    cycle,
    season: season.label,
    place,
    cell,
    start,
    end,
  };
}

/** @param {Db} db @param {string} place @param {number} at */
export function astralGathering(db, place, at) {
  const gathering = astralGatheringWindow(db, at);
  if (gathering?.place !== place || at < gathering.start || at >= gathering.end)
    return;
  const { label, anchor, cell, cycle, season } = gathering;
  return { label, anchor, at: cell, cycle, season };
}

/** @param {number} cycle */
export function astralGatheringLabel(cycle) {
  return gatherings[astralSeason(cycle * astralSeasonLength).id].label;
}
