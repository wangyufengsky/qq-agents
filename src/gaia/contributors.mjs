// @ts-check
import { propertyGiftRef } from "./property-gift-evidence.mjs";
import { propertyPrincipalKey } from "./property-ownership.mjs";
import { societyEventsFor } from "./society.mjs";
import { societyFact } from "../memory/world-experience.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {import("../memory/world-experience.mjs").SocietyFact} Fact */
/** @typedef {{agentId:string,generation:string}} Resident */
/** @typedef {"giver"|"recipient"|"requester"|"maker"} Role */
/** @typedef {{coActors?:Resident[],workId?:string,openingSeq?:number,counterpart?:Resident & {role:Role}}} Attribution */

const edits = `SELECT e.seq,m.avatar,json_extract(r.result,'$.workId') workId
    FROM society_event_audiences a JOIN events e USING(seq)
    JOIN society_event_members m USING(seq)
    JOIN avatar_receipts r ON r.avatar_id=m.avatar AND r.request_id=e.request_id
    WHERE e.type='society.group.revised' AND json_valid(r.result)
    AND json_extract(r.result,'$.status')='succeeded' AND json_extract(r.result,'$.eventSeq')=e.seq
    AND json_extract(r.result,'$.action') IN ('group.share','group.edit')`;

// The first private opening revision pins both organizers, even away from
// the venue. A later handover must not turn a successor into a co-organizer.
/** @param {{db:Db}} world @param {string} agentId @param {string[]} targets
 * @param {{id:string,version:number}|undefined} work */
export function presentedContributions(world, agentId, targets, work) {
  const { db } = world;
  const rows = targets.length
    ? db
        .prepare(
          `
 SELECT min(e.seq) AS seq FROM society_event_audiences a JOIN events e USING(seq)
 WHERE a.target IN (SELECT value FROM json_each(?)) AND
 ((e.type='society.commission.revised' AND json_extract(e.payload,'$.status')='fulfilled') OR
  (e.type='society.exhibition.revised' AND json_extract(e.payload,'$.phase')='open'))
 GROUP BY a.target`,
        )
        .all(JSON.stringify(targets))
    : [];
  if (work && work.version > 1) {
    const edit = db
      .prepare(
        edits +
          ` AND json_extract(r.result,'$.action')='group.edit'
     AND json_extract(r.result,'$.workId')=? AND json_extract(r.result,'$.version')=?`,
      )
      .get(work.id, work.version);
    if (edit) rows.push(edit);
  }
  return rows.flatMap(({ seq }) => {
    const fact = societyFact(
      societyEventsFor(world, agentId, Number(seq) - 1, 1).events[0],
    );
    return fact?.seq === seq && fact.relation === "participant" ? [fact] : [];
  });
}

// A group revision has many readers and request IDs are local to each actor.
// Only a successful receipt for this very revision identifies its editor.
/** @param {Db} db @param {Fact} fact */
function contributors(db, fact) {
  const change = db.prepare(edits + " AND a.seq=?").get(fact.seq);
  if (typeof change?.workId !== "string" || !change.workId) return;
  // Most group events are invitations, replies or manual changes. Look for
  // earlier authors only after the exact receipt proves a manuscript change.
  const earlier = db
    .prepare(
      edits +
        ` AND a.root_seq=? AND a.seq BETWEEN ? AND ?
    AND json_extract(r.result,'$.workId')=?`,
    )
    .all(fact.rootSeq, fact.rootSeq, fact.seq - 1, change.workId);
  return {
    workId: change.workId,
    avatars: [change.avatar, ...earlier.map((r) => r.avatar)],
  };
}

// Resolve the opening revision, never today's organizers or surviving entries.
/** @param {Db} db @param {Fact} fact */
function opening(db, fact) {
  const opened =
    fact.type === "society.exhibition.opened"
      ? fact.seq
      : db
          .prepare(
            "SELECT json_extract(payload,'$.openedSeq') AS n FROM events WHERE seq=?",
          )
          .get(fact.seq)?.n;
  if (typeof opened !== "number") return;
  const row = db
    .prepare(
      `SELECT e.seq,e.payload FROM events e JOIN society_event_audiences a USING(seq)
    JOIN events o ON o.seq=? AND o.type='society.exhibition.opened'
    JOIN society_event_audiences start ON start.seq=o.seq AND start.target=a.target
    WHERE a.target=? AND e.type='society.exhibition.revised' AND e.seq>o.seq
    ORDER BY e.seq LIMIT 1`,
    )
    .get(opened, fact.entityId ?? null);
  if (!row || (fact.seq !== opened && fact.seq !== row.seq)) return;
  /** @type {import("./exhibitions.mjs").Show} */
  const show = JSON.parse(String(row.payload));
  if (show.openedSeq === opened && show.phase === "open" && show.partner)
    return show;
}

// A later gift or change of ownership cannot rewrite a completed transfer.
/** @param {Db} db @param {Resident} self @param {string} kind @param {number} seq @param {string} [entityId] */
function exchange(db, { agentId, generation }, kind, seq, entityId) {
  const item = kind === "society.item.delivered";
  const parties = item
    ? db
        .prepare(
          `SELECT giver AS first, recipient AS second FROM property_transfers
          WHERE id=? AND source='gaia' AND delivery_live=1 AND json_extract(result,'$.eventSeq')=?`,
        )
        .get(entityId ?? null, seq)
    : db
        .prepare(
          `SELECT json_extract(payload,'$.requester.owner') AS first,json_extract(payload,'$.maker.owner') AS second
          FROM events WHERE seq=? AND type='society.commission.revised' AND json_extract(payload,'$.status')='fulfilled'`,
        )
        .get(seq);
  if (!parties) return;
  const owner = propertyPrincipalKey({
    kind: "agent",
    id: agentId,
    generation,
  });
  const first = owner === parties.first;
  if (!first && owner !== parties.second) return;
  const peer = db
    .prepare(
      "SELECT identity AS agentId,generation FROM property_principals WHERE kind='agent' AND id=?",
    )
    .get(first ? parties.second : parties.first);
  if (
    !peer ||
    typeof peer.agentId !== "string" ||
    typeof peer.generation !== "string" ||
    peer.agentId === agentId
  )
    return;
  /** @type {Role} */
  const role = item
    ? first
      ? "recipient"
      : "giver"
    : first
      ? "maker"
      : "requester";
  const note = {
    recipient: "你送过礼物给这位同伴。",
    giver: "这位同伴送过礼物给你。",
    maker: "你托这位同伴办的事已完成。",
    requester: "你帮这位同伴办完了委托。",
  }[role];
  return {
    kind,
    note,
    attribution: {
      counterpart: {
        agentId: peer.agentId,
        generation: peer.generation,
        role,
      },
    },
  };
}

/** @param {any} runtime @param {string} agentId @param {string} worldId @param {any} payload
 * @returns {{kind:string,note:string,placeId?:string,attribution:Attribution}|undefined} */
export function personalContribution(runtime, agentId, worldId, payload) {
  const gift = propertyGiftRef(payload.propertyGift);
  const fact = societyFact(payload.societyFact);
  if (
    !gift?.eventSeq &&
    (!fact ||
      fact.seq !== payload.eventSeq ||
      ![
        "creation.shelf.built",
        "society.activity.completed",
        "society.exhibition.revised",
        "society.exhibition.opened",
        "society.group.revised",
        "society.item.delivered",
        "society.commission.revised",
      ].includes(fact.type))
  )
    return;
  try {
    const generation = runtime.home.generation(agentId);
    return runtime.gaia.readHistory((/** @type {Db} */ db) => {
      const me = db
        .prepare(
          `SELECT entity_id FROM avatars JOIN world ON world.id=?
        WHERE agent_id=? AND generation=?`,
        )
        .get(worldId, agentId, generation)?.entity_id;
      if (typeof me !== "string") return;
      const self = { agentId, generation };
      if (gift?.eventSeq)
        return exchange(
          db,
          self,
          "society.item.delivered",
          gift.eventSeq,
          gift.id,
        );
      if (!fact) return;
      const { seq, type: kind, entityId } = fact;
      if (
        kind === "society.item.delivered" ||
        kind === "society.commission.revised"
      )
        return exchange(db, self, kind, seq, entityId);
      /** @param {unknown[]} ids */
      const others = (ids) => {
        if (!ids.includes(me)) return [];
        return /** @type {Resident[]} */ (
          db
            .prepare(
              `SELECT agent_id AS agentId,generation FROM avatars
          WHERE entity_id IN (SELECT value FROM json_each(?)) AND entity_id<>?
          AND generation IS NOT NULL AND resident_active=1 ORDER BY agent_id`,
            )
            .all(JSON.stringify(ids), me)
        );
      };
      if (kind === "creation.shelf.built") {
        if (fact.relation !== "participant") return;
        const row = db
          .prepare(
            `SELECT json_extract(e.payload,'$.donors') AS donors
          FROM events e JOIN society_event_audiences a USING(seq)
          WHERE e.seq=? AND a.root_seq=? AND e.type='creation.shelf.built'`,
          )
          .get(seq, fact.rootSeq);
        const donors = JSON.parse(String(row?.donors ?? "null"));
        if (
          !Array.isArray(donors) ||
          donors.length !== 2 ||
          !donors.some(
            (x) => x?.agentId === agentId && x.generation === generation,
          )
        )
          return;
        const peer = donors.find((x) => x?.agentId !== agentId);
        if (
          typeof peer?.agentId !== "string" ||
          typeof peer.generation !== "string"
        )
          return;
        return {
          kind,
          placeId: "garden",
          note: "你们一起为花园公共展架出了木料。",
          attribution: {
            coActors: [{ agentId: peer.agentId, generation: peer.generation }],
          },
        };
      }
      if (kind === "society.activity.completed") {
        const rows = db
          .prepare(
            `SELECT DISTINCT a.kind,c.avatar FROM society_activities a
          JOIN society_contributions c ON c.activity=a.id
          WHERE a.id=? AND a.result_seq=? AND a.status='completed' AND a.kind IN ('care-circle','gathering')`,
          )
          .all(entityId ?? null, seq);
        const coActors = others(rows.map((r) => r.avatar));
        if (coActors.length)
          return {
            kind,
            placeId: fact.placeId,
            note:
              rows[0].kind === "care-circle"
                ? "你们一起参加过照料活动。"
                : "你们一起为这场聚会出过力。",
            attribution: { coActors },
          };
        return;
      }
      if (kind === "society.group.revised") {
        const draft = contributors(db, fact);
        if (!draft || !draft.avatars.includes(me)) return;
        const { workId, avatars } = draft;
        const coActors = others(avatars);
        return {
          kind,
          note: "你们一起改过这份小组共稿。",
          attribution: { workId, ...(coActors.length && { coActors }) },
        };
      }
      if (
        kind === "society.exhibition.opened" ||
        kind === "society.exhibition.revised"
      ) {
        const show = opening(db, fact);
        if (!show) return;
        const organizers = [show.owner, show.partner];
        const coActors = others(organizers);
        if (!coActors.length) return;
        const both = organizers.every((id) =>
          show.entries.some((e) => e.by === id && e.slot),
        );
        return {
          kind: "society.exhibition.opened",
          placeId: show.placeId,
          note:
            "你们一起办的展览开场了。" +
            (both ? "开场展位上有你们各自的投稿。" : ""),
          attribution: { coActors, openingSeq: show.openedSeq },
        };
      }
    });
  } catch {
    // An unavailable proof only removes the link, not the original memory.
    return;
  }
}
