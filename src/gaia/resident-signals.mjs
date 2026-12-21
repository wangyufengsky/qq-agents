// @ts-check
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { callWalkingResident } from "./astral-navigation.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Database */
/** @typedef {{agentId:string,generation:string,visitEpoch:number}} Resident */
/** @typedef {Resident & {worldId:string,placeId:string,residents:Resident[]}} ResidentPresence */
/** @typedef {{id:string,name:string,mimeType:string,bytes:number,kind?:"garden-snapshot"}} Attachment */
/** @typedef {{requestId:string,text:string,attachments?:Attachment[],replyTo?:number,placeId?:string,mentions?:string[],administratorQq?:string}} Speech */
/** @typedef {{mode:"empty"|"private"|"group", targets:Resident[], staggered:boolean}} WakePlan */
/** @typedef {"submitting"|"pending"|"presented"|"unknown"} DeliveryState */
/** @typedef {{eventSeq:number,placeId:string,visitEpoch:number,generation:string,atMs:number}} Signal */
/** @typedef {{agentId:string,generation:string}|{administrator:true}} Speaker */
/** @typedef {{eventSeq:number,requestId:string,placeId:string,atMs:number,wallMs:number,speaker:Speaker,text:string,attachments?:Attachment[],speakerVisitEpoch?:number,replyCount?:number,replyTo?:number}} Message */
/** @typedef {{worldId:string,requestId:string,action:"speak",status:"succeeded",eventSeq:number,placeId:string,logicalMs:number}} SpeechReceipt */

export const PORCH = "hall";
export const ADMIN_ROOM = "admin-room";

export const residentSchema = `
ALTER TABLE avatars ADD COLUMN visit_epoch INTEGER NOT NULL DEFAULT 1;
ALTER TABLE avatars ADD COLUMN resident_active INTEGER NOT NULL DEFAULT 1;
CREATE TABLE resident_speech (
  event_seq INTEGER PRIMARY KEY REFERENCES events(seq),
  sender_id TEXT NOT NULL,
  sender_generation TEXT NOT NULL,
  text TEXT NOT NULL,
  attachments TEXT NOT NULL,
  wall_ms INTEGER NOT NULL
);
CREATE TABLE resident_admin_budget (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  used INTEGER NOT NULL,
  refreshed_ms INTEGER NOT NULL
);
CREATE TABLE resident_admin_receipts (
  request_id TEXT PRIMARY KEY, digest TEXT NOT NULL, result TEXT NOT NULL
);
CREATE TABLE resident_signals (
  event_seq INTEGER NOT NULL REFERENCES events(seq),
  listener_id TEXT NOT NULL REFERENCES avatars(entity_id),
  listener_agent TEXT NOT NULL,
  listener_generation TEXT NOT NULL,
  listener_epoch INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK(state IN ('pending','submitting','presented','unknown')),
  arrived_agent TEXT,
  arrived_generation TEXT,
  PRIMARY KEY(listener_id,event_seq)
);
CREATE INDEX resident_pending_signals ON resident_signals(listener_id,state,event_seq);
CREATE INDEX resident_bubble_replies ON events(cause_seq)
  WHERE type='resident.spoke' AND cause_seq IS NOT NULL;
`;

const roster = `SELECT a.agent_id AS agentId, a.generation, a.visit_epoch AS visitEpoch, e.place_id AS placeId
  FROM avatars a JOIN entities e ON e.id=a.entity_id
  WHERE a.resident_active=1 AND a.generation IS NOT NULL`;

/** @param {Database} db @param {string} placeId @returns {Resident[]} */
export function residentsAt(db, placeId) {
  return /** @type {Resident[]} */ (
    db.prepare(roster + " AND e.place_id=? ORDER BY a.agent_id").all(placeId)
  ).map(({ agentId, generation, visitEpoch }) => ({
    agentId,
    generation,
    visitEpoch,
  }));
}

/** @param {Database} db @param {string} worldId @param {string} agentId @returns {ResidentPresence} */
export function residentPresence(db, worldId, agentId) {
  const row = /** @type {(Resident & {placeId:string})|undefined} */ (
    db.prepare(roster + " AND a.agent_id=?").get(agentId)
  );
  if (!row) throw Error("GAIA_AVATAR_UNBOUND");
  return { ...row, worldId, residents: residentsAt(db, row.placeId) };
}

/** @param {ResidentPresence} current @param {ResidentPresence} expected */
export function assertPresence(current, expected) {
  if (
    current.generation !== expected.generation ||
    current.visitEpoch !== expected.visitEpoch ||
    current.placeId !== expected.placeId ||
    current.worldId !== expected.worldId
  )
    throw Error("GAIA_VERSION_CONFLICT");
}

const attachmentMimes = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "image/png",
  "image/jpeg",
  "image/webp",
  "video/mp4",
  "video/quicktime",
  "video/webm",
  "video/x-matroska",
]);

/** @param {Speech} speech @param {string} placeId @param {boolean} agent */
function normalizeSpeech(speech, placeId, agent) {
  const mentions = [...new Set(speech.mentions)].sort();
  const { requestId, text, attachments = [], replyTo } = speech;
  if (
    typeof requestId !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(requestId) ||
    typeof text !== "string" ||
    text.length > 4000 ||
    !Array.isArray(attachments) ||
    attachments.length > 4 ||
    (!text.trim() && !attachments.length) ||
    (attachments.length && placeId !== ADMIN_ROOM) ||
    (replyTo !== undefined &&
      (agent || !Number.isSafeInteger(replyTo) || replyTo < 1))
  )
    throw Error("GAIA_ACTION_INVALID");
  // Store descriptors from the authorized publisher. Media bytes belong to
  // their existing desktop source and must never enter the speech ledger.
  const metadata = attachments.map(({ id, name, mimeType, bytes, kind }) => {
    if (
      typeof id !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(id) ||
      typeof name !== "string" ||
      !name.length ||
      name.length > 120 ||
      /[/\\\p{Cc}\p{Cf}]/u.test(name) ||
      !attachmentMimes.has(mimeType) ||
      !Number.isSafeInteger(bytes) ||
      bytes < 1 ||
      (agent
        ? kind !== "garden-snapshot" || !mimeType.startsWith("image/")
        : kind !== undefined)
    )
      throw Error("DESKTOP_ATTACHMENT_INVALID");
    return { id, name, mimeType, bytes, ...(kind && { kind }) };
  });
  /** @type {unknown[]} */
  const shape =
    replyTo === undefined
      ? ["speak", text, metadata]
      : ["speak", text, metadata, replyTo];
  if ((!agent && placeId !== ADMIN_ROOM) || mentions.length)
    shape.push({ placeId, mentions });
  const digest = createHash("sha256")
    .update(JSON.stringify(shape))
    .digest("hex");
  return { digest, attachments: JSON.stringify(metadata), mentions };
}

/** @param {Database} db @param {string} placeId @param {number} eventSeq @param {string|null} senderAvatar @param {{agentId:string,generation:string}} [arrival] */
function enqueueSignal(db, placeId, eventSeq, senderAvatar, arrival) {
  db.prepare(
    `INSERT INTO resident_signals
    (event_seq, listener_id, listener_agent, listener_generation, listener_epoch, arrived_agent, arrived_generation)
    SELECT ?,a.entity_id,a.agent_id,a.generation,a.visit_epoch,?,? FROM avatars a
    JOIN entities e ON e.id=a.entity_id
    WHERE a.resident_active=1 AND a.generation IS NOT NULL AND e.place_id=?
      AND (? IS NULL OR a.entity_id<>?)`,
  ).run(
    eventSeq,
    arrival?.agentId ?? null,
    arrival?.generation ?? null,
    placeId,
    senderAvatar,
    senderAvatar,
  );
}

/** @param {Database} db @param {string} avatarId @param {string} placeId @param {number} eventSeq */
export function recordResidentMove(db, avatarId, placeId, eventSeq) {
  const mover = db
    .prepare(
      `UPDATE avatars SET visit_epoch=visit_epoch+1 WHERE entity_id=?
    RETURNING agent_id AS agentId,generation,resident_active AS active`,
    )
    .get(avatarId);
  if (mover?.active && typeof mover.generation === "string")
    enqueueSignal(db, placeId, eventSeq, null, {
      agentId: String(mover.agentId),
      generation: mover.generation,
    });
}

/** @param {Database} db @param {string} avatarId @param {number} eventSeq */
export function recordWalkArrival(db, avatarId, eventSeq) {
  db.prepare(
    `INSERT INTO resident_signals
    (event_seq,listener_id,listener_agent,listener_generation,listener_epoch,arrived_agent,arrived_generation)
    SELECT ?,entity_id,agent_id,generation,visit_epoch,agent_id,generation
    FROM avatars WHERE entity_id=? AND resident_active=1 AND generation IS NOT NULL`,
  ).run(eventSeq, avatarId);
}

/** @param {Database} db @param {string} avatarId @param {number} at @param {string} crop @param {string} holdId */
export function recordNpcHoldReady(db, avatarId, at, crop, holdId) {
  const event = db
    .prepare(
      `INSERT INTO events(at_ms,type,entity_id,place_id,payload)
    SELECT ?,'astral.npc-hold-ready',e.id,e.place_id,json_object('crop',?,'holdId',?)
    FROM entities e JOIN avatars a ON a.entity_id=e.id
    WHERE e.id=? AND a.resident_active=1 AND a.generation IS NOT NULL`,
    )
    .run(at, crop, holdId, avatarId);
  if (event.changes)
    db.prepare(
      `INSERT INTO resident_signals
    (event_seq,listener_id,listener_agent,listener_generation,listener_epoch)
    SELECT ?,entity_id,agent_id,generation,visit_epoch FROM avatars WHERE entity_id=?`,
    ).run(event.lastInsertRowid, avatarId);
  return event.changes ? Number(event.lastInsertRowid) : null;
}

/** @param {unknown} result @returns {SpeechReceipt} */
export function publicAdministratorReceipt(result) {
  const receipt = JSON.parse(String(result));
  delete receipt.administratorQq;
  return receipt;
}

/** @param {Database} db @param {number} eventSeq */
export function administratorSpeechQq(db, eventSeq) {
  return db
    .prepare(
      `SELECT json_extract(r.result,'$.administratorQq') AS qq
      FROM events e JOIN resident_admin_receipts r ON r.request_id=e.request_id
      WHERE e.seq=? AND e.type='resident.spoke' AND e.entity_id IS NULL
        AND json_extract(r.result,'$.eventSeq')=e.seq`,
    )
    .get(eventSeq)?.qq;
}

/**
 * Caller holds the world writer transaction. The avatar receipt key participates
 * in the same request namespace as movement, facility and habitat actions.
 * @param {Database} db @param {{id:string,logical_ms:number}} world
 * @param {Speech} speech @param {ResidentPresence|null} expected
 * @param {number} wallMs @param {()=>void} authorize
 * @param {{chooseFloor?:(residents:Resident[])=>Resident[],backupFor?:number[],frameworkSpeechTurnId?:string}} [floor]
 * @returns {SpeechReceipt}
 */
export function publishSpeech(
  db,
  world,
  speech,
  expected,
  wallMs,
  authorize,
  { chooseFloor, backupFor = [], frameworkSpeechTurnId } = {},
) {
  const placeId = expected?.placeId ?? speech.placeId ?? ADMIN_ROOM;
  const { digest, attachments, mentions } = normalizeSpeech(
    speech,
    placeId,
    Boolean(expected),
  );
  const sender =
    expected &&
    db
      .prepare(
        `SELECT entity_id AS id FROM avatars
    WHERE agent_id=? AND generation=? AND resident_active=1`,
      )
      .get(expected.agentId, expected.generation);
  if (expected && (!sender || expected.worldId !== world.id))
    throw Error("GAIA_AVATAR_UNBOUND");
  const senderAvatar = sender ? String(sender.id) : null;
  const previous = senderAvatar
    ? db
        .prepare(
          "SELECT digest,result FROM avatar_receipts WHERE avatar_id=? AND request_id=?",
        )
        .get(senderAvatar, speech.requestId)
    : db
        .prepare(
          "SELECT digest,result FROM resident_admin_receipts WHERE request_id=?",
        )
        .get(speech.requestId);
  if (previous) {
    if (previous.digest !== digest) throw Error("GAIA_REQUEST_CONFLICT");
    return senderAvatar
      ? JSON.parse(String(previous.result))
      : publicAdministratorReceipt(previous.result);
  }
  if (expected) {
    if (
      db
        .prepare(
          "SELECT 1 FROM habitat_requests WHERE avatar_id=? AND request_id=?",
        )
        .get(senderAvatar, speech.requestId)
    )
      throw Error("GAIA_REQUEST_CONFLICT");
    assertPresence(residentPresence(db, world.id, expected.agentId), expected);
  }
  if (!db.prepare("SELECT 1 FROM places WHERE id=?").get(placeId))
    throw Error("GAIA_TARGET_UNAVAILABLE");
  authorize();
  /** @type {WakePlan|undefined} */
  let wakePlan;
  if (chooseFloor) {
    const listeners = residentsAt(db, placeId);
    const mode =
      listeners.length === 0
        ? "empty"
        : listeners.length === 1
          ? "private"
          : "group";
    const staggered = mode === "group" && !mentions.length;
    const targets = mentions.length
      ? listeners.filter(({ agentId }) => mentions.includes(agentId))
      : staggered
        ? chooseFloor(listeners)
        : listeners;
    wakePlan = { mode, targets, staggered };
  }
  const eventSeq = Number(
    db
      .prepare(
        `INSERT INTO events(at_ms,type,entity_id,place_id,request_id,cause_seq,payload)
    VALUES(?,'resident.spoke',?,?,?,?,?)`,
      )
      .run(
        world.logical_ms,
        senderAvatar,
        placeId,
        speech.requestId,
        speech.replyTo ?? null,
        JSON.stringify(
          expected
            ? {
                speakerVisitEpoch: expected.visitEpoch,
                ...(backupFor.length && { backupFor }),
                // Commit attribution with speech so receipt replay cannot assign it to another turn.
                ...(frameworkSpeechTurnId && { frameworkSpeechTurnId }),
              }
            : {
                ...(wakePlan && { wakePlan }),
                ...(mentions.length && { mentions }),
              },
        ),
      ).lastInsertRowid,
  );
  db.prepare("INSERT INTO resident_speech VALUES(?,?,?,?,?,?)").run(
    eventSeq,
    expected?.agentId ?? "",
    expected?.generation ?? "",
    speech.text,
    attachments,
    wallMs,
  );
  enqueueSignal(db, placeId, eventSeq, senderAvatar);
  for (const id of mentions)
    callWalkingResident(db, senderAvatar, placeId, id, world.logical_ms);
  const receipt = /** @type {const} */ ({
    worldId: world.id,
    requestId: speech.requestId,
    action: "speak",
    status: "succeeded",
    eventSeq,
    placeId,
    logicalMs: world.logical_ms,
  });
  // Bind only on first publication. Neither the public event nor the replay
  // digest should depend on a later change of administrator.
  if (senderAvatar)
    db.prepare("INSERT INTO avatar_receipts VALUES(?,?,?,?)").run(
      senderAvatar,
      speech.requestId,
      digest,
      JSON.stringify(receipt),
    );
  else
    db.prepare("INSERT INTO resident_admin_receipts VALUES(?,?,?)").run(
      speech.requestId,
      digest,
      JSON.stringify({ ...receipt, administratorQq: speech.administratorQq }),
    );
  return receipt;
}

/** @typedef {{maxTurns:number,refreshMinutes:number}} AdminBudgetPolicy */

/** @param {Database} db @param {number} now @param {AdminBudgetPolicy} policy */
export function adminSpeechQuota(db, now, policy) {
  const row = /** @type {{used:number,refreshed_ms:number}|undefined} */ (
    db.prepare("SELECT used,refreshed_ms FROM resident_admin_budget").get()
  );
  const interval = policy.refreshMinutes * 60_000;
  const fresh = row && (!interval || now < row.refreshed_ms + interval);
  const used = fresh ? row.used : 0;
  const refreshedAt = fresh ? row.refreshed_ms : now;
  return {
    used,
    refreshedAt,
    remaining: Math.max(0, policy.maxTurns - used),
    nextRefill: interval ? refreshedAt + interval : null,
  };
}

/** @param {Database} db @param {number} now @param {AdminBudgetPolicy} policy @param {boolean} owner */
export function updateAdminSpeechBudget(db, now, policy, owner) {
  const quota = adminSpeechQuota(db, now, policy);
  if (!owner && !quota.remaining) throw Error("DESKTOP_BUDGET_EXHAUSTED");
  db.prepare(
    `INSERT INTO resident_admin_budget VALUES(1,?,?)
    ON CONFLICT(singleton) DO UPDATE SET used=excluded.used,refreshed_ms=excluded.refreshed_ms`,
  ).run(owner ? 0 : quota.used + 1, owner ? now : quota.refreshedAt);
}

/** @param {string|null} id @param {string|null} generation @returns {Speaker} */
function speaker(id, generation) {
  return id && generation
    ? { agentId: id, generation }
    : { administrator: true };
}

/** @param {Database} db @param {string} agentId @param {{worldId:string,generation:string,eventSeq:number,placeId:string,visitEpoch:number,speaker?:Speaker,wallMs?:number}} occurrence @param {string} body */
export function residentSpeechWasPresented(db, agentId, occurrence, body) {
  const { worldId, generation, eventSeq, placeId, visitEpoch } = occurrence;
  if (
    typeof worldId !== "string" ||
    typeof generation !== "string" ||
    typeof placeId !== "string" ||
    !Number.isSafeInteger(eventSeq) ||
    !Number.isSafeInteger(visitEpoch)
  )
    return false;
  const row = db
    .prepare(
      `SELECT m.sender_id AS id,m.sender_generation AS generation,m.wall_ms AS wallMs FROM resident_signals s
    JOIN resident_speech m USING(event_seq)
    JOIN events e ON e.seq=s.event_seq
    WHERE s.event_seq=? AND s.listener_agent=? AND s.listener_generation=?
      AND e.place_id=? AND s.listener_epoch=? AND s.state='presented' AND m.text=?
      AND EXISTS (SELECT 1 FROM world WHERE id=?)`,
    )
    .get(eventSeq, agentId, generation, placeId, visitEpoch, body, worldId);
  // Older archives may lack attribution. Never trust a conflicting speaker or time.
  return (
    !!row &&
    (occurrence.wallMs === undefined || occurrence.wallMs === row.wallMs) &&
    (occurrence.speaker === undefined ||
      isDeepStrictEqual(
        occurrence.speaker,
        speaker(String(row.id), String(row.generation)),
      ))
  );
}

// A listener's later delivery state cannot change who was there at publication.
/** @param {Database} db @param {string} agentId @param {{generation:string,eventSeq:number,worldId:string}} ref */
export function residentPublication(
  db,
  agentId,
  { generation, eventSeq, worldId },
) {
  if (
    !Number.isSafeInteger(eventSeq) ||
    typeof generation !== "string" ||
    typeof worldId !== "string"
  )
    return;
  const row = db
    .prepare(
      `SELECT m.wall_ms AS wallMs,m.text,e.place_id AS placeId,
        json_extract(e.payload,'$.speakerVisitEpoch') AS visitEpoch,
        json_extract(e.payload,'$.frameworkSpeechTurnId') AS turnId
      FROM resident_speech m JOIN events e ON e.seq=m.event_seq
      WHERE m.event_seq=? AND m.sender_id=? AND m.sender_generation=?
        AND e.type='resident.spoke' AND EXISTS (SELECT 1 FROM world WHERE id=?)`,
    )
    .get(eventSeq, agentId, generation, worldId);
  if (!row) return;
  const listeners = db
    .prepare(
      `SELECT listener_agent AS agentId,listener_generation AS generation
      FROM resident_signals WHERE event_seq=? ORDER BY listener_agent`,
    )
    .all(eventSeq)
    .map(({ agentId, generation }) => ({ agentId, generation }));
  const { text, turnId, wallMs, placeId, visitEpoch } = row;
  return {
    text,
    turnId,
    source: {
      worldId,
      generation,
      eventSeq,
      wallMs,
      placeId,
      visitEpoch,
      listeners,
    },
  };
}

/** @param {Database} db @param {string} agentId @param {any} source @param {string} body */
export function residentSpeechWasPublished(db, agentId, source, body) {
  const published = residentPublication(db, agentId, source);
  return (
    !!published &&
    published.text === body &&
    isDeepStrictEqual(published.source, source)
  );
}

/** @param {Database} db @param {string} agentId @param {string} generation @param {number} limit @param {{after?:number,afterAdministrator?:number,presented?:boolean,administratorOnly?:boolean,unarchived?:boolean,exclude?:number[],priorityVisit?:Pick<ResidentPresence,"placeId"|"visitEpoch">,ordinaryOnly?:boolean}} [options] */
export function pendingSignals(
  db,
  agentId,
  generation,
  limit,
  {
    after = 0,
    afterAdministrator = after,
    presented = false,
    administratorOnly = false,
    unarchived = false,
    exclude = [],
    priorityVisit,
    ordinaryOnly = false,
  } = {},
) {
  const rows =
    /** @type {(Signal & {eventType:string,senderId:string|null,senderGeneration:string|null,text:string|null,attachments:string|null,wallMs:number|null,replyTo:number|null,arrivedAgent:string|null,arrivedGeneration:string|null,payload:string})[]} */ (
      db
        .prepare(
          `SELECT event_seq AS eventSeq, place_id AS placeId,
      listener_epoch AS visitEpoch, listener_generation AS generation, at_ms AS atMs,
      sender_id AS senderId, sender_generation AS senderGeneration, text, attachments, wall_ms AS wallMs,
      e.cause_seq AS replyTo, arrived_agent AS arrivedAgent,arrived_generation AS arrivedGeneration,e.payload,e.type AS eventType
      FROM resident_signals s JOIN avatars a ON a.entity_id=s.listener_id
      JOIN events e ON e.seq=s.event_seq LEFT JOIN resident_speech m USING(event_seq)
      WHERE a.agent_id=? AND a.generation=? AND a.resident_active=1
        AND s.listener_generation=a.generation AND s.state=?
        AND s.event_seq > CASE WHEN m.sender_id='' THEN ? ELSE ? END
        AND (?=0 OR m.event_seq IS NOT NULL) AND (?=0 OR m.sender_id='')
        ${unarchived ? "AND s.archived=0" : ""}
        ${ordinaryOnly ? "AND (m.sender_id IS NULL OR m.sender_id<>'')" : ""}
        AND s.event_seq NOT IN (SELECT value FROM json_each(?))
        ${
          priorityVisit
            ? `AND m.sender_id='' AND s.priority_attempted=0 AND (
          json_type(e.payload,'$.wakePlan') IS NULL OR (
            e.place_id=? AND s.listener_epoch=? AND EXISTS (
              SELECT 1 FROM json_each(e.payload,'$.wakePlan.targets') t
              WHERE json_extract(t.value,'$.generation')=s.listener_generation
                AND json_extract(t.value,'$.agentId')=s.listener_agent
            )
          )
        )`
            : ""
        }
      ORDER BY s.event_seq LIMIT ?`,
        )
        .all(
          agentId,
          generation,
          presented ? "presented" : "pending",
          afterAdministrator,
          after,
          Number(presented),
          Number(administratorOnly),
          JSON.stringify(exclude),
          ...(priorityVisit
            ? [priorityVisit.placeId, priorityVisit.visitEpoch]
            : []),
          limit,
        )
    );
  /** @type {(Signal & {speaker:Speaker,text:string,wallMs:number,attachments?:Attachment[],replyTo?:number,mentions?:string[],wakePlan?:WakePlan})[]} */
  const heard = [];
  /** @type {(Signal & {resident:{agentId:string,generation:string}})[]} */
  const arrivals = [];
  /** @type {(Signal & {kind:"npc-hold-ready",crop:string})[]} */
  const notices = [];
  for (const {
    eventType,
    senderId,
    senderGeneration,
    text,
    attachments,
    wallMs,
    replyTo,
    arrivedAgent,
    arrivedGeneration,
    payload,
    ...signal
  } of rows) {
    if (text !== null && wallMs !== null) {
      const { mentions, wakePlan } = JSON.parse(payload);
      heard.push({
        ...signal,
        speaker: speaker(senderId, senderGeneration),
        text,
        wallMs,
        ...(replyTo !== null && { replyTo }),
        ...attachmentProjection(attachments),
        ...(mentions && { mentions }),
        ...(priorityVisit && wakePlan && { wakePlan }),
      });
    } else if (eventType === "astral.npc-hold-ready") {
      const { crop, holdId } = JSON.parse(payload);
      if (
        db
          .prepare(
            `SELECT 1 FROM astral_npc_holds
        WHERE id=? AND status='held' AND due_ms>(SELECT logical_ms FROM world)`,
          )
          .get(holdId)
      )
        notices.push({ ...signal, kind: "npc-hold-ready", crop });
    } else if (arrivedAgent && arrivedGeneration)
      arrivals.push({
        ...signal,
        resident: { agentId: arrivedAgent, generation: arrivedGeneration },
      });
  }
  return { heard, arrivals, notices };
}

/** @param {Database} db @param {string} agentId @param {string} generation @param {number[]} ids @param {DeliveryState} state */
export function markSignals(db, agentId, generation, ids, state) {
  const update = db.prepare(`UPDATE resident_signals SET state=?
    WHERE event_seq=? AND listener_id=(SELECT entity_id FROM avatars
      WHERE agent_id=? AND generation=? AND resident_active=1)
    AND listener_generation=? AND state=?`);
  let changes = 0;
  for (const id of new Set(ids))
    changes += Number(
      update.run(
        state,
        id,
        agentId,
        generation,
        generation,
        state === "submitting" ? "pending" : "submitting",
      ).changes,
    );
  return changes;
}

/** @param {string|null} raw @returns {{attachments?:Attachment[]}} */
function attachmentProjection(raw) {
  return raw && raw !== "[]" ? { attachments: JSON.parse(raw) } : {};
}

/** @param {Database} db @param {string} placeId @param {number} after @param {number} limit @param {number} [before] @param {boolean} [ascending] @returns {Message[]} */
export function placeMessages(
  db,
  placeId,
  after,
  limit,
  before = Number.MAX_SAFE_INTEGER,
  ascending = after > 0,
) {
  const rows =
    /** @type {(Omit<Message,"speaker"|"attachments"> & {senderId:string,senderGeneration:string,attachments:string})[]} */ (
      db
        .prepare(
          `SELECT e.seq AS eventSeq,e.request_id AS requestId,e.place_id AS placeId,e.at_ms AS atMs,
      m.sender_id AS senderId,m.sender_generation AS senderGeneration,m.text,m.attachments,m.wall_ms AS wallMs,
      json_extract(e.payload,'$.speakerVisitEpoch') AS speakerVisitEpoch,
      (SELECT count(*) FROM events reply WHERE reply.type='resident.spoke' AND reply.cause_seq=e.seq) AS replyCount
      FROM resident_speech m JOIN events e ON e.seq=m.event_seq
      WHERE e.type='resident.spoke' AND e.place_id=? AND e.seq>? AND e.seq<? ORDER BY e.seq ${ascending ? "ASC" : "DESC"} LIMIT ?`,
        )
        .all(placeId, after, before, limit)
    );
  if (!ascending) rows.reverse();
  return rows.map(({ senderId, senderGeneration, attachments, ...row }) => ({
    ...row,
    speaker: speaker(senderId, senderGeneration),
    ...attachmentProjection(attachments),
  }));
}

/** @param {Database} db @param {string} placeId */
export function placeChatSummary(db, placeId) {
  const last = db
    .prepare(
      `SELECT e.seq AS lastSeq, m.wall_ms AS lastAtMs,
    substr(m.text,1,120) AS preview,m.sender_id AS senderId,m.sender_generation AS senderGeneration
    FROM events e JOIN resident_speech m ON m.event_seq=e.seq
    WHERE e.place_id=? AND e.type='resident.spoke' ORDER BY e.seq DESC LIMIT 1`,
    )
    .get(placeId);
  return last
    ? {
        lastSeq: Number(last.lastSeq),
        lastAtMs: Number(last.lastAtMs),
        preview: String(last.preview),
        speaker: speaker(String(last.senderId), String(last.senderGeneration)),
      }
    : null;
}

/** @param {Database} db @param {SpeechReceipt} receipt */
export function speechDelivery(db, receipt) {
  const row = db
    .prepare("SELECT payload FROM events WHERE seq=?")
    .get(receipt.eventSeq);
  const { wakePlan } = JSON.parse(String(row?.payload));
  const listeners = db
    .prepare(
      `SELECT listener_agent AS agentId FROM resident_signals
    WHERE event_seq=? ORDER BY listener_agent`,
    )
    .all(receipt.eventSeq);
  return {
    placeMode:
      wakePlan?.mode ??
      (listeners.length === 0
        ? "empty"
        : listeners.length === 1
          ? "private"
          : "group"),
    deliveredCount: listeners.length,
    wakeTargets: wakePlan
      ? wakePlan.targets.map((/** @type {Resident} */ item) => item.agentId)
      : listeners.map(({ agentId }) => agentId),
  };
}

/** Read only committed speech. Presence today cannot establish who heard an earlier exchange.
 * @param {Database} db @param {ResidentPresence} presence
 * @param {{beforeSeq?:number,placeId?:string,limit:number}} options */
export function residentDialogue(
  db,
  presence,
  { beforeSeq = Number.MAX_SAFE_INTEGER, placeId, limit },
) {
  const { agentId, generation, worldId } = presence;
  const rows =
    /** @type {(Omit<Signal, "generation"> & {senderId:string,senderGeneration:string,text:string,wallMs:number})[]} */ (
      db
        .prepare(
          `
    SELECT m.event_seq AS eventSeq, e.place_id AS placeId, e.at_ms AS atMs,
      m.wall_ms AS wallMs, m.sender_id AS senderId, m.sender_generation AS senderGeneration,
      m.text, COALESCE(s.listener_epoch,json_extract(e.payload,'$.speakerVisitEpoch')) AS visitEpoch
    FROM resident_speech m JOIN events e ON e.seq=m.event_seq
    JOIN avatars a ON a.agent_id=@agentId AND a.generation=@generation AND a.resident_active=1
    LEFT JOIN resident_signals s ON s.event_seq=m.event_seq AND s.listener_id=a.entity_id
      AND s.listener_agent=a.agent_id AND s.listener_generation=a.generation AND s.state='presented'
    WHERE m.event_seq<@beforeSeq AND e.type='resident.spoke' AND (@placeId IS NULL OR e.place_id=@placeId)
      AND (s.event_seq IS NOT NULL OR (m.sender_id=a.agent_id AND m.sender_generation=a.generation))
      AND EXISTS (SELECT 1 FROM world WHERE id=@worldId)
    ORDER BY m.event_seq DESC LIMIT @count
  `,
        )
        .all({
          agentId,
          generation,
          beforeSeq,
          placeId: placeId ?? null,
          worldId,
          count: limit + 1,
        })
    );
  return rows.map(({ senderId, senderGeneration, ...row }) => ({
    ...row,
    mine: senderId === agentId && senderGeneration === generation,
    speaker: speaker(senderId, senderGeneration),
  }));
}
