// @ts-check
import { randomUUID } from "node:crypto";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {{avatar:string,agentId:string,room:string,place:string,publicPlace:number}} Actor */
/** @typedef {{db:Db,worldId:string,now:number,paused:boolean}} State */
/** @typedef {Omit<State,"db"> & {db:any,actor:Actor,eligible?:Set<string>|null,requestId?:string,deferred?:Map<string,number>}} Context */

export const societySchema = `
CREATE TABLE society_activities(
 id TEXT PRIMARY KEY, place_id TEXT NOT NULL REFERENCES places, owner TEXT NOT NULL REFERENCES avatars(entity_id),
 kind TEXT NOT NULL, access TEXT NOT NULL CHECK(access IN ('public','invited')), capacity INTEGER NOT NULL,
 version INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL CHECK(status IN ('open','active','completed','expired')),
 due_ms INTEGER NOT NULL, root_seq INTEGER NOT NULL REFERENCES events, result_seq INTEGER REFERENCES events
);
CREATE UNIQUE INDEX society_place_activity ON society_activities(place_id) WHERE status IN ('open','active');
CREATE TABLE society_activity_members(
 activity TEXT NOT NULL REFERENCES society_activities, avatar TEXT NOT NULL REFERENCES avatars(entity_id),
 status TEXT NOT NULL CHECK(status IN ('joined','left')),
 PRIMARY KEY(activity,avatar)
);
CREATE TABLE society_activity_invites(
 id TEXT PRIMARY KEY, activity TEXT NOT NULL REFERENCES society_activities,
 recipient TEXT NOT NULL REFERENCES avatars(entity_id), version INTEGER NOT NULL DEFAULT 1,
 status TEXT NOT NULL CHECK(status IN ('pending','accepted','declined','expired')),
 root_seq INTEGER NOT NULL REFERENCES events, UNIQUE(activity,recipient)
);
CREATE TABLE society_contributions(
 activity TEXT NOT NULL REFERENCES society_activities, avatar TEXT NOT NULL REFERENCES avatars(entity_id),
 contribution TEXT NOT NULL, fact_seq INTEGER NOT NULL REFERENCES events,
 PRIMARY KEY(activity,avatar,contribution)
);
CREATE TABLE society_items(
 id TEXT PRIMARY KEY REFERENCES entities, owner TEXT REFERENCES avatars(entity_id),
 placement TEXT NOT NULL CHECK(placement IN ('public','stored')),
 item_type TEXT NOT NULL, use_limit INTEGER NOT NULL, portable INTEGER NOT NULL CHECK(portable IN (0,1)),
 origin_seq INTEGER REFERENCES events, CHECK(placement='public' OR owner IS NOT NULL)
);
CREATE TABLE society_item_uses(
 item TEXT NOT NULL REFERENCES society_items, avatar TEXT NOT NULL REFERENCES avatars(entity_id),
 due_ms INTEGER NOT NULL, PRIMARY KEY(item,avatar)
);
CREATE TABLE society_gifts(
 id TEXT PRIMARY KEY, item TEXT NOT NULL REFERENCES society_items,
 sender TEXT NOT NULL REFERENCES avatars(entity_id), recipient TEXT NOT NULL REFERENCES avatars(entity_id),
 item_version INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1,
 status TEXT NOT NULL CHECK(status IN ('pending','accepted','declined','canceled','expired')),
 due_ms INTEGER NOT NULL, root_seq INTEGER NOT NULL REFERENCES events, CHECK(sender<>recipient)
);
CREATE UNIQUE INDEX society_item_gift ON society_gifts(item) WHERE status='pending';
CREATE TABLE society_proposals(
 id TEXT PRIMARY KEY, item TEXT NOT NULL REFERENCES society_items, proposer TEXT NOT NULL REFERENCES avatars(entity_id),
 place_id TEXT NOT NULL REFERENCES places, expected_item_version INTEGER NOT NULL,
 use_limit INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1, due_ms INTEGER NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('open','adopted','rejected','withdrawn','expired','conflicted')),
 root_seq INTEGER NOT NULL REFERENCES events
);
CREATE TABLE society_electors(
 proposal TEXT NOT NULL REFERENCES society_proposals, avatar TEXT NOT NULL REFERENCES avatars(entity_id),
 vote TEXT CHECK(vote IN ('yes','no')), PRIMARY KEY(proposal,avatar)
);
CREATE TABLE society_event_audiences(
 seq INTEGER PRIMARY KEY REFERENCES events, root_seq INTEGER NOT NULL REFERENCES events,
 target TEXT NOT NULL, public_place TEXT REFERENCES places
);
CREATE TABLE society_event_members(
 seq INTEGER NOT NULL REFERENCES society_event_audiences, avatar TEXT NOT NULL REFERENCES avatars(entity_id),
 PRIMARY KEY(seq,avatar)
);
CREATE INDEX society_events_by_member ON society_event_members(avatar,seq);
`;

class Rejection extends Error {
  /** @param {string} code @param {string} [feedback] */
  constructor(code, feedback) {
    super(code);
    this.feedback = feedback;
  }
}
/** @returns {never} */
export function deny(
  code = "GAIA_TARGET_UNAVAILABLE",
  /** @type {string|undefined} */ feedback = undefined,
) {
  throw new Rejection(code, feedback);
}
/** @param {unknown} error */
export const isRejection = (error) => error instanceof Rejection;
/** @param {string} kind */
export const outputId = (kind) => `${kind}:${randomUUID()}`;

/** @param {Db} db @param {string} agentId @returns {Actor|undefined} */
export function actor(db, agentId) {
  return /** @type {Actor|undefined} */ (
    db
      .prepare(
        `
    SELECT avatars.entity_id AS avatar, avatars.agent_id AS agentId, room_id AS room,
      entities.place_id AS place, places.access='public' AS publicPlace
    FROM avatars JOIN entities ON entities.id=avatars.entity_id
    JOIN places ON places.id=entities.place_id
    WHERE avatars.agent_id=? AND avatars.agent_id NOT LIKE 'retired:%'
  `,
      )
      .get(agentId)
  );
}

/** @param {{db:Db}} world @returns {State} */
export function state(world) {
  const row = world.db.prepare("SELECT id,logical_ms,paused FROM world").get();
  if (!row) throw Error("GAIA_NOT_INITIALIZED");
  return {
    db: world.db,
    worldId: String(row.id),
    now: Number(row.logical_ms),
    paused: Boolean(row.paused),
  };
}

/** @param {Db} db @param {string} agentId */
export function requireActor(db, agentId) {
  return actor(db, agentId) || deny("GAIA_AVATAR_UNBOUND");
}

/** @param {Context} ctx @param {string} place */
export function local(ctx, place) {
  if (!ctx.actor.publicPlace || ctx.actor.place !== place) deny();
}

/** @param {{version:number}} row @param {number} version */
export function expected(row, version) {
  if (row.version !== version) deny("GAIA_VERSION_CONFLICT");
}

// Targets have domain-prefixed IDs. A choice belongs to its sole audience,
// never to the revision chain of the shared object.
/** @param {Db} db @param {string} avatar */
export function deferredVersions(db, avatar) {
  const rows = db
    .prepare(
      `SELECT a.target,max(json_extract(e.payload,'$.version')) AS version
    FROM society_event_members m JOIN events e USING(seq) JOIN society_event_audiences a USING(seq)
    WHERE m.avatar=? AND e.type IN ('society.exhibition.deferred','society.decision.deferred') GROUP BY a.target`,
    )
    .all(avatar);
  return new Map(rows.map((row) => [String(row.target), Number(row.version)]));
}

/** @param {string} kind @param {{id:string,version:number}} row */
export function deferDraft(kind, row) {
  return {
    action: "decision.defer",
    kind,
    target: row.id,
    expectedVersion: row.version,
  };
}

// Each revision is a private society fact. SQLite's single max() selects
// payload from the same unique event as the latest sequence for this root.
/** @param {{db:Context["db"],actor:Pick<Actor,"avatar">}} ctx @param {string} domain @param {string} [id] */
export function memberRevisions({ db, actor }, domain, id) {
  return db
    .prepare(
      `SELECT a.root_seq AS root,e.payload,max(e.seq) AS seq
FROM society_event_members m JOIN society_event_audiences a USING(seq) JOIN events e USING(seq)
WHERE m.avatar=? AND e.type GLOB ? AND (? IS NULL OR a.target=?)
GROUP BY a.root_seq ORDER BY max(e.seq) DESC`,
    )
    .all(actor.avatar, "society." + domain + ".*", id ?? null, id ?? null)
    .map((/** @type {any} */ r) => ({
      ...JSON.parse(r.payload),
      root: r.root,
      seq: r.seq,
    }));
}

/** @param {Pick<Context,"db">} ctx @param {string} avatar */
export function resident({ db }, avatar) {
  return db
    .prepare(
      `SELECT a.agent_id AS id,a.generation,a.visit_epoch AS epoch,e.place_id AS place
    FROM avatars a JOIN entities e ON e.id=a.entity_id
    WHERE a.entity_id=? AND a.resident_active=1 AND a.agent_id NOT LIKE 'retired:%'`,
    )
    .get(avatar);
}

/** @param {Context} ctx @param {string} agentId */
export function requireRecipient(ctx, agentId) {
  const recipient = actor(ctx.db, agentId);
  if (
    !recipient ||
    recipient.avatar === ctx.actor.avatar ||
    (ctx.eligible && !ctx.eligible.has(agentId))
  )
    deny();
  return recipient;
}

/** @param {Pick<State,"db"|"now"> & {requestId?:string}} ctx @param {string} type @param {{target:string,members?:string[],publicPlace?:string|null,cause?:number|null,root?:number|null,payload?:Record<string,unknown>}} data */
export function fact(
  ctx,
  type,
  {
    target,
    members = [],
    publicPlace = null,
    cause = null,
    root = null,
    payload = {},
  },
) {
  const { db, now } = ctx;
  if (publicPlace !== null && (root !== null || cause !== null)) {
    // Publishing an object never publishes its private source. A fact in a
    // public place shares lineage only with a fact public in the same place.
    const publicSource = db.prepare(
      "SELECT 1 FROM society_event_audiences WHERE seq=? AND public_place=?",
    );
    if (root !== null && !publicSource.get(root, publicPlace)) root = null;
    if (cause !== null && !publicSource.get(cause, publicPlace)) cause = null;
  }
  const { lastInsertRowid } = db
    .prepare(
      `
    INSERT INTO events(at_ms,type,place_id,cause_seq,request_id,payload) VALUES(?,?,?,?,?,?)
  `,
    )
    .run(
      now,
      type,
      publicPlace,
      cause ?? root,
      ctx.requestId ?? null,
      JSON.stringify(payload),
    );
  const seq = Number(lastInsertRowid);
  db.prepare("INSERT INTO society_event_audiences VALUES(?,?,?,?)").run(
    seq,
    root ?? seq,
    target,
    publicPlace,
  );
  const add = db.prepare("INSERT INTO society_event_members VALUES(?,?)");
  for (const id of new Set(members)) add.run(seq, id);
  return seq;
}
