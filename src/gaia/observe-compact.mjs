// @ts-check
import { DAY, HOUR } from "./ecology-cultivated.mjs";
import { astralAvatarPosition, astralEdge } from "./astral-navigation.mjs";
import {
  astralAtmosphere,
  astralBlueprintAt,
  astralNpcViews,
  astralOwnHolds,
  astralShopSign,
} from "./astral-npcs.mjs";
import { pixelWalkable } from "../../public/home-space/astral-tiles.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {import("./astral-npcs.mjs").PixelBlueprint} PixelBlueprint */
/** @typedef {{place:{id:string,label:string},avatar:{id:string,version:number},logicalMs:number,astral:ReturnType<typeof localAstralView>,availableActions:{action:string,target?:string,operation?:string}[],exits:{id:string,label:string,ownerAgentId?:string}[],residents?:{id:string,name:string}[],services:unknown,society:unknown,creation:unknown}} ProjectedView */

/** @type {Record<string,string>} */
const signNames = {
  "sign-fish": "蓝鱼招牌",
  "sign-flower": "蓝花招牌",
  "sign-paw": "爪印招牌",
  "sign-star-moon": "星月招牌",
};

/** @param {PixelBlueprint|undefined} board */
function localSigns(board) {
  return (board?.objects ?? []).flatMap(({ id, ref, at, name }) =>
    Object.hasOwn(signNames, ref)
      ? [
          {
            id,
            at,
            label: name ? signNames[ref] + "「" + name + "」" : signNames[ref],
          },
        ]
      : [],
  );
}

/** @param {Db} db @param {{place:{id:string},avatar:{id:string}}} view */
export function localAstralView(db, view) {
  const id = view.place.id;
  const board = astralBlueprintAt(db, id);
  const shopSign = astralShopSign(db, id);
  const signs = localSigns(board).slice(0, 4);
  const landmarks =
    board?.anchors.filter(({ id }) => id !== board.access.entry) ?? [];
  const position =
    astralAvatarPosition(db, view.avatar.id, id)?.at ??
    board?.anchors.find(({ id }) => id === board.access.entry)?.at;
  const npcs = astralNpcViews(db, id, view.avatar.id).map((npc) => ({
    ...npc,
    nearby:
      !board ||
      Boolean(
        position &&
        npc.at &&
        Math.abs(position[0] - npc.at[0]) + Math.abs(position[1] - npc.at[1]) <=
          2,
      ),
  }));
  const reservations = astralOwnHolds(db, view.avatar.id);
  return {
    npcs,
    reservations,
    ...(shopSign && { shopSign }),
    signs,
    landmarks,
    ...(position && { position }),
  };
}

/** @param {Db} db @param {string} avatar @param {string} place @param {number} seq @param {unknown[]} signs */
export function rememberAstralSign(db, avatar, place, seq, signs) {
  db.prepare(
    `INSERT INTO astral_sign_seen VALUES(?,?,?,?)
    ON CONFLICT(avatar,place_id) DO UPDATE SET seq=excluded.seq,sign=excluded.sign
    WHERE excluded.seq >= astral_sign_seen.seq`,
  ).run(avatar, place, seq, JSON.stringify(signs));
}

/** @param {number[]} [at] */
function direction(at) {
  if (!at) return undefined;
  if (at[1] <= 2) return "north";
  if (at[1] >= 9) return "south";
  if (at[0] <= 3) return "west";
  if (at[0] >= 16) return "east";
  return undefined;
}

/** @type {Record<string,string>} */
const changes = {
  "avatar.moved": "有人抵达",
  "resident.spoke": "在场时听到发言",
  "astral.npc-arrived": "常驻角色到了",
  "astral.npc-left": "常驻角色出发了",
  "astral.npc-restocked": "花籽补货了",
};

/** @param {Db} db @param {ProjectedView} view @param {{events:{type:string,seq:number}[],nextAfter:number}|undefined} eventPage @param {{detail?:string,focus?:string,sinceSeq?:number}} options */
export function compactAstralObservation(
  db,
  view,
  eventPage,
  { detail, focus, sinceSeq },
) {
  const { id, label } = view.place;
  const board = astralBlueprintAt(db, id);
  const { npcs, shopSign, signs, landmarks, position } = view.astral;
  const visit = db
    .prepare("SELECT visit_epoch FROM avatars WHERE entity_id=?")
    .get(view.avatar.id);
  const visitStart = Number(
    db
      .prepare(
        `SELECT max(seq) seq FROM events
    WHERE entity_id=? AND type IN ('avatar.bound','avatar.moved','avatar.relocated')`,
      )
      .get(view.avatar.id)?.seq ?? 0,
  );
  const seq =
    eventPage?.nextAfter ??
    Number(db.prepare("SELECT max(seq) n FROM events").get()?.n ?? 0);
  const elapsed = view.logicalMs % DAY;
  const hour = String(Math.floor(elapsed / HOUR)).padStart(2, "0");
  const minute = String(Math.floor((elapsed % HOUR) / (HOUR / 60))).padStart(
    2,
    "0",
  );
  const { dayPhase, weather } = astralAtmosphere(db, view.logicalMs);
  const exits = view.exits
    .filter((exit) => !exit.ownerAgentId)
    .slice(0, 6)
    .map(({ id: to, label }) => {
      const route = astralEdge(db, id, to);
      const from = board?.anchors.find(({ id }) => id === route?.fromAnchorId);
      const dir = direction(from?.at);
      return { to, label, ...(dir && { dir }), via: route?.kind ?? "path" };
    });
  const at = landmarks.find(
    ({ at }) => position?.[0] === at[0] && position?.[1] === at[1],
  )?.id;
  const seen = db
    .prepare("SELECT sign FROM astral_sign_seen WHERE avatar=? AND place_id=?")
    .get(view.avatar.id, id);
  const remembered =
    seen &&
    /** @type {ReturnType<typeof localSigns>} */ (
      JSON.parse(String(seen.sign))
    ).some(
      (previous) =>
        !signs.some(
          (current) => JSON.stringify(current) === JSON.stringify(previous),
        ),
    );
  const changed = [];
  if (sinceSeq !== undefined && eventPage && visit) {
    for (const { type, seq } of eventPage.events)
      if (seq > visitStart && Object.hasOwn(changes, type))
        changed.push(changes[type]);
    const local = db
      .prepare(
        `SELECT e.type FROM resident_signals s JOIN events e ON e.seq=s.event_seq
      WHERE s.listener_id=? AND s.listener_epoch=? AND e.seq>? AND e.seq<=?
      ORDER BY e.seq DESC LIMIT 5`,
      )
      .all(
        view.avatar.id,
        visit.visit_epoch,
        Math.max(sinceSeq, visitStart),
        seq,
      );
    for (const { type } of local)
      if (typeof type === "string" && Object.hasOwn(changes, type))
        changed.push(changes[type]);
  }
  if (remembered)
    changed.push(
      signs.length ? "亲眼见过的招牌换了。" : "亲眼见过的招牌撤下了。",
    );
  const actions = view.availableActions
    .filter(({ action }) => action === "npc.interact")
    .map(({ target, operation }) => target + "/" + operation);
  const reservations = view.astral.reservations
    .slice(0, 2)
    .map(({ cropId, status, expiresAt }) => [cropId, status, expiresAt]);
  const brief = {
    as_of: { seq, at: hour + ":" + minute, phase: dayPhase, weather },
    here: {
      id,
      label,
      ...(at && { anchor: at }),
      ...(shopSign && { sign: shopSign }),
    },
    seen: {
      residents: (view.residents ?? []).slice(0, 4).map(({ name }) => name),
      npcs: npcs.map(({ id, state, anchor }) => [id, state, anchor]),
      landmarks: [
        ...landmarks.slice(0, 7).map(({ id, label }) => id + ":" + label),
        ...signs.slice(0, 4).map(({ label }) => label),
      ],
    },
    exits,
    my: {
      avatarVersion: view.avatar.version,
      ...(reservations.length && { reservations }),
    },
    ...(actions.length && { actions }),
    ...(changed.length && { changed: [...new Set(changed)].slice(-5) }),
  };
  if (detail !== "l1") return brief;
  if (focus === "npc")
    return { ...brief, npcs, reservations: view.astral.reservations };
  if (focus === "services") return { ...brief, services: view.services };
  if (focus === "society" || focus === "creation")
    return { ...brief, [focus]: view[focus] };
  if (!board) return brief;
  const walkable = pixelWalkable(board);
  /** @type {string[][]} */
  const grid = board.base.rows.map((row, y) =>
    [...row].map((symbol, x) =>
      walkable.has(x + "," + y)
        ? "."
        : board.base.legend[symbol].terrain === "water"
          ? "~"
          : "#",
    ),
  );
  const anchors = landmarks.slice(0, 10).map(({ id, label, at }, i) => {
    const mark = String(i);
    const [x, y] = at;
    if (grid[y][x] === ".") grid[y][x] = mark;
    return { id, label, at, mark, walkable: walkable.has(x + "," + y) };
  });
  if (position) grid[position[1]][position[0]] = "@";
  return {
    ...brief,
    map: {
      grid: grid.map((row) => row.join("")).join("\n"),
      legend: ".可走 #障碍 ~水 @当前位置 0–9地标",
      anchors,
      signs: signs.slice(0, 4),
    },
  };
}
