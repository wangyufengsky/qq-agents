// @ts-check
import { DAY, HOUR } from "./ecology-cultivated.mjs";

export const CULTIVATED_CALENDAR_JOB = "garden-calendar";
const CALENDAR_RULE = "garden.calendar@1";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {{worldMs:number,activeMs:number,wallMs:number}} CalendarPoint */
/** @typedef {{running:()=>boolean,settle:(point:CalendarPoint)=>void}} CultivatedCalendarRuntime */

export const cultivatedCalendarQueueSchema = `
CREATE TABLE IF NOT EXISTS ecology_garden_windows(
  end_world INTEGER PRIMARY KEY,start_world INTEGER NOT NULL,
  start_active REAL NOT NULL,end_active REAL NOT NULL,
  speed REAL NOT NULL CHECK(speed>0),sampled_at INTEGER NOT NULL,
  CHECK(end_world>start_world AND end_active>start_active)
);
`;

/** @param {Db} db */
function track(db) {
  return db
    .prepare(
      "SELECT elapsed,world_target,world_logical,enabled,speed FROM ecology_garden WHERE id=1",
    )
    .get();
}

/** @param {Db} db */
function nextWindow(db) {
  return db
    .prepare("SELECT * FROM ecology_garden_windows ORDER BY end_world LIMIT 1")
    .get();
}

/** @param {Db} db @param {number} settledOn */
function scheduleNext(db, settledOn) {
  const window = nextWindow(db);
  const day = track(db);
  if (!day) return;
  if (!window) {
    // Ineligible time can pass after the last active interval without growing
    // the old garden or re-admitting that interval after restart.
    db.prepare(
      "UPDATE ecology_garden SET world_logical=world_target WHERE id=1",
    ).run();
    return;
  }
  const queued = db
    .prepare(
      "SELECT due_ms,growth_context FROM scheduled_rules WHERE id=? AND rule=?",
    )
    .get(CULTIVATED_CALENDAR_JOB, CALENDAR_RULE);
  const elapsed = Number(day.elapsed);
  let through = Math.min(
    Number(window.end_active),
    (Math.floor(elapsed / DAY) + 1) * DAY,
  );
  if (db.prepare("SELECT 1 FROM astral_market").get()) {
    const dayStart = Math.floor(elapsed / DAY) * DAY;
    const flip = db
      .prepare(
        `SELECT json_extract(value,'$.effect.hour') AS hour
      FROM ecology_garden_events WHERE day=? AND json_extract(value,'$.kind')='weather_flip'`,
      )
      .get(dayStart / DAY + 1)?.hour;
    if (typeof flip === "number" && dayStart + flip * HOUR > elapsed)
      through = Math.min(through, dayStart + flip * HOUR);
  }
  if (through <= elapsed) throw Error("GAIA_RULE_STATE_INVALID");
  const remaining =
    (through - Number(window.start_active)) / Number(window.speed);
  const worldDue =
    through === window.end_active
      ? Number(window.end_world)
      : Number(window.start_world) + Math.ceil(remaining);
  const context = JSON.stringify({
    endWorld: Number(window.end_world),
    activeMs: through,
  });
  if (queued) {
    const previous = JSON.parse(String(queued.growth_context));
    // A persisted interval already owns its original speed and end. Shorten
    // only the unfinished head; settlement schedules its existing tail.
    if (
      previous.endWorld === window.end_world &&
      through < previous.activeMs &&
      worldDue <= Number(queued.due_ms)
    )
      db.prepare(
        "UPDATE scheduled_rules SET due_ms=?,growth_context=? WHERE id=?",
      ).run(worldDue, context, CULTIVATED_CALENDAR_JOB);
    return;
  }
  if (worldDue < settledOn) throw Error("GAIA_RULE_STATE_INVALID");
  const cause = db
    .prepare(
      "SELECT seq FROM events WHERE type='world.initialized' ORDER BY seq LIMIT 1",
    )
    .get();
  if (!cause) throw Error("GAIA_RULE_STATE_INVALID");
  db.prepare(
    `
    INSERT INTO scheduled_rules(id,rule,due_ms,entity_id,cause_seq,growth_source,growth_context)
    VALUES(?,?,?,?,?,'cultivated',?)
  `,
  ).run(
    CULTIVATED_CALENDAR_JOB,
    CALENDAR_RULE,
    worldDue,
    CULTIVATED_CALENDAR_JOB,
    cause.seq,
    context,
  );
}

/**
 * The caller admits world time first and grants or denies the original online
 * interval. Garden growth never samples a second clock.
 * @param {Db} db @param {{targetMs:number,logicalMs:number,running:boolean,wallMs:number}} sample
 */
export function admitCultivatedTime(
  db,
  { targetMs, logicalMs, running, wallMs },
) {
  if (!db.isTransaction) throw Error("GAIA_RULE_STATE_INVALID");
  const day = track(db);
  if (!day) return;
  const startWorld = Number(day.world_target);
  if (targetMs < startWorld) throw Error("GAIA_RULE_STATE_INVALID");
  if (targetMs > startWorld && running && day.enabled) {
    const tip = db
      .prepare(
        "SELECT end_active FROM ecology_garden_windows ORDER BY end_world DESC LIMIT 1",
      )
      .get();
    const startActive = Number(tip?.end_active ?? day.elapsed);
    const speed = Number(day.speed);
    db.prepare("INSERT INTO ecology_garden_windows VALUES(?,?,?,?,?,?)").run(
      targetMs,
      startWorld,
      startActive,
      startActive + (targetMs - startWorld) * speed,
      speed,
      wallMs,
    );
  }
  db.prepare("UPDATE ecology_garden SET world_target=? WHERE id=1").run(
    targetMs,
  );
  scheduleNext(db, logicalMs);
}

/**
 * Prepare the old online-active garden for the canonical world loop. No
 * implicit world/admin presence or clock is sampled here.
 * @param {Db} db
 */
export function installCultivatedCalendarQueue(db) {
  if (!db.isTransaction) throw Error("GAIA_RULE_STATE_INVALID");
  db.exec(cultivatedCalendarQueueSchema);
  db.prepare(
    `
    INSERT OR IGNORE INTO entities(id,place_id,kind,version,state)
    VALUES(?,'garden','world-internal',1,'{}')
  `,
  ).run(CULTIVATED_CALENDAR_JOB);
}

/**
 * Settle one interval, bounded at a garden day boundary. Data and the next
 * continuation are part of the same WorldKernel transaction as other rules.
 * @param {Db} db @param {number} worldMs
 * @param {CultivatedCalendarRuntime["settle"]} apply
 */
export function settleCultivatedCalendar(db, worldMs, apply) {
  if (!db.isTransaction) throw Error("GAIA_RULE_STATE_INVALID");
  const job = db
    .prepare(
      "SELECT rule,due_ms,growth_context FROM scheduled_rules WHERE id=?",
    )
    .get(CULTIVATED_CALENDAR_JOB);
  const head = nextWindow(db);
  const day = track(db);
  if (
    !job ||
    !day ||
    !head ||
    job.rule !== CALENDAR_RULE ||
    job.due_ms !== worldMs
  )
    throw Error("GAIA_RULE_STATE_INVALID");
  const { endWorld, activeMs } = JSON.parse(String(job.growth_context));
  if (
    head.end_world !== endWorld ||
    activeMs <= Number(day.elapsed) ||
    activeMs > Number(head.end_active)
  )
    throw Error("GAIA_RULE_STATE_INVALID");
  apply({ worldMs, activeMs, wallMs: Number(head.sampled_at) });
  if (Number(track(db)?.elapsed) !== activeMs)
    throw Error("GAIA_RULE_STATE_INVALID");
  db.prepare("DELETE FROM scheduled_rules WHERE id=?").run(
    CULTIVATED_CALENDAR_JOB,
  );
  if (activeMs === head.end_active)
    db.prepare("DELETE FROM ecology_garden_windows WHERE end_world=?").run(
      endWorld,
    );
  db.prepare("UPDATE ecology_garden SET world_logical=? WHERE id=1").run(
    worldMs,
  );
  scheduleNext(db, worldMs);
}
