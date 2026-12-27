// @ts-check
import {
  postExpansion,
  publicBlueprintKey,
  townExpansion,
} from "./astral-topology-store.mjs";
import { astralInnPlaque } from "./astral-visitors.mjs";
import { DAY, HOUR } from "./ecology-cultivated.mjs";
import {
  astralAvatarPosition,
  astralEdge,
  astralLandmarkSigns,
  activeAstralJourney,
} from "./astral-navigation.mjs";
import {
  astralAtmosphere,
  astralBlueprintAt,
  astralNpcViews,
  astralNpcTransits,
  astralOwnHolds,
  astralShopSigns,
  astralTeaNews,
  townHomeLights,
} from "./astral-npcs.mjs";
import { pixelWalkable } from "../../public/home-space/astral-tiles.mjs";
import { HomeStore } from "../home/store.mjs";

import { astralDecorationKind, astralDiyAppearance } from "./astral-diy.mjs";
import { signPalette } from "../../public/home-space/astral-sign-art.mjs";
import { astralChronicle, astralGrowthView } from "./astral-town.mjs";
import { flowerShow } from "./stand-loans.mjs";
import { astralGathering, astralWishes } from "./astral-seasonal.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {{worldId:string,place:{id:string,label:string},avatar:{id:string,version:number},logicalMs:number,astral:ReturnType<typeof localAstralView> & {post?:{hint:string,draft?:unknown}},availableActions:{action:string,target?:string,operation?:string,vendorVisitId?:number}[],exits:{id:string,label:string,ownerAgentId?:string}[],residents?:{id:string,agentId:string,name:string}[],services:unknown,society:unknown,shelfConstruction?:ReturnType<typeof import("./creation-role.mjs").shelfOpportunity>,creation:unknown,pastryDonation?:unknown}} ProjectedView */

/** @param {Db} db @param {{place:{id:string},avatar:{id:string}}} view @param {string} agentId */
export function localAstralView(db, view, agentId) {
  const id = view.place.id;
  const board = astralBlueprintAt(db, id);
  const landmarks =
    board?.anchors.filter(({ id }) => id !== board.access.entry) ?? [];
  const position =
    astralAvatarPosition(db, view.avatar.id, id)?.at ??
    board?.anchors.find(({ id }) => id === board.access.entry)?.at;
  const signs = astralLandmarkSigns(board)
    .slice(0, 4)
    .map(({ id, label, at, name }) => ({
      id,
      label,
      at,
      ...(name &&
        position &&
        Math.abs(position[0] - at[0]) + Math.abs(position[1] - at[1]) <= 2 && {
          name,
        }),
    }));
  const signsForShops = astralShopSigns(db, id, board);
  const shops = signsForShops.map(({ text, trace, at, ...shop }) => ({
    ...shop,
    at,
    ...(position &&
      Math.abs(position[0] - at[0]) + Math.abs(position[1] - at[1]) <= 2 && {
        text,
        ...(trace && { trace }),
      }),
  }));
  const shopSign = shops.find(({ text }) => text)?.text;
  const counterTrace = shops.find(({ trace }) => trace)?.trace;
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
  const saved = board && new HomeStore(db).read(publicBlueprintKey(id), null);
  const clock = Number(
    db.prepare("SELECT logical_ms FROM world").get()?.logical_ms,
  );
  const publicPlace = db
    .prepare("SELECT 1 FROM places WHERE id=? AND access='public'")
    .get(id);
  const wishes = publicPlace ? astralWishes(db, clock) : [];
  const gathering = publicPlace && astralGathering(db, id, clock);
  const townChronicle = publicPlace ? astralChronicle(db, { place: id }) : [];
  const show = board && flowerShow(db, id);
  const growth = astralGrowthView(db, id, board);
  const transits = publicPlace ? astralNpcTransits(db, id) : [];
  const litWindows = publicPlace ? townHomeLights(db, id) : [];
  const diy = saved && {
    blueprintRevision: Number(saved.layoutRevision),
    palette: signPalette(saved.layout.palette),
    objects: board.objects.flatMap(({ id, at, ref }) => {
      const kind = astralDecorationKind(ref);
      return id.startsWith("diy-") && kind ? [{ id, at, kind }] : [];
    }),
    surfaces: astralDiyAppearance(
      saved.layout,
      signsForShops,
      clock,
      position,
      "flag:" + agentId,
      astralTeaNews(db, id, clock),
    ),
  };
  return {
    pixel: Boolean(board),
    ...(postExpansion(db)?.place === id && { postOffice: true }),
    ...(townExpansion(db)?.street === id && { innPlaque: astralInnPlaque(db) }),
    npcs,
    ...(transits.length && { transits }),
    ...(litWindows.length && { litWindows }),
    reservations,
    ...(shopSign && { shopSign }),
    ...(counterTrace && { counterTrace }),
    shops,
    signs,
    landmarks,
    atmosphere: astralAtmosphere(db, clock),
    ...(townChronicle.length && { townChronicle }),
    ...(wishes.length && { wishes }),
    ...(gathering && { gathering }),
    ...(show && { flowerShow: show }),
    ...(growth.length && { growth }),
    ...(diy && { diy }),
    ...(position && { position }),
  };
}

/** @param {ReturnType<typeof localAstralView>} view */
export function observedAstralSigns(view) {
  return [
    ...view.signs,
    ...(view.diy?.surfaces ?? []).map(({ text, ...surface }) => ({
      ...surface,
      ...(text && { name: text }),
    })),
  ];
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
  "astral.npc-met": "两位街坊碰面了",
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
  const {
    npcs,
    shopSign,
    counterTrace,
    shops,
    signs,
    landmarks,
    position,
    diy,
    atmosphere,
    townChronicle,
    growth,
  } = view.astral;
  const teaNews = diy?.surfaces.find(({ news }) => news?.length)?.news;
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
  const { dayPhase, weather, tide, sky, season } = atmosphere;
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
  const visibleSigns = observedAstralSigns(view.astral);
  const remembered =
    seen &&
    /** @type {ReturnType<typeof observedAstralSigns>} */ (
      JSON.parse(String(seen.sign))
    ).some(
      (previous) =>
        !visibleSigns.some(
          (current) =>
            current.id === previous.id &&
            current.label === previous.label &&
            current.at.join(",") === previous.at.join(",") &&
            JSON.stringify("pixels" in current ? current.pixels : null) ===
              JSON.stringify("pixels" in previous ? previous.pixels : null) &&
            (!current.name || !previous.name || current.name === previous.name),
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
      visibleSigns.length ? "亲眼见过的招牌换了。" : "亲眼见过的招牌撤下了。",
    );
  const actions = view.availableActions
    .filter(({ action }) => action === "npc.interact")
    .map(({ target, operation }) => target + "/" + operation);
  const reservations = view.astral.reservations
    .filter(({ status }) => status === "held" || status === "waiting")
    .map(({ npcId, cropId, status, expiresAt, notice }) => ({
      npcId,
      cropId,
      status,
      expiresAt,
      ...(notice && { notice }),
    }));
  const journey = activeAstralJourney(db, view.avatar.id);
  const exhibitionCount = /** @type {{exhibitions?:unknown[]}|undefined} */ (
    view.society
  )?.exhibitions?.length;
  const society =
    /** @type {{personalCoins?:number,starters?:{action:string,label:string}[],availableActions?:any[],groups?:{id:string,version:number,name:string,invited:boolean,canRespond?:boolean,deferred?:boolean}[],commissions?:unknown[],gamePage?:{nextAfter:string},games?:any[],websites?:{placeId:string,id:string,name:string,version:number,playable?:boolean,rooms?:string[],allowRemix?:boolean}[],templates?:{id:string,version:number,visibility?:string}[],items?:{id:string,version:number,usable?:boolean,work?:any}[]}|undefined} */ (
      view.society
    );
  const groupStarter = society?.starters?.find(
    (s) => s.action === "group.create",
  );
  const groupDecisions = society?.groups
    ?.filter((g) => !g.deferred && (g.invited || g.canRespond))
    .map(({ id, name, invited, version }) => ({
      id,
      name,
      version,
      kind: invited ? "join" : "handoff",
      availableActions:
        society?.availableActions?.filter(
          (d) =>
            (d.action === "group.respond" || d.action === "decision.defer") &&
            d.target === id,
        ) ?? [],
    }));
  const websites = society?.websites
    ?.filter((s) => s.placeId === id)
    .slice(0, 4)
    .map(({ id, name, version, playable, rooms, allowRemix }) => ({
      id,
      name,
      version,
      ...(playable && {
        playable,
        observe: { websiteId: id },
        ...(rooms && { rooms }),
      }),
      ...(allowRemix && { allowRemix }),
    }));
  const works = society?.items
    ?.filter((i) => i.usable)
    .map((i) => {
      const draft = society?.availableActions?.find(
        (d) => d.action === "item.use" && d.target === i.id,
      );
      const source = i.work.template;
      const canRemix =
        draft &&
        source &&
        society?.templates?.some(
          (t) =>
            t.visibility === "public" &&
            t.id === source.id &&
            t.version === source.version,
        );
      return {
        id: i.id,
        version: i.version,
        ...(draft && { draft }),
        ...(canRemix && {
          remix: {
            action: "template.remix",
            target: source.id,
            expectedVersion: source.version,
          },
        }),
        name: i.work.name,
        label: i.work.interaction.label,
        ...(i.work.page && {
          page: i.work.page,
          text: i.work.interaction.pages[i.work.page - 1],
        }),
      };
    });
  const brief = {
    worldId: view.worldId,
    as_of: {
      seq,
      at: hour + ":" + minute,
      phase: dayPhase,
      weather,
      tide,
      sky,
      season,
    },
    here: {
      id,
      label,
      ...(at && { anchor: at }),
      ...(shopSign && { sign: shopSign }),
      ...(counterTrace && { counterTrace }),
    },
    ...(society?.gamePage && { gamePage: society.gamePage }),
    seen: {
      ...(view.shelfConstruction && {
        shelfConstruction: view.shelfConstruction,
      }),
      ...(websites?.length && { websites }),
      ...(society?.games?.length && {
        games: society.games.map(({ id, title, status, progress }) => ({
          id,
          title,
          status,
          progress,
        })),
      }),
      ...(works?.length && { works }),
      residents: (view.residents ?? [])
        .slice(0, 4)
        .map(({ agentId, name }) => ({ id: agentId, name })),
      npcs: npcs.map(
        ({
          id,
          label,
          state,
          anchor,
          nearby,
          bubble,
          journey,
          appearance,
          visitId,
          offer,
        }) => ({
          id,
          label,
          state,
          anchor,
          ...(appearance && { appearance }),
          ...(nearby &&
            visitId &&
            offer && { visitId, ...(offer.purchased && { purchased: true }) }),
          ...(journey &&
            journey.kind === "wait" && {
              journey: { kind: journey.kind, to: journey.to, end: journey.end },
            }),
          ...(nearby && bubble && { reply: bubble.text }),
        }),
      ),
      ...(view.astral.transits && { transits: view.astral.transits }),
      ...(view.astral.postOffice && {
        postOffice: true,
        post: view.astral.post,
      }),
      ...(view.astral.innPlaque && { innPlaque: view.astral.innPlaque }),
      ...(view.astral.litWindows && { litWindows: view.astral.litWindows }),
      landmarks: [
        ...landmarks.slice(0, 7).map(({ id, label }) => id + ":" + label),
        ...signs.map(({ label, name }) =>
          name ? label + "「" + name + "」" : label,
        ),
      ],
      ...(teaNews && { teaNews }),
      ...(townChronicle && { townChronicle }),
      ...(view.astral.wishes && { wishes: view.astral.wishes }),
      ...(view.astral.gathering && { gathering: view.astral.gathering }),
      ...(view.astral.flowerShow && { flowerShow: view.astral.flowerShow }),
      ...(growth && { growth }),
    },
    exits,
    my: {
      personalCoins: society?.personalCoins,
      ...(groupDecisions?.length && {
        groupInvites: groupDecisions.map((g) => g.name),
        groupDecisions,
      }),
      ...(society?.commissions?.length && {
        commissionCount: society.commissions.length,
      }),
      templateCount: society?.templates?.length ?? 0,
      ...(exhibitionCount && { exhibitionCount }),
      avatarVersion: view.avatar.version,
      ...(reservations.length && { reservations }),
      ...(journey && { journey }),
    },
    ...(actions.length && { actions }),
    ...(society?.starters &&
      (detail !== "l1" || focus !== "society") && {
        observe: { focus: "society" },
        startHere:
          (board
            ? "创作见 l1 society"
            : "可办展、写做法、藏谜题或请人帮忙，详见 detail=l1、focus=society。") +
          (groupStarter ? " " + groupStarter.label : ""),
      }),
    ...(journey && { cancel: { action: "cancel", target: journey.id } }),
    ...(changed.length && { changed: [...new Set(changed)].slice(-5) }),
    ...(diy && {
      diy: {
        blueprintRevision: diy.blueprintRevision,
        ...(diy.surfaces.some(({ author, pixels }) => author || pixels) && {
          signs: diy.surfaces.flatMap(({ id, pixels, author, text }) =>
            author || pixels
              ? [
                  {
                    id,
                    ...(pixels && { custom: true }),
                    ...(author && { author }),
                    ...(text && { text }),
                  },
                ]
              : [],
          ),
        }),
      },
    }),
  };
  if (detail !== "l1") return brief;
  if (focus === "npc")
    return {
      ...brief,
      npcs: npcs.map(({ news, ...npc }) => ({
        ...npc,
        ...(npc.nearby && news?.length && { news }),
      })),
      shops,
      reservations: view.astral.reservations,
      ...(view.pastryDonation ? { pastryDonation: view.pastryDonation } : {}),
    };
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
    ...(diy && { diy }),
    map: {
      grid: grid.map((row) => row.join("")).join("\n"),
      legend: ".可走 #障碍 ~水 @当前位置 0–9地标",
      anchors,
      signs,
    },
  };
}
