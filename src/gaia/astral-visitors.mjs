// @ts-check
import { addPage, astralSeason } from "./astral-town.mjs";
import { DAY, HOUR } from "./ecology-cultivated.mjs";
import {
  archipelagoExpansion,
  postExpansion,
} from "./astral-topology-store.mjs";

export const astralVisitorSchema = `
CREATE TABLE IF NOT EXISTS astral_visitor_clock(
  id INTEGER PRIMARY KEY CHECK(id=1),
  cycle INTEGER NOT NULL,
  next_ms INTEGER
);
CREATE TABLE IF NOT EXISTS astral_visitor_visits (
  cycle INTEGER PRIMARY KEY,
  npc_id TEXT NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN ('inbound','visiting','outbound','departed')),
  sailed_ms INTEGER NOT NULL,
  arrive_ms INTEGER NOT NULL,
  return_ms INTEGER NOT NULL,
  checkin_ms INTEGER,
  checkout_ms INTEGER,
  depart_ms INTEGER,
  gone_ms INTEGER
);
CREATE TABLE IF NOT EXISTS astral_visitor_purchases (
  cycle INTEGER NOT NULL REFERENCES astral_visitor_visits,
  owner TEXT NOT NULL,
  PRIMARY KEY(cycle,owner)
);
`;

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {{cycle:number,npc_id:string,phase:string,sailed_ms:number,arrive_ms:number,return_ms:number,checkin_ms:number|null,checkout_ms:number|null,depart_ms:number|null,gone_ms:number|null}} Visit */

const idle = Number.MAX_SAFE_INTEGER;
const ferryMs = 180_000;
const interval = 6 * DAY;
const guests = ["sea-poet", "sea-merchant", "sea-botanist"];
const archipelagoGuests = [...guests, "sea-musician", "sea-cartographer"];
/** @type {Record<string,string>} */
const plaques = {
  "sea-poet": "一位唱潮的诗人住在这里，留了一行晚风。",
  "sea-merchant": "外海商人住在这里，门边晾着湿帆。",
  "sea-botanist": "寻花客住在这里，窗边躺着一片叶子。",
  "sea-musician": "手风琴手住在这里，廊下还飘着半段小调。",
  "sea-cartographer": "绘海师住在这里，桌上摊着未干的潮汐草图。",
};

/** @param {Db} db @param {string} place @param {number} at */
export function bindAstralPost(db, place, at) {
  const morning = (Math.floor(at / DAY) + 1) * DAY + 8 * HOUR;
  db.prepare("INSERT INTO astral_visitor_clock VALUES(1,0,?)").run(morning);
  db.prepare(
    "INSERT INTO astral_npcs(id,place_id,anchor,activity,due_ms) VALUES('post-keeper',?,'postbox','hosting',?)",
  ).run(place, at);
}

/** @param {Db} db @param {string} [id] */
export function astralVisit(db, id) {
  return /** @type {Visit|undefined} */ (
    db
      .prepare(
        "SELECT * FROM astral_visitor_visits WHERE phase<>'departed' AND (? IS NULL OR npc_id=?) ORDER BY cycle DESC LIMIT 1",
      )
      .get(id ?? null, id ?? null)
  );
}

/** @param {Db} db @param {number} visitId @param {string} owner */
export function astralVisitorPurchased(db, visitId, owner) {
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM astral_visitor_purchases WHERE cycle=? AND owner=?",
      )
      .get(visitId, owner),
  );
}

/** @param {Db} db */
export function astralInnPlaque(db) {
  const visit = astralVisit(db);
  if (visit?.checkin_ms == null || visit.phase !== "visiting") return undefined;
  return plaques[visit.npc_id];
}

/** @param {Db} db @param {Visit} visit @param {string} phase @param {string} place @param {number} at */
function visitorEvent(db, visit, phase, place, at) {
  db.prepare(
    "INSERT INTO events(at_ms,type,place_id,payload) VALUES(?,?,?,?)",
  ).run(
    at,
    "astral.visitor-" + phase,
    place,
    JSON.stringify({ visitor: visit.npc_id, visitId: visit.cycle }),
  );
}

/** @param {{db:Db,now:number}} clock */
export function settleAstralVisitor({ db, now }) {
  const post = postExpansion(db);
  const clock = db
    .prepare("SELECT cycle FROM astral_visitor_clock WHERE next_ms<=?")
    .get(now);
  if (!post || !clock) return;
  const visit = astralVisit(db);
  if (!visit) {
    const cycle = Number(clock.cycle) + 1;
    const rotation = archipelagoExpansion(db) ? archipelagoGuests : guests;
    const id = rotation[(cycle - 1) % rotation.length];
    db.prepare(
      "INSERT INTO astral_visitor_visits(cycle,npc_id,phase,sailed_ms,arrive_ms,return_ms) VALUES(?,?,'inbound',?,?,?)",
    ).run(cycle, id, now, now + ferryMs, now + ferryMs + 2 * DAY);
    db.prepare(
      "UPDATE astral_visitor_clock SET cycle=?,next_ms=? WHERE id=1",
    ).run(cycle, now + ferryMs);
  } else if (visit.phase === "inbound") {
    db.prepare(
      "UPDATE astral_visitor_visits SET phase='visiting' WHERE cycle=?",
    ).run(visit.cycle);
    db.prepare(
      `
      INSERT INTO astral_npcs(id,place_id,anchor,activity,due_ms) VALUES(?,?,'post-pier','hosting',?)
      ON CONFLICT(id) DO UPDATE SET place_id=excluded.place_id,anchor=excluded.anchor,activity=excluded.activity,
        due_ms=excluded.due_ms,journey=NULL,footing=NULL
    `,
    ).run(visit.npc_id, post.place, now);
    if (visit.npc_id === "sea-merchant") {
      const stockBySeason = new Map([
        ["spring", "strawberry"],
        ["summer", "sunflower"],
        ["autumn", "radish"],
        ["winter", "moonflower"],
      ]);
      const crop = stockBySeason.get(astralSeason(now).id);
      if (!crop) throw Error("GAIA_RULE_STATE_INVALID");
      db.prepare("DELETE FROM astral_npc_stock WHERE npc_id=?").run(
        visit.npc_id,
      );
      db.prepare("INSERT INTO astral_npc_stock VALUES(?,?,4)").run(
        visit.npc_id,
        crop,
      );
    }
    db.prepare("UPDATE astral_visitor_clock SET next_ms=NULL WHERE id=1").run();
    visitorEvent(db, visit, "arrived", post.place, now);
  } else if (visit.phase === "outbound") {
    db.prepare(
      "UPDATE astral_visitor_visits SET phase='departed',gone_ms=? WHERE cycle=?",
    ).run(now, visit.cycle);
    db.prepare("UPDATE astral_visitor_clock SET next_ms=? WHERE id=1").run(
      Math.max(now + 1, visit.sailed_ms + interval),
    );
  }
}

/** @param {Db} db @param {Visit} visit @param {string} place @param {number} at */
export function checkInAstralVisitor(db, visit, place, at) {
  if (visit.checkin_ms !== null) return;
  db.prepare("UPDATE astral_visitor_visits SET checkin_ms=? WHERE cycle=?").run(
    at,
    visit.cycle,
  );
  visitorEvent(db, visit, "checked-in", place, at);
  addPage(
    db,
    at,
    "visitor:checkin:" + visit.cycle,
    place,
    "外海帆影靠岸，旅人沿着栈桥住进潮汐小客栈。",
  );
}

/** @param {Db} db @param {Visit} visit @param {string} street @param {number} at */
export function checkOutAstralVisitor(db, visit, street, at) {
  if (visit.checkin_ms == null || visit.checkout_ms != null) return;
  db.prepare(
    "UPDATE astral_visitor_visits SET checkout_ms=? WHERE cycle=?",
  ).run(at, visit.cycle);
  visitorEvent(db, visit, "checked-out", street, at);
}

/** @param {Db} db @param {Visit} visit @param {string} place @param {number} at */
export function sailAstralVisitorAway(db, visit, place, at) {
  db.prepare(
    "UPDATE astral_npcs SET activity='away',journey=NULL,footing=NULL,due_ms=? WHERE id=?",
  ).run(idle, visit.npc_id);
  db.prepare(
    "UPDATE astral_visitor_visits SET phase='outbound',depart_ms=? WHERE cycle=?",
  ).run(at, visit.cycle);
  db.prepare("UPDATE astral_visitor_clock SET next_ms=? WHERE id=1").run(
    at + ferryMs,
  );
  visitorEvent(db, visit, "departed", place, at);
  addPage(
    db,
    at,
    "visitor:departed:" + visit.cycle,
    place,
    (at % DAY < 10 * HOUR ? "清晨" : "海风里") +
      "帆船离港，小客栈又轻轻留出一间空房。",
  );
}

/** @param {Db} db */
export function astralOutsideFerry(db) {
  const visit = astralVisit(db);
  if (visit?.phase === "inbound")
    return {
      direction: "inbound",
      start: visit.sailed_ms,
      end: visit.arrive_ms,
    };
  if (visit?.phase === "visiting")
    return {
      direction: "docked",
      start: visit.arrive_ms,
      end: visit.arrive_ms,
    };
  if (visit?.phase === "outbound" && visit.depart_ms !== null)
    return {
      direction: "outbound",
      start: visit.depart_ms,
      end: visit.depart_ms + ferryMs,
    };
  return undefined;
}
