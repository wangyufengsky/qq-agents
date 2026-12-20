// @ts-check
import { z } from "zod";
import { publishedGatheringPhoto } from "../home/astral-gazette.mjs";
import { DAY } from "./ecology-cultivated.mjs";
import { astralGatheringWindow } from "./astral-seasonal.mjs";
import { astralSeason, astralSeasonLength } from "./astral-town.mjs";
import { activeAstralJourney } from "./astral-navigation.mjs";
import { occupants } from "./astral-world.mjs";
import { publicExhibitions, seriesPage } from "./exhibitions.mjs";

/** @typedef {import('node:sqlite').DatabaseSync} Db */
const index = z.coerce.number().int().nonnegative();
export const todayQuery = z.strictObject({
  sincePage: index.default(0),
  sinceEvent: index.default(0),
  throughPage: index.optional(),
  throughEvent: index.optional(),
  beforeMs: index.optional(),
  beforeKey: index.optional(),
  place: z.string().min(1).max(128).optional(),
  item: z.string().min(1).max(128).optional(),
});
/** @typedef {z.infer<typeof todayQuery>} Query */
/** @typedef {{key:number,atMs:number,place:string|null,title:string,kind:string,seriesId?:string,dayOnly?:boolean,item?:string,photos?:string[],evidence:{source:string,seq:number,atMs?:number}[]}} Entry */

export const seriesQuery = z.strictObject({
  id: z.string().min(1).max(128).optional(),
  cursor: z.string().max(128).optional(),
  edition: z.coerce.number().int().positive().optional(),
  place: z.string().max(128).optional(),
});
/** @param {any} runtime @param {z.infer<typeof seriesQuery>} q */
export function astralSeries(runtime, q) {
  return runtime.gaia.readLayoutSnapshot(() =>
    seriesPage(
      {
        db: runtime.gaia.layoutDatabase(),
        eligible: new Set(runtime.config.gaia.avatarRoles),
        exhibit: { runtime, bookAccess: true },
      },
      {
        seriesId: q.id,
        seriesEdition: q.edition,
        seriesCursor: q.cursor,
        place: q.place,
      },
    ),
  );
}
const publicTypes = new Map([
  ["society.series.concluded", "圆满停办"],
  ["society.game.created", "展厅寻宝上线"],
  ["society.game.solved", "展厅寻宝通关"],
  ["society.activity.created", "公开聚会开始招募"],
  ["society.activity.started", "公开聚会开始"],
  ["society.activity.completed", "公开聚会结束"],
  ["society.activity.canceled", "公开聚会已取消"],
  ["society.activity.expired", "公开聚会到期"],
  ["society.exhibition.opened", "展览开放"],
  ["society.exhibition.ended", "展览结束"],
  ["creation.space.built", "公共空间建成"],
  ["creation.shelf.built", "公共展架建成"],
  ["creation.pavilion.managed", "花亭经营变更"],
  ["creation.tea.shared", "两位居民共享花亭点心"],
  ["creation.tea.tradition", "居民提议延续花亭茶会"],
  ["society.proposal.adopted", "展架首展方式变更"],
  ["society.item.used", "使用摆件"],
  ["society.item.placed", "物品公开摆放"],
  ["society.item.stored", "物品收回"],
  ["creation.item.planted", "种下作品"],
  ["creation.item.harvested", "采收作品"],
]);

// The chronicle predates precise timestamps. Never manufacture a scene or
// attribute an arrival to a resident from a private move payload.
/** @param {any} runtime @param {Db} db @param {Query} q */
function townPages(runtime, db, q) {
  if (q.item) return [];
  const rows = db
    .prepare(
      `SELECT c.seq,c.text,c.day,c.place_id,c.milestone,g.kind,g.at_ms
 FROM astral_town_chronicle c
 LEFT JOIN world_growth g ON g.place_id=c.place_id AND c.milestone=g.place_id||':'||g.kind
 LEFT JOIN places p ON p.id=c.place_id
 WHERE (c.place_id IS NULL OR p.access='public') AND (? IS NULL OR c.place_id=?)
 AND c.seq>? AND c.seq<=?`,
    )
    .all(
      q.place ?? null,
      q.place ?? null,
      q.sincePage,
      q.throughPage ?? Number.MAX_SAFE_INTEGER,
    );
  const causes = db.prepare(`SELECT e.seq,e.at_ms FROM world_growth_evidence w
 JOIN events e ON e.seq=w.event_seq WHERE w.place_id=? AND w.kind=? ORDER BY e.seq`);
  const photos = db.prepare(
    "SELECT id FROM astral_gathering_photos WHERE published=1 AND place_id=? AND 'gathering:'||cycle=? ORDER BY capture_seq",
  );
  return rows.map((row) => {
    const seq = Number(row.seq);
    const place = row.place_id === null ? null : String(row.place_id);
    /** @type {Entry} */
    const entry = {
      key: seq * 2 + 1,
      atMs:
        row.at_ms === null ? (Number(row.day) - 1) * DAY : Number(row.at_ms),
      dayOnly: row.at_ms === null,
      place,
      kind: row.kind ? "growth" : "page",
      title: String(row.text),
      evidence: [{ source: "小镇志", seq }],
    };
    if (row.kind)
      for (const cause of causes.all(place, row.kind))
        entry.evidence.push({
          source: row.kind === "beacon" ? "渡船抵达" : "生长依据",
          seq: Number(cause.seq),
          atMs: Number(cause.at_ms),
        });
    if (String(row.milestone).startsWith("gathering:")) {
      entry.photos = photos
        .all(place, row.milestone)
        .map((r) => String(r.id))
        .filter((id) => publishedGatheringPhoto(runtime, db, id));
    }
    return entry;
  });
}

/** @param {Db} db @param {Query} q @param {ReturnType<typeof publicExhibitions>} shows */
function community(db, q, shows) {
  const rows = db
    .prepare(
      `SELECT e.seq,e.type,e.at_ms,a.public_place AS place,a.target,a.root_seq,CASE WHEN e.type='society.item.used' THEN json_extract(e.payload,'$.title') END AS use_title,
    CASE WHEN e.type='society.proposal.adopted' THEN e.payload END AS rule,
    CASE WHEN i.placement='public' AND work.place_id=a.public_place AND e.seq=(
      SELECT a2.seq FROM society_event_audiences a2 JOIN events e2 USING(seq)
      WHERE a2.target=a.target AND e2.type IN ('society.item.placed','creation.item.planted')
      ORDER BY a2.seq DESC LIMIT 1
    ) THEN json_extract(work.state,'$.work.name') END AS name,
    CASE WHEN e.type='creation.shelf.built' THEN json_extract(e.payload,'$.design.name') ELSE s.label END AS label
 FROM society_event_audiences a JOIN events e USING(seq)
 JOIN places p ON p.id=a.public_place AND p.access='public'
 LEFT JOIN society_items i ON i.id=a.target LEFT JOIN entities work ON work.id=i.id
 LEFT JOIN creation_spaces s ON s.place_id=a.target
 WHERE e.seq>? AND e.seq<=? AND (? IS NULL OR a.public_place=? OR s.place_id=?)
 AND (e.type<>'society.proposal.adopted' OR json_extract(e.payload,'$.shelfMode') IS NOT NULL)
 AND (? IS NULL OR i.id=?) AND e.type IN (SELECT value FROM json_each(?)) ORDER BY e.seq`,
    )
    .all(
      q.sinceEvent,
      q.throughEvent ?? Number.MAX_SAFE_INTEGER,
      q.place ?? null,
      q.place ?? null,
      q.place ?? null,
      q.item ?? null,
      q.item ?? null,
      JSON.stringify([...publicTypes.keys()]),
    );
  /** @type {Map<string,Entry>} */
  const groups = new Map();
  for (const row of rows) {
    const type = String(row.type),
      seq = Number(row.seq),
      place = String(row.place),
      atMs = Number(row.at_ms);
    if (type.startsWith("society.series.")) {
      const series = shows.find((s) => s.series?.id === row.target)?.series;
      if (series)
        groups.set("series." + seq, {
          key: seq * 2,
          atMs,
          place,
          kind: "series",
          seriesId: series.id,
          title: "联展系列「" + series.name + "」圆满收官啦",
          evidence: [{ source: "圆满停办", seq, atMs }],
        });
      continue;
    }
    const show = shows.find(
      (x) => x.id === row.target || x.activityId === row.target,
    );
    if (type.startsWith("society.exhibition.") && !show) continue;
    const kind = type.startsWith("society.game.")
      ? "game"
      : type.includes(".item.")
        ? "item"
        : row.label || type === "society.proposal.adopted"
          ? "space"
          : show
            ? "exhibition"
            : "activity";
    // One gathering may produce several keepsakes with the same origin.
    const root = JSON.stringify([
      place,
      type === "creation.tea.shared" ? seq : (show?.id ?? row.root_seq),
      kind === "item" ? row.target : null,
    ]);
    const rule = row.rule && JSON.parse(String(row.rule));
    const headline = rule
      ? rule.proposerName +
        " 提议，展架从第 " +
        (Math.floor(atMs / DAY) + 1) +
        " 天起改为" +
        (rule.shelfMode === "daily" ? "每日轮展" : "按投稿顺序") +
        " · " +
        rule.reason
      : row.use_title;
    const source = publicTypes.get(type) ?? "公共记录";
    const name = show?.theme ?? row.name ?? row.label;
    const evidence = groups.get(root)?.evidence ?? [];
    evidence.push({ source, seq, atMs });
    groups.set(root, {
      key: seq * 2,
      atMs,
      place,
      kind,
      title: headline
        ? String(headline)
        : name
          ? name + " · " + source
          : source,
      ...(kind === "item" && { item: String(row.target) }),
      evidence,
    });
  }
  return [...groups.values()];
}

/** @param {any} runtime @param {Query} q */
export function astralToday(runtime, q) {
  return runtime.gaia.readLayoutSnapshot(() => {
    const db = /** @type {Db} */ (runtime.gaia.layoutDatabase());
    const world = db.prepare("SELECT id,logical_ms FROM world").get();
    const now = Number(world?.logical_ms);
    // Each log has its own sequence. Hold both upper bounds across pages so
    // concurrent additions, even on the same world millisecond, wait for the next visit.
    const high = db
      .prepare(
        `SELECT coalesce((SELECT max(seq) FROM astral_town_chronicle),0) AS page,
     coalesce((SELECT max(seq) FROM society_event_audiences WHERE public_place IS NOT NULL),0) AS event`,
      )
      .get();
    const throughPage = Math.min(q.throughPage ?? Infinity, Number(high?.page));
    const throughEvent = Math.min(
      q.throughEvent ?? Infinity,
      Number(high?.event),
    );
    const window = { ...q, throughPage, throughEvent };
    const shows = publicExhibitions(db, runtime);
    const changes = [
      ...townPages(runtime, db, window),
      ...community(db, window, shows),
    ]
      .filter(
        (e) =>
          q.beforeMs === undefined ||
          e.atMs < q.beforeMs ||
          (e.atMs === q.beforeMs && e.key < Number(q.beforeKey)),
      )
      .sort((a, b) => b.atMs - a.atMs || b.key - a.key);
    const entries = changes.slice(0, 20);
    const last = entries.at(-1);
    const next =
      changes.length > entries.length && last
        ? { beforeMs: last.atMs, beforeKey: last.key }
        : null;
    const places = new Set(
      db
        .prepare("SELECT id FROM places WHERE access='public'")
        .all()
        .map((r) => String(r.id)),
    );
    const residents = [];
    for (const [id, { resident, placeId }] of occupants(runtime, db)) {
      if (!places.has(placeId)) continue;
      const avatar = db
        .prepare("SELECT entity_id FROM avatars WHERE agent_id=?")
        .get(id);
      const trip = activeAstralJourney(db, String(avatar?.entity_id));
      if (trip && !places.has(trip.destination)) continue;
      residents.push({
        name: resident.name,
        place: placeId,
        state: runtime.home.residentState(runtime.agent(id)),
        ...(trip && { destination: trip.destination, dueAt: trip.dueAt }),
      });
    }
    const activities = db
      .prepare(
        `SELECT place_id AS place,kind,due_ms AS untilMs,status
    FROM society_activities a JOIN places p ON p.id=a.place_id AND p.access='public'
    WHERE a.access='public' AND status IN ('open','active') AND due_ms>? ORDER BY due_ms`,
      )
      .all(now);
    const boundary =
      (Math.floor(now / astralSeasonLength) + 1) * astralSeasonLength;
    const gathering =
      astralGatheringWindow(db, now) ?? astralGatheringWindow(db, boundary);
    return {
      worldId: world?.id,
      now,
      throughPage,
      throughEvent,
      entries,
      next,
      residents,
      activities,
      exhibitions: shows
        .filter((s) => !s.quiet && s.phase !== "ended")
        .map(
          ({
            theme,
            placeId,
            phase,
            statusLabel,
            entries,
            series,
            edition,
            vacantSlots,
          }) => ({
            theme,
            place: placeId,
            phase,
            statusLabel,
            series,
            edition,
            vacantSlots,
            entries,
          }),
        ),
      season: astralSeason(now).label,
      nextSeason: { at: boundary, label: astralSeason(boundary).label },
      ...(gathering &&
        places.has(gathering.place) && {
          gathering: {
            place: gathering.place,
            label: gathering.label,
            start: gathering.start,
            end: gathering.end,
          },
        }),
    };
  });
}
