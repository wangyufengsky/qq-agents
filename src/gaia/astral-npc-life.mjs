// @ts-check
import { familiarity } from "./astral-encounters.mjs";
import { DAY, HOUR } from "./ecology-cultivated.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */

export const astralNpcLifeSchema = `
CREATE TABLE IF NOT EXISTS astral_npc_moments (
  event_seq INTEGER NOT NULL REFERENCES events,
  npc_id TEXT NOT NULL REFERENCES astral_npcs,
  anchor TEXT NOT NULL,
  journal TEXT NOT NULL,
  bubble TEXT,
  arrival INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(npc_id,event_seq)
);
CREATE TABLE IF NOT EXISTS astral_npc_meeting_due (
  due_ms INTEGER PRIMARY KEY
);
CREATE UNIQUE INDEX IF NOT EXISTS astral_npc_meeting_ids ON events(json_extract(payload,'$.meeting'))
  WHERE type='astral.npc-met';
CREATE TABLE IF NOT EXISTS astral_npc_memories (
  npc_id TEXT NOT NULL REFERENCES astral_npcs,
  owner TEXT NOT NULL,
  event_seq INTEGER NOT NULL REFERENCES events,
  fact TEXT NOT NULL,
  PRIMARY KEY(npc_id,owner,event_seq)
);
CREATE TABLE IF NOT EXISTS astral_npc_news (
  event_seq INTEGER PRIMARY KEY REFERENCES events,
  place_id TEXT NOT NULL REFERENCES places,
  source TEXT NOT NULL,
  fact TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS astral_npc_news_by_place ON astral_npc_news(place_id,event_seq DESC);
CREATE TABLE IF NOT EXISTS astral_npc_news_heard (
  npc_id TEXT NOT NULL REFERENCES astral_npcs,
  news_seq INTEGER NOT NULL REFERENCES astral_npc_news,
  heard_seq INTEGER NOT NULL REFERENCES events,
  via TEXT,
  PRIMARY KEY(npc_id,news_seq)
);
`;

/** @param {Db} db @param {number} at @param {string} type @param {string} place @param {Record<string,unknown>} payload */
export function npcEvent(db, at, type, place, payload) {
  return Number(
    db
      .prepare(
        "INSERT INTO events(at_ms,type,place_id,payload) VALUES(?,?,?,?)",
      )
      .run(at, type, place, JSON.stringify(payload)).lastInsertRowid,
  );
}

/** @param {Db} db @param {string} npc @param {string} owner @param {number} at
 * @param {number} seq @param {string} fact */
export function recordNpcMemory(db, npc, owner, at, seq, fact) {
  db.prepare("INSERT INTO astral_npc_memories VALUES(?,?,?,?)").run(
    npc,
    owner,
    seq,
    fact,
  );
  return /** @type {{interactions:number,rewarded_day:number|null}} */ (
    db
      .prepare(
        `INSERT INTO astral_npc_kinship VALUES(?,?,1,?,NULL)
      ON CONFLICT(npc_id,owner) DO UPDATE SET interactions=interactions+1,last_at=excluded.last_at
      RETURNING interactions,rewarded_day`,
      )
      .get(npc, owner, at)
  );
}

/** @param {Db} db @param {string} npc @param {string} owner @param {number} at
 * @param {number} seq @param {string} fact */
export function recordNpcGreeting(db, npc, owner, at, seq, fact) {
  if (
    !db
      .prepare(
        `
    SELECT 1 FROM astral_npc_memories m JOIN events e ON e.seq=m.event_seq
    WHERE m.npc_id=? AND m.owner=? AND e.at_ms>=? AND e.type='astral.npc-addressed' LIMIT 1
  `,
      )
      .get(npc, owner, at - (at % DAY))
  )
    recordNpcMemory(db, npc, owner, at, seq, fact);
}

/** @param {Db} db @param {string} npc @param {string} owner @param {boolean} animal */
export function npcRelationship(db, npc, owner, animal) {
  const count = Number(
    db
      .prepare(
        "SELECT interactions FROM astral_npc_kinship WHERE npc_id=? AND owner=?",
      )
      .get(npc, owner)?.interactions ?? 0,
  );
  const stage = (
    animal ? ["警惕", "认熟", "粘人"] : ["初识", "熟络", "老街坊"]
  )[familiarity(count)];
  const memories = db
    .prepare(
      "SELECT event_seq AS eventSeq,fact FROM astral_npc_memories WHERE npc_id=? AND owner=? ORDER BY event_seq DESC LIMIT 3",
    )
    .all(npc, owner);
  return { stage, memories };
}

/** @param {Db} db @param {number} seq @param {string} place @param {string} source
 * @param {string} fact @param {string[]} witnesses */
export function recordNpcNews(db, seq, place, source, fact, witnesses) {
  db.prepare("INSERT INTO astral_npc_news VALUES(?,?,?,?)").run(
    seq,
    place,
    source,
    fact,
  );
  // Callers establish presence at the event, including same-time arrivals
  // that have already started their next walk.
  db.prepare(
    `
    INSERT INTO astral_npc_news_heard(npc_id,news_seq,heard_seq)
    SELECT DISTINCT value,?,? FROM json_each(?)
  `,
  ).run(seq, seq, JSON.stringify(witnesses));
}

// A placement is a source only while that particular public display lasts.
// Another placement of the same object does not revive the old report.
const liveNews = `(e.type<>'society.item.placed' OR EXISTS(
 SELECT 1 FROM society_event_audiences a JOIN society_items i ON i.id=a.target
 JOIN entities item ON item.id=i.id AND item.place_id=a.public_place
 JOIN places p ON p.id=a.public_place AND p.access='public'
 WHERE a.seq=e.seq AND i.placement='public' AND NOT EXISTS(
   SELECT 1 FROM society_event_audiences newer JOIN events action USING(seq)
   WHERE newer.target=i.id AND newer.seq>e.seq AND action.type IN ('society.item.placed','society.item.stored')
 )
))`;

/** @param {Db} db @param {number} seq @param {number} at @param {string} from
 * @param {string} to @param {string} speaker */
export function passNpcNews(db, seq, at, from, to, speaker) {
  db.prepare(
    `
    INSERT INTO astral_npc_news_heard(npc_id,news_seq,heard_seq,via)
    SELECT ?,h.news_seq,?,? FROM astral_npc_news_heard h
    JOIN events e ON e.seq=h.news_seq
    WHERE h.npc_id=? AND e.at_ms>? AND ${liveNews} AND (h.via IS NULL OR e.type<>'society.item.placed') AND NOT EXISTS(
      SELECT 1 FROM astral_npc_news_heard known WHERE known.npc_id=? AND known.news_seq=h.news_seq
    )
    ORDER BY (e.type='society.item.placed') DESC,h.heard_seq DESC,h.news_seq DESC LIMIT 1
  `,
  ).run(to, seq, speaker, from, at - 2 * DAY, to);
}

/** @param {Db} db @param {string} place @param {number} now
 * @param {string} npc @param {string} [tail] @param {boolean} [board] */
export function npcNews(db, place, now, npc, tail = "", board = false) {
  // Collapse adjacent feed notices after applying the board's audience and order.
  // Keep a live, witnessed display from being crowded out by the greetings
  // generated by that very same meeting.
  const order =
    "displayNews DESC,recent DESC,via IS NOT NULL DESC,eventSeq DESC";
  return db
    .prepare(
      `WITH visible AS (
    SELECT n.event_seq AS eventSeq,n.source,n.fact,h.via,heard.at_ms AS heardAt,
      e.type='society.item.placed' AS displayNews,
      max(n.event_seq,coalesce(h.heard_seq,0)) AS recent,
      CASE WHEN e.type='astral.bird-fed' THEN json_array(n.place_id,n.fact,h.via) END AS feedKey
    FROM astral_npc_news n
    JOIN events e ON e.seq=n.event_seq
    LEFT JOIN astral_npc_news_heard h ON h.news_seq=n.event_seq AND h.npc_id=$npc
    LEFT JOIN events heard ON heard.seq=h.heard_seq
    WHERE e.at_ms>$start AND e.at_ms<=$now AND ${liveNews}
      AND (e.type<>'society.item.placed' OR $board=0)
      AND (($board=1 AND n.place_id=$place) OR (h.npc_id IS NOT NULL AND ($board=0 OR heard.place_id=$place)))
    )
    ${
      board
        ? `, display AS (
      SELECT *, lag(feedKey) OVER (ORDER BY ${order}) AS previousFeedKey FROM visible
    )
    SELECT eventSeq,source,fact,via FROM display WHERE feedKey IS NULL OR feedKey IS NOT previousFeedKey`
        : "SELECT eventSeq,source,fact,via,heardAt,displayNews FROM visible"
    }
    ORDER BY ${order} LIMIT 2`,
    )
    .all({
      $place: place,
      $npc: npc,
      $start: now - 2 * DAY,
      $now: now,
      $board: Number(board),
    })
    .map(({ eventSeq, source, fact, via, heardAt, displayNews }) => ({
      ...(displayNews && { heardAt, kind: "flower-stand" }),
      eventSeq,
      source,
      ...(via && { heardFrom: via }),
      text: via ? "听" + via + "提起，" + fact + tail : String(fact),
    }));
}

/** @param {number} at @param {boolean|undefined} rain */
function light(at, rain) {
  if (rain === undefined) return "这会儿";
  const hour = (at % DAY) / HOUR;
  if (hour < 6 || hour >= 20) return "夜灯下";
  if (rain) return hour < 12 ? "晨雨里" : "细雨里";
  return hour < 12 ? "晨光里" : hour < 18 ? "午光里" : "暮色里";
}

/** @param {Db} db @param {{seq:number,id:string,at:number,anchor:string,phrase:string,rain?:boolean,bubble?:string,arrival?:boolean}} moment */
export function recordNpcMoment(
  db,
  { seq, id, at, anchor, phrase, rain, bubble, arrival },
) {
  db.prepare("INSERT INTO astral_npc_moments VALUES(?,?,?,?,?,?)").run(
    seq,
    id,
    anchor,
    light(at, rain) + phrase,
    bubble ?? null,
    Number(Boolean(arrival)),
  );
  if (arrival)
    db.prepare("INSERT OR IGNORE INTO astral_npc_meeting_due VALUES(?)").run(
      at,
    );
}

/** @param {Db} db @param {string} npc @param {number} now */
export function npcJournal(db, npc, now) {
  return db
    .prepare(
      `SELECT m.journal,e.seq AS seq,e.at_ms AS at,m.bubble,
      e.type='astral.npc-met' AND json_type(e.payload,'$.encounter') IS NOT NULL AS paired
    FROM astral_npc_moments m
    JOIN events e ON e.seq=m.event_seq
    WHERE m.npc_id=? AND e.at_ms>=? AND e.at_ms<=? ORDER BY e.seq DESC LIMIT 6`,
    )
    .all(npc, now - (now % DAY), now);
}

/** @param {Db} db @param {string} npc @param {string} place @param {string} anchor */
export function counterTrace(db, npc, place, anchor) {
  return db
    .prepare(
      `SELECT m.journal FROM astral_npc_moments m JOIN events e ON e.seq=m.event_seq
    WHERE m.npc_id=? AND e.place_id=? AND m.anchor=? ORDER BY e.seq DESC LIMIT 1`,
    )
    .get(npc, place, anchor)?.journal;
}
